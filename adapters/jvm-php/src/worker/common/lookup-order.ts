/**
 * The order in which Java, Kotlin and PHP look a member up. It only chooses the target a call is
 * given; whether that target is proven is decided by the uniqueness rule of `Hierarchy.lookupMembers`
 * (access is modelled by `MemberAccess`; overriding, sub-interface defaults and trait conflict resolution are not).
 * A level-by-level walk is not that order: a Java class method beats an interface default method at
 * any depth of the superclass chain, and a PHP trait (also one a trait uses) beats the member the
 * class inherits from its parent.
 *
 * - Java and Kotlin: the type itself, then the superclass chain class by class, then the interfaces
 *   of all of those classes, nearest interface level first.
 * - PHP: for each class of the parent chain, its own members, then the members of the traits it
 *   uses (nearest trait level first), then its parent; the interfaces come last.
 */
import { MAX_HERITAGE_HOPS } from "../limits.js";
import { entryKey, type SymbolEntry } from "./symbols.js";

/** The declarations a lookup is after, in one type; empty when the type declares none. */
export type Collect = (type: SymbolEntry) => readonly SymbolEntry[];

export type LookupOrder = "java" | "php";

export function compareEntries(left: SymbolEntry, right: SymbolEntry): number {
  const a = entryKey(left);
  const b = entryKey(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The links of a type the search follows (the hierarchy supplies them; this module does not depend on it). */
export interface SearchLinks {
  readonly parent: SymbolEntry | undefined;
  readonly interfaces: readonly SymbolEntry[];
  readonly traits: readonly SymbolEntry[];
}

type Links = (supertypes: SearchLinks) => readonly SymbolEntry[];

const INTERFACES: Links = (supertypes) => supertypes.interfaces;
const TRAITS: Links = (supertypes) => supertypes.traits;

export class OrderedSearch {
  constructor(private readonly supertypesOf: (entry: SymbolEntry) => SearchLinks) {}

  /** The declarations `collect` finds at the first step of the language order that has any; `undefined` when no step has one. */
  find(order: LookupOrder, start: SymbolEntry, includeSelf: boolean, collect: Collect): readonly SymbolEntry[] | undefined {
    return order === "php" ? this.php(start, includeSelf, collect) : this.java(start, includeSelf, collect);
  }

  private declared(types: readonly SymbolEntry[], collect: Collect): SymbolEntry[] {
    const all: SymbolEntry[] = [];
    for (const type of types) for (const entry of collect(type)) all.push(entry);
    return all;
  }

  /** The distinct, unseen types of `types` in canonical order. */
  private distinct(types: Iterable<SymbolEntry>, seen: Set<string>): SymbolEntry[] {
    const fresh: SymbolEntry[] = [];
    for (const type of types) {
      const key = entryKey(type);
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(type);
    }
    return fresh.sort(compareEntries);
  }

  /** Breadth first over the links `links` selects, from the types at distance 1 (`first`): the nearest level that declares something wins. A walk cut by the hop cap finds nothing beyond it. */
  private walk(first: SymbolEntry[], seen: Set<string>, links: Links, collect: Collect): readonly SymbolEntry[] | undefined {
    let level = first;
    for (let hop = 0; level.length > 0 && hop < MAX_HERITAGE_HOPS; hop += 1) {
      const entries = this.declared(level, collect);
      if (entries.length > 0) return entries;
      level = this.distinct(
        level.flatMap((type) => links(this.supertypesOf(type))),
        seen,
      );
    }
    return undefined;
  }

  /** The interfaces of `chain`, nearest level first. */
  private interfaces(chain: readonly SymbolEntry[], collect: Collect): readonly SymbolEntry[] | undefined {
    const seen = new Set<string>();
    const first = this.distinct(
      chain.flatMap((type) => INTERFACES(this.supertypesOf(type))),
      seen,
    );
    return this.walk(first, seen, INTERFACES, collect);
  }

  /** Visits the classes of the superclass chain from `start`; `visit` returns entries to stop. The chain is cut after `MAX_HERITAGE_HOPS` hops. */
  private chain(start: SymbolEntry, visit: (type: SymbolEntry, supertypes: SearchLinks, isStart: boolean) => readonly SymbolEntry[] | undefined): { hit?: readonly SymbolEntry[]; classes: SymbolEntry[] } {
    const classes: SymbolEntry[] = [];
    const seen = new Set<string>([entryKey(start)]);
    let current = start;
    for (let hops = 0; ; hops += 1) {
      const supertypes = this.supertypesOf(current);
      classes.push(current);
      const hit = visit(current, supertypes, current === start);
      if (hit !== undefined) return { hit, classes };
      const next = supertypes.parent;
      if (next === undefined || seen.has(entryKey(next)) || hops >= MAX_HERITAGE_HOPS) return { classes };
      seen.add(entryKey(next));
      current = next;
    }
  }

  private java(start: SymbolEntry, includeSelf: boolean, collect: Collect): readonly SymbolEntry[] | undefined {
    const walked = this.chain(start, (type, _supertypes, isStart) => {
      const own = includeSelf || !isStart ? collect(type) : [];
      return own.length > 0 ? own : undefined;
    });
    return walked.hit ?? this.interfaces(walked.classes, collect);
  }

  private php(start: SymbolEntry, includeSelf: boolean, collect: Collect): readonly SymbolEntry[] | undefined {
    const walked = this.chain(start, (type, supertypes, isStart) => {
      if (!includeSelf && isStart) return undefined;
      const own = collect(type);
      if (own.length > 0) return own;
      // A trait the type uses beats what it inherits, and a trait used by that trait beats the parent likewise.
      const seen = new Set<string>([entryKey(type)]);
      return this.walk(this.distinct(TRAITS(supertypes), seen), seen, TRAITS, collect);
    });
    // `parent::` (the start type excluded) reaches bodies only: an interface carries none (PHP manual, Classes and Objects, Static Keyword).
    return walked.hit ?? (includeSelf ? this.interfaces(walked.classes, collect) : undefined);
  }
}
