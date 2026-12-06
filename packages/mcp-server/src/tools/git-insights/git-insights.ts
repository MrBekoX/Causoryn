import type { GitReader } from "@causoryn/domain/ports";
import {
  collectSnapshotFileMetrics,
  computeChangeCoupling,
  computeChurnHotspots,
  readCodeownersOwnership,
  readGitHistory,
  type ChurnOptions,
  type CouplingOptions,
  type GitHistoryOptions,
  type InsightLimits,
  type OwnershipOptions,
  type SnapshotFileMetric,
} from "@causoryn/graph";

import { throwIfCallCancelled } from "../../call-scope.js";
import { createGitReader } from "../../composition/index.js";
import type { Envelope } from "../../envelope.js";
import {
  finishInsightsEnvelope,
  prepareInsightsCall,
  type InsightsCallBase,
} from "../shared/insights-call.js";
import { runInsightsAsync } from "../shared/insights-errors.js";
import type { DataOf } from "../shared/readonly-data.js";
import type { ServiceDeps } from "../shared/service-deps.js";
import type { ChurnDataSchema, CouplingDataSchema, OwnershipDataSchema } from "./data-schemas.js";
import { GIT_INSIGHTS_PARAMETERS, type GitInsightsToolInput } from "./schemas.js";

const TOOL_NAME = "causoryn_git_insights";
const DEFAULT_REF = "HEAD";
/** Plain-English caveats from the libraries are shown as warnings too; this many at most. */
const MAX_NOTE_WARNINGS = 10;

const SCOPE_NOTICE =
  "Read from the git history of the ref, limited to the files of the latest published snapshot; the snapshot can be newer or older than the ref, and files that were renamed or deleted in the window may be missing.";
const CHURN_NOTICE = `Churn counts how often a file changed, not how well it works: it is a hint about where change concentrates. ${SCOPE_NOTICE} Authors are counted, never named.`;
const COUPLING_NOTICE = `Change coupling shows files that changed together in the same commits; it is correlation, not a dependency. ${SCOPE_NOTICE} Very large commits are ignored.`;
const OWNERSHIP_NOTICE =
  "Owners are exactly what the CODEOWNERS file declares for each file (the last matching rule wins); nothing is inferred from git authors. A file listed as unowned has no matching rule, or a rule that clears its owners.";

export interface GitInsightsOptions {
  /** Injected for tests; the tool uses the hardened read-only git launcher by default. */
  readonly gitReader?: GitReader;
}

interface Context extends InsightsCallBase<GitInsightsToolInput> {
  readonly gitReader: GitReader;
  readonly ref: string;
}

function limitFields(limits: InsightLimits): {
  truncated: boolean;
  truncatedBy: readonly string[];
  skipped: Readonly<Record<string, number>>;
  notes: readonly string[];
} {
  return {
    truncated: limits.truncated,
    truncatedBy: limits.truncatedBy,
    skipped: limits.skipped,
    notes: limits.notes,
  };
}

function limitWarnings(what: string, limits: InsightLimits): string[] {
  const warnings: string[] = [];
  if (limits.truncated) {
    warnings.push(`the ${what} result is truncated (${limits.truncatedBy.join(", ")}); it is incomplete`);
  }
  warnings.push(...limits.notes.slice(0, MAX_NOTE_WARNINGS));
  return warnings;
}

function historyOptions(input: GitInsightsToolInput): GitHistoryOptions {
  return {
    ...(input.maxCommits === undefined ? {} : { maxCommits: input.maxCommits }),
    ...(input.maxAgeDays === undefined ? {} : { maxAgeDays: input.maxAgeDays }),
    ...(input.mergePolicy === undefined ? {} : { mergePolicy: input.mergePolicy }),
  };
}

function snapshotPathsOf(files: readonly SnapshotFileMetric[]): string[] {
  return files.map((file) => file.path);
}

/** Symbol counts from the snapshot; with `sizeProxy: "bytes"` the inventory's file sizes are added. */
function fileMetrics(ctx: Context): SnapshotFileMetric[] {
  const metrics = collectSnapshotFileMetrics(ctx.read.snapshot);
  if (ctx.input.sizeProxy !== "bytes") return metrics;
  const sizes = new Map<string, number>();
  for (const file of ctx.deps.repository.listFiles(ctx.workspaceId)) {
    sizes.set(file.relativePath.split("\\").join("/"), file.sizeBytes);
  }
  return metrics.map((metric) => {
    const sizeBytes = sizes.get(metric.path);
    return sizeBytes === undefined ? metric : { ...metric, sizeBytes };
  });
}

