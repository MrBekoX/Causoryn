/**
 * The declarations of a name that the supertype graph of a type holds, kept once for the graph of its only supertype and shared by every type that extends it. A call whose
 * target is not declared by the type itself is proven only when no other declaration of the name is visible (`Reach.visible`); that set is the same for the thousand classes
 * that extend one class with a large graph (PHP: a class that uses hundreds of traits, each declaring the method), so it is built once for the graph and each class adds its own
 * members, not collected again from every type of the graph.
 *
 * A declaration that every type of the graph reaches is kept in the shared set (`SharedSet.keys`, and the first of them by key). A declaration that only some types reach (see
 * `MemberAccess.startDependent`: a private member, a Java package-access or static one) is not in it: the types that declare one are kept (`restricted`) and each type that extends
 * the graph asks them.
 *
 * Bounds: building a set costs a step of the work budget for each type of the graph that declares the name, and a type that asks the restricted ones pays a step for each of
 * them. The memo holds at most `MAX_SHARED_CELLS` cells (a key or a type is one cell) and is dropped when full, which costs the build again. A set that the budget could not pay
 * for is marked `spent`: the caller treats the graph as open.
 */
import { entryKey, selectFirst, type Selection, type SymbolEntry } from "./entries.js";

/** Most cells that the memo holds. */
const MAX_SHARED_CELLS = 1_000_000;

/** The declarations of one name that every type of one graph reaches, and the types of the graph that declare ones that only some types reach. */
export interface SharedSet {
  readonly keys: ReadonlySet<string>;
  readonly selection: Selection;
  readonly restricted: readonly SymbolEntry[];
  /** True when the work budget could not pay for the whole build: the set is a part of the truth. */
  readonly spent: boolean;
}

export class SharedVisible {
  private memo = new Map<string, SharedSet>();
  private cells = 0;

  /** The set under `key` (the graph root, the name and everything a lookup depends on but the type that starts it), built by `build` when it is not kept. */
  get(key: string, build: () => SharedSet): SharedSet {
    const known = this.memo.get(key);
    if (known !== undefined) return known;
    const made = build();
    if (this.cells + made.keys.size + made.restricted.length > MAX_SHARED_CELLS) {
      this.memo = new Map();
      this.cells = 0;
    }
    this.cells += made.keys.size + made.restricted.length + 1;
    this.memo.set(key, made);
    return made;
  }
}

/** The union of a shared set and the declarations `extras` that one type adds (its own, the ones found, the restricted ones it reaches): the count of distinct declarations, and the first by key. */
export function withExtras(shared: SharedSet, extras: readonly SymbolEntry[]): Selection {
  const added = new Set<string>();
  for (const entry of extras) {
    const key = entryKey(entry);
    if (!shared.keys.has(key)) added.add(key);
  }
  const first = selectFirst([...shared.selection.first, ...extras]).first;
  return { count: shared.selection.count + added.size, first };
}
