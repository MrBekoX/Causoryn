/**
 * Report model of `causoryn check` (Ring 3). Findings and notifications are plain data;
 * the SARIF, text and JSON writers are pure functions of a `CheckReport`.
 */

/** Severity of a finding; maps 1:1 to the SARIF result levels error, warning and note. */
export type FindingLevel = "error" | "warning" | "note";

export interface CheckLocation {
  /** Workspace-relative POSIX path (validated again by every writer). */
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

export interface CheckFinding {
  /** Stable rule id, e.g. `causoryn/architecture/<policy rule id>`. */
  readonly ruleId: string;
  readonly ruleDescription: string;
  readonly level: FindingLevel;
  readonly message: string;
  readonly location?: CheckLocation;
  /**
   * Stable identity of the finding, hashed into `partialFingerprints`. Built from paths
   * and qualified names, never from line numbers, so a finding that only moves keeps
   * its fingerprint.
   */
  readonly subject: string;
  /** Matched by a baseline suppression: reported, never counted toward the exit code. */
  readonly suppressed: boolean;
}

/** An honest statement about coverage or trust, written from a fixed template. */
export interface CheckNotification {
  /** Stable machine id, e.g. `rules-untrusted-working-tree`. */
  readonly code: string;
  readonly level: FindingLevel;
  readonly message: string;
}

export type CheckName = "architecture" | "contracts" | "dead-code" | "dependencies";

export type CheckStatus = "evaluated" | "not_evaluated" | "not_requested";

export interface CheckStatusEntry {
  readonly name: CheckName;
  readonly status: CheckStatus;
}

/** Active findings per level plus baseline-suppressed ones. */
export interface FindingTotals {
  readonly errors: number;
  readonly warnings: number;
  readonly notes: number;
  readonly suppressed: number;
}

export interface CheckReport {
  readonly toolName: string;
  readonly toolVersion: string;
  /** The findings that are written (capped, severest first); a notification says how many were left out. */
  readonly findings: readonly CheckFinding[];
  /** Counts over the FULL finding list, written or not: the summary and the exit code read these. */
  readonly totals: FindingTotals;
  readonly notifications: readonly CheckNotification[];
  readonly checks: readonly CheckStatusEntry[];
}
