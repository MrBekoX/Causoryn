/**
 * Supertypes: which types a type extends or implements (inside the request and outside it), the
 * member lookup that walks them in the order of the language, and the INHERITS and IMPLEMENTS edges.
 */
import type { ResponseBuilder } from "../facts.js";
import { HERITAGE_CUT, MAX_HERITAGE_HOPS, MAX_HERITAGE_PER_OWNER } from "../limits.js";
import { boundedName } from "../names.js";
import type { HeritageDecl, OutlineFile } from "../types.js";
import { MemberAccess } from "./access.js";
import { INCOMPLETE_REASON, TYPE_NAME_REASON, edgeFact, externalRef } from "./edge-fact.js";
import { sameSignature, implicitRival } from "./overloads.js";
import { JAVA_LANG_ENUM_MEMBER_TYPES } from "./platform-types.js";
import { OrderedSearch, compareEntries, type Collect, type LookupOrder } from "./lookup-order.js";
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
  /** True when a trait `use` of the type has an adaptation block (PHP `insteadof`, `as`), whose rules are not read. */
  readonly adapted: boolean;
  /** True when the clauses of the type were not all read (more than `MAX_HERITAGE_PER_OWNER`): the dropped ones may name any supertype, so the graph is open at this type. */
  readonly cut: boolean;
}

/**
 * What decides whether the declarations a lookup found are proven. Access is modelled (`MemberAccess`:
 * only a declaration that is a member of the receiver type and that the caller may reach is a
 * candidate), but overriding, sub-interface defaults, abstract against concrete and trait conflict
 * resolution are not, so the worker proves a declaration only by uniqueness: a declaration of the
 * receiver type itself keeps its level (`own`); any other one (an inherited member, a member of a
 * trait) is proven only when it is the single candidate of its name in the whole supertype graph
 * (`visible`), that graph is closed (`open` is false: no supertype outside the request, no cut, no
 * binding that an incomplete request leaves unproven) and no trait adaptation applies (`adapted`).
 */
export interface Reach {
  /** True when the declarations found belong to the start type itself (it is included in the lookup). */
  readonly own: boolean;
  /** Every declaration of the name that the supertype graph of the start type holds, the found ones included. */
  readonly visible: Selection;
  /** True when the supertype graph of the start type is not closed (see `Hierarchy.hasOpenChain`). */
  readonly open: boolean;
  /** True when a trait `use` with an adaptation block lies in the supertype graph of the start type (PHP). */
  readonly adapted: boolean;
}

/** Why a declaration that is not the receiver's own is not proven; checked in this order. */
export type Doubt = "implicitDeclaration" | "several" | "open" | "adapted";

/** The first reason (if any) that keeps the declarations of `reach` from being proven. */
export function doubtOf(reach: Reach & { readonly implicit?: true }): Doubt | undefined {
  if (reach.implicit === true) return "implicitDeclaration";
  if (reach.own) return undefined;
  if (reach.visible.count > 1) return "several";
  if (reach.open) return "open";
  return reach.adapted ? "adapted" : undefined;
}

/** The reach of a declaration of the receiver type itself: nothing else decides. */
const OWN_REACH = (found: Selection): Reach => ({ own: true, visible: found, open: false, adapted: false });

/** The constructors a call can reach. */
export interface ConstructorLookup {
  /** True when the type (or, where constructors are inherited, the nearest supertype that has any) declares a constructor. */
  readonly declared: boolean;
  /** The declared constructors that accept the argument count. */
  readonly matching: Selection;
  /** What decides whether the constructors that were found are proven (see `Reach`; the visible declarations are the constructors of the supertype graph). */
  readonly reach: Reach;
  /** PHP: constructors that accept the argument count exist, and the code that makes the call may reach none of them (private or protected). */
  readonly unreachable?: true;
}

/** The NUL character, which separates the parts of a cache key. */
const NUL = "\u0000";

