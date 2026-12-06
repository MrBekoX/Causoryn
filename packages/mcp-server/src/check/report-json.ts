import type { CheckReport } from "./check-types.js";
import { safePathOf, sortFindings, sortNotifications, summarize } from "./findings-order.js";
import { sanitizeText } from "./sanitize.js";

/**
 * `--format json`: the same findings as the SARIF output in a small, stable shape for
 * scripts that do not read SARIF. Key order is fixed; there are no timestamps.
 */
export function formatJsonReport(report: CheckReport): string {
  const findings = sortFindings(report.findings).map((finding) => {
    const path = safePathOf(finding);
    const base = {
      ruleId: sanitizeText(finding.ruleId, 200),
      level: finding.level,
      message: sanitizeText(finding.message),
    };
    const location =
      path === undefined || finding.location === undefined
        ? {}
        : {
            location: {
              path,
              ...(finding.location.startLine === undefined ? {} : { startLine: finding.location.startLine }),
              ...(finding.location.endLine === undefined ? {} : { endLine: finding.location.endLine }),
            },
          };
    return { ...base, ...location, suppressed: finding.suppressed };
  });
  const document = {
    tool: { name: report.toolName, version: report.toolVersion },
    summary: summarize(report),
    checks: report.checks.map((entry) => ({ name: entry.name, status: entry.status })),
    findings,
    notifications: sortNotifications(report.notifications).map((notification) => ({
      code: sanitizeText(notification.code, 200),
      level: notification.level,
      message: sanitizeText(notification.message),
    })),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
