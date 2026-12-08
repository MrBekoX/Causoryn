/**
 * The supertype graph of a type grouped by distance (`levels`), kept once per declaring type. A type that extends exactly one type of the request has the graph of that
 * type behind it, so its levels are the level of the type itself in front of the levels of that supertype, which are shared, not built again: the subclasses of a class
 * with a large graph (PHP: a class that uses hundreds of traits, each using more) cost one pointer list each, not a copy of the graph that is sorted and kept for each.
 *
 * Bounds: the memo holds at most `MAX_LEVEL_MEMOS` entries and `MAX_LEVEL_CELLS` cells (a cell is one reference to a type, or one key counted by its length); when either is
 * reached the whole memo is dropped, which costs the walk again and nothing else. Building one graph walks each type once and is cut at `MAX_HERITAGE_HOPS` hops; a level is sorted when a reader of the levels first asks for it, not when it is built.
 */
import { MAX_HERITAGE_HOPS } from "../limits.js";
import { compareEntries, sortSteps } from "./lookup-order.js";
import { entryKey, type SymbolEntry } from "./symbols.js";
import type { WorkBudget } from "./work-budget.js";

/** Most graphs that the memo holds. */
const MAX_LEVEL_MEMOS = 100_000;

/** Most cells that the memo holds: a reference to a type is one, a key is one and a sixteenth of its length. */
const MAX_LEVEL_CELLS = 2_000_000;

const NUL = "\u0000";

/** The supertypes whose graphs a type's graph is composed of (see `SupertypeLevels.composition`). */
export interface Composition {
  readonly parents: readonly SymbolEntry[];
  readonly largest: number;
  readonly bound: number;
}

export class SupertypeLevels {
  private reachable = new Map<string, SymbolEntry[][]>();
  /** The graphs of `reachable` that the hop cap cut (a type at the last hop still had supertypes in the request). */
  private cut = new Set<string>();
  /** The keys of the types of a graph that includes its start, by start; built when a subclass asks whether it is part of that graph. */
  private keySets = new Map<string, ReadonlySet<string>>();
  /** What `composition` answered, by start (`null`: no composition), so the questions about one type that follow each other cost one lookup. */
  private compositions = new Map<string, Composition | null>();
  /** The graphs that were made by putting types in front of the graph of another type (see `ownLevels`): the type whose graph was built by its own walk, and the keys of the types put in front of it. */
  private derived = new Map<string, { readonly base: SymbolEntry; readonly via: readonly string[] }>();
  private cells = 0;
  /** The levels that were put in order (see `ordered`). */
  private readonly sorted = new WeakSet<SymbolEntry[]>();

  /** `insetOf` gives the supertypes in the request of a type; the walks pay their steps from `budget`, and one that finds it spent ends as if the hop cap had cut it. */
  constructor(
    private readonly insetOf: (entry: SymbolEntry) => readonly SymbolEntry[],
    private readonly budget: WorkBudget,
  ) {}

  /**
   * The types reachable from `start`, grouped by distance (at most `MAX_HERITAGE_HOPS` hops, each type once, so cycles end). Level 0 is `start` itself when `includeSelf`
   * is true. With `inOrder` false the levels are not sorted (see `ordered`): the caller asks which types are in the graph, or how many, not in which order.
   */
  levels(start: SymbolEntry, includeSelf: boolean, inOrder = true): SymbolEntry[][] {
    const memo = this.memoOf(start, includeSelf);
    const known = this.reachable.get(memo);
    if (known !== undefined) return inOrder ? this.ordered(known) : known;
    this.makeRoom();
    const shared = this.sharedParent(start);
    const levels = shared !== undefined ? (includeSelf ? [[start], ...shared.levels] : shared.levels) : this.computeLevels(start, includeSelf, memo);
    this.store(memo, levels, shared === undefined);
    return inOrder ? this.ordered(levels) : levels;
  }

  /**
   * Puts each level of `levels` in the order of `compareEntries`, once for each level (a level is sorted in place and shared by every graph that holds it). The levels are built
   * unsorted, because a walk that only asks which types a graph holds (`members`, `contains`, `composition`) does not need the order, and sorting a level of thousands of types is
   * most of what building it costs; a reader of the levels gets them in order, and pays the sort then.
   */
  private ordered(levels: SymbolEntry[][]): SymbolEntry[][] {
    for (const level of levels) {
      if (this.sorted.has(level)) continue;
      this.budget.charge(sortSteps(level.length));
      level.sort(compareEntries);
      this.sorted.add(level);
    }
    return levels;
  }

  /** True when the hop cap cut the supertype graph of `start`: a type at the last hop still had supertypes in the request. */
  isCut(start: SymbolEntry, includeSelf: boolean): boolean {
    this.levels(start, includeSelf, false);
    return this.cut.has(this.memoOf(start, includeSelf));
  }

