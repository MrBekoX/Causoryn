import type { SnapshotGraph } from "@causoryn/domain";
import {
  analyzeDependencyUsage,
  findDeadCode,
  type DependencyFinding,
  type DependencyUsageResult,
} from "@causoryn/graph";

import type { CheckFinding, CheckNotification, FindingTotals } from "./check-types.js";
import { EMPTY_TOTALS, addTotals, capFindings, hasOmitted, truncatedNote } from "./findings-cap.js";
import type { ManifestSelection } from "./manifest-reader.js";
import { sanitizeText } from "./sanitize.js";

/**
 * `--insights dead-code,dependencies`: maps the WP9b graph insights (`findDeadCode`,
 * `analyzeDependencyUsage`) to check findings. Both insights are heuristic by nature;
 * dead code and unused dependencies are `note`, an import of an undeclared dependency is a
 * `warning`. Languages the graph has no usage edges for are reported as not evaluated, never
 * as clean.
 */

/** Findings written per insight; the rest is counted in the totals and named in a note. */
export const MAX_INSIGHT_FINDINGS = 500;
/** The graph's own ceiling for dependency findings: asked for in full so the cap here sees the severest. */
const GRAPH_DEPENDENCY_CEILING = 1000;
export const DEAD_CODE_RULE_ID = "causoryn/insights/dead-code";
export const UNUSED_DEPENDENCY_RULE_ID = "causoryn/insights/unused-dependency";
export const UNDECLARED_IMPORT_RULE_ID = "causoryn/insights/undeclared-import";
export const UNKNOWN_DEPENDENCY_RULE_ID = "causoryn/insights/unknown-dependency";

export interface InsightResult {
  /** The findings to write (capped). */
  readonly findings: CheckFinding[];
  /** Findings that are not written but are part of the totals. */
  readonly omitted: FindingTotals;
  readonly notifications: CheckNotification[];
  /** False when nothing could be compared (no usable manifest): the check did not run. */
  readonly evaluated: boolean;
}

/** One shared note for manifests left out of the insights (count or size ceiling), or `undefined`. */
export function manifestsSkippedNotification(selection: ManifestSelection): CheckNotification | undefined {
  if (selection.skipped === 0) return undefined;
  return {
    code: "insights-manifests-skipped",
    level: "note",
    message: `${String(selection.skipped)} manifest file(s) were skipped (count or size limit); entry points and dependency usage may be incomplete.`,
  };
}

export function deadCodeInsight(snapshot: SnapshotGraph, selection: ManifestSelection): InsightResult {
  const result = findDeadCode(snapshot, {
    manifests: [...selection.manifests],
    maxResults: MAX_INSIGHT_FINDINGS,
    minConfidence: "medium",
  });
  const findings: CheckFinding[] = result.candidates.map((candidate) => ({
    ruleId: DEAD_CODE_RULE_ID,
    ruleDescription: "A symbol or file that nothing in the analysed workspace appears to use.",
    level: "note",
    message: `${sanitizeText(candidate.kind, 40)} ${sanitizeText(candidate.qualifiedName, 300)} has no incoming usage (confidence: ${candidate.confidence}).`,
    ...(candidate.relativePath === undefined
      ? {}
      : {
          location: {
            path: candidate.relativePath,
            ...(candidate.startLine === undefined ? {} : { startLine: candidate.startLine }),
            ...(candidate.endLine === undefined ? {} : { endLine: candidate.endLine }),
          },
        }),
    subject: `${candidate.kind}|${candidate.relativePath ?? ""}|${candidate.qualifiedName}`,
    suppressed: false,
  }));
  const omitted: FindingTotals = {
    ...EMPTY_TOTALS,
    notes: Math.max(0, result.summary.candidateCount - result.candidates.length),
  };

  const notifications: CheckNotification[] = [];
  const unjudged = result.coverage.filter((entry) => !entry.evaluated).map((entry) => sanitizeText(entry.language, 40));
  if (unjudged.length > 0) {
    notifications.push({
      code: "insights-dead-code-not-evaluated",
      level: "note",
      message: `Dead-code analysis could not judge these languages (the graph has no usage edges for them): ${unjudged.sort().join(", ")}.`,
    });
  }
  if (hasOmitted(omitted)) {
    notifications.push(truncatedNote("insights-dead-code-truncated", "dead-code", omitted));
  }
  if (result.truncatedBy.includes("wildcardBudget")) {
    notifications.push({
      code: "insights-dead-code-entry-points-incomplete",
      level: "note",
      message: "Entry-point matching reached its work budget; some entry points may be missing, so some reported symbols may be in use.",
    });
  }
  return { findings, omitted, notifications, evaluated: true };
}

