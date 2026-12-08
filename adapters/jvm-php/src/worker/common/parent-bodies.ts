/**
 * The types whose bodies a PHP `parent::` call can reach: the parent chain of a class with the traits each class uses (and the traits those use, at most `MAX_HERITAGE_HOPS`
 * trait hops from the class; `cut` is true when a trait beyond that was left out, which leaves the graph open). Interfaces carry no method bodies, so they are not part of it
 * (PHP manual, Classes and Objects, Static Keyword and Scope Resolution Operator).
 *
 * The graph is kept as one layer for each class of the superclass chain: the class, the traits it uses that no layer behind it holds, and the layers of the classes that follow. A
 * class that extends a class with a large trait graph shares that graph's layer instead of walking and keeping it again. Bounds: the walk of a layer is a queue (the depth of a trait
 * chain never grows the stack) and pays a step of the work budget for each type; the memo holds at most `MAX_PARENT_BODY_TYPES` types and is cleared when full, which only costs the
 * walk again. Asking the types that declare a name pays the work budget for the types it looks at.
 */
import { MAX_HERITAGE_HOPS } from "../limits.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** Separates the keys of the classes of a superclass chain in the key of the memo of its `parent::` graph. */
const CHAIN_SEPARATOR = "\u0001";

/** Most types the memoized `parent::` graphs of all classes hold together. */
const MAX_PARENT_BODY_TYPES = 1_000_000;

/** One layer of the `parent::` graph (see the header). */
export interface ParentBodies {
  readonly types: readonly SymbolEntry[];
  readonly keys: ReadonlySet<string>;
  /** The layers behind this one (the chain of the superclass of the class). */
  readonly behind: ParentBodies | undefined;
  /** The number of types in this layer and the layers behind it. */
  readonly size: number;
  /** True when a trait beyond the hop cap was left out of this layer or of one behind it. */
  readonly cut: boolean;
}

/** True when the type with the key `key` is in the layer or in one behind it. */
function bodiesHold(bodies: ParentBodies | undefined, key: string): boolean {
  for (let layer = bodies; layer !== undefined; layer = layer.behind) if (layer.keys.has(key)) return true;
  return false;
}

/** The types of all layers, the layer of the class first. */
export function bodiesTypes(bodies: ParentBodies): SymbolEntry[] {
  const all: SymbolEntry[] = [];
  for (let layer: ParentBodies | undefined = bodies; layer !== undefined; layer = layer.behind) all.push(...layer.types);
  return all;
}

export class ParentGraphs {
  private readonly graphs = new Map<string, ParentBodies>();
  private held = 0;

  constructor(
    private readonly index: SymbolIndex,
    private readonly traitsOf: (entry: SymbolEntry) => readonly SymbolEntry[],
  ) {}

  /** The `parent::` graph of the class whose superclass chain is `chain` (nearest first), memoized per chain (the graph does not depend on the name asked). */
  of(chain: readonly SymbolEntry[]): ParentBodies {
    const keys = chain.map(entryKey);
    let behind: ParentBodies | undefined;
    for (let at = chain.length - 1; at >= 0; at -= 1) {
      const chainKey = keys.slice(at).join(CHAIN_SEPARATOR);
      const known = this.graphs.get(chainKey);
      if (known !== undefined) {
        behind = known;
        continue;
      }
      behind = this.layer(chain[at] as SymbolEntry, behind);
      if (this.held + behind.types.length > MAX_PARENT_BODY_TYPES) {
        this.graphs.clear();
        this.held = 0;
      }
      this.held += behind.types.length;
      this.graphs.set(chainKey, behind);
    }
    return behind ?? { types: [], keys: new Set(), behind: undefined, size: 0, cut: false };
  }

  /** The layer of one class of a superclass chain: the class and its traits, without the types of the layers behind it. */
  private layer(entry: SymbolEntry, behind: ParentBodies | undefined): ParentBodies {
    const types: SymbolEntry[] = [];
    const seen = new Set<string>();
    const queue: { readonly entry: SymbolEntry; readonly hop: number }[] = [];
    const enqueue = (type: SymbolEntry, hop: number): void => {
      const key = entryKey(type);
      if (seen.has(key) || bodiesHold(behind, key)) return;
      seen.add(key);
      types.push(type);
      queue.push({ entry: type, hop });
    };
    enqueue(entry, 0);
    let cut = behind?.cut === true;
    for (let at = 0; at < queue.length; at += 1) {
      if (!this.index.budget.charge()) {
        cut = true;
        break;
      }
      const { entry: type, hop } = queue[at] as { entry: SymbolEntry; hop: number };
      const traits = this.traitsOf(type);
      if (traits.length > 0 && hop >= MAX_HERITAGE_HOPS) cut = true;
      else for (const trait of traits) enqueue(trait, hop + 1);
    }
    return { types, keys: seen, behind, size: types.length + (behind?.size ?? 0), cut };
  }

  /**
   * The types of the `parent::` graph that declare a member named `name`: the smaller of the graph and of the declaring types of the name is walked, so a name that few types declare
   * costs few steps. `spent` is true when the work budget could not pay for the walk, and the types are then a part of the truth.
   */
  declarers(bodies: ParentBodies, name: string): { readonly types: readonly SymbolEntry[]; readonly spent: boolean } {
    const declaring = this.index.typesDeclaring(name);
    const walk = Math.min(declaring.list.length, bodies.size);
    if (!this.index.budget.charge(walk + 1)) return { types: [], spent: true };
    if (declaring.list.length < bodies.size) return { types: declaring.list.filter((_type, at) => bodiesHold(bodies, declaring.ids[at] as string)), spent: false };
    const found: SymbolEntry[] = [];
    for (let layer: ParentBodies | undefined = bodies; layer !== undefined; layer = layer.behind) for (const type of layer.types) if (declaring.keys.has(entryKey(type))) found.push(type);
    return { types: found, spent: false };
  }
}
