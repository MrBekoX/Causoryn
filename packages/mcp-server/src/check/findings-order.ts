import { createHash } from "node:crypto";

import type { CheckFinding, CheckNotification, CheckReport } from "./check-types.js";
import { toWorkspaceRelativePosix } from "./sanitize.js";

/**
 * Deterministic ordering, fingerprints and counts shared by every report writer, so the
 * SARIF, text and JSON outputs list the same findings in the same order.
 */

/** sha256 of the rule id and the stable subject; the line number is deliberately not part of it. */
export function fingerprintOf(finding: CheckFinding): string {
  return createHash("sha256").update(`${finding.ruleId}\n${finding.subject}`).digest("hex");
}

/** The report path of a finding: a validated workspace-relative path, or `undefined`. */
export function safePathOf(finding: CheckFinding): string | undefined {
  return finding.location === undefined ? undefined : toWorkspaceRelativePosix(finding.location.path);
}

/** Code-unit string order: the one comparator every check module sorts with (locale-independent). */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorted by (path, line, rule id, fingerprint, message); findings without a location come first. */
export function sortFindings(findings: readonly CheckFinding[]): CheckFinding[] {
  const keyed = findings.map((finding) => ({
    finding,
    path: safePathOf(finding) ?? "",
    line: finding.location?.startLine ?? 0,
    fingerprint: fingerprintOf(finding),
  }));
  keyed.sort(
    (a, b) =>
      compareStrings(a.path, b.path) ||
      a.line - b.line ||
      compareStrings(a.finding.ruleId, b.finding.ruleId) ||
      compareStrings(a.fingerprint, b.fingerprint) ||
      compareStrings(a.finding.message, b.finding.message),
  );
  return keyed.map((entry) => entry.finding);
}

export function sortNotifications(notifications: readonly CheckNotification[]): CheckNotification[] {
  return [...notifications].sort(
    (a, b) => compareStrings(a.code, b.code) || compareStrings(a.message, b.message),
  );
}

export interface ReportSummary {
  readonly findings: number;
  readonly errors: number;
  readonly warnings: number;
  readonly notes: number;
  readonly suppressed: number;
}

/**
 * Counts of the active (not baseline-suppressed) findings per level, plus the suppressed
 * count. They come from the totals of the FULL finding list, so a report that wrote only
 * part of its findings still states, and fails on, all of them.
 */
export function summarize(report: Pick<CheckReport, "totals">): ReportSummary {
  const { errors, warnings, notes, suppressed } = report.totals;
  return { findings: errors + warnings + notes, errors, warnings, notes, suppressed };
}