function dependencyFinding(entry: DependencyFinding): CheckFinding | undefined {
  if (entry.confidence === "low") return undefined;
  const name = sanitizeText(entry.name, 200);
  const manifest = sanitizeText(entry.manifestPath, 300);
  if (entry.kind === "unused-declared") {
    return {
      ruleId: UNUSED_DEPENDENCY_RULE_ID,
      ruleDescription: "A declared dependency that no source file in the workspace imports.",
      level: "note",
      message: `Dependency ${name} is declared in ${manifest} but nothing imports it (confidence: ${entry.confidence}).`,
      location: { path: entry.manifestPath },
      subject: `unused|${entry.manifestPath}|${entry.name}`,
      suppressed: false,
    };
  }
  if (entry.kind === "undeclared-import") {
    return {
      ruleId: UNDECLARED_IMPORT_RULE_ID,
      ruleDescription: "A source file imports a package that no manifest declares.",
      level: "warning",
      message: `Package ${name} is imported by ${String(entry.importers.length)} file(s) but is not declared in ${manifest} (confidence: ${entry.confidence}).`,
      location: { path: entry.importers[0] ?? entry.manifestPath },
      subject: `undeclared|${entry.manifestPath}|${entry.name}`,
      suppressed: false,
    };
  }
  return {
    ruleId: UNKNOWN_DEPENDENCY_RULE_ID,
    ruleDescription: "A dependency whose usage could not be decided.",
    level: "note",
    message: `Usage of ${name} could not be decided from the graph (manifest ${manifest}).`,
    location: { path: entry.manifestPath },
    subject: `unknown|${entry.manifestPath}|${entry.name}`,
    suppressed: false,
  };
}

/** Findings the graph itself left out (its own ceiling), counted from its per-kind summary. */
function graphDropped(result: DependencyUsageResult): FindingTotals {
  const kept = { unused: 0, undeclared: 0, unknown: 0 };
  for (const entry of result.findings) {
    if (entry.kind === "unused-declared") kept.unused += 1;
    else if (entry.kind === "undeclared-import") kept.undeclared += 1;
    else kept.unknown += 1;
  }
  return {
    ...EMPTY_TOTALS,
    warnings: Math.max(0, result.summary.undeclaredImports - kept.undeclared),
    notes:
      Math.max(0, result.summary.unusedDeclared - kept.unused) + Math.max(0, result.summary.unknown - kept.unknown),
  };
}

export function dependencyInsight(snapshot: SnapshotGraph, selection: ManifestSelection): InsightResult {
  if (selection.manifests.length === 0) {
    // "Nothing found" and "everything skipped" are different statements; the shared skipped note says how many.
    const allSkipped = selection.skipped > 0;
    return {
      findings: [],
      omitted: EMPTY_TOTALS,
      evaluated: false,
      notifications: [
        {
          code: allSkipped ? "insights-dependencies-all-skipped" : "insights-dependencies-no-manifest",
          level: "note",
          message: allSkipped
            ? `Dependency analysis was not evaluated: all ${String(selection.skipped)} package manifest(s) were skipped (count or size limit).`
            : "Dependency analysis found no package manifest in the workspace, so nothing was compared.",
        },
      ],
    };
  }
  const result = analyzeDependencyUsage(snapshot, {
    manifests: [...selection.manifests],
    maxFindings: GRAPH_DEPENDENCY_CEILING,
  });
  const mapped = result.findings.flatMap((entry) => {
    const finding = dependencyFinding(entry);
    return finding === undefined ? [] : [finding];
  });
  const capped = capFindings(mapped, MAX_INSIGHT_FINDINGS);
  const omitted = addTotals(capped.omitted, graphDropped(result));

  const notifications: CheckNotification[] = [];
  const unjudged = result.ecosystems.filter((row) => !row.evaluated).map((row) => sanitizeText(row.ecosystem, 40));
  if (unjudged.length > 0) {
    notifications.push({
      code: "insights-dependencies-not-evaluated",
      level: "note",
      message: `Dependency analysis could not judge these ecosystems: ${unjudged.sort().join(", ")}.`,
    });
  }
  if (hasOmitted(omitted)) {
    notifications.push(truncatedNote("insights-dependencies-truncated", "dependency", omitted));
  }
  return { findings: capped.kept, omitted, notifications, evaluated: true };
}
