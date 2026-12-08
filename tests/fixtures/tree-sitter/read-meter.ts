/**
 * A meter of the reads that the call ladder makes of the shared, request-sized structures. Every method of the classes that hand those structures out (the symbol index, the
 * hierarchy and its graph walker) is wrapped for the length of one run: a read counts one, plus the size of the collection the call returns when it is an array (a nested array
 * counts its inner arrays too), a set or a map; an object counts one. The count is a number of reads, never a time, so the same input gives the same number on every machine.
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
 * The methods whose result a caller walks (the levels of a supertype graph): handing one out is not the cost, walking it is, and the walk asks nothing metered, so each element it holds counts
 * as a read. The other accessors hand out a collection that is already kept (and is usually read for its length or its first element), and count one.
 */
const ENUMERATING: ReadonlySet<string> = new Set(["levels"]);

function elementsOf(value: unknown): number {
  return Array.isArray(value) ? value.reduce((sum: number, item) => sum + (Array.isArray(item) ? item.length : 1), 0) : 0;
}

/** Runs `run` with the structures metered; returns what it returned and the reads. */
async function metered<T>(run: () => Promise<T>): Promise<{ readonly result: T; readonly reads: number; readonly byMethod: ReadonlyMap<string, number> }> {
  let reads = 0;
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
          const result = original.apply(this, args);
          const taken = 1 + (ENUMERATING.has(name) ? elementsOf(result) : 0);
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
