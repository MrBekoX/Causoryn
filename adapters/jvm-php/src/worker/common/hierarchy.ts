/**
 * Supertypes: which types a type extends or implements (inside the request and outside it), the
 * member lookup that walks them in the order of the language, and the INHERITS and IMPLEMENTS edges.
 */
import type { ResponseBuilder } from "../facts.js";
import { MAX_HERITAGE_HOPS, MAX_HERITAGE_PER_OWNER } from "../limits.js";
import { boundedName } from "../names.js";
import type { HeritageDecl, OutlineFile, SymbolDecl } from "../types.js";
import { INCOMPLETE_REASON, edgeFact, externalRef } from "./edge-fact.js";
import { OrderedSearch, compareEntries, type LookupOrder } from "./lookup-order.js";
import { entryKey, NO_SELECTION, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** The direct supertypes of a type. */
export interface Supertypes {
  readonly inset: readonly SymbolEntry[];
  readonly external: readonly { readonly name: string; readonly established: boolean }[];
  /** True when a supertype of the request was bound through a wildcard import (a declaration of the same name in a file that was not analyzed would win). */
  readonly wildcard: boolean;
  /** The superclass in the request (the link of the class chain), when the clause names one. */
  readonly parent: SymbolEntry | undefined;
  /** The interfaces in the request (Java and PHP). */
  readonly interfaces: readonly SymbolEntry[];
  /** The traits in the request that the type uses (PHP `use`). */
  readonly traits: readonly SymbolEntry[];
  /** True when the superclass link is not proven: a superclass outside the request, or, in an incomplete request, one bound through a wildcard import. */
  readonly unknownParent: boolean;
  /** True when an interface of the type is outside the request, or in an incomplete request bound through a wildcard import. */
  readonly unknownInterface: boolean;
  /** True when a trait the type uses is outside the request, or in an incomplete request bound through a wildcard import. */
  readonly unknownTrait: boolean;
}

/** True when a call with `callArity` arguments (`-1`: not countable) can reach `symbol`. */
export function arityAccepts(symbol: SymbolDecl, callArity: number): boolean {
  if (callArity < 0 || symbol.arity === undefined) return true;
  const minimum = symbol.minArity ?? (symbol.variadic === true ? Math.max(0, symbol.arity - 1) : symbol.arity);
  return callArity >= minimum && (symbol.variadic === true || callArity <= symbol.arity);
}

/** The constructors a call can reach. */
export interface ConstructorLookup {
  /** True when the type (or, where constructors are inherited, the nearest supertype that has any) declares a constructor. */
  readonly declared: boolean;
  /** The declared constructors that accept the argument count. */
  readonly matching: Selection;
  /** True when a link the request does not prove lies ahead of the constructors that were found (see `MemberLookup`). */
  readonly open: boolean;
}

/** The NUL character, which separates the parts of a cache key. */
const NUL = "\u0000";

const NO_CONSTRUCTORS: ConstructorLookup = { declared: false, matching: NO_SELECTION, open: false };

/** The members of a name that a lookup found, and whether a link the request does not prove lies on the way to them. */
export interface MemberLookup {
  readonly found: Selection;
  /**
   * True when a link the request does not prove (a supertype outside it, in an incomplete request
   * also one bound through a wildcard import) lies where it could declare the name ahead of the found
   * members in the lookup order of the language (see `OrderedSearch`), or the supertype graph was cut
   * before them. A member of the start type itself is never open.
   */
  readonly open: boolean;
}

const NO_MEMBERS: MemberLookup = { found: NO_SELECTION, open: false };

/** Bound of the memo of member lookups; it is cleared when it is full. */
const MAX_LOOKUP_CACHE = 100_000;

/** Most types `hasOpenChain` looks at before it answers true. */
const MAX_OPEN_CHAIN_SCAN = 512;

/** Supertype graph over a symbol index. */
export class Hierarchy {
  private readonly direct = new Map<string, Supertypes>();
  private readonly reachable = new Map<string, SymbolEntry[][]>();
  /** The graphs of `reachable` that the hop cap cut (a type at the last hop still had supertypes in the request). */
  private readonly cut = new Set<string>();
  private readonly ordered: OrderedSearch;
  private readonly lookups = new Map<string, MemberLookup>();
  private readonly openChains = new Map<string, boolean>();
  private readonly openBeforeLevels = new Map<string, boolean>();
  private readonly constructorLookups = new Map<string, ConstructorLookup>();
  /** Heritage declarations of a file grouped by owner, built once per file, so a lookup does not scan the whole list. */
  private readonly heritageOfFile = new WeakMap<OutlineFile, Map<string, HeritageDecl[]>>();

  constructor(private readonly index: SymbolIndex) {
    this.ordered = new OrderedSearch((entry) => this.supertypesOf(entry));
  }

  private heritageOf(file: OutlineFile, owner: string): readonly HeritageDecl[] {
    let byOwner = this.heritageOfFile.get(file);
    if (byOwner === undefined) {
      byOwner = new Map();
      for (const decl of file.heritage) {
        const list = byOwner.get(decl.owner);
        if (list === undefined) byOwner.set(decl.owner, [decl]);
        else list.push(decl);
      }
      this.heritageOfFile.set(file, byOwner);
    }
    return byOwner.get(owner) ?? [];
  }

  /** The direct supertypes of `entry`, resolved in the scope of its file. */
  supertypesOf(entry: SymbolEntry): Supertypes {
    const key = entryKey(entry);
    const cached = this.direct.get(key);
    if (cached !== undefined) return cached;
    const inset: SymbolEntry[] = [];
    const external: { name: string; established: boolean }[] = [];
    const interfaces: SymbolEntry[] = [];
    const traits: SymbolEntry[] = [];
    let parent: SymbolEntry | undefined;
    let wildcard = false;
    let unknownParent = false;
    let unknownInterface = false;
    let unknownTrait = false;
    let counted = 0;
    const incomplete = this.index.settings.incomplete === true;
    for (const decl of this.heritageOf(entry.file, entry.symbol.qualifiedName)) {
      counted += 1;
      if (counted > MAX_HERITAGE_PER_OWNER) break;
      const resolved = this.index.resolveTypeName(entry, decl.target);
      // What the clause makes of the target: the superclass (the `extends` of a class), a trait (`use`), or an interface. Where the syntax does not say (a bare Kotlin supertype) the target decides.
      const role = decl.trait === true ? "trait" : decl.edge === "INHERITS" && entry.symbol.kind === "Class" ? "parent" : decl.edge === "AUTO" ? "either" : "interface";
      if (resolved.kind === "inset") {
        if (resolved.entry !== entry && !inset.includes(resolved.entry)) inset.push(resolved.entry);
        const unproven = incomplete && resolved.byWildcard === true;
        if (resolved.byWildcard === true) wildcard = true;
        const target = resolved.entry;
        const asParent = role === "parent" || (role === "either" && target.symbol.kind === "Class");
        if (unproven) {
          if (asParent) unknownParent = true;
          else if (role === "trait") unknownTrait = true;
          else unknownInterface = true;
        }
        if (target === entry) continue;
        const list = asParent ? undefined : role === "trait" ? traits : interfaces;
        if (list === undefined) parent ??= target;
        else if (!list.includes(target)) list.push(target);
      } else {
        external.push({ name: resolved.name, established: resolved.established });
        if (role === "parent") unknownParent = true;
        else if (role === "trait") unknownTrait = true;
        else if (role === "interface") unknownInterface = true;
        else {
          unknownParent = true;
          unknownInterface = true;
        }
      }
    }
    const result: Supertypes = { inset, external, wildcard, parent, interfaces, traits, unknownParent, unknownInterface, unknownTrait };
    this.direct.set(key, result);
    return result;
  }

  /**
   * The types reachable from `start`, grouped by distance (at most `MAX_HERITAGE_HOPS` hops, each type
   * once, so cycles end). Level 0 is `start` itself when `includeSelf` is true.
   */
  levels(start: SymbolEntry, includeSelf: boolean): SymbolEntry[][] {
    const memo = `${entryKey(start)}\u0000${includeSelf ? 1 : 0}`;
    const known = this.reachable.get(memo);
    if (known !== undefined) return known;
    const levels = this.computeLevels(start, includeSelf, memo);
    this.reachable.set(memo, levels);
    return levels;
  }

  private computeLevels(start: SymbolEntry, includeSelf: boolean, memo: string): SymbolEntry[][] {
    const levels: SymbolEntry[][] = [];
    const seen = new Set<string>([entryKey(start)]);
    let current: SymbolEntry[] = [start];
    if (includeSelf) levels.push(current);
    for (let hop = 0; ; hop += 1) {
      const next: SymbolEntry[] = [];
      for (const entry of current) {
        for (const supertype of this.supertypesOf(entry).inset) {
          const key = entryKey(supertype);
          if (seen.has(key)) continue;
          seen.add(key);
          next.push(supertype);
        }
      }
      if (next.length === 0) break;
      if (hop >= MAX_HERITAGE_HOPS) {
        this.cut.add(memo);
        break;
      }
      next.sort(compareEntries);
      levels.push(next);
      current = next;
    }
    return levels;
  }

  /** True when the hop cap cut the supertype graph of `start`: a type at the last hop still had supertypes in the request. */
  private isCut(start: SymbolEntry, includeSelf: boolean): boolean {
    this.levels(start, includeSelf);
    return this.cut.has(`${entryKey(start)}${NUL}${includeSelf ? 1 : 0}`);
  }

  /** True when `entry` has a supertype outside the request. */
  private hasExternal(entry: SymbolEntry): boolean {
    return this.supertypesOf(entry).external.length > 0;
  }

  /** True when, in an incomplete request, a supertype of `entry` was bound through a wildcard import: a file that was not analyzed may declare a nearer type of that name. */
  private unprovenBinding(entry: SymbolEntry): boolean {
    return this.index.settings.incomplete === true && this.supertypesOf(entry).wildcard;
  }

  /** True when the link from `entry` to one of its supertypes is not proven: a supertype outside the request, or an unproven binding. */
  private opensAt(entry: SymbolEntry): boolean {
    return this.hasExternal(entry) || this.unprovenBinding(entry);
  }

  /**
   * True when `start` or a supertype it reaches has a link that is not proven (see `opensAt`), so a
   * member that `start` inherits may in fact come from a nearer declaration that is not known. A graph
   * cut by the hop cap, and a scan of more than `MAX_OPEN_CHAIN_SCAN` types, answer true.
   */
  hasOpenChain(start: SymbolEntry): boolean {
    const key = entryKey(start);
    const known = this.openChains.get(key);
    if (known !== undefined) return known;
    let open = this.isCut(start, true);
    let scanned = 0;
    scan: for (const level of open ? [] : this.levels(start, true)) {
      for (const entry of level) {
        scanned += 1;
        if (scanned > MAX_OPEN_CHAIN_SCAN || this.opensAt(entry)) {
          open = true;
          break scan;
        }
      }
    }
    if (this.openChains.size >= MAX_LOOKUP_CACHE) this.openChains.clear();
    this.openChains.set(key, open);
    return open;
  }

  /**
   * True when a link that is not proven lies on the way to level `level` of `levels(start, includeSelf)`: a
   * supertype outside the request (or, in an incomplete request, a binding through a wildcard import)
   * strictly nearer than the level may declare what the types of that level declare, and so may one at
   * the same distance when `siblingsMayWin`. This is the order Kotlin uses (nearest level first; it
   * requires an explicit override where several implementations are inherited, so a type above the
   * level cannot win). A scan of more than `MAX_OPEN_CHAIN_SCAN` types answers true.
   */
  private openBefore(start: SymbolEntry, includeSelf: boolean, level: number, siblingsMayWin: boolean): boolean {
    const key = `${entryKey(start)}${NUL}${includeSelf ? 1 : 0}${NUL}${level}${NUL}${siblingsMayWin ? 1 : 0}`;
    const known = this.openBeforeLevels.get(key);
    if (known !== undefined) return known;
    const opens = (entry: SymbolEntry, sibling: boolean): boolean =>
      this.unprovenBinding(entry) || (this.hasExternal(entry) && (!sibling || siblingsMayWin));
    // The supertypes of the types before `level` lie at most as far from `start` as the level itself; those of the types at `level - 1`
    // (and of the start type when `level` is 0 and it is not in `levels`) lie exactly as far, so they are siblings of the declaring types.
    let open = !includeSelf && opens(start, level === 0);
    let scanned = 0;
    const levels = this.levels(start, includeSelf);
    for (let index = 0; !open && index < level; index += 1) {
      for (const entry of levels[index] ?? []) {
        scanned += 1;
        if (scanned > MAX_OPEN_CHAIN_SCAN || opens(entry, index === level - 1)) {
          open = true;
          break;
        }
      }
    }
    if (this.openBeforeLevels.size >= MAX_LOOKUP_CACHE) this.openBeforeLevels.clear();
    this.openBeforeLevels.set(key, open);
    return open;
  }

  /** Names of the supertypes outside the request that `start` reaches, nearest first. */
  externalAncestors(start: SymbolEntry): string[] {
    const names: string[] = [];
    for (const level of this.levels(start, true)) {
      for (const entry of level) {
        for (const external of this.supertypesOf(entry).external) {
          if (!names.includes(external.name)) names.push(external.name);
        }
      }
    }
    return names;
  }

  /** The lookup order of the language of `start`: Kotlin walks nearest level first, Java and PHP have their own (see `OrderedSearch`). */
  private orderOf(start: SymbolEntry): LookupOrder | "levels" {
    if (this.index.settings.traitsOverrideInherited === true) return "php";
    return start.file.language === "kotlin" ? "levels" : "java";
  }

  /**
   * Members named `name` that a call with `callArity` arguments can reach from `start`, in the lookup
   * order of the language (Java: the type, its superclass chain, then the interfaces; PHP: each class
   * of the parent chain with the traits it uses, then the interfaces; Kotlin: the nearest level of the
   * supertype graph, where it requires an explicit override if several implementations are inherited).
   * The first step that has any wins, and a step may hold several (an ambiguity). The answer is the
   * number of them and the canonical first few, and whether a link the request does not prove lies
   * where it could declare the name ahead of them; it is computed once per distinct question, so many
   * calls of one overloaded name cost one scan between them.
   */
  lookupMembers(start: SymbolEntry, name: string, callArity: number, includeSelf: boolean): MemberLookup {
    const key = JSON.stringify(["m", entryKey(start), name, callArity, includeSelf]);
    const known = this.lookups.get(key);
    if (known !== undefined) return known;
    const accepts = (member: SymbolEntry): boolean => member.symbol.isConstructor !== true && arityAccepts(member.symbol, callArity);
    const order = this.orderOf(start);
    const result =
      order === "levels"
        ? this.lookupByLevels(start, name, accepts, includeSelf)
        : this.lookupInOrder(order, start, includeSelf, (type) => this.index.membersOf(type.symbol.qualifiedName, name).filter(accepts));
    if (this.lookups.size >= MAX_LOOKUP_CACHE) this.lookups.clear();
    this.lookups.set(key, result);
    return result;
  }

  private lookupInOrder(order: LookupOrder, start: SymbolEntry, includeSelf: boolean, collect: (type: SymbolEntry) => readonly SymbolEntry[]): MemberLookup {
    const hit = this.ordered.find(order, start, includeSelf, collect);
    return hit === undefined ? NO_MEMBERS : { found: selectFirst(hit.entries), open: hit.open };
  }

  private lookupByLevels(start: SymbolEntry, name: string, accepts: (member: SymbolEntry) => boolean, includeSelf: boolean): MemberLookup {
    for (const [index, level] of this.levels(start, includeSelf).entries()) {
      const found = new Map<string, SymbolEntry>();
      // A supertype outside the request at the same distance may win against a member of an interface.
      let siblingsMayWin = false;
      for (const type of level) {
        for (const member of this.index.membersOf(type.symbol.qualifiedName, name)) {
          if (!accepts(member)) continue;
          found.set(entryKey(member), member);
          if (type.symbol.kind === "Interface") siblingsMayWin = true;
        }
      }
      if (found.size > 0) return { found: selectFirst(found.values()), open: this.openBefore(start, includeSelf, index, siblingsMayWin) };
    }
    return NO_MEMBERS;
  }

  /** The members `lookupMembers` found, without the question whether the way to them is open. */
  findMembers(start: SymbolEntry, name: string, callArity: number, includeSelf: boolean): Selection {
    return this.lookupMembers(start, name, callArity, includeSelf).found;
  }

  /**
   * The constructors a `new T(...)` with `callArity` arguments can reach. Java and Kotlin constructors
   * are not inherited, so only the constructors of `start` itself count; where they are inherited (PHP
   * `__construct`) the nearest type of the supertype graph that declares any one wins, as in the language.
   */
  findConstructors(start: SymbolEntry, callArity: number): ConstructorLookup {
    const key = JSON.stringify(["c", entryKey(start), callArity]);
    const known = this.constructorLookups.get(key);
    if (known !== undefined) return known;
    const found = this.index.settings.inheritedConstructors === true ? this.inheritedConstructors(start, callArity) : this.ownConstructors(start, callArity);
    if (this.constructorLookups.size >= MAX_LOOKUP_CACHE) this.constructorLookups.clear();
    this.constructorLookups.set(key, found);
    return found;
  }

  private constructorsOf(types: readonly SymbolEntry[]): SymbolEntry[] {
    const all: SymbolEntry[] = [];
    for (const type of types) {
      for (const member of this.index.allMembersOf(type.symbol.qualifiedName)) {
        if (member.symbol.isConstructor === true) all.push(member);
      }
    }
    return all;
  }

  private ownConstructors(start: SymbolEntry, callArity: number): ConstructorLookup {
    const declared = this.constructorsOf([start]);
    if (declared.length === 0) return NO_CONSTRUCTORS;
    return { declared: true, matching: selectFirst(declared.filter((member) => arityAccepts(member.symbol, callArity))), open: false };
  }

  private inheritedConstructors(start: SymbolEntry, callArity: number): ConstructorLookup {
    const hit = this.ordered.find("php", start, true, (type) => this.constructorsOf([type]));
    if (hit === undefined) return NO_CONSTRUCTORS;
    return { declared: true, matching: selectFirst(hit.entries.filter((member) => arityAccepts(member.symbol, callArity))), open: hit.open };
  }
}

/** INHERITS and IMPLEMENTS edges of every class, interface and trait of the request. */
export function emitHeritageEdges(index: SymbolIndex, builder: ResponseBuilder): void {
  for (const file of index.files) {
    if (builder.isTruncated || builder.isStopped) return;
    const counts = new Map<string, number>();
    const truncated = new Set<string>();
    for (const decl of file.heritage) {
      const owner = index.entryOf(file.path, decl.owner);
      if (owner === undefined || (owner.symbol.kind !== "Class" && owner.symbol.kind !== "Interface")) continue;
      const count = (counts.get(decl.owner) ?? 0) + 1;
      counts.set(decl.owner, count);
      if (count > MAX_HERITAGE_PER_OWNER) {
        if (!truncated.has(decl.owner)) {
          truncated.add(decl.owner);
          builder.addFactWarning(
            `${file.path}: INHERITS bases truncated: only the first ${MAX_HERITAGE_PER_OWNER} supertypes of ${boundedName(decl.owner)} were analyzed`,
          );
        }
        continue;
      }
      const from = index.refOf(owner);
      const position = { file, startLine: decl.line, endLine: decl.line };
      const resolved = index.resolveTypeName(owner, decl.target);
      if (resolved.kind === "inset") {
        const target = resolved.entry;
        if (target === owner) continue;
        const isInterface = target.symbol.kind === "Interface";
        const kind = decl.edge === "AUTO" ? (isInterface ? "IMPLEMENTS" : "INHERITS") : decl.edge;
        const guessed = decl.heuristic === true || (decl.edge === "AUTO" && !isInterface);
        // A name bound through a wildcard import is the nearest only if no file that was not analyzed declares it nearer.
        const unproven = index.settings.incomplete === true && resolved.byWildcard === true;
        const to = index.refOf(target);
        builder.addEdge(
          edgeFact(kind, from, to, guessed || unproven ? "heuristic" : "verified", position, "declared supertype found in the request", {
            ...(guessed || unproven
              ? {
                  ambiguity: {
                    candidates: [target.symbol.qualifiedName],
                    reason: !guessed
                      ? INCOMPLETE_REASON
                      : decl.heuristic === true
                        ? "the clause is only a delegation, not proof of the relation"
                        : "a bare supertype is assumed to be a class because the target is not an interface",
                  },
                }
              : {}),
          }),
        );
        continue;
      }
      const kind = decl.edge === "AUTO" ? "INHERITS" : decl.edge;
      builder.addEdge(
        edgeFact(kind, from, externalRef(resolved.name), "heuristic", position, "declared supertype outside the request", {
          ambiguity: {
            candidates: [boundedName(resolved.name)],
            reason: resolved.established
              ? "the supertype is imported from outside the request"
              : "the supertype is neither declared in the request nor imported (it may come from the default imports of the language)",
          },
        }),
      );
    }
  }
}
