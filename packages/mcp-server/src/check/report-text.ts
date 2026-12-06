import type { CheckFinding, CheckReport } from "./check-types.js";
import { safePathOf, sortFindings, sortNotifications, summarize } from "./findings-order.js";
import { sanitizeText } from "./sanitize.js";

function locationOf(finding: CheckFinding): string {
  const path = safePathOf(finding);
  if (path === undefined) return "-";
  const line = finding.location?.startLine;
  return line === undefined ? path : `${path}:${String(line)}`;
}

/**
 * Human-readable report (the default `--format text`): one line per finding, one line per
 * notification, then a machine-greppable summary. Deterministic and escape-free.
 */
export function formatTextReport(report: CheckReport): string {
  const lines: string[] = [];
  for (const finding of sortFindings(report.findings)) {
    const suffix = finding.suppressed ? " [suppressed]" : "";
    lines.push(
      `${finding.level} ${sanitizeText(finding.ruleId, 200)} ${locationOf(finding)} ${sanitizeText(finding.message)}${suffix}`,
    );
  }
  for (const notification of sortNotifications(report.notifications)) {
    lines.push(
      `[${notification.level}] ${sanitizeText(notification.code, 200)}: ${sanitizeText(notification.message)}`,
    );
  }
  const summary = summarize(report);
  lines.push(
    `Summary: findings=${String(summary.findings)} errors=${String(summary.errors)} warnings=${String(summary.warnings)} notes=${String(summary.notes)} suppressed=${String(summary.suppressed)}`,
  );
  return `${lines.join("\n")}\n`;
}
