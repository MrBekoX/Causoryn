import type { GraphNode } from "@causoryn/domain";

import { COVERAGE_MAX_LINE, type CoverageFile, type CoverageReport } from "./coverage-types.js";
import { filePathOf } from "./test-plan-signals.js";
import type { TestPlanCoverageSource } from "./test-plan-types.js";

/**
 * Line/span arithmetic of the coverage signal (WP8 / D21): which lines of a report file belong
 * to a changed node, and which tests reached them. Pure functions over `CoverageFile` data.
 */

/** First index with `values[i] >= target` (values sorted ascending). */
export function lowerBound(values: ArrayLike<number>, target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((values[mid] as number) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * A report file mapped onto a snapshot path. `testIndex` is built on first use: `undefined`
 * means "not built yet", `null` "this file records no per-test lines".
 */
export interface MappedFile {
  readonly reportIndex: number;
  readonly report: CoverageReport;
  readonly file: CoverageFile;
  readonly snapshotPath: string;
  testIndex?: TestLineIndex | null;
}

/** The lines of a changed node that a coverage file can speak about. */
export interface SpanLines {
  readonly path: string;
  readonly first: number;
  readonly last: number;
}

/**
 * Symbols: the span without its declaration line when it has several lines (import-time
 * `def`/`class` lines are reached by every test that imports the module and say nothing about
 * the body). Files: every line.
 */
export function spanOf(node: GraphNode): SpanLines | undefined {
  if (node.kind === "File") return { path: filePathOf(node), first: 1, last: COVERAGE_MAX_LINE };
  const location = node.location;
  if (location === undefined) return undefined;
  const first = location.endLine > location.startLine ? location.startLine + 1 : location.startLine;
  return { path: location.relativePath, first, last: location.endLine };
}

export interface EntryStats {
  readonly mapped: MappedFile;
  readonly executable: number;
  readonly covered: number;
}

/** Executable and reached lines of `span` in one mapped file. */
export function statsOf(mapped: MappedFile, span: SpanLines): EntryStats {
  const lines = mapped.file.lines;
  const from = lowerBound(lines, span.first);
  let executable = 0;
  let covered = 0;
  for (let i = from; i < lines.length && (lines[i] as number) <= span.last; i += 1) {
    executable += 1;
    if ((mapped.file.hits[i] as number) > 0) covered += 1;
  }
  return { mapped, executable, covered };
}

export function sourceOf(stats: EntryStats): TestPlanCoverageSource {
  return {
    reportIndex: stats.mapped.reportIndex,
    format: stats.mapped.report.format,
    file: stats.mapped.snapshotPath,
  };
}

/** The entry with the most reached lines (earlier report wins ties); entries without executable lines never win. */
export function bestOf(entries: readonly EntryStats[]): EntryStats | undefined {
  let best: EntryStats | undefined;
  for (const entry of entries) {
    if (entry.executable === 0) continue;
    if (
      best === undefined ||
      entry.covered > best.covered ||
      (entry.covered === best.covered && entry.mapped.reportIndex < best.mapped.reportIndex)
    ) {
      best = entry;
    }
  }
  return best;
}

/**
 * Per-file index from source line to the tests that reached it: one sorted key per (test, line)
 * pair, `line * stride + testIndex`. A changed node's span is then a binary-searched window of
 * keys, so it only meets tests that intersect it (instead of probing every test of the file).
 * Keys stay exact doubles because lines are bounded by COVERAGE_MAX_LINE and the number of tests
 * by COVERAGE_LIMITS.maxTests (both enforced on input).
 */
export interface TestLineIndex {
  readonly keys: Float64Array;
  readonly stride: number;
  /** Per-test stamp of the last window that listed the test (dedupe without a Set). */
  readonly seen: Uint32Array;
  stamp: number;
}

export function buildTestLineIndex(file: CoverageFile): TestLineIndex | undefined {
  const stride = file.tests.length;
  let total = 0;
  for (const test of file.tests) total += test.coveredLines.length;
  if (total === 0) return undefined;
  const keys = new Float64Array(total);
  let next = 0;
  file.tests.forEach((test, testIndex) => {
    for (const line of test.coveredLines) {
      keys[next] = line * stride + testIndex;
      next += 1;
    }
  });
  keys.sort();
  return { keys, stride, seen: new Uint32Array(stride), stamp: 0 };
}

export function testIndexOf(mapped: MappedFile): TestLineIndex | undefined {
  if (mapped.testIndex === undefined) mapped.testIndex = buildTestLineIndex(mapped.file) ?? null;
  return mapped.testIndex ?? undefined;
}

/** Half-open key range `[from, to)` of the entries whose line lies in `first..last`. */
export function windowOf(index: TestLineIndex, first: number, last: number): { from: number; to: number } {
  const lastLine = Math.min(last, COVERAGE_MAX_LINE);
  return {
    from: lowerBound(index.keys, first * index.stride),
    to: lowerBound(index.keys, (lastLine + 1) * index.stride),
  };
}

/** Distinct test indexes with an entry in the key range, in key order. */
export function testsInWindow(index: TestLineIndex, from: number, to: number): number[] {
  index.stamp += 1;
  const found: number[] = [];
  for (let key = from; key < to; key += 1) {
    const testIndex = (index.keys[key] as number) % index.stride;
    if (index.seen[testIndex] !== index.stamp) {
      index.seen[testIndex] = index.stamp;
      found.push(testIndex);
    }
  }
  return found;
}