  /**
   * The supertypes whose graphs `start` is composed of: the graph of `start` is `start` itself in front of the graphs of its supertypes in the request (the class it extends, the
   * traits it uses, the interfaces it implements), each kept once for the supertype and shared by every type that has it, so a subclass that adds a trait or an interface of its own
   * costs the size of its own list and never builds, sorts or walks the graph of its parent again. There is no composition when a supertype's graph was cut by the hop cap or
   * is as long as the cap lets `start` reach, or when `start` is part of one (an inheritance cycle): those graphs are built by a walk of their own (`levels`).
   * `largest` is the size of the largest of the graphs, `bound` is the sum of the sizes plus `start` itself: the size of the union is at least `largest + 1` and at most `bound`.
   */
  composition(start: SymbolEntry): Composition | undefined {
    const startKey = entryKey(start);
    const known = this.compositions.get(startKey);
    if (known !== undefined) return known ?? undefined;
    const found = this.compose(start, startKey);
    this.compositions.set(startKey, found ?? null);
    this.cells += 1;
    return found;
  }

  private compose(start: SymbolEntry, startKey: string): Composition | undefined {
    const inset = this.insetOf(start);
    if (inset.length === 0) return undefined;
    let largest = 0;
    let bound = 1;
    for (const parent of inset) {
      if (entryKey(parent) === startKey) return undefined;
      const levels = this.ownLevels(parent);
      if (levels.length > MAX_HERITAGE_HOPS || this.cut.has(this.memoOf(parent, true)) || this.inGraph(parent, levels, startKey)) return undefined;
      const size = this.sizeOf(levels);
      largest = Math.max(largest, size);
      bound += size;
    }
    return { parents: inset, largest, bound };
  }

  /**
   * The types of the graph of `start` (itself when `includeSelf`), each once and in no order, made from the graphs of the supertypes it is composed of (see `composition`) without
   * building and sorting the graph of `start` itself: a class that uses hundreds of traits asks for the types of its graph (not their distances) at the cost of their number. The
   * steps are paid from the work budget; `spent` is true when it could not pay, and the types are then a part of the graph. `undefined` when the graph is not composed.
   */
  members(start: SymbolEntry, includeSelf: boolean): { readonly types: readonly SymbolEntry[]; readonly spent: boolean } | undefined {
    const composed = this.composition(start);
    if (composed === undefined) return undefined;
    const seen = new Set<string>(includeSelf ? [entryKey(start)] : []);
    const types: SymbolEntry[] = includeSelf ? [start] : [];
    for (const parent of composed.parents) {
      for (const level of this.ownLevels(parent)) {
        if (!this.budget.charge(level.length)) return { types, spent: true };
        for (const type of level) {
          const key = entryKey(type);
          if (seen.has(key)) continue;
          seen.add(key);
          types.push(type);
        }
      }
    }
    return { types, spent: false };
  }

  /** The supertype whose levels `start` shares: the only supertype in the request of a type whose graph is composed (see `composition`). */
  sharedParent(start: SymbolEntry): { readonly parent: SymbolEntry; readonly levels: SymbolEntry[][] } | undefined {
    const inset = this.insetOf(start);
    const parent = inset.length === 1 ? inset[0] : undefined;
    if (parent === undefined || this.composition(start) === undefined) return undefined;
    return { parent, levels: this.ownLevels(parent) };
  }

  /** The number of types in the graph that starts at `start`, itself included. */
  sizeOf(levels: readonly (readonly SymbolEntry[])[]): number {
    return levels.reduce((total, level) => total + level.length, 0);
  }

  /**
   * Whether the type with key `key` is in the graph of `start` (`start` itself when `includeSelf`). A type whose graph is composed asks the key set of each supertype's graph,
   * built once for the supertype; any other graph is read from its levels.
   */
  contains(start: SymbolEntry, includeSelf: boolean, key: string): boolean {
    const composed = this.composition(start);
    if (composed !== undefined) return (includeSelf && key === entryKey(start)) || composed.parents.some((parent) => this.inGraph(parent, this.ownLevels(parent), key));
    return this.levels(start, includeSelf).some((level) => level.some((entry) => entryKey(entry) === key));
  }

  /** The steps that a membership question about the graph of `start` costs: the supertypes it asks when the graph is composed, the types of its levels otherwise. */
  scanSteps(start: SymbolEntry): number {
    const composed = this.composition(start);
    return composed === undefined ? this.sizeOf(this.levels(start, true)) + 1 : composed.parents.length + 1;
  }

