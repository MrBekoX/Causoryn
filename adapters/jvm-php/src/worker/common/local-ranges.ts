/**
 * The local types of one name in one file, ordered for one question: the innermost block that holds an offset. The ranges
 * in which local types are visible are blocks of the syntax tree, so any two are nested or apart; sorted by start, the
 * candidate with the greatest start not after the offset is the innermost one that may hold it, and its `up` link leads
 * to the next enclosing range.
 */
/** What the ordering reads of a declaration: the offsets in which it is visible. */
interface Ranged {
  readonly symbol: { readonly visible?: readonly [from: number, to: number] };
}

export interface LocalRanges<T extends Ranged> {
  readonly entries: readonly T[];
  readonly starts: readonly number[];
  /** Index of the next enclosing range of each entry, or -1. */
  readonly up: readonly number[];
}

function rangeOf(entry: Ranged): readonly [number, number] {
  return entry.symbol.visible ?? [0, 0];
}

/** Orders the local types of one name for `LocalRanges` questions. */
export function orderLocalTypes<T extends Ranged>(candidates: readonly T[]): LocalRanges<T> {
  const entries = [...candidates].sort((left, right) => rangeOf(left)[0] - rangeOf(right)[0]);
  const up: number[] = [];
  const stack: number[] = [];
  entries.forEach((entry, at) => {
    while (stack.length > 0 && rangeOf(entries[stack[stack.length - 1] as number] as T)[1] <= rangeOf(entry)[0]) stack.pop();
    up.push(stack.length === 0 ? -1 : (stack[stack.length - 1] as number));
    stack.push(at);
  });
  return { entries, starts: entries.map((entry) => rangeOf(entry)[0]), up };
}

/** The innermost local type whose range holds `position`, or `undefined`. */
export function innermostLocalType<T extends Ranged>(ranges: LocalRanges<T>, position: number): T | undefined {
  // The last range that starts at or before the offset, or the range around it that does hold the offset.
  let low = 0;
  let high = ranges.starts.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((ranges.starts[middle] as number) <= position) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  while (found >= 0 && position >= rangeOf(ranges.entries[found] as T)[1]) found = ranges.up[found] as number;
  return found < 0 ? undefined : ranges.entries[found];
}
