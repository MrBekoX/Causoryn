import type { CheckReport, FindingLevel } from "./check-types.js";

/** `--fail-on` threshold: the lowest level that fails the run, or `none`. */
export type FailOn = FindingLevel | "none";

/**
 * Exit code of a finished run: 1 when an active (not baseline-suppressed) finding sits at
 * or above the threshold, else 0. The decision reads the totals of the FULL finding list,
 * not the findings that were written, so a capped report cannot hide a severe finding.
 * Usage and runtime errors are exit code 2 and never reach this function.
 */
export function exitCodeForReport(report: Pick<CheckReport, "totals">, failOn: FailOn): 0 | 1 {
  if (failOn === "none") return 0;
  const { errors, warnings, notes } = report.totals;
  if (errors > 0) return 1;
  if (failOn === "error") return 0;
  if (warnings > 0) return 1;
  if (failOn === "warning") return 0;
  return notes > 0 ? 1 : 0;
}
