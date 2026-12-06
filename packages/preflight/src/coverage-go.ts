import { invalidReport, parseNonNegativeInt, type CoverageBuilder, type FileAccumulator } from "./coverage-builder.js";
import { forEachLine } from "./coverage-text.js";
import { COVERAGE_MAX_HITS, isCoverageLine } from "./coverage-types.js";

/**
 * Go cover profile parser: a `mode: set|count|atomic` header, then one block per line:
 * `<import-path>/<file>.go:<startLine>.<startCol>,<endLine>.<endCol> <numStmt> <count>`.
 * Blocks are collected per file and merged with an interval sweep (lines shared by several
 * blocks add up), so repeated or overlapping blocks cost O(blocks log blocks + distinct lines)
 * instead of O(blocks x lines). Every block and every distinct line is charged to the entry
 * budget before any line is written. The profile records no test identity.
 */

/** Longest block accepted; larger ranges are treated as malformed. */
const MAX_BLOCK_LINES = 20_000;
const MODES: ReadonlySet<string> = new Set(["set", "count", "atomic"]);

interface Block {
  readonly startLine: number;
  readonly endLine: number;
  /** Execution count, clamped to COVERAGE_MAX_HITS so sums of up to maxLineEntries blocks stay exact. */
  readonly count: number;
}

interface NamedBlock extends Block {
  readonly name: string;
}

/** "5.1" -> 5 (the line part of "line.column"); -1 when invalid. */
function lineOf(position: string): number {
  const dot = position.indexOf(".");
  if (dot === -1) return -1;
  const column = parseNonNegativeInt(position.slice(dot + 1));
  return column < 0 ? -1 : parseNonNegativeInt(position.slice(0, dot));
}

function parseBlock(line: string): NamedBlock | undefined {
  const lastSpace = line.lastIndexOf(" ");
  if (lastSpace === -1) return undefined;
  const prevSpace = line.lastIndexOf(" ", lastSpace - 1);
  if (prevSpace === -1) return undefined;
  const count = parseNonNegativeInt(line.slice(lastSpace + 1));
  const statements = parseNonNegativeInt(line.slice(prevSpace + 1, lastSpace));
  if (count < 0 || statements < 0) return undefined;
  const location = line.slice(0, prevSpace);
  // The file name may itself contain ':' (Windows drive); the range is after the last one.
  const colon = location.lastIndexOf(":");
  if (colon <= 0) return undefined;
  const range = location.slice(colon + 1);
  const comma = range.indexOf(",");
  if (comma === -1) return undefined;
  const startLine = lineOf(range.slice(0, comma));
  const endLine = lineOf(range.slice(comma + 1));
  if (!isCoverageLine(startLine) || !isCoverageLine(endLine)) return undefined;
  if (endLine < startLine || endLine - startLine + 1 > MAX_BLOCK_LINES) return undefined;
  return { name: location.slice(0, colon), startLine, endLine, count: Math.min(count, COVERAGE_MAX_HITS) };
}

/**
 * Calls `emit(first, last, hits)` for every maximal segment covered by at least one block, in
 * ascending line order; `hits` is the sum of the counts of the blocks covering the segment.
 * Work: two sorts plus one pass over 2 x blocks events.
 */
function sweepBlocks(blocks: readonly Block[], emit: (first: number, last: number, hits: number) => void): void {
  const byStart = [...blocks].sort((a, b) => a.startLine - b.startLine);
  const byEnd = [...blocks].sort((a, b) => a.endLine - b.endLine);
  let opened = 0;
  let closed = 0;
  let active = 0;
  let sum = 0;
  let cursor = 0;
  while (opened < byStart.length || closed < byEnd.length) {
    const nextStart = opened < byStart.length ? (byStart[opened] as Block).startLine : Number.POSITIVE_INFINITY;
    const nextEnd = closed < byEnd.length ? (byEnd[closed] as Block).endLine + 1 : Number.POSITIVE_INFINITY;
    const position = Math.min(nextStart, nextEnd);
    if (active > 0 && position > cursor) emit(cursor, position - 1, Math.min(sum, COVERAGE_MAX_HITS));
    while (opened < byStart.length && (byStart[opened] as Block).startLine === position) {
      active += 1;
      sum += (byStart[opened] as Block).count;
      opened += 1;
    }
    while (closed < byEnd.length && (byEnd[closed] as Block).endLine + 1 === position) {
      active -= 1;
      sum -= (byEnd[closed] as Block).count;
      closed += 1;
    }
    cursor = position;
  }
}

export function parseGoCoverprofile(text: string, builder: CoverageBuilder): void {
  let sawMode = false;
  const accumulators = new Map<string, FileAccumulator | undefined>();
  const blocksByFile = new Map<FileAccumulator, Block[]>();

  forEachLine(text, (line) => {
    if (!sawMode) {
      if (!line.startsWith("mode:") || !MODES.has(line.slice(5).trim())) {
        throw invalidReport("go-coverprofile report must start with a 'mode: set|count|atomic' line");
      }
      sawMode = true;
      return;
    }
    const block = parseBlock(line);
    if (block === undefined) {
      builder.countMalformed();
      return;
    }
    let file = accumulators.get(block.name);
    if (file === undefined && !accumulators.has(block.name)) {
      file = builder.openFile(block.name);
      accumulators.set(block.name, file);
    }
    if (file === undefined) return;
    builder.chargeEntries(1);
    const list = blocksByFile.get(file);
    const stored: Block = { startLine: block.startLine, endLine: block.endLine, count: block.count };
    if (list === undefined) blocksByFile.set(file, [stored]);
    else list.push(stored);
  });

  if (!sawMode) {
    throw invalidReport("go-coverprofile report must start with a 'mode: set|count|atomic' line");
  }
  for (const [file, blocks] of blocksByFile) {
    sweepBlocks(blocks, (first, last, hits) => builder.addLineRange(file, first, last, hits));
  }
}
