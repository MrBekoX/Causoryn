/**
 * The order in which Java and PHP look a member up, and which links of the supertype graph can
 * still change the answer. A level-by-level walk is not that order: a Java class method beats an
 * interface default method at any depth of the superclass chain, and a PHP trait (also one a trait
 * uses) beats the member the class inherits from its parent.
 *
 * - Java: the type itself, then the superclass chain class by class, then the interfaces of all of
 *   those classes, nearest interface level first.
 * - PHP: for each class of the parent chain, its own members, then the members of the traits it
 *   uses (nearest trait level first), then its parent; the interfaces come last.
 *
 * A hit is `open` when a link the request does not prove (a supertype outside it, in an incomplete
 * request also a wildcard-bound one) lies where it could declare the name ahead of the hit.
 */
import { MAX_HERITAGE_HOPS } from "../limits.js";
import type { Supertypes } from "./hierarchy.js";
import { entryKey, type SymbolEntry } from "./symbols.js";

/** The declarations a lookup is after, in one type; empty when the type declares none. */
export type Collect = (type: SymbolEntry) => readonly SymbolEntry[];

/** What the walk of the language order found: the declarations of the first step that has any, and whether the way to them is open. */
export interface OrderedHit {
  readonly entries: readonly SymbolEntry[];
  readonly open: boolean;
}

export type LookupOrder = "java" | "php";

export function compareEntries(left: SymbolEntry, right: SymbolEntry): number {
  const a = entryKey(left);
  const b = entryKey(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Walk over one kind of supertype link. */
interface Links {
  readonly pick: (supertypes: Supertypes) => readonly SymbolEntry[];
  readonly unknown: (supertypes: Supertypes) => boolean;
}

const INTERFACES: Links = { pick: (supertypes) => supertypes.interfaces, unknown: (supertypes) => supertypes.unknownInterface };
const TRAITS: Links = { pick: (supertypes) => supertypes.traits, unknown: (supertypes) => supertypes.unknownTrait };

export class OrderedSearch {
  constructor(private readonly supertypesOf: (entry: SymbolEntry) => Supertypes) {}

  /** The declarations `collect` finds at the first step of the language order that has any; `undefined` when no step has one. */
  find(order: LookupOrder, start: SymbolEntry, includeSelf: boolean, collect: Collect): OrderedHit | undefined {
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

  /**
   * Breadth first over the links `links` selects, from the types at distance 1 (`first`): the nearest
   * level that declares something wins. `unknownAtFirst` says that a link outside the request lies at
   * distance 1, `before` that one lies before the whole walk; either, or one at a level up to the
   * level of the hit, opens it (a type at the same distance may win too, as a class method beats a
   * default method). Without a hit, `unknown` tells whether any link of the whole walk is open; a walk
   * cut by the hop cap counts as open.
   */
  private walk(
    first: SymbolEntry[],
    seen: Set<string>,
    links: Links,
    collect: Collect,
    unknownAtFirst: boolean,
    before: boolean,
  ): { readonly hit?: OrderedHit; readonly unknown: boolean } {
    let level = first;
    let unknown = unknownAtFirst;
    for (let hop = 0; level.length > 0; hop += 1) {
      if (hop >= MAX_HERITAGE_HOPS) return { unknown: true };
      const entries = this.declared(level, collect);
      if (entries.length > 0) return { hit: { entries, open: before || unknown }, unknown };
      level = this.distinct(
        level.flatMap((type) => {
          const supertypes = this.supertypesOf(type);
          if (links.unknown(supertypes)) unknown = true;
          return links.pick(supertypes);
        }),
        seen,
      );
    }
    return { unknown };
  }

  /** The interfaces of `chain`, nearest level first. */
  private interfaces(chain: readonly SymbolEntry[], collect: Collect, before: boolean): OrderedHit | undefined {
    const seen = new Set<string>();
    const first = this.distinct(
      chain.flatMap((type) => INTERFACES.pick(this.supertypesOf(type))),
      seen,
    );
    const unknownAtFirst = chain.some((type) => INTERFACES.unknown(this.supertypesOf(type)));
    return this.walk(first, seen, INTERFACES, collect, unknownAtFirst, before).hit;
  }

  /** Visits the classes of the superclass chain from `start`; `visit` returns a hit to stop. The chain is cut after `MAX_HERITAGE_HOPS` hops. */
  private chain(start: SymbolEntry, visit: (type: SymbolEntry, supertypes: Supertypes, isStart: boolean) => OrderedHit | undefined): { hit?: OrderedHit; classes: SymbolEntry[]; cut: boolean } {
    const classes: SymbolEntry[] = [];
    const seen = new Set<string>([entryKey(start)]);
    let current = start;
    for (let hops = 0; ; hops += 1) {
      const supertypes = this.supertypesOf(current);
      classes.push(current);
      const hit = visit(current, supertypes, current === start);
      if (hit !== undefined) return { hit, classes, cut: false };
      const next = supertypes.parent;
      if (next === undefined || seen.has(entryKey(next))) return { classes, cut: false };
      if (hops >= MAX_HERITAGE_HOPS) return { classes, cut: true };
      seen.add(entryKey(next));
      current = next;
    }
  }

  private java(start: SymbolEntry, includeSelf: boolean, collect: Collect): OrderedHit | undefined {
    let unknownLink = false;
    const walked = this.chain(start, (type, supertypes, isStart) => {
      if (includeSelf || !isStart) {
        const own = collect(type);
        if (own.length > 0) return { entries: own, open: unknownLink };
      }
      if (supertypes.unknownParent) unknownLink = true;
      return undefined;
    });
    if (walked.hit !== undefined) return walked.hit;
    // A class method at any depth of the chain beats an interface method, so a link of the chain that is not proven opens an interface member.
    return this.interfaces(walked.classes, collect, unknownLink || walked.cut);
  }

  private php(start: SymbolEntry, includeSelf: boolean, collect: Collect): OrderedHit | undefined {
    let unknownBefore = false;
    const walked = this.chain(start, (type, supertypes, isStart) => {
      if (includeSelf || !isStart) {
        const own = collect(type);
        if (own.length > 0) return { entries: own, open: unknownBefore };
        // A trait the type uses beats what it inherits, and a trait used by that trait beats the parent likewise.
        const seen = new Set<string>([entryKey(type)]);
        const traits = this.walk(this.distinct(TRAITS.pick(supertypes), seen), seen, TRAITS, collect, TRAITS.unknown(supertypes), unknownBefore);
        if (traits.hit !== undefined) return traits.hit;
        if (traits.unknown) unknownBefore = true;
      }
      if (supertypes.unknownParent) unknownBefore = true;
      return undefined;
    });
    if (walked.hit !== undefined) return walked.hit;
    return this.interfaces(walked.classes, collect, unknownBefore || walked.cut);
  }
}
