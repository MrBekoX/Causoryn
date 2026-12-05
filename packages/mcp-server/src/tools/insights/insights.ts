import {
  analyzeDependencyUsage,
  findComplexityHotspots,
  findDeadCode,
  previewRename,
  previewSafeDelete,
  type ComplexityOptions,
  type DeadCodeOptions,
  type DependencyOptions,
  type RenameOptions,
  type SafeDeleteOptions,
} from "@causoryn/graph";

import { throwIfCallCancelled } from "../../call-scope.js";
import type { Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import {
  finishInsightsEnvelope,
  prepareInsightsCall,
  type InsightsCallBase,
} from "../shared/insights-call.js";
import { runInsights } from "../shared/insights-errors.js";
import type { DataOf } from "../shared/readonly-data.js";
import type { ServiceDeps } from "../shared/service-deps.js";
import {
  DEPENDENCY_DEFAULT_MAX_FINDINGS,
  INSIGHT_LISTED_ITEMS_CEILING,
  MAX_UNMATCHED_ENTRY_CHARS,
  type ComplexityDataSchema,
  type DeadCodeDataSchema,
  type DeletePreviewDataSchema,
  type DependenciesDataSchema,
  type ManifestReadDataSchema,
  type RenamePreviewDataSchema,
} from "./data-schemas.js";
import { readWorkspaceManifests, type ManifestRead } from "./manifests.js";
import { INSIGHTS_PARAMETERS, type InsightsToolInput } from "./schemas.js";
import { refactorTargetError } from "./target-errors.js";

const TOOL_NAME = "causoryn_insights";

const DEAD_CODE_NOTICE =
  "Candidates only, not proof of dead code: the graph cannot see dynamic dispatch, reflection, framework wiring, generated code or consumers outside this workspace. Confidence and the per-language coverage say how much was judged. Verify before deleting.";
const DEPENDENCIES_NOTICE =
  "Compares the packages the manifests declare with the imports the graph recorded; a name the graph cannot map to a package stays unknown. Dependencies used only by build tooling, scripts, tests or runtime loading can look unused.";
const DEPENDENCIES_NOT_EVALUATED_NOTICE =
  "No supported manifest could be read, so dependency usage was not evaluated (no manifest found or readable).";
const RENAME_NOTICE =
  "Preview only: this does not edit or rename anything. Sites come from the graph; dynamic uses, string references and consumers outside this workspace are invisible, so review every site and every possible site yourself.";
const DELETE_NOTICE =
  "Preview only: nothing is deleted. no_known_usage means the graph found no usage, which is not a guarantee: dynamic use, reflection, framework wiring and consumers outside this workspace are invisible to it.";
const NO_MANIFEST_WARNING =
  "no supported manifest (package.json, *.csproj, pyproject.toml, requirements*.txt, go.mod, Cargo.toml) could be read; dependency usage was not evaluated";
const COMPLEXITY_NOTICE =
  "Cyclomatic complexity is a metric, not a quality verdict: it counts decision points (1 plus branches, loops, case labels, catch clauses and short-circuit operators) in a function's own body, and a high value is a prompt to look, not a defect. Counting rules per language are in docs/language-analyzers.md.";
/** Fixed text: the count of affected functions is in `totals.functionsWithoutMetric`. */
export const COMPLEXITY_NO_METRIC_WARNING =
  "some functions, methods or tests in scope have no cyclomatic value (declarations without a body, a language whose analyzer does not count it, or a snapshot built before the metric existed); they are counted in totals.functionsWithoutMetric and never listed as a zero, so re-index the workspace to refresh the snapshot";

const RESOLVED_RENAME_STATUSES = ["ok", "invalid-name", "unsupported-kind", "conflicting"] as const;
type ResolvedRenameStatus = (typeof RESOLVED_RENAME_STATUSES)[number];

function isResolvedRenameStatus(status: string): status is ResolvedRenameStatus {
  return (RESOLVED_RENAME_STATUSES as readonly string[]).includes(status);
}

function manifestData(read: ManifestRead): DataOf<typeof ManifestReadDataSchema> {
  const skipped =
    read.skipped.unreadable +
    read.skipped.tooLarge +
    read.skipped.overLimit +
    read.skipped.overBudget +
    read.skipped.pathTooLong;
  return {
    found: read.found,
    read: read.manifests.length,
    skipped,
    skippedBy: read.skipped,
    paths: read.manifests.map((manifest) => manifest.relativePath),
  };
}

function truncationWarning(what: string, truncatedBy: readonly string[]): string[] {
  return truncatedBy.length === 0
    ? []
    : [`the ${what} list is truncated (${truncatedBy.join(", ")}); it is incomplete`];
}

type Context = InsightsCallBase<InsightsToolInput>;

/** Ends a string at `max` characters with `...` (never inside a surrogate pair); shorter strings are kept. */
function clipEntry(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max - 3;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}...`;
}

/**
 * The entry points the analysis could not match come out of workspace manifests, which are
 * untrusted: each is echoed clipped, the library's own total stays as it is, and the number
 * of clipped strings is returned so the result says it was cut.
 */
function boundedEntryPoints(
  entryPoints: ReturnType<typeof findDeadCode>["entryPoints"],
): { readonly value: DataOf<typeof DeadCodeDataSchema>["entryPoints"]; readonly clipped: number } {
  let clipped = 0;
  const unmatched = entryPoints.unmatched.map((row) => {
    const entry = clipEntry(row.entry, MAX_UNMATCHED_ENTRY_CHARS);
    if (entry !== row.entry) clipped += 1;
    return { manifestPath: row.manifestPath, entry };
  });
  return { value: { ...entryPoints, unmatched }, clipped };
}

async function deadCode(ctx: Context): Promise<Envelope> {
  const { input } = ctx;
  const manifests = await readWorkspaceManifests(ctx.deps, ctx.root, ctx.workspaceId);
  throwIfCallCancelled();
  const options: DeadCodeOptions = {
    manifests: [...manifests.manifests],
    ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
    ...(input.minConfidence === undefined ? {} : { minConfidence: input.minConfidence }),
    ...(input.includeSymbols === undefined ? {} : { includeSymbols: input.includeSymbols }),
    ...(input.includeFiles === undefined ? {} : { includeFiles: input.includeFiles }),
    ...(input.entryPoints === undefined ? {} : { entryPoints: [...input.entryPoints] }),
  };
  const result = runInsights(ctx.deps.logger, () => findDeadCode(ctx.read.snapshot, options));
  const entryPoints = boundedEntryPoints(result.entryPoints);
  const data: DataOf<typeof DeadCodeDataSchema> = {
    mode: "dead_code",
    snapshotId: result.snapshotId,
    notice: DEAD_CODE_NOTICE,
    candidates: result.candidates,
    testOnly: result.testOnly,
    summary: result.summary,
    coverage: result.coverage,
    entryPoints: entryPoints.value,
    manifests: manifestData(manifests),
    truncated: result.truncated,
    truncatedBy: result.truncatedBy,
    limits: result.limits,
    rationales: result.rationales,
    rationaleCount: result.rationaleCount,
  };
  const notEvaluated = result.coverage
    .filter((row) => !row.evaluated)
    .map((row) => `dead-code analysis did not evaluate ${row.language}: ${row.note}`);
  const clippedWarning =
    entryPoints.clipped === 0
      ? []
      : [
          `${String(entryPoints.clipped)} unmatched entry point string(s) from the manifests were clipped to ${String(MAX_UNMATCHED_ENTRY_CHARS)} characters`,
        ];
  const warnings = [
    ...manifests.warnings,
    ...notEvaluated,
    ...truncationWarning("candidate", result.truncatedBy),
    ...clippedWarning,
  ];
  return finishInsightsEnvelope(ctx, data, warnings, manifests.found > manifests.manifests.length);
}

async function dependencies(ctx: Context): Promise<Envelope> {
  const { input } = ctx;
  const manifests = await readWorkspaceManifests(ctx.deps, ctx.root, ctx.workspaceId);
  throwIfCallCancelled();
  if (manifests.manifests.length === 0) {
    const empty: DataOf<typeof DependenciesDataSchema> = {
      mode: "dependencies",
      snapshotId: ctx.read.snapshot.meta.id,
      notice: DEPENDENCIES_NOT_EVALUATED_NOTICE,
      evaluated: false,
      findings: [],
      ecosystems: [],
      summary: { totalFindings: 0, unusedDeclared: 0, undeclaredImports: 0, unknown: 0 },
      manifests: manifestData(manifests),
      truncated: false,
      truncatedBy: [],
      limits: {
        maxFindings: input.maxFindings ?? DEPENDENCY_DEFAULT_MAX_FINDINGS,
        maxListedItems: INSIGHT_LISTED_ITEMS_CEILING,
      },
      rationales: [],
      rationaleCount: 0,
    };
    return finishInsightsEnvelope(ctx, empty, [NO_MANIFEST_WARNING, ...manifests.warnings], true);
  }
  const options: DependencyOptions = {
    manifests: [...manifests.manifests],
    ...(input.maxFindings === undefined ? {} : { maxFindings: input.maxFindings }),
  };
  const result = runInsights(ctx.deps.logger, () => analyzeDependencyUsage(ctx.read.snapshot, options));
  const data: DataOf<typeof DependenciesDataSchema> = {
    mode: "dependencies",
    snapshotId: result.snapshotId,
    notice: DEPENDENCIES_NOTICE,
    evaluated: true,
    findings: result.findings,
    ecosystems: result.ecosystems,
    summary: result.summary,
    manifests: manifestData(manifests),
    truncated: result.truncated,
    truncatedBy: result.truncatedBy,
    limits: result.limits,
    rationales: result.rationales,
    rationaleCount: result.rationaleCount,
  };
  const notEvaluated = result.ecosystems
    .filter((row) => !row.evaluated)
    .map((row) => `dependency usage did not evaluate ${row.ecosystem}: ${row.note}`);
  const warnings = [...manifests.warnings, ...notEvaluated, ...truncationWarning("finding", result.truncatedBy)];
  return finishInsightsEnvelope(ctx, data, warnings, manifests.found > manifests.manifests.length);
}

function renamePreview(ctx: Context): Envelope {
  const { input } = ctx;
  const symbol = input.symbol ?? "";
  const options: RenameOptions = {
    symbol,
    newName: input.newName ?? "",
    ...(input.maxSites === undefined ? {} : { maxSites: input.maxSites }),
  };
  const result = runInsights(ctx.deps.logger, () => previewRename(ctx.read.snapshot, options));
  const targetError = refactorTargetError(result, ctx.read.snapshot, symbol);
  if (targetError !== undefined) throw targetError;
  if (!isResolvedRenameStatus(result.status)) {
    ctx.deps.logger(`insights rename preview returned an unexpected status ${result.status}`);
    throw new CausorynToolError("INTERNAL_ERROR", "Unexpected internal error; see the server logs for details");
  }
  const data: DataOf<typeof RenamePreviewDataSchema> = {
    mode: "rename_preview",
    snapshotId: result.snapshotId,
    notice: RENAME_NOTICE,
    status: result.status,
    ...(result.target === undefined ? {} : { target: result.target }),
    newName: result.newName,
    ...(result.newQualifiedName === undefined ? {} : { newQualifiedName: result.newQualifiedName }),
    conflicts: result.conflicts,
    files: result.files,
    possibleSites: result.possibleSites,
    unlocated: result.unlocated,
    summary: result.summary,
    warnings: result.warnings,
    truncated: result.truncated,
    truncatedBy: result.truncatedBy,
    limits: result.limits,
  };
  return finishInsightsEnvelope(ctx, data, truncationWarning("site", result.truncatedBy));
}

function deletePreview(ctx: Context): Envelope {
  const { input } = ctx;
  const symbol = input.symbol ?? "";
  const options: SafeDeleteOptions = {
    symbol,
    ...(input.maxSites === undefined ? {} : { maxSites: input.maxSites }),
    ...(input.includeImpact === undefined ? {} : { includeImpact: input.includeImpact }),
  };
  const result = runInsights(ctx.deps.logger, () => previewSafeDelete(ctx.read.snapshot, options));
  const targetError = refactorTargetError(result, ctx.read.snapshot, symbol);
  if (targetError !== undefined) throw targetError;
  const data: DataOf<typeof DeletePreviewDataSchema> = {
    mode: "delete_preview",
    snapshotId: result.snapshotId,
    notice: DELETE_NOTICE,
    // The library's "safe" only means no usage edge was found; the tool never says "safe".
    verdict: result.verdict === "safe" ? "no_known_usage" : result.verdict,
    reasons: result.reasons,
    ...(result.target === undefined ? {} : { target: result.target }),
    subtreeNodeCount: result.subtreeNodeCount,
    blockingUsages: result.blockingUsages,
    testOnlyUsages: result.testOnlyUsages,
    possibleUsages: result.possibleUsages,
    unlocated: result.unlocated,
    ...(result.impact === undefined ? {} : { impact: result.impact }),
    summary: result.summary,
    warnings: result.warnings,
    truncated: result.truncated,
    truncatedBy: result.truncatedBy,
    limits: result.limits,
  };
  return finishInsightsEnvelope(ctx, data, truncationWarning("site", result.truncatedBy));
}

function complexity(ctx: Context): Envelope {
  const { input } = ctx;
  const options: ComplexityOptions = {
    ...(input.minCyclomatic === undefined ? {} : { minCyclomatic: input.minCyclomatic }),
    ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
  };
  const result = runInsights(ctx.deps.logger, () => findComplexityHotspots(ctx.read.snapshot, options));
  const data: DataOf<typeof ComplexityDataSchema> = {
    mode: "complexity",
    snapshotId: result.snapshotId,
    notice: COMPLEXITY_NOTICE,
    rows: result.rows,
    totals: result.totals,
    truncated: result.truncated,
    truncatedBy: result.truncatedBy,
    limits: result.limits,
  };
  const warnings = [
    ...(result.totals.functionsWithoutMetric > 0 ? [COMPLEXITY_NO_METRIC_WARNING] : []),
    ...truncationWarning("complexity", result.truncatedBy),
  ];
  return finishInsightsEnvelope(ctx, data, warnings);
}

/**
 * `causoryn_insights`: graph insights over the latest published snapshot. Read-only:
 * the only file reads are the bounded manifest reads of `readWorkspaceManifests`.
 * The call scope is checked at the phase boundaries (before the guard, after the
 * snapshot, after the manifest reads).
 */
export async function insightsTool(
  deps: ServiceDeps,
  requestId: string,
  input: InsightsToolInput,
): Promise<Envelope> {
  const ctx: Context = prepareInsightsCall(TOOL_NAME, deps, requestId, input, INSIGHTS_PARAMETERS);
  switch (input.mode) {
    case "dead_code":
      return deadCode(ctx);
    case "dependencies":
      return dependencies(ctx);
    case "rename_preview":
      return renamePreview(ctx);
    case "delete_preview":
      return deletePreview(ctx);
    case "complexity":
      return complexity(ctx);
  }
}