async function churn(ctx: Context): Promise<Envelope> {
  const { input } = ctx;
  const metrics = fileMetrics(ctx);
  const options: ChurnOptions = {
    ...(input.minRevisions === undefined ? {} : { minRevisions: input.minRevisions }),
    ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
    ...(input.sizeProxy === undefined ? {} : { sizeProxy: input.sizeProxy }),
  };
  const report = await runInsightsAsync(ctx.deps.logger, async () => {
    const history = await readGitHistory(ctx.gitReader, ctx.root, ctx.ref, historyOptions(input));
    throwIfCallCancelled();
    return computeChurnHotspots(history, metrics, options);
  });
  const data: DataOf<typeof ChurnDataSchema> = {
    mode: "churn",
    snapshotId: ctx.read.snapshot.meta.id,
    notice: CHURN_NOTICE,
    commit: report.commit,
    ref: ctx.ref,
    window: report.window,
    sizeProxy: report.sizeProxy,
    files: report.files,
    totals: report.totals,
    ...limitFields(report.limits),
  };
  return finishInsightsEnvelope(ctx, data, limitWarnings("churn", report.limits));
}

async function coupling(ctx: Context): Promise<Envelope> {
  const { input } = ctx;
  const metrics = fileMetrics(ctx);
  const options: CouplingOptions = {
    ...(input.minRevisions === undefined ? {} : { minRevisions: input.minRevisions }),
    ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
    ...(input.minSharedRevisions === undefined ? {} : { minSharedRevisions: input.minSharedRevisions }),
    ...(input.minDegree === undefined ? {} : { minDegree: input.minDegree }),
    ...(input.maxChangeSetSize === undefined ? {} : { maxChangeSetSize: input.maxChangeSetSize }),
  };
  const report = await runInsightsAsync(ctx.deps.logger, async () => {
    const history = await readGitHistory(ctx.gitReader, ctx.root, ctx.ref, historyOptions(input));
    throwIfCallCancelled();
    return computeChangeCoupling(history, options, snapshotPathsOf(metrics));
  });
  const data: DataOf<typeof CouplingDataSchema> = {
    mode: "coupling",
    snapshotId: ctx.read.snapshot.meta.id,
    notice: COUPLING_NOTICE,
    commit: report.commit,
    ref: ctx.ref,
    window: report.window,
    thresholds: report.thresholds,
    pairs: report.pairs,
    totals: report.totals,
    ...limitFields(report.limits),
  };
  return finishInsightsEnvelope(ctx, data, limitWarnings("coupling", report.limits));
}

async function ownership(ctx: Context): Promise<Envelope> {
  const { input } = ctx;
  const paths = snapshotPathsOf(collectSnapshotFileMetrics(ctx.read.snapshot));
  const options: OwnershipOptions = {
    ...(input.directoryDepth === undefined ? {} : { directoryDepth: input.directoryDepth }),
    ...(input.maxUnownedFiles === undefined ? {} : { maxUnownedFiles: input.maxUnownedFiles }),
    ...(input.maxFileEntries === undefined ? {} : { maxFileEntries: input.maxFileEntries }),
  };
  const report = await runInsightsAsync(ctx.deps.logger, async () => {
    const result = await readCodeownersOwnership(ctx.gitReader, ctx.root, ctx.ref, paths, options);
    throwIfCallCancelled();
    return result;
  });
  const data: DataOf<typeof OwnershipDataSchema> = {
    mode: "ownership",
    snapshotId: ctx.read.snapshot.meta.id,
    notice: OWNERSHIP_NOTICE,
    commit: report.commit,
    ref: report.ref,
    source: report.source,
    files: report.files,
    owners: report.owners,
    directories: report.directories,
    unowned: report.unowned,
    totals: report.totals,
    ...limitFields(report.limits),
  };
  const warnings = limitWarnings("ownership", report.limits);
  if (report.source.path === null) {
    warnings.unshift("no CODEOWNERS file was found at the ref; every file is reported without an owner");
  }
  return finishInsightsEnvelope(ctx, data, warnings);
}

/**
 * `causoryn_git_insights`: churn, change coupling and CODEOWNERS ownership from the
 * git history, scoped to the files of the latest published snapshot. Read-only: git is
 * reached only through the hardened read-only launcher. The call scope is checked
 * before the first git process and after each git read, before the computation (the
 * launcher cannot be interrupted, so those are the boundaries).
 */
export async function gitInsightsTool(
  deps: ServiceDeps,
  requestId: string,
  input: GitInsightsToolInput,
  options: GitInsightsOptions = {},
): Promise<Envelope> {
  const ctx: Context = {
    ...prepareInsightsCall(TOOL_NAME, deps, requestId, input, GIT_INSIGHTS_PARAMETERS),
    gitReader: options.gitReader ?? createGitReader(),
    ref: input.ref ?? DEFAULT_REF,
  };
  switch (input.mode) {
    case "churn":
      return churn(ctx);
    case "coupling":
      return coupling(ctx);
    case "ownership":
      return ownership(ctx);
  }
}
