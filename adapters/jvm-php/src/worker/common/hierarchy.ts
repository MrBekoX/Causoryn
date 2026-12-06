/**
 * Supertypes: which types a type extends or implements (inside the request and outside it), the
 * member lookup that walks them nearest level first, and the INHERITS and IMPLEMENTS edges.
 */
import type { ResponseBuilder } from "../facts.js";
import { MAX_HERITAGE_HOPS, MAX_HERITAGE_PER_OWNER } from "../limits.js";
import { boundedName } from "../names.js";
import type { HeritageDecl, OutlineFile, SymbolDecl } from "../types.js";
import { INCOMPLETE_REASON, edgeFact, externalRef } from "./edge-fact.js";
import { entryKey, NO_SELECTION, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** The direct supertypes of a type. */
export interface Supertypes {
  readonly inset: readonly SymbolEntry[];
  readonly external: readonly { readonly name: string; readonly established: boolean }[];
  /** True when a supertype of the request was bound through a wildcard import (a declaration of the same name in a file that was not analyzed would win). */
  readonly wildcard: boolean;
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
  /** The level of the supertype graph (0: the type itself) where the constructors were found. */
  readonly level: number;
}

/** The NUL character, which separates the parts of a cache key. */
const NUL = "\u0000";

const NO_CONSTRUCTORS: ConstructorLookup = { declared: false, matching: NO_SELECTION, level: 0 };

/** The members of a name that a lookup found, and whether a link the request does not prove lies on the way to them. */
export interface MemberLookup {
  readonly found: Selection;
  /**
   * True when a supertype outside the request (in an incomplete request also one bound through a
   * wildcard import) lies nearer than the declaring type, or at its distance where that can win (see
   * `openBefore`), so it may declare the name. A member of the start type itself is never open.
   */
  readonly open: boolean;
}

const NO_MEMBERS: MemberLookup = { found: NO_SELECTION, open: false };

/** Bound of the memo of member lookups; it is cleared when it is full. */
const MAX_LOOKUP_CACHE = 100_000;

/** Most types `hasOpenChain` looks at before it answers true. */
const MAX_OPEN_CHAIN_SCAN = 512;

function compareEntries(left: SymbolEntry, right: SymbolEntry): number {
  const a = entryKey(left);
  const b = entryKey(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Supertype graph over a symbol index. */
export class Hierarchy {
  private readonly direct = new Map<string, Supertypes>();
  private readonly reachable = new Map<string, SymbolEntry[][]>();
  private readonly lookups = new Map<string, MemberLookup>();
  private readonly openChains = new Map<string, boolean>();
  private readonly openBeforeLevels = new Map<string, boolean>();
  private readonly constructorLookups = new Map<string, ConstructorLookup>();
  /** Heritage declarations of a file grouped by owner, built once per file, so a lookup does not scan the whole list. */
  private readonly heritageOfFile = new WeakMap<OutlineFile, Map<string, HeritageDecl[]>>();

  constructor(private readonly index: SymbolIndex) {}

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
    let wildcard = false;
    let counted = 0;
    for (const decl of this.heritageOf(entry.file, entry.symbol.qualifiedName)) {
      counted += 1;
      if (counted > MAX_HERITAGE_PER_OWNER) break;
      const resolved = this.index.resolveTypeName(entry, decl.target);
      if (resolved.kind === "inset") {
        if (resolved.entry !== entry && !inset.includes(resolved.entry)) inset.push(resolved.entry);
        if (resolved.byWildcard === true) wildcard = true;
      } else {
        external.push({ name: resolved.name, established: resolved.established });
      }
    }
    const result: Supertypes = { inset, external, wildcard };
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
    const levels = this.computeLevels(start, includeSelf);
    this.reachable.set(memo, levels);
    return levels;
  }

  private computeLevels(start: SymbolEntry, includeSelf: boolean): SymbolEntry[][] {
    const levels: SymbolEntry[][] = [];
    const seen = new Set<string>([entryKey(start)]);
    let current: SymbolEntry[] = [start];
    if (includeSelf) levels.push(current);
    for (let hop = 0; hop < MAX_HERITAGE_HOPS; hop += 1) {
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
      next.sort(compareEntries);
      levels.push(next);
      current = next;
    }
    return levels;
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
   * member that `start` inherits may in fact come from a nearer declaration that is not known. A scan
   * of more than `MAX_OPEN_CHAIN_SCAN` types answers true.
   */
  hasOpenChain(start: SymbolEntry): boolean {
    const key = entryKey(start);
    const known = this.openChains.get(key);
    if (known !== undefined) return known;
    let open = false;
    let scanned = 0;
    scan: for (const level of this.levels(start, true)) {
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
   * True when a link that is not proven lies on the way to level `level` of `levels(start, includeSelf)`:
   * a supertype outside the request (or, in an incomplete request, a binding through a wildcard import)
   * strictly nearer than the level may declare what the types of that level declare, and so may a
   * supertype outside the request at the same distance when `siblingsMayWin`. A type above the level
   * cannot. A scan of more than `MAX_OPEN_CHAIN_SCAN` types answers true.
   */
  openBefore(start: SymbolEntry, includeSelf: boolean, level: number, siblingsMayWin: boolean): boolean {
    const key = `${entryKey(start)}${NUL}${includeSelf ? 1 : 0}${NUL}${level}${NUL}${siblingsMayWin ? 1 : 0}`;
    const known = this.openBeforeLevels.get(key);
    if (known !== undefined) return known;
    // The supertypes of the types before `level` lie at most as far from `start` as the level itself; those of the types at `level - 1`
    // (and of the start type when `level` is 0 and it is not in `levels`) lie exactly as far, so they are siblings of the declaring types.
    const opens = (entry: SymbolEntry, sibling: boolean): boolean =>
      this.unprovenBinding(entry) || (this.hasExternal(entry) && (!sibling || siblingsMayWin));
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

  /**
   * Members named `name` that a call with `callArity` arguments can reach from `start`: the nearest
   * level of the supertype graph that has any wins, and a level may hold several (an ambiguity).
   * The answer is the number of them and the canonical first few, and whether a supertype outside the
   * request lies at or before their level; it is computed once per distinct question, so many calls
   * of one overloaded name cost one scan between them.
   */
  lookupMembers(start: SymbolEntry, name: string, callArity: number, includeSelf: boolean): MemberLookup {
    const key = JSON.stringify(["m", entryKey(start), name, callArity, includeSelf]);
    const known = this.lookups.get(key);
    if (known !== undefined) return known;
    let result = NO_MEMBERS;
    const levels = this.levels(start, includeSelf);
    for (const [index, level] of levels.entries()) {
      const found = new Map<string, SymbolEntry>();
      // A supertype outside the request at the same distance can win against a member of an interface or trait (a class method beats a default method), and in PHP against any inherited member.
      let siblingsMayWin = this.index.settings.traitsOverrideInherited === true;
      for (const type of level) {
        for (const member of this.index.membersOf(type.symbol.qualifiedName, name)) {
          if (member.symbol.isConstructor === true) continue;
          if (!arityAccepts(member.symbol, callArity)) continue;
          found.set(entryKey(member), member);
          if (type.symbol.kind === "Interface") siblingsMayWin = true;
        }
      }
      if (found.size > 0) {
        result = { found: selectFirst(found.values()), open: this.openBefore(start, includeSelf, index, siblingsMayWin) };
        break;
      }
    }
    if (this.lookups.size >= MAX_LOOKUP_CACHE) this.lookups.clear();
    this.lookups.set(key, result);
    return result;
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
    return { declared: true, matching: selectFirst(declared.filter((member) => arityAccepts(member.symbol, callArity))), level: 0 };
  }

  private inheritedConstructors(start: SymbolEntry, callArity: number): ConstructorLookup {
    for (const [index, level] of this.levels(start, true).entries()) {
      const declared = this.constructorsOf(level);
      if (declared.length > 0) {
        return { declared: true, matching: selectFirst(declared.filter((member) => arityAccepts(member.symbol, callArity))), level: index };
      }
    }
    return NO_CONSTRUCTORS;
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
