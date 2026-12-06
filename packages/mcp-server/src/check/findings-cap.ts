import type { CheckFinding, CheckNotification, FindingLevel, FindingTotals } from "./check-types.js";
import { sortFindings } from "./findings-order.js";

/**
 * The report cap. A check may find more than the report should carry; what is written is
 * capped, but only after ordering - active findings before baseline-suppressed ones and
 * higher levels first - and the totals (summary, exit code) always count the full list.
 */

export const EMPTY_TOTALS: FindingTotals = { errors: 0, warnings: 0, notes: 0, suppressed: 0 };

const LEVEL_RANK: Readonly<Record<FindingLevel, number>> = { error: 0, warning: 1, note: 2 };

/** Active findings per level plus the baseline-suppressed ones. */
export function countFindings(findings: readonly CheckFinding[]): FindingTotals {
  let errors = 0;
  let warnings = 0;
  let notes = 0;
  let suppressed = 0;
  for (const finding of findings) {
    if (finding.suppressed) suppressed += 1;
    else if (finding.level === "error") errors += 1;
    else if (finding.level === "warning") warnings += 1;
    else notes += 1;
  }
  return { errors, warnings, notes, suppressed };
}

export function addTotals(a: FindingTotals, b: FindingTotals): FindingTotals {
  return {
    errors: a.errors + b.errors,
    warnings: a.warnings + b.warnings,
    notes: a.notes + b.notes,
    suppressed: a.suppressed + b.suppressed,
  };
}

export interface CappedFindings {
  /** The findings to write: the first `max` of the severity order. */
  readonly kept: CheckFinding[];
  /** Counts of the findings that are not written. */
  readonly omitted: FindingTotals;
}

/** Keeps the `max` severest findings (active before suppressed, errors before warnings before notes). */
export function capFindings(findings: readonly CheckFinding[], max: number): CappedFindings {
  // sortFindings fixes a deterministic base order; the stable sort below only groups it by severity.
  const ordered = sortFindings(findings).sort(
    (a, b) => Number(a.suppressed) - Number(b.suppressed) || LEVEL_RANK[a.level] - LEVEL_RANK[b.level],
  );
  return { kept: ordered.slice(0, max), omitted: countFindings(ordered.slice(max)) };
}

/** Fixed-template note that findings were left out of the report, and how many per level. */
export function truncatedNote(code: string, label: string, omitted: FindingTotals): CheckNotification {
  const count = omitted.errors + omitted.warnings + omitted.notes + omitted.suppressed;
  return {
    code,
    level: "note",
    message: `The ${label} findings were truncated: ${String(count)} not written (errors: ${String(omitted.errors)}, warnings: ${String(omitted.warnings)}, notes: ${String(omitted.notes)}, suppressed: ${String(omitted.suppressed)}). The summary and the exit code count them.`,
  };
}

/** True when `omitted` holds at least one finding. */
export function hasOmitted(omitted: FindingTotals): boolean {
  return omitted.errors + omitted.warnings + omitted.notes + omitted.suppressed > 0;
}