const NO_CONSTRUCTORS: ConstructorLookup = { declared: false, matching: NO_SELECTION, reach: OWN_REACH(NO_SELECTION) };

/** The members of a name that a lookup found, and what decides whether they are proven. */
export interface MemberLookup extends Reach {
  /** The declarations of the first step of the lookup order of the language that has any: the target a call is given. */
  readonly found: Selection;
  /**
   * True when the start type has a member of the name that it does not declare (an enum's `values`, a record's
   * accessor, see `SymbolDecl.implicitMembers`) and declares none of that name itself: the call binds that member,
   * which is not a graph node, and nothing in another receiver is a candidate (JLS 15.12.1, 8.9.3, 8.10.3). `found`
   * then holds only what a supertype declares under the name (the declaration the implicit member implements or
   * overrides), which is a candidate that is never proven.
   */
  readonly implicit?: true;
}

export const NO_MEMBERS: MemberLookup = { found: NO_SELECTION, ...OWN_REACH(NO_SELECTION), own: false };
export const IMPLICIT_MEMBERS: MemberLookup = { ...NO_MEMBERS, implicit: true };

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
  /** Which declarations are members of a type and may be called from a given place (see `MemberAccess`). */
  readonly access: MemberAccess;
  private readonly lookups = new Map<string, MemberLookup>();
  private readonly openChains = new Map<string, boolean>();
  private readonly adaptedChains = new Map<string, boolean>();
  private readonly constructorLookups = new Map<string, ConstructorLookup>();
  /** Heritage declarations of a file grouped by owner, built once per file, so a lookup does not scan the whole list. */
  private readonly heritageOfFile = new WeakMap<OutlineFile, Map<string, HeritageDecl[]>>();

  constructor(private readonly index: SymbolIndex) {
    this.ordered = new OrderedSearch((entry) => this.supertypesOf(entry));
    this.access = new MemberAccess(index, (entry) => this.supertypesOf(entry).traits);
    index.useInheritedTypes((outer, name) => this.memberTypes(outer, name));
  }

  /** The classes whose inherited member types are being collected: the heritage of one of them is not in the scope of its own members (JLS 6.3), so a name read there skips them. */
  private readonly collecting = new Set<string>();

  /**
   * Java: the member types named `name` that the class or interface `outer` inherits (JLS 8.5), by membership along each path to a direct
   * supertype: a supertype that declares a member type of the name has it as a member and the path ends there, whatever its access (a
   * declaration hides every member type of the name the supertype would inherit); the type is inherited only when it is not private and, for
   * package access, is in the package of `outer`. A supertype that declares none passes on the member types it inherits itself. `open` is
   * true when a path reaches a supertype outside the request, which may declare one as well and so hide or clash with these. The search never
   * meets a member type that `outer` declares itself, which hides every inherited one (JLS 8.5).
   */
  memberTypes(outer: SymbolEntry, name: string): { readonly found: readonly SymbolEntry[]; readonly open: boolean } {
    const key = entryKey(outer);
    if (this.collecting.has(key)) return { found: [], open: false };
    this.collecting.add(key);
    try {
      const found = new Map<string, SymbolEntry>();
      const namespace = this.index.namespaceOf(outer);
      let open = false;
      const seen = new Set<string>([key]);
      const visit = (type: SymbolEntry, depth: number): void => {
        // A chain longer than the heritage cap is not followed; what lies beyond it may declare the name, so the answer is open.
        if (depth >= MAX_HERITAGE_HOPS) {
          open = true;
          return;
        }
        const supertypes = this.supertypesOf(type);
        if (supertypes.unknownParent || supertypes.unknownInterface) open = true;
        // Every enum has `java.lang.Enum` as its superclass (JLS 8.9), which is outside the request and declares the member class `EnumDesc` (Java 12 and later).
        if (type.symbol.isEnum === true && this.index.settings.language === "java" && JAVA_LANG_ENUM_MEMBER_TYPES.has(name)) open = true;
        const direct = supertypes.parent === undefined ? supertypes.interfaces : [supertypes.parent, ...supertypes.interfaces];
        for (const supertype of direct) {
          if (seen.has(entryKey(supertype))) continue;
          seen.add(entryKey(supertype));
          const declared = this.index.lookupTypes(`${supertype.symbol.qualifiedName}.${name}`);
          if (declared.length === 0) {
            visit(supertype, depth + 1);
            continue;
          }
          for (const member of declared) {
            const access = member.symbol.access;
            if (access === "private" || (access === "package" && this.index.namespaceOf(member) !== namespace)) continue;
            found.set(entryKey(member), member);
          }
        }
      };
      visit(outer, 0);
      return { found: [...found.values()], open };
    } finally {
      this.collecting.delete(key);
    }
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
    let adapted = false;
    let counted = 0;
    let cut = false;
    const incomplete = this.index.settings.incomplete === true;
    for (const decl of this.heritageOf(entry.file, entry.symbol.qualifiedName)) {
      counted += 1;
      if (counted > MAX_HERITAGE_PER_OWNER || decl.target === HERITAGE_CUT) {
        // The clauses past the cap were dropped by the reader or here: they may name a parent, an interface or a trait.
        cut = adapted = unknownParent = unknownInterface = unknownTrait = true;
        break;
      }
      if (decl.adapted === true) adapted = true;
      const resolved = this.index.resolveTypeName(entry, decl.target, decl.at);
      // What the clause makes of the target: the superclass (the `extends` of a class), a trait (`use`), or an interface. Where the syntax does not say (a bare Kotlin supertype) the target decides.
      const role = decl.trait === true ? "trait" : decl.edge === "INHERITS" && entry.symbol.kind === "Class" ? "parent" : decl.edge === "AUTO" ? "either" : "interface";
      if (resolved.kind === "inset") {
        if (resolved.entry !== entry && !inset.includes(resolved.entry)) inset.push(resolved.entry);
        const unproven = (incomplete && resolved.byWildcard === true) || resolved.open === true;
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
    const result: Supertypes = { inset, external, wildcard, parent, interfaces, traits, unknownParent, unknownInterface, unknownTrait, adapted, cut };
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
    return this.hasExternal(entry) || this.supertypesOf(entry).cut || entry.symbol.membersCut === true || this.unprovenBinding(entry);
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
   * The superclasses of `start` that the request declares, nearest first (inheritance order). The chain
   * ends at a superclass outside the request and after `MAX_HERITAGE_HOPS` classes; both leave the
   * graph of `start` open (see `hasOpenChain`).
   */
  superclassesOf(start: SymbolEntry): SymbolEntry[] {
    const chain: SymbolEntry[] = [];
    const seen = new Set<string>([entryKey(start)]);
    for (let next = this.supertypesOf(start).parent; next !== undefined && !seen.has(entryKey(next)) && chain.length < MAX_HERITAGE_HOPS; next = this.supertypesOf(next).parent) {
      seen.add(entryKey(next));
      chain.push(next);
    }
    return chain;
  }

  /** True when a trait `use` with an adaptation block lies in the supertype graph of `start` (PHP); a scan of more than `MAX_OPEN_CHAIN_SCAN` types answers true. */
  private hasAdaptation(start: SymbolEntry): boolean {
    const key = entryKey(start);
    const known = this.adaptedChains.get(key);
    if (known !== undefined) return known;
    let adapted = false;
    let scanned = 0;
    scan: for (const level of this.levels(start, true)) {
      for (const entry of level) {
        scanned += 1;
        if (scanned > MAX_OPEN_CHAIN_SCAN || this.supertypesOf(entry).adapted) {
          adapted = true;
          break scan;
        }
      }
    }
    if (this.adaptedChains.size >= MAX_LOOKUP_CACHE) this.adaptedChains.clear();
    this.adaptedChains.set(key, adapted);
    return adapted;
  }

  /** The lookup order of the language of `start`: PHP and Java have their own (see `OrderedSearch`), and Kotlin follows the Java one. */
  private orderOf(): LookupOrder {
    return this.index.settings.traitsOverrideInherited === true ? "php" : "java";
  }

  /**
   * Members named `name` that a call with `callArity` arguments can reach from `start`, for code in
   * `from` (the declaration that holds the call; `undefined` asks for membership only). Only a declaration
   * that is a member of `start` and that `from` may call is a candidate (see `MemberAccess`); one that is
   * not does not stop the search. The target is chosen in the lookup order of the language (Java and
   * Kotlin: the type, its superclass chain, then the interfaces; PHP: each class of the parent chain with
   * the traits it uses, then the interfaces): the first step that has any wins, and a step may hold
   * several. Whether it is proven is a matter of uniqueness, not of the language rules that are not
   * modelled (overriding, sub-interface defaults, abstract against concrete, trait conflicts; see
   * `Reach`): the answer carries every candidate of the name that the supertype graph holds, whether that
   * graph is closed and whether a trait adaptation applies. PHP matches by name whatever the argument
   * count. It is computed once per distinct question, so many calls of one overloaded name cost one scan
   * between them.
   */
  lookupMembers(start: SymbolEntry, name: string, callArity: number, includeSelf: boolean, from?: SymbolEntry, staticOnly = false): MemberLookup {
    const key = JSON.stringify(["m", entryKey(start), name, callArity, includeSelf, staticOnly, this.access.contextKey(from)]);
    const known = this.lookups.get(key);
    if (known !== undefined) return known;
    const collect = this.memberCollector(start, name, callArity, from, staticOnly);
    const hit = this.ordered.find(this.orderOf(), start, includeSelf, collect);
    const declaredHere = includeSelf && hit !== undefined && hit.every((entry) => entry.symbol.parent === start.symbol.qualifiedName);
    // A member found at any level of the supertype graph can still be an overload of one the type has without declaring it
    // (an `Enum`, `Object` or `Any` method): the call picks one by its argument types (JLS 15.12.2).
    const language = this.index.settings.language;
    const overloadsImplicit =
      hit !== undefined && (language === "java" || language === "kotlin") && implicitRival(language, this.index.implicitMembersOf(start, name, callArity, staticOnly), hit.map((entry) => entry.symbol), name, callArity);
    const result: MemberLookup =
      overloadsImplicit && hit !== undefined
        ? { found: selectFirst(hit), ...this.reachOf(start, includeSelf, hit, collect, callArity), implicit: true as const }
        : includeSelf && !declaredHere && this.index.hasImplicitMember(start, name, callArity, staticOnly)
        ? // A Java accessor or enum method implements or overrides what a supertype declares (JLS 8.10.3, 8.4.8); in PHP a
          // trait or parent method of an enum's implicit method name would be a fatal conflict, so it never is the target.
          hit === undefined || this.index.settings.language !== "java"
          ? IMPLICIT_MEMBERS
          : { found: selectFirst(hit), ...this.reachOf(start, includeSelf, hit, collect, callArity), implicit: true as const }
        : hit === undefined
          ? NO_MEMBERS
          : { found: selectFirst(hit), ...this.reachOf(start, includeSelf, hit, collect, callArity) };
    if (this.lookups.size >= MAX_LOOKUP_CACHE) this.lookups.clear();
    this.lookups.set(key, result);
    return result;
  }

  /** What each type of the graph of `start` contributes to a lookup: its callable members of the name that take the argument count and that `from` may reach. */
  private memberCollector(start: SymbolEntry, name: string, callArity: number, from: SymbolEntry | undefined, staticOnly: boolean, keep?: (member: SymbolEntry) => boolean): Collect {
    // A Kotlin extension declared in a class is not a member the class can be called on: it needs its receiver.
    return (type) =>
      this.index
        .membersOf(type.symbol.qualifiedName, name)
        .filter(
          (member) =>
            member.symbol.isConstructor !== true &&
            // A member type is not a callable: a call by its name reaches no declaration of it (a Kotlin constructor call is resolved as a construct).
            (member.symbol.kind === "Method" || member.symbol.kind === "Function") &&
            member.symbol.receiver === undefined &&
            (!staticOnly || member.symbol.isStatic === true) &&
            this.index.accepts(member.symbol, callArity) &&
            this.access.reaches(member.symbol, type, start, from) &&
            (keep === undefined || keep(member)),
        );
  }

  /** PHP: the members of the first level of the supertypes of `start` (itself left out) that has one `keep` accepts, past the levels that hold only others. */
  firstConcrete(start: SymbolEntry, name: string, callArity: number, from: SymbolEntry | undefined, keep: (member: SymbolEntry) => boolean): readonly SymbolEntry[] {
    return this.ordered.find(this.orderOf(), start, false, this.memberCollector(start, name, callArity, from, false, keep)) ?? [];
  }

  /**
   * The types whose bodies a PHP `parent::` call can reach: the parent chain of `start`, with the traits
   * each class uses (and the traits those use, at most `MAX_HERITAGE_HOPS` trait hops from the class; `cut`
   * is true when a trait beyond that was left out, which leaves the graph open). Interfaces carry no
   * method bodies, so they are not part of it (PHP manual, Classes and Objects, Static Keyword and Scope
   * Resolution Operator). The walk is a queue, so the depth of a trait chain never grows the stack.
   */
  private parentBodies(start: SymbolEntry): { readonly types: SymbolEntry[]; readonly cut: boolean } {
    const types: SymbolEntry[] = [];
    const seen = new Set<string>();
    const queue: { readonly entry: SymbolEntry; readonly hop: number }[] = [];
    const enqueue = (entry: SymbolEntry, hop: number): void => {
      if (seen.has(entryKey(entry))) return;
      seen.add(entryKey(entry));
      types.push(entry);
      queue.push({ entry, hop });
    };
    for (const parent of this.superclassesOf(start)) enqueue(parent, 0);
    let cut = false;
    for (let at = 0; at < queue.length; at += 1) {
      const { entry, hop } = queue[at] as { entry: SymbolEntry; hop: number };
      const traits = this.supertypesOf(entry).traits;
      if (traits.length > 0 && hop >= MAX_HERITAGE_HOPS) cut = true;
      else for (const trait of traits) enqueue(trait, hop + 1);
    }
    return { types, cut };
  }

  /** What decides whether `hit`, the declarations the lookup order found from `start`, is proven; `collect` finds the declarations of the supertype graph. */
  private reachOf(start: SymbolEntry, includeSelf: boolean, hit: readonly SymbolEntry[], collect: Collect, callArity: number): Reach {
    if (includeSelf && hit.every((entry) => entry.symbol.parent === start.symbol.qualifiedName)) return this.ownReach(start, hit, collect, callArity);
    // A PHP `parent::` call searches the parent chain and its traits, and the uniqueness set is the same set.
    const fromParent = !includeSelf && this.index.settings.traitsOverrideInherited === true;
    const parent = this.supertypesOf(start).parent;
    const root = fromParent ? parent : start;
    const bodies = fromParent ? this.parentBodies(start) : undefined;
    const types = bodies !== undefined ? bodies.types : root === undefined ? [] : this.levels(root, includeSelf).flat();
    // The hit lies in the graph unless a hop cut hid it; counting it keeps `visible` a superset of the found declarations.
    const visible = selectFirst([...hit, ...types.flatMap((type) => collect(type))]);
    const open = fromParent ? bodies?.cut === true || this.supertypesOf(start).unknownParent || (root !== undefined && this.hasOpenChain(root)) : this.hasOpenChain(start);
    return { own: false, visible, open, adapted: root !== undefined && this.hasAdaptation(root) };
  }

  /**
   * The reach of declarations of the start type itself. They bind first, but only when no member of the same name and argument count
   * is an overload of them: then the call picks among several by argument types, which is not modelled (JLS 15.12.2). Only Java and
   * Kotlin overload by type. A rival is a member the type inherits within the request that is not an override (same signature, see
   * `sameSignature`), or any member of a supertype outside the request, which the worker cannot see: the call is then not proven
   * (`open`), unless it has no argument and the declaration has no parameter, because a method of the same signature in the supertype
   * is overridden by it (JLS 8.4.2, 8.4.8.1; Kotlin requires `override`) and the call binds the declaration found. A declaration with
   * a vararg or a default value does not qualify: a supertype method of no parameter is more specific for a call of no argument. The
   * library supertypes an enum, a record or an annotation class has implicitly are not outside: their members are modelled one by
   * one (`ImplicitMember`, JLS 8.9.3, 8.10.3; `java.lang.Record` declares only members of `Object`).
   */
  private ownReach(start: SymbolEntry, hit: readonly SymbolEntry[], collect: Collect, callArity: number): Reach {
    const own = OWN_REACH(selectFirst(hit));
    const language = this.index.settings.language;
    if (language !== "java" && language !== "kotlin") return own;
    const rivals: SymbolEntry[] = [];
    for (const level of this.levels(start, false)) {
      for (const type of level) {
        for (const member of collect(type)) if (!hit.some((entry) => sameSignature(this.index, entry, member))) rivals.push(member);
      }
    }
    if (rivals.length > 0) return { ...own, own: false, visible: selectFirst([...hit, ...rivals]) };
    const overridesOnly = callArity === 0 && hit.every((entry) => entry.symbol.arity === 0);
    return !overridesOnly && this.hasOpenChain(start) ? { ...own, own: false, open: true } : own;
  }

  /** The members `lookupMembers` found, without the question whether they are proven. */
  findMembers(start: SymbolEntry, name: string, callArity: number, includeSelf: boolean): Selection {
    return this.lookupMembers(start, name, callArity, includeSelf).found;
  }

  /**
   * The constructors a `new T(...)` with `callArity` arguments can reach. Java and Kotlin constructors
   * are not inherited, so only the constructors of `start` itself count; where they are inherited (PHP
   * `__construct`) the nearest type of the supertype graph that declares any one wins, as in the language, and the
   * constructor must be visible from the class scope of the code that makes the call `from` (see `constructorReaches`).
   */
  findConstructors(start: SymbolEntry, callArity: number, from?: SymbolEntry): ConstructorLookup {
    const inherited = this.index.settings.inheritedConstructors === true;
    const key = JSON.stringify(["c", entryKey(start), callArity, inherited ? this.access.contextKey(from) : ""]);
    const known = this.constructorLookups.get(key);
    if (known !== undefined) return known;
    const found = inherited ? this.inheritedConstructors(start, callArity, from) : this.ownConstructors(start, callArity);
    if (this.constructorLookups.size >= MAX_LOOKUP_CACHE) this.constructorLookups.clear();
    this.constructorLookups.set(key, found);
    return found;
  }

  /**
   * PHP: whether code in `from` may run the constructor `member` of the type `start` (the class that is created, or the parent that
   * `parent::__construct()` names). A private constructor is reached from code whose class scope is the class that owns it, and never
   * from the global scope or from another class, a subclass included; a protected one from code whose class scope is in the same
   * hierarchy as that class (manual, Classes and Objects, Visibility; Constructors; `zend_std_get_constructor`). A constructor that a
   * trait declares is copied into each class that uses the trait and the copy belongs to that class (Zend `zend_fixup_trait_method`:
   * the method is cloned with the using class as its scope), so the owner is the nearest class of the chain of `start` that uses the
   * trait, not the trait and not another class that uses the same trait. `from` undefined asks for membership only.
   */
  private constructorReaches(member: SymbolEntry, from: SymbolEntry | undefined, start: SymbolEntry): boolean {
    const access = member.symbol.access;
    if (from === undefined || (access !== "private" && access !== "protected")) return true;
    const scope = this.index.enclosingTypes(from)[0];
    const declaring = member.symbol.parent === undefined ? undefined : this.index.entryOf(member.file.path, member.symbol.parent);
    if (declaring === undefined) return false;
    const owner = declaring.symbol.trait === true ? (this.copyHolder(declaring, start) ?? declaring) : declaring;
    // `use T { __construct as public; }` changes the visibility of the copy (manual, Traits, Changing Method Visibility): the adaptation is not read, so the access is not told.
    if (declaring.symbol.trait === true && this.supertypesOf(owner).adapted) return true;
    if (scope === undefined) return false;
    // Code in a trait runs in the class scope of the class that uses it, which the trait does not tell: the call site caps what depends on it.
    if (scope.symbol.trait === true) return true;
    if (access === "private") return entryKey(scope) === entryKey(owner);
    const related = (low: SymbolEntry, high: SymbolEntry): boolean => this.levels(low, true).some((level) => level.some((entry) => entryKey(entry) === entryKey(high)));
    return related(scope, owner) || related(owner, scope);
  }

  /** The nearest class of the chain of `start` (itself first) that uses the trait `trait`, directly or through other traits: the class that holds the copy of the trait's methods. */
  private copyHolder(trait: SymbolEntry, start: SymbolEntry): SymbolEntry | undefined {
    return [start, ...this.superclassesOf(start)].find((type) => this.access.phpOwn(trait, type));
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
    // The constructors past the cap of a class were not read: one of them may be the one that the call picks.
    const reach = start.symbol.membersCut === true ? { ...OWN_REACH(selectFirst(declared)), own: false, open: true } : OWN_REACH(selectFirst(declared));
    return { declared: true, matching: selectFirst(declared.filter((member) => this.index.acceptsConstructor(member.symbol, callArity))), reach };
  }

  private inheritedConstructors(start: SymbolEntry, callArity: number, from: SymbolEntry | undefined): ConstructorLookup {
    const collect: Collect = (type) => this.constructorsOf([type]);
    const hit = this.ordered.find("php", start, true, collect);
    if (hit === undefined) return NO_CONSTRUCTORS;
    const accepted = hit.filter((member) => this.index.acceptsConstructor(member.symbol, callArity));
    const reached = accepted.filter((member) => this.constructorReaches(member, from, start));
    const reach = this.reachOf(start, true, hit, collect, callArity);
    return { declared: true, matching: selectFirst(reached), reach, ...(accepted.length > 0 && reached.length === 0 ? { unreachable: true as const } : {}) };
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
      const resolved = index.resolveTypeName(owner, decl.target, decl.at);
      if (resolved.kind === "inset") {
        const target = resolved.entry;
        if (target === owner) continue;
        const isInterface = target.symbol.kind === "Interface";
        const kind = decl.edge === "AUTO" ? (isInterface ? "IMPLEMENTS" : "INHERITS") : decl.edge;
        const guessed = decl.heuristic === true || (decl.edge === "AUTO" && !isInterface);
        // A name bound through a wildcard import is the nearest only if no file that was not analyzed declares it nearer.
        const unproven = (index.settings.incomplete === true && resolved.byWildcard === true) || resolved.open === true;
        const to = index.refOf(target);
        builder.addEdge(
          edgeFact(kind, from, to, guessed || unproven ? "heuristic" : "verified", position, "declared supertype found in the request", {
            ...(guessed || unproven
              ? {
                  ambiguity: {
                    candidates: [target.symbol.qualifiedName],
                    reason: !guessed
                      ? resolved.open === true
                        ? TYPE_NAME_REASON
                        : INCOMPLETE_REASON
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