  /**
   * The levels of the graph of `parent` with itself first. A type that extends exactly one type of the request has the graph of that type behind it, so the types of such a chain
   * are made one by one from the graph of the first type of the chain that has one (kept, or built by a walk of its own): each costs the length of its list of levels, not a
   * walk and a key set of the whole graph, which a class that many classes extend would otherwise make once for each subclass that extends it. The chain is followed in a loop
   * (never on the stack) and ends at `MAX_HERITAGE_HOPS` types; a type that is part of the graph behind it (a cycle), or whose graph the hop cap cut, is built by a walk of its own.
   */
  private ownLevels(parent: SymbolEntry): SymbolEntry[][] {
    const memo = this.memoOf(parent, true);
    const known = this.reachable.get(memo);
    if (known !== undefined) return known;
    this.makeRoom();
    const chain: SymbolEntry[] = [];
    const chainKeys = new Set<string>();
    let top = parent;
    while (!this.reachable.has(this.memoOf(top, true)) && chain.length < MAX_HERITAGE_HOPS) {
      const inset = this.insetOf(top);
      const next = inset.length === 1 ? (inset[0] as SymbolEntry) : undefined;
      chainKeys.add(entryKey(top));
      if (next === undefined || chainKeys.has(entryKey(next))) break;
      chain.push(top);
      top = next;
    }
    let levels = this.reachable.get(this.memoOf(top, true));
    if (levels === undefined) {
      levels = this.computeLevels(top, true, this.memoOf(top, true));
      this.store(this.memoOf(top, true), levels, true);
    }
    let next = top;
    for (let at = chain.length - 1; at >= 0; at -= 1) {
      const type = chain[at] as SymbolEntry;
      const typeMemo = this.memoOf(type, true);
      const key = entryKey(type);
      this.budget.charge(1);
      if (levels.length > MAX_HERITAGE_HOPS || this.cut.has(this.memoOf(next, true)) || this.inGraph(next, levels, key)) {
        levels = this.computeLevels(type, true, typeMemo);
        this.store(typeMemo, levels, true);
      } else {
        const behind = this.derived.get(this.memoOf(next, true));
        this.derived.set(typeMemo, { base: behind?.base ?? next, via: [key, ...(behind?.via ?? [])] });
        levels = [[type], ...levels];
        this.store(typeMemo, levels, false);
      }
      next = type;
    }
    return levels;
  }

  /** True when the type with key `key` is in the graph of `entry`, whose levels are `levels`: a graph that was made from another is asked of the types in front of it and of the other's keys. */
  private inGraph(entry: SymbolEntry, levels: readonly (readonly SymbolEntry[])[], key: string): boolean {
    const made = this.derived.get(this.memoOf(entry, true));
    if (made === undefined) return this.keysOf(entry, levels).has(key);
    return made.via.includes(key) || this.keysOf(made.base, this.ownLevels(made.base)).has(key);
  }

  private keysOf(entry: SymbolEntry, levels: readonly (readonly SymbolEntry[])[]): ReadonlySet<string> {
    const memo = entryKey(entry);
    const known = this.keySets.get(memo);
    if (known !== undefined) return known;
    const keys = new Set<string>();
    for (const level of levels) {
      this.budget.charge(level.length);
      for (const member of level) keys.add(entryKey(member));
    }
    for (const key of keys) this.cells += 1 + (key.length >> 4);
    this.keySets.set(memo, keys);
    return keys;
  }

  private memoOf(start: SymbolEntry, includeSelf: boolean): string {
    return `${entryKey(start)}${NUL}${includeSelf ? 1 : 0}`;
  }

  private store(memo: string, levels: SymbolEntry[][], owned: boolean): void {
    this.cells += owned ? this.sizeOf(levels) + levels.length : levels.length;
    this.reachable.set(memo, levels);
  }

  private makeRoom(): void {
    if (this.reachable.size < MAX_LEVEL_MEMOS && this.compositions.size < MAX_LEVEL_MEMOS && this.cells < MAX_LEVEL_CELLS) return;
    this.reachable = new Map();
    this.cut = new Set();
    this.keySets = new Map();
    this.compositions = new Map();
    this.derived = new Map();
    this.cells = 0;
  }

  private computeLevels(start: SymbolEntry, includeSelf: boolean, memo: string): SymbolEntry[][] {
    const levels: SymbolEntry[][] = [];
    const seen = new Set<string>([entryKey(start)]);
    let current: SymbolEntry[] = [start];
    if (includeSelf) levels.push(current);
    for (let hop = 0; ; hop += 1) {
      const next: SymbolEntry[] = [];
      if (!this.budget.charge(current.length + 1)) {
        this.cut.add(memo);
        break;
      }
      for (const entry of current) {
        for (const supertype of this.insetOf(entry)) {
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
      levels.push(next);
      current = next;
    }
    return levels;
  }
}
