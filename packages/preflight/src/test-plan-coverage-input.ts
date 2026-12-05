import { PreflightError } from "./errors.js";
import {
  COVERAGE_FORMATS,
  COVERAGE_LIMITS,
  COVERAGE_MAX_LINE,
  type CoverageFile,
  type CoverageReport,
} from "./coverage-types.js";
import { MAX_COVERAGE_REPORTS } from "./test-plan-types.js";

/**
 * Structural validation of the `coverage` input of `deriveTestPlan` (WP8 / D21). Reports from
 * `parseCoverageReport` always pass; hand-built reports must keep the same invariants the
 * attribution relies on (sorted unique lines, parallel arrays) and the same size bounds as
 * `COVERAGE_LIMITS`, so no report can make the derivation do unbounded work.
 */

function invalid(message: string): PreflightError {
  return new PreflightError("preflight/invalid-input", message);
}

/** Integers in `0..max`; with `ascending`, also strictly increasing (binary search relies on it). */
function isNumberList(values: readonly number[], max: number, ascending: boolean): boolean {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i] as number;
    if (!Number.isInteger(value) || value < 0 || value > max) return false;
    if (ascending && i > 0 && value <= (values[i - 1] as number)) return false;
  }
  return true;
}

/** Entries a file contributes to the report's line-entry budget; -1 when the file is malformed. */
function fileEntries(file: unknown): number {
  if (typeof file !== "object" || file === null) return -1;
  const candidate = file as Partial<CoverageFile>;
  if (typeof candidate.path !== "string" || candidate.path.length === 0) return -1;
  const { lines, hits, tests } = candidate;
  if (!Array.isArray(lines) || !Array.isArray(hits) || !Array.isArray(tests)) return -1;
  if (lines.length !== hits.length || lines.length > COVERAGE_LIMITS.maxLineEntries) return -1;
  if (tests.length > COVERAGE_LIMITS.maxTests) return -1;
  if (!isNumberList(lines, COVERAGE_MAX_LINE, true) || !isNumberList(hits, Number.MAX_SAFE_INTEGER, false)) return -1;
  let entries = lines.length;
  for (const test of tests) {
    if (typeof test !== "object" || test === null || typeof test.test !== "string") return -1;
    const covered = test.coveredLines;
    if (!Array.isArray(covered) || covered.length > COVERAGE_LIMITS.maxLineEntries) return -1;
    if (!isNumberList(covered, COVERAGE_MAX_LINE, true)) return -1;
    entries += covered.length;
  }
  return entries;
}

function isValidReport(report: unknown): report is CoverageReport {
  const candidate = report as Partial<CoverageReport> | null;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !(COVERAGE_FORMATS as readonly string[]).includes(candidate.format as string) ||
    !Array.isArray(candidate.files) ||
    !Array.isArray(candidate.diagnostics) ||
    candidate.files.length > COVERAGE_LIMITS.maxFiles
  ) {
    return false;
  }
  let entries = 0;
  for (const file of candidate.files) {
    const count = fileEntries(file);
    if (count < 0) return false;
    entries += count;
    if (entries > COVERAGE_LIMITS.maxLineEntries) return false;
  }
  return true;
}

/** Validates the `coverage` input; an empty list means "no coverage input". */
export function validateCoverageInput(coverage: unknown): readonly CoverageReport[] {
  if (coverage === undefined) return [];
  if (!Array.isArray(coverage)) throw invalid("coverage must be an array of reports from parseCoverageReport");
  if (coverage.length > MAX_COVERAGE_REPORTS) {
    throw invalid(`coverage accepts at most ${String(MAX_COVERAGE_REPORTS)} reports`);
  }
  for (const report of coverage as unknown[]) {
    if (!isValidReport(report)) {
      throw invalid("coverage entries must be reports produced by parseCoverageReport (within COVERAGE_LIMITS)");
    }
  }
  return coverage as readonly CoverageReport[];
}
