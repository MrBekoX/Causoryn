import type { SnapshotGraph } from "@causoryn/domain";
import type { ArchitecturePolicy, GuardFinding } from "@causoryn/graph";

import type { CheckFinding, FindingLevel } from "./check-types.js";
import { sanitizeText, toWorkspaceRelativePosix } from "./sanitize.js";

/**
 * Maps architecture guard violations (`findViolations`, the same evaluation as
 * `causoryn_verify_change` and `causoryn_check_architecture`) to check findings.
 */

/** Findings written to the report; the rest is counted in the totals and named in a note. */
export const MAX_ARCHITECTURE_FINDINGS = 1000;
export const ARCHITECTURE_RULE_PREFIX = "causoryn/architecture/";

const LEVELS: Readonly<Record<GuardFinding["severity"], FindingLevel>> = {
  error: "error",
  warning: "warning",
  info: "note",
};

interface EvidenceSpan {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}

/** Evidence id to source span, so a finding can point at the offending import line. */
function evidenceSpans(snapshot: SnapshotGraph): Map<string, EvidenceSpan> {
  const byId = new Map<string, EvidenceSpan>();
  for (const evidence of snapshot.evidence) {
    if (evidence.span === undefined) continue;
    byId.set(evidence.id, {
      path: evidence.span.relativePath,
      startLine: evidence.span.startLine,
      endLine: evidence.span.endLine,
    });
  }
  return byId;
}

/** A path for a message: the validated workspace-relative form, or the module id when the path is not one. */
function displayPath(path: string | undefined, fallback: string): string {
  return (path === undefined ? undefined : toWorkspaceRelativePosix(path)) ?? fallback;
}

function messageOf(finding: GuardFinding, description: string): string {
  if (finding.ruleType === "no-cycles") {
    const members = finding.cycle ?? [finding.from, finding.to];
    return `Dependency cycle among ${String(members.length)} modules (${members.join(" -> ")}). ${description}`;
  }
  const from = displayPath(finding.fromPath, finding.from);
  const to = displayPath(finding.toPath, finding.to);
  return `Forbidden dependency: ${from} depends on ${to}. ${description}`;
}

/**
 * Every violation becomes a finding; nothing is dropped here. The report cap
 * (`MAX_ARCHITECTURE_FINDINGS`, applied by the caller after ordering) decides what is
 * written, so the summary and the exit code count the full list.
 */
export function architectureFindings(
  snapshot: SnapshotGraph,
  policy: ArchitecturePolicy,
  violations: readonly GuardFinding[],
): CheckFinding[] {
  const spans = evidenceSpans(snapshot);
  const descriptions = new Map<string, string>();
  for (const rule of policy.rules) descriptions.set(rule.id, rule.description ?? "");

  const findings: CheckFinding[] = [];
  for (const violation of violations) {
    const description = sanitizeText(descriptions.get(violation.ruleId) ?? "", 300);
    const sourcePath =
      violation.fromPath === undefined ? undefined : toWorkspaceRelativePosix(violation.fromPath);
    let span: EvidenceSpan | undefined;
    if (sourcePath !== undefined) {
      for (const evidenceId of violation.evidenceIds) {
        const candidate = spans.get(evidenceId);
        if (candidate?.path === sourcePath) {
          span = candidate;
          break;
        }
      }
    }
    findings.push({
      ruleId: `${ARCHITECTURE_RULE_PREFIX}${violation.ruleId}`,
      ruleDescription: description.length > 0 ? description : `Architecture rule ${violation.ruleId}.`,
      level: LEVELS[violation.severity],
      message: messageOf(violation, description).trim(),
      ...(sourcePath === undefined
        ? {}
        : {
            location: {
              path: sourcePath,
              ...(span === undefined ? {} : { startLine: span.startLine, endLine: span.endLine }),
            },
          }),
      subject: `${violation.ruleType}|${violation.fromPath ?? violation.from}|${violation.toPath ?? violation.to}|${(violation.cycle ?? []).join(",")}`,
      suppressed: violation.suppressed,
    });
  }
  return findings;
}
