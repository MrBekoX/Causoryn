/**
 * Supertypes: which types a type extends or implements (inside the request and outside it), the
 * member lookup that walks them in the order of the language, and the INHERITS and IMPLEMENTS edges.
 */
import { HERITAGE_CUT, MAX_HERITAGE_HOPS, MAX_HERITAGE_PER_OWNER } from "../limits.js";
import type { HeritageDecl, OutlineFile } from "../types.js";
import { MemberAccess } from "./access.js";
import { sameSignature, implicitRival } from "./overloads.js";
import { JAVA_LANG_ENUM_MEMBER_TYPES } from "./platform-types.js";
import { OrderedSearch, type Collect, type LookupOrder } from "./lookup-order.js";
import { SupertypeLevels } from "./graph-levels.js";
import { ParentGraphs, bodiesTypes, type ParentBodies } from "./parent-bodies.js";
import { SharedVisible, withExtras, type SharedSet } from "./shared-visible.js";
import { entryKey, selectFirst, type DeclaringTypes, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";
import { IMPLICIT_MEMBERS, NO_CONSTRUCTORS, NO_MEMBERS, OWN_REACH, doubtOf, type ConstructorLookup, type Doubt, type MemberLookup, type Reach } from "./reach.js";

export { IMPLICIT_MEMBERS, NO_MEMBERS, doubtOf };
export type { ConstructorLookup, Doubt, MemberLookup, Reach };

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
  /** True when a name of a clause stands for more than one declaration of the request (two files declare the type of that name): the link to the supertype is not one type. */
  readonly ambiguous: boolean;
}

/** Bound of the memo of member lookups; it is cleared when it is full. */
const MAX_LOOKUP_CACHE = 100_000;

/** Most types `hasOpenChain` looks at before it answers true. */
const MAX_OPEN_CHAIN_SCAN = 512;

/** The types that a walk of a graph found, and whether the work budget could not pay for all of it. */
interface Walk {
  readonly types: readonly SymbolEntry[];
  readonly spent: boolean;
}

/** The answer of a walk that visited no type. */
const NO_WALK: Walk = { types: [], spent: false };

/** What a lookup depends on besides the start type, the name and the argument count: the calling place and whether only static members count. */
interface Ask {
  readonly from: SymbolEntry | undefined;
  readonly staticOnly: boolean;
}

/** What `Hierarchy.memberTypes` answers. */
type MemberTypes = { readonly found: readonly SymbolEntry[]; readonly open: boolean };

/** Most answers of `memberTypes` that are kept; the memo is dropped when it is full. */
const MAX_MEMBER_TYPE_ANSWERS = 200_000;

/** Supertype graph over a symbol index. */
export class Hierarchy {
  private readonly direct = new Map<string, Supertypes>();
  private readonly graphs: SupertypeLevels;
  private readonly ordered: OrderedSearch;
  /** Which declarations are members of a type and may be called from a given place (see `MemberAccess`). */
  readonly access: MemberAccess;
  private readonly lookups = new Map<string, MemberLookup>();
  /** The `parent::` graph of a class, memoized per superclass chain. */
  private readonly parents: ParentGraphs;
  /** The declarations of a name that the graph of a supertype holds, shared by the types that extend it. */
  private readonly sharedVisible = new SharedVisible();
  private readonly openChains = new Map<string, boolean>();
  private readonly adaptedChains = new Map<string, boolean>();
  private readonly constructorLookups = new Map<string, ConstructorLookup>();
  /** The names of the supertypes outside the request, by type (see `externalAncestors`). */
  private readonly externals = new Map<string, readonly string[]>();
  /** The answers of `isInGraph`, by the pair of types. */
  private readonly memberships = new Map<string, boolean>();
  /** Heritage declarations of a file grouped by owner, built once per file, so a lookup does not scan the whole list. */
  private readonly heritageOfFile = new WeakMap<OutlineFile, Map<string, HeritageDecl[]>>();

