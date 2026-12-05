/**
 * Shared types and helpers of the git-history and ownership insight engines
 * (`insights-git-history.ts`, `insights-churn.ts`, `insights-coupling.ts`,
 * `insights-ownership.ts`).
 *
 * Library level only: nothing here is wired to an MCP tool or CLI yet. Every
 * engine is a pure function of its inputs; the only I/O is the injected
 * `GitReader` port. Results never contain author names or e-mail addresses
 * and never read the wall clock, so equal inputs give byte-identical output.
 */
import type { z } from "zod";

import { GraphRepositoryError } from "@causoryn/domain/ports";

import { compareStrings } from "./compare-types.js";

/** Longest repository-relative path an engine accepts or reports. */
export const INSIGHT_MAX_PATH_LENGTH = 1024;

/** Newest-first commit ids kept as evidence per file or pair unless the options say otherwise. */
export const INSIGHT_DEFAULT_EVIDENCE_COMMITS = 5;

/** Hard ceiling of the per-entry evidence commit list. */
export const INSIGHT_MAX_EVIDENCE_COMMITS = 20;

/** One file as seen by a history engine: counts only, never an identity. */
export interface HistoryFileChange {
  /** Path at the tip commit (renames already followed), `/`-separated. */
  readonly path: string;
  /** Added lines; `null` for a binary file. */
  readonly added: number | null;
  /** Removed lines; `null` for a binary file. */
  readonly removed: number | null;
}

/** One change set of the analysed window. */
export interface HistoryCommit {
  /** Full commit id (evidence). */
  readonly id: string;
  /** Committer time, Unix seconds. */
  readonly time: number;
  /**
   * Opaque ordinal of the distinct author in this window (`null` when authors
   * were not requested). The identity itself never leaves the parser.
   */
  readonly author: number | null;
  /** Files of the change set (empty when `massChange`). */
  readonly files: readonly HistoryFileChange[];
  /** Number of files git reported for the commit, including dropped ones. */
  readonly fileCount: number;
  /** True when the commit touched more files than the mass-change threshold. */
  readonly massChange: boolean;
}

/** Honest truncation / skip report shared by every engine. */
export interface InsightLimits {
  /** True when the result covers less than everything the inputs described. */
  readonly truncated: boolean;
  /** Which bounds cut the result, sorted. */
  readonly truncatedBy: readonly string[];
  /** Counts of inputs that were dropped, by reason (zero entries are kept for stable shape). */
  readonly skipped: Readonly<Record<string, number>>;
  /** Plain-English caveats that apply to the whole result. */
  readonly notes: readonly string[];
}

/**
 * Validates caller options against a strict Zod schema (defaults filled in,
 * unknown keys rejected) and reports the first issue as `insights/invalid-options`.
 */
export function parseInsightOptions<Schema extends z.ZodType>(
  schema: Schema,
  rawOptions: unknown,
  label: string,
): z.output<Schema> {
  const parsed = schema.safeParse(rawOptions ?? {});
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue === undefined || issue.path.length === 0 ? "options" : issue.path.join(".");
  throw new GraphRepositoryError(
    "insights/invalid-options",
    `Invalid ${label} options: ${where}: ${issue?.message ?? parsed.error.message}`,
  );
}

/** True when `char` (a UTF-16 code unit) is an ASCII letter. */
function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * True when `value` is a safe repository-relative path as git prints it with
 * `-z`: non-empty, bounded, `/`-separated, no control characters or backslash,
 * not absolute (no leading `/`, no drive letter), no empty, `.` or `..` segment.
 * Linear time; no RegExp.
 */
export function isSafeRepositoryPath(value: string): boolean {
  const length = value.length;
  if (length === 0 || length > INSIGHT_MAX_PATH_LENGTH) return false;
  if (value.charCodeAt(0) === 47) return false;
  if (length >= 2 && value.charCodeAt(1) === 58 && isAsciiLetter(value.charCodeAt(0))) return false;
  let segmentStart = 0;
  for (let index = 0; index <= length; index += 1) {
    const code = index < length ? value.charCodeAt(index) : 47;
    if (code < 0x20 || code === 0x7f || code === 92) return false;
    if (code === 47) {
      const segmentLength = index - segmentStart;
      if (segmentLength === 0) return false;
      if (segmentLength === 1 && value.charCodeAt(segmentStart) === 46) return false;
      if (
        segmentLength === 2 &&
        value.charCodeAt(segmentStart) === 46 &&
        value.charCodeAt(segmentStart + 1) === 46
      ) {
        return false;
      }
      segmentStart = index + 1;
    }
  }
  return true;
}

/**
 * Normalises a caller-supplied (snapshot) path to the form git prints:
 * backslashes become `/`, leading `./` is removed. Returns `undefined` when the
 * result is not a safe repository path.
 */
export function normalizeInsightPath(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  let value = raw.includes("\\") ? raw.split("\\").join("/") : raw;
  while (value.startsWith("./")) value = value.slice(2);
  return isSafeRepositoryPath(value) ? value : undefined;
}

/** Unix seconds as an ISO 8601 UTC string (`2024-01-04T10:00:00.000Z`). */
export function isoFromSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** Rounds to `digits` decimals (deterministic across platforms for the magnitudes used here). */
export function roundInsight(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Builds an `InsightLimits` with sorted `truncatedBy` and notes kept in insertion order. */
export function buildInsightLimits(input: {
  readonly truncatedBy: Iterable<string>;
  readonly skipped: Readonly<Record<string, number>>;
  readonly notes: readonly string[];
}): InsightLimits {
  const truncatedBy = [...new Set(input.truncatedBy)].sort(compareStrings);
  return {
    truncated: truncatedBy.length > 0,
    truncatedBy,
    skipped: input.skipped,
    notes: input.notes,
  };
}
