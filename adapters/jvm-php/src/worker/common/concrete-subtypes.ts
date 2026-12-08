/**
 * Which classes and interfaces of the request have a concrete class among their descendants. A test framework runs the tests that an abstract class or an interface declares
 * only through a concrete subclass, so such a test counts when the request declares one. The answer is computed once for the whole request: every concrete class marks itself and
 * the supertypes it reaches, each type is marked at most once, and the cost is the number of types and heritage links (each step is paid from the work budget).
 */
import type { Hierarchy } from "./hierarchy.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** Most concrete descendants of one type that are looked at. */
const MAX_BELOW = 256;

export class ConcreteSubtypes {
  private marked: Set<string> | undefined;
  /** True when the work budget ran out before every type was looked at: the answer for a type that was not reached is unknown. */
  private cut = false;

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /** True when a concrete class of the request has `entry` among its supertypes (or is `entry` itself). */
  has(entry: SymbolEntry): boolean {
    return this.build().has(entryKey(entry));
  }

  /** True when the answer of `has` may be incomplete because the work budget was spent. */
  get unknown(): boolean {
    this.build();
    return this.cut;
  }

  private children: Map<string, SymbolEntry[]> | undefined;

  /** The concrete classes of the request that have `entry` among their supertypes (not `entry` itself), at most `MAX_BELOW` of them. */
  below(entry: SymbolEntry): SymbolEntry[] {
    const children = this.childrenOf();
    const found: SymbolEntry[] = [];
    const seen = new Set<string>([entryKey(entry)]);
    const stack = [...(children.get(entryKey(entry)) ?? [])];
    while (stack.length > 0 && found.length < MAX_BELOW) {
      const next = stack.pop() as SymbolEntry;
      const key = entryKey(next);
      if (seen.has(key) || !this.index.budget.charge()) continue;
      seen.add(key);
      if (next.symbol.kind === "Class" && next.symbol.abstractType !== true && next.symbol.annotationType !== true) found.push(next);
      stack.push(...(children.get(key) ?? []));
    }
    return found;
  }

  /** The types of the request by the types they extend or implement. */
  private childrenOf(): Map<string, SymbolEntry[]> {
    if (this.children !== undefined) return this.children;
    const children = new Map<string, SymbolEntry[]>();
    this.children = children;
    for (const file of this.index.files) {
      this.index.budget.charge(file.symbols.length);
      for (const symbol of file.symbols) {
        if (symbol.kind !== "Class" && symbol.kind !== "Interface") continue;
        const entry = this.index.entryOf(file.path, symbol.qualifiedName);
        if (entry === undefined || !this.index.budget.charge()) continue;
        for (const parent of this.hierarchy.supertypesOf(entry).inset) {
          const list = children.get(entryKey(parent));
          if (list === undefined) children.set(entryKey(parent), [entry]);
          else list.push(entry);
        }
      }
    }
    return children;
  }

  private build(): Set<string> {
    if (this.marked !== undefined) return this.marked;
    const marked = new Set<string>();
    this.marked = marked;
    for (const file of this.index.files) {
      this.index.budget.charge(file.symbols.length);
      for (const symbol of file.symbols) {
        if (symbol.kind !== "Class" || symbol.abstractType === true || symbol.annotationType === true) continue;
        const entry = this.index.entryOf(file.path, symbol.qualifiedName);
        if (entry !== undefined) this.mark(entry, marked);
      }
    }
    return marked;
  }

  /** Marks `start` and every supertype of it in the request. */
  private mark(start: SymbolEntry, marked: Set<string>): void {
    const stack = [start];
    while (stack.length > 0) {
      const entry = stack.pop() as SymbolEntry;
      const key = entryKey(entry);
      if (marked.has(key)) continue;
      if (!this.index.budget.charge()) {
        this.cut = true;
        return;
      }
      marked.add(key);
      for (const parent of this.hierarchy.supertypesOf(entry).inset) stack.push(parent);
    }
  }
}