  constructor(private readonly index: SymbolIndex) {
    this.graphs = new SupertypeLevels((entry) => this.supertypesOf(entry).inset, index.budget);
    this.ordered = new OrderedSearch((entry) => this.supertypesOf(entry), index.budget);
    this.access = new MemberAccess(index, (entry) => this.supertypesOf(entry).traits);
    this.parents = new ParentGraphs(index, (entry) => this.supertypesOf(entry).traits);
    index.useInheritedTypes(
      (outer, name) => this.memberTypes(outer, name),
      (outer) => (outer.symbol.isEnum === true && this.index.settings.language === "java") || this.heritageOf(outer.file, outer.symbol.qualifiedName).length > 0,
    );
    index.useClosedGraph((entry) => !this.hasOpenChain(entry));
  }

  /** The answers of `memberTypes` by type and name: at most one per (type, name) asked, cleared when `MAX_MEMBER_TYPE_ANSWERS` are held. */
  private memberTypeAnswers = new WeakMap<SymbolEntry, Map<string, MemberTypes>>();
  private memberTypeCount = 0;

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
  memberTypes(outer: SymbolEntry, name: string): MemberTypes {
    // A question asked while another is being answered is cut by `collecting` and depends on it; only an answer to a question asked on its own is kept.
    const alone = this.collecting.size === 0;
    const known = alone ? this.memberTypeAnswers.get(outer)?.get(name) : undefined;
    if (known !== undefined) return known;
    const key = entryKey(outer);
    if (this.collecting.has(key)) return { found: [], open: false };
    this.collecting.add(key);
    try {
      const found = new Map<string, SymbolEntry>();
      const namespace = this.index.namespaceOf(outer);
      let open = false;
      const seen = new Set<string>([key]);
      const visit = (type: SymbolEntry, depth: number): void => {
        // A chain longer than the heritage cap is not followed, and neither is one that the work budget cannot pay for; what lies beyond may declare the name, so the answer is open.
        if (depth >= MAX_HERITAGE_HOPS || !this.index.budget.charge()) {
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
          const declared = this.index.memberTypesNamed(supertype, name);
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
      const answer = { found: [...found.values()], open };
      if (alone) {
        if (this.memberTypeCount >= MAX_MEMBER_TYPE_ANSWERS) {
          this.memberTypeAnswers = new WeakMap();
          this.memberTypeCount = 0;
        }
        const byName = this.memberTypeAnswers.get(outer) ?? new Map<string, MemberTypes>();
        byName.set(name, answer);
        this.memberTypeAnswers.set(outer, byName);
        this.memberTypeCount += 1;
      }
      return answer;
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

  /**
   * The direct supertypes of `entry`, resolved in the scope of its file. The classes that enclose `entry` are resolved first, from the outermost one in: the name of a supertype
   * is bound in their scope and asks what they inherit, which asks their supertypes, so resolving the innermost class first would follow the whole nesting chain on the stack,
   * one level for each enclosing class (a request of a few hundred nested classes that each extend one would overflow it).
   */
  supertypesOf(entry: SymbolEntry): Supertypes {
    const cached = this.direct.get(entryKey(entry));
    if (cached !== undefined) return cached;
    const outer: SymbolEntry[] = [];
    const seen = new Set<SymbolEntry>();
    for (let holder = this.index.holderOf(entry); holder !== undefined && !this.direct.has(entryKey(holder)) && !seen.has(holder); holder = this.index.holderOf(holder)) {
      this.index.budget.charge();
      seen.add(holder);
      outer.push(holder);
    }
    for (let at = outer.length - 1; at >= 0; at -= 1) this.resolveSupertypes(outer[at] as SymbolEntry);
    return this.resolveSupertypes(entry);
  }

  private resolveSupertypes(entry: SymbolEntry): Supertypes {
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
    let ambiguous = false;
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
        if (resolved.others.length > 0) ambiguous = true;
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
    const result: Supertypes = { inset, external, wildcard, parent, interfaces, traits, unknownParent, unknownInterface, unknownTrait, adapted, cut, ambiguous };
    this.direct.set(key, result);
    return result;
  }

  /**
   * The types reachable from `start`, grouped by distance (at most `MAX_HERITAGE_HOPS` hops, each type once, so cycles end). Level 0 is `start` itself when `includeSelf`
   * is true. A type that extends exactly one type of the request shares the levels of that type (see `SupertypeLevels`). With `inOrder` false the levels are not sorted: the caller
   * asks which types are in the graph (or how many), not in which order.
   */
  levels(start: SymbolEntry, includeSelf: boolean, inOrder = true): SymbolEntry[][] {
    return this.graphs.levels(start, includeSelf, inOrder);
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
    const supertypes = this.supertypesOf(entry);
    // A clause whose target was bound but not proven (`TypeResolution.open`: a supertype outside the request may declare a nearer member type of that name) is a link that is not proven either.
    return this.hasExternal(entry) || supertypes.cut || supertypes.unknownParent || supertypes.unknownInterface || supertypes.unknownTrait || entry.symbol.membersCut === true || this.unprovenBinding(entry);
  }

  /**
   * The answer of a scan over the graph of `start` that is composed of the graphs of its supertypes (see `SupertypeLevels.composition`), without walking them again: the scan
   * answers true when `start` itself does (`own`), when a supertype's scan does, or when it would pass `MAX_OPEN_CHAIN_SCAN` types. The union of the graphs is at least as large as the
   * largest and at most as large as the sum of the sizes, so the cap is known to be passed or not passed from those; between the two the union is counted by the scan itself (undefined).
   */
  private composedScan(start: SymbolEntry, own: boolean, ask: (parent: SymbolEntry) => boolean): boolean | undefined {
    const composed = this.graphs.composition(start);
    if (composed === undefined) return undefined;
    if (own || composed.parents.some(ask) || composed.largest + 1 > MAX_OPEN_CHAIN_SCAN) return true;
    return composed.bound > MAX_OPEN_CHAIN_SCAN ? undefined : false;
  }

  /** The scan of `hasOpenChain`: the answers of the supertypes' graphs, shared by every type that has them, and the type itself, or the walk of the graph when it is not composed. */
  private scansOpen(start: SymbolEntry): boolean {
    const composed = this.composedScan(start, this.opensAt(start), (parent) => this.hasOpenChain(parent));
    if (composed !== undefined) return composed;
    if (this.graphs.isCut(start, true)) return true;
    let scanned = 0;
    for (const level of this.levels(start, true, false)) {
      for (const entry of level) {
        scanned += 1;
        if (scanned > MAX_OPEN_CHAIN_SCAN || this.opensAt(entry)) return true;
      }
    }
    return false;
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
    const open = this.scansOpen(start);
    if (this.openChains.size >= MAX_LOOKUP_CACHE) this.openChains.clear();
    this.openChains.set(key, open);
    return open;
  }

  /**
   * Names of the supertypes outside the request that `start` reaches, nearest first. A class with many test methods asks for it once for each, so the answer is kept for the type
   * (at most `MAX_LOOKUP_CACHE` answers) and the walk of its graph is paid from the work budget once.
   */
  externalAncestors(start: SymbolEntry): readonly string[] {
    const key = entryKey(start);
    const known = this.externals.get(key);
    if (known !== undefined) return known;
    const names: string[] = [];
    const seen = new Set<string>();
    const graph = this.levels(start, true);
    this.index.budget.charge(this.graphs.sizeOf(graph) + 1);
    for (const level of graph) {
      for (const entry of level) {
        for (const external of this.supertypesOf(entry).external) {
          if (seen.has(external.name)) continue;
          seen.add(external.name);
          names.push(external.name);
        }
      }
    }
    if (this.externals.size >= MAX_LOOKUP_CACHE) this.externals.clear();
    this.externals.set(key, names);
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

  /** The scan of `hasAdaptation`, composed from the supertypes' answers the way `scansOpen` is. */
  private scansAdapted(start: SymbolEntry): boolean {
    const composed = this.composedScan(start, this.supertypesOf(start).adapted, (parent) => this.hasAdaptation(parent));
    if (composed !== undefined) return composed;
    let scanned = 0;
    for (const level of this.levels(start, true, false)) {
      for (const entry of level) {
        scanned += 1;
        if (scanned > MAX_OPEN_CHAIN_SCAN || this.supertypesOf(entry).adapted) return true;
      }
    }
    return false;
  }

  /** True when a trait `use` with an adaptation block lies in the supertype graph of `start` (PHP); a scan of more than `MAX_OPEN_CHAIN_SCAN` types answers true. */
  private hasAdaptation(start: SymbolEntry): boolean {
    const key = entryKey(start);
    const known = this.adaptedChains.get(key);
    if (known !== undefined) return known;
    const adapted = this.scansAdapted(start);
    if (this.adaptedChains.size >= MAX_LOOKUP_CACHE) this.adaptedChains.clear();
    this.adaptedChains.set(key, adapted);
    return adapted;
  }

  /** The types that declare a member of the name, for the languages whose order walks trait graphs (PHP); the others do not ask. */
  private declaringFor(name: string): DeclaringTypes | undefined {
    return this.orderOf() === "php" ? this.index.typesDeclaring(name) : undefined;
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
    const ask: Ask = { from, staticOnly };
    const hit = this.ordered.find(this.orderOf(), start, includeSelf, collect, this.declaringFor(name));
    const declaredHere = includeSelf && hit !== undefined && hit.every((entry) => entry.symbol.parent === start.symbol.qualifiedName);
    // A member found at any level of the supertype graph can still be an overload of one the type has without declaring it
    // (an `Enum`, `Object` or `Any` method): the call picks one by its argument types (JLS 15.12.2).
    const language = this.index.settings.language;
    const implicit = this.index.implicitMembersOf(start, name, callArity, staticOnly);
    const overloadsImplicit = hit !== undefined && (language === "java" || language === "kotlin") && implicitRival(this.index, implicit, this.replacing(start, hit), name, callArity, { start, staticOnly, includeSelf });
    const result: MemberLookup =
      overloadsImplicit && hit !== undefined
        ? { found: selectFirst(hit), ...this.reachOf(start, includeSelf, hit, collect, callArity, name, ask), implicit: true as const }
        : // A generated member (a data class's `toString`) is a member of the type only where `implicitRival` says that the call may select it: the one that a body declaration or a final supertype member replaces is not.
        includeSelf && !declaredHere && implicit.some((member) => member.generated !== true)
        ? // A Java accessor or enum method implements or overrides what a supertype declares (JLS 8.10.3, 8.4.8); in PHP a
          // trait or parent method of an enum's implicit method name would be a fatal conflict, so it never is the target.
          hit === undefined || this.index.settings.language !== "java"
          ? IMPLICIT_MEMBERS
          : { found: selectFirst(hit), ...this.reachOf(start, includeSelf, hit, collect, callArity, name, ask), implicit: true as const }
        : hit === undefined
          ? NO_MEMBERS
          : { found: selectFirst(hit), ...this.reachOf(start, includeSelf, hit, collect, callArity, name, ask) };
    if (this.lookups.size >= MAX_LOOKUP_CACHE) this.lookups.clear();
    this.lookups.set(key, result);
    return result;
  }

  /**
   * The declarations `hit` that can take the place of a member the language gives `start`. A class inherits no abstract method of an interface whose signature a concrete method of its
   * superclass has, and every class has the methods of `Object` (Java) or `Any` (Kotlin), so an interface that redeclares one (`String toString();`, `override fun toString(): String`) is no
   * replacement of it for a receiver that is no interface (JLS 8.4.8, 9.2; Kotlin specification, Inheritance, Inheriting: "if a derived class type inherits a declaration from its
   * superclass, no other matching abstract declarations from its superinterfaces are inherited"); inside an interface the redeclaration is the member (JLS 9.2). The rule holds for a
   * class, an abstract class, a value class, an enum and an object alike: each has a superclass. PHP has no universal root class, so a class has only the members its parent chain, its
   * traits and its interfaces declare, and it takes every declaration.
   */
  private replacing(start: SymbolEntry, hit: readonly SymbolEntry[]): readonly SymbolEntry[] {
    if (this.index.settings.language === "php" || start.symbol.kind === "Interface") return hit;
    return hit.filter((entry) => entry.symbol.parent === undefined || this.index.entryOf(entry.file.path, entry.symbol.parent)?.symbol.kind !== "Interface");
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
    return this.ordered.find(this.orderOf(), start, false, this.memberCollector(start, name, callArity, from, false, keep), this.declaringFor(name)) ?? [];
  }

  /**
   * The types of the graph of `start` that declare a member named `name` (every type of the graph when no name is given): the smaller of the graph and of the declaring types of
   * the name is walked, so a name that few types declare costs few steps, however many subclasses ask, and a class that shares its supertype's graph does not walk it. The walk
   * pays its steps from the work budget; `spent` is true when it could not, and the types are then a part of the truth.
   */
  private graphDeclarers(start: SymbolEntry, includeSelf: boolean, name: string | undefined): Walk {
    const budget = this.index.budget;
    if (name === undefined) {
      const all = this.levels(start, includeSelf).flat();
      return { types: all, spent: !budget.charge(all.length + 1) };
    }
    const declaring = this.index.typesDeclaring(name);
    const asked = (): Walk =>
      budget.charge(declaring.list.length + 1)
        ? { types: declaring.list.filter((_type, at) => this.graphs.contains(start, includeSelf, declaring.ids[at] as string)), spent: false }
        : { types: [], spent: true };
    // A graph composed of the graphs of the supertypes is not built to be measured: its size is at most the sum of theirs, and a name that fewer types declare is asked of `contains`.
    const bound = this.graphs.composition(start)?.bound;
    if (bound !== undefined && declaring.list.length < bound) return asked();
    // Many declaring types: the types of the composed graph are listed (their number), not sorted into levels.
    const listed = bound === undefined ? undefined : this.graphs.members(start, includeSelf);
    if (listed !== undefined) return { types: listed.types.filter((type) => declaring.keys.has(entryKey(type))), spent: listed.spent };
    const graph = this.levels(start, includeSelf);
    if (declaring.list.length < this.graphs.sizeOf(graph)) return asked();
    return budget.charge(this.graphs.sizeOf(graph) + 1) ? { types: graph.flat().filter((type) => declaring.keys.has(entryKey(type))), spent: false } : { types: [], spent: true };
  }

  /** What decides whether `hit`, the declarations the lookup order found from `start`, is proven; `collect` finds the declarations of the supertype graph. */
  private reachOf(start: SymbolEntry, includeSelf: boolean, hit: readonly SymbolEntry[], collect: Collect, callArity: number, memberName?: string, ask?: Ask): Reach {
    if (includeSelf && hit.every((entry) => entry.symbol.parent === start.symbol.qualifiedName)) return this.ownReach(start, hit, collect, callArity);
    // A PHP `parent::` call searches the parent chain and its traits, and the uniqueness set is the same set.
    const fromParent = !includeSelf && this.index.settings.traitsOverrideInherited === true;
    const parent = this.supertypesOf(start).parent;
    const root = fromParent ? parent : start;
    const bodies = fromParent ? this.parents.of(this.superclassesOf(start)) : undefined;
    const shared = memberName !== undefined && ask !== undefined ? this.sharedReach(start, includeSelf, hit, collect, callArity, memberName, ask, bodies) : undefined;
    const walked = shared !== undefined ? NO_WALK : bodies !== undefined ? (memberName === undefined ? { types: bodiesTypes(bodies), spent: false } : this.parents.declarers(bodies, memberName)) : root === undefined ? NO_WALK : this.graphDeclarers(root, includeSelf, memberName);
    const spent = walked.spent || !this.index.budget.charge(walked.types.length);
    // The hit lies in the graph unless a hop cut hid it; counting it keeps `visible` a superset of the found declarations.
    const visible = shared?.visible ?? selectFirst([...hit, ...walked.types.flatMap((type) => collect(type))]);
    const open = fromParent ? bodies?.cut === true || spent || this.supertypesOf(start).unknownParent || (root !== undefined && this.hasOpenChain(root)) : this.hasOpenChain(start) || spent || shared?.spent === true;
    return { own: false, visible, open, adapted: root !== undefined && this.hasAdaptation(root) };
  }

  /**
   * The uniqueness set of a start type that has exactly one supertype in the request (or, for a PHP `parent::` call, of the `parent::` graph that all the classes with the same
   * parent chain have), from the set of that graph (see `SharedVisible`): the declarations of the graph that every type reaches are shared, and the start type adds the ones it
   * declares itself, the ones found and the restricted ones of the graph that it reaches. `undefined` when the type has no such graph.
   */
  private sharedReach(start: SymbolEntry, includeSelf: boolean, hit: readonly SymbolEntry[], collect: Collect, callArity: number, name: string, ask: Ask, bodies: ParentBodies | undefined): { visible: Selection; spent: boolean } | undefined {
    const root = bodies === undefined ? this.graphs.sharedParent(start)?.parent : undefined;
    if (bodies === undefined && root === undefined) return undefined;
    const id = bodies === undefined ? entryKey(root as SymbolEntry) : `parent${this.superclassesOf(start).map(entryKey).join(",")}`;
    const scope = JSON.stringify([id, name, callArity, ask.staticOnly, this.access.sharedContext(ask.from)]);
    const walk = (): Walk => (bodies === undefined ? this.graphDeclarers(root as SymbolEntry, true, name) : this.parents.declarers(bodies, name));
    const set = this.sharedVisible.get(scope, () => this.buildShared(walk, start, name, callArity, ask));
    const mine = this.memberCollector(start, name, callArity, ask.from, ask.staticOnly, (member) => this.access.startDependent(member.symbol));
    const extras: SymbolEntry[] = [...hit];
    if (includeSelf && this.index.typesDeclaring(name).keys.has(entryKey(start))) extras.push(...collect(start));
    let spent = set.spent;
    for (const type of set.restricted) {
      if (!this.index.budget.charge()) {
        spent = true;
        break;
      }
      extras.push(...mine(type));
    }
    return { visible: withExtras(set, extras), spent };
  }

  /** The shared set of a graph, whose types that declare the name `walk` lists: what every type reaches, and the types that declare what only some reach. */
  private buildShared(walk: () => Walk, start: SymbolEntry, name: string, callArity: number, ask: Ask): SharedSet {
    const open = this.memberCollector(start, name, callArity, ask.from, ask.staticOnly, (member) => !this.access.startDependent(member.symbol));
    const members: SymbolEntry[] = [];
    const restricted: SymbolEntry[] = [];
    const declarers = walk();
    let spent = declarers.spent;
    for (const type of declarers.types) {
      if (!this.index.budget.charge()) {
        spent = true;
        break;
      }
      members.push(...open(type));
      if (this.index.membersOf(type.symbol.qualifiedName, name).some((member) => this.access.startDependent(member.symbol))) restricted.push(type);
    }
    return { keys: new Set(members.map(entryKey)), selection: selectFirst(members), restricted, spent };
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
    return this.isInGraph(scope, owner) || this.isInGraph(owner, scope);
  }

  /**
   * True when `member` is `type` or a type of its supertype graph. The key sets of the graphs are built once (see `SupertypeLevels.contains`), the answer for a pair of types is
   * kept, and the first answer pays for the scan it makes from the work budget (the supertypes a composed graph asks, or the types of its levels), so a class that makes many
   * calls to many classes costs a question for each distinct pair, never a walk of its graph for each call. Time: the steps charged for a pair; memory: at most `MAX_LOOKUP_CACHE`
   * answers. A spent budget answers "not in the graph": the call that asked is then reported over budget by the call ladder, and every other edge recorded after the spend is at most heuristic (see `budgetGuard`).
   */
  isInGraph(type: SymbolEntry, member: SymbolEntry): boolean {
    const key = `${entryKey(type)}\u0000${entryKey(member)}`;
    const known = this.memberships.get(key);
    if (known !== undefined) return known;
    if (!this.index.budget.charge(this.graphs.scanSteps(type))) return false;
    const answer = this.graphs.contains(type, true, entryKey(member));
    if (this.memberships.size >= MAX_LOOKUP_CACHE) this.memberships.clear();
    this.memberships.set(key, answer);
    return answer;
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
