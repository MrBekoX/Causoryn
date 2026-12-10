/**
 * A meter of the reads that the call ladder makes of the shared, request-sized structures. Every method of the classes that hand those structures out (the symbol index, the
 * hierarchy and its graph walker) is wrapped for the length of one run. A call that leaves the object counts one read plus the size of what it returns: the elements of an array (a nested
 * array counts its inner arrays too), the entries of a set or a map, the list of a `typesDeclaring` row; a result with no size (an object, a boolean, a number) is the one read. A method
 * that an object calls on itself while it answers counts one read and no size: what it hands the caller is counted once, by the call that left the object. The count is a number of reads,
 * never a time, so the same input gives the same number on every machine.
 *
 * What it is for: a per-call walk of a shared structure shows up as a cross term. Two sizes of the structure (S) and two numbers of calls (M) give four counts; the reads that grow with
 * both, `(r(S2,M2) - r(S2,M1)) - (r(S1,M2) - r(S1,M1))`, are the reads that each extra call makes because the structure is larger. A walk that is memoized or charged once costs a cross term of
 * about zero; a walk that is repeated for each call costs about `(S2 - S1) x (M2 - M1)`.
 */
import { Hierarchy } from "../../../adapters/jvm-php/src/worker/common/hierarchy.js";
import { SupertypeLevels } from "../../../adapters/jvm-php/src/worker/common/graph-levels.js";
import { SymbolIndex } from "../../../adapters/jvm-php/src/worker/common/symbols.js";
import { measureWork } from "./work-meter.js";
import type { ShapeFile } from "./budget-shapes.js";

type Method = (this: unknown, ...args: unknown[]) => unknown;

/** The classes whose methods hand out the shared structures. */
const METERED: readonly { readonly name: string; readonly prototype: object }[] = [Hierarchy, SymbolIndex, SupertypeLevels];

/**
 * The size of what a call hands out: an array counts its elements (a nested array counts its inner arrays too), a set or a map counts its entries, and the table row `typesDeclaring` returns
 * counts its list. Anything else (an object, a number, a string) has no size and counts only the read. Every metered method is measured this way, so a caller that walks what it was handed
 * pays for each element, whichever accessor it came from.
 */
function sizeOf(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + (Array.isArray(item) ? item.length : 1), 0);
  if (value instanceof Set || value instanceof Map) return value.size;
  const list = (value as { readonly list?: unknown } | null | undefined)?.list;
  return Array.isArray(list) ? list.length : 0;
}

/** Runs `run` with the structures metered; returns what it returned and the reads. */
async function metered<T>(run: () => Promise<T>): Promise<{ readonly result: T; readonly reads: number; readonly byMethod: ReadonlyMap<string, number> }> {
  let reads = 0;
  const active = new Set<unknown>();
  const byMethod = new Map<string, number>();
  const restores: (() => void)[] = [];
  for (const type of METERED) {
    const prototype = type.prototype as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(prototype)) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
      if (name === "constructor" || descriptor === undefined || typeof descriptor.value !== "function") continue;
      const original = descriptor.value as Method;
      Object.defineProperty(prototype, name, {
        ...descriptor,
        value: function (this: unknown, ...args: unknown[]): unknown {
          // A method that an object calls on itself while it answers is part of that answer: what it hands the caller is counted at the call that left the object, and each inner call is a read.
          const inside = active.has(this);
          if (!inside) active.add(this);
          let result: unknown;
          try {
            result = original.apply(this, args);
          } finally {
            if (!inside) active.delete(this);
          }
          const taken = 1 + (inside ? 0 : sizeOf(result));
          reads += taken;
          byMethod.set(`${type.name}.${name}`, (byMethod.get(`${type.name}.${name}`) ?? 0) + taken);
          return result;
        },
      });
      restores.push(() => Object.defineProperty(prototype, name, descriptor));
    }
  }
  try {
    const result = await run();
    return { result, reads, byMethod };
  } finally {
    for (const restore of restores) restore();
  }
}

/** The reads and the budget steps of one request, and whether the budget was spent. */
export interface ReadCount {
  readonly reads: number;
  /** The reads of each wrapped method, for a failure message that names the walk. */
  readonly byMethod: ReadonlyMap<string, number>;
  readonly steps: number;
  readonly spent: boolean;
}

export async function countReads(language: "java" | "kotlin" | "php", files: readonly ShapeFile[]): Promise<ReadCount> {
  const { result, reads, byMethod } = await metered(() => measureWork(language, files));
  return { reads, byMethod, steps: result.steps, spent: result.response.diagnostics.some((diagnostic) => diagnostic.message.includes("work budget")) };
}

/** The reads that grow with both the size of the structure and the number of calls (see the header). */
export function crossTerm(counts: { readonly small: readonly [ReadCount, ReadCount]; readonly large: readonly [ReadCount, ReadCount] }, pick: (count: ReadCount) => number = (count) => count.reads): number {
  const [smallFew, smallMany] = counts.small;
  const [largeFew, largeMany] = counts.large;
  return pick(largeMany) - pick(largeFew) - (pick(smallMany) - pick(smallFew));
}
