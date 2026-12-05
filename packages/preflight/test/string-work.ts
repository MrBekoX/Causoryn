/**
 * Structural work meter for string-scanning code. Wall-clock assertions are flaky on slow CI
 * runners (three operating systems); this counts the characters the common `String.prototype`
 * scanning/copying primitives touch instead, so a quadratic regression is visible as
 * work >> length while a linear implementation stays within a small constant factor.
 *
 * Counted per call (a conservative upper bound of what the engine really touches):
 * - `indexOf` / `includes`: characters between the start position and the match (or the end);
 * - `slice` / `substring`: length of the produced string;
 * - `startsWith`: length of the searched prefix;
 * - `charCodeAt`: 1;
 * - `trim`: length of the receiver.
 *
 * Every call also costs 1, so call-count blowups are visible too. The patches are removed
 * again in a `finally`, whatever `run` does.
 */

type Method = (this: string, ...args: unknown[]) => unknown;
type Cost = (self: string, args: readonly unknown[], result: unknown) => number;

function scanned(self: string, args: readonly unknown[], result: unknown, matchLength: number): number {
  const from = typeof args[1] === "number" && args[1] > 0 ? Math.min(args[1], self.length) : 0;
  const end = typeof result === "number" && result >= 0 ? result + matchLength : self.length;
  return Math.max(end - from, 0) + 1;
}

const COSTS: Readonly<Record<string, Cost>> = {
  indexOf: (self, args, result) => scanned(self, args, result, String(args[0]).length),
  includes: (self, args) => scanned(self, args, -1, 0),
  slice: (_self, _args, result) => String(result).length + 1,
  substring: (_self, _args, result) => String(result).length + 1,
  startsWith: (_self, args) => String(args[0]).length + 1,
  charCodeAt: () => 1,
  trim: (self) => self.length + 1,
};

export interface StringWork<T> {
  readonly value: T;
  readonly work: number;
}

export function measureStringWork<T>(run: () => T): StringWork<T> {
  const proto = String.prototype as unknown as Record<string, Method>;
  const originals = new Map<string, Method>();
  let work = 0;
  for (const [name, cost] of Object.entries(COSTS)) {
    const original = proto[name] as Method;
    originals.set(name, original);
    proto[name] = function patched(this: string, ...args: unknown[]): unknown {
      const result = original.apply(this, args);
      work += cost(this, args, result);
      return result;
    };
  }
  try {
    const value = run();
    return { value, work };
  } finally {
    for (const [name, original] of originals) proto[name] = original;
  }
}
