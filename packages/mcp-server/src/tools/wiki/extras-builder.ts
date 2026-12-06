import path from "node:path";

import type { SnapshotGraph } from "@causoryn/domain";
import {
  buildArchitectureTimelineFromGit,
  generateOnboarding,
  parseArchitecturePolicy,
  traceBusinessFlow,
  type ArchitectureTimeline,
  type FlowTrace,
} from "@causoryn/graph";
import { WIKI_SNAPSHOT_RETENTION_LIMIT, type SqliteWikiStore } from "@causoryn/storage-sqlite";
import { WIKI_EXTRAS_LIMITS, type WikiProjectionExtrasInput } from "@causoryn/wiki";
import { readOptionalBoundedTextFileSync } from "@causoryn/workspace/io";

import { createGitReader } from "../../composition/index.js";
import { createTrustedHistorySources } from "../../trusted-history.js";
import type { ServiceDeps } from "../shared/service-deps.js";
import { byString, errorText } from "./shared.js";
import { looksLikeCommitId } from "./wiki-history.js";

/**
 * Builds the bounded `WikiProjectionExtras` for a wiki build (WP4, B12) by
 * running the existing graph/history engines in this ring and reducing their
 * results to the pure DTOs `@causoryn/wiki` consumes:
 *
 * - business flows: `traceBusinessFlow` from Endpoint entry points;
 * - onboarding: `generateOnboarding`;
 * - timeline: `buildArchitectureTimelineFromGit` over the revisions retained
 *   in the wiki data root, CACHE-ONLY (`maxFreshAnalyses: 0`: the wiki build
 *   never triggers commit analysis) and read-only;
 * - policies: `.causoryn/architecture.rules.yaml` (bounded read).
 *
 * An engine that has no data, or fails, never aborts the build: its root page
 * stays `no_data` with the honest reason recorded in `noData` (§16A.1). No
 * model, no network; every part is deterministic for a given graph, policy
 * file and cache state.
 */

const L = WIKI_EXTRAS_LIMITS;
const FLOW_SEED_LIMIT = 20;
const FLOWS_PER_SEED = 3;
const FLOW_MAX_HOPS = 6;
const FLOW_MAX_NODES = 40;
const POLICY_RELATIVE_PATH = ".causoryn/architecture.rules.yaml";

type Extras = {
  -readonly [K in keyof WikiProjectionExtrasInput]: WikiProjectionExtrasInput[K];
};
type NoData = NonNullable<WikiProjectionExtrasInput["noData"]>;

function flowExtra(
  flow: FlowTrace,
  nameOf: (nodeId: string) => string,
): NonNullable<WikiProjectionExtrasInput["businessFlows"]>["flows"][number] {
  return {
    seed: nameOf(flow.seedNodeId),
    terminal: flow.terminalNode.qualifiedName,
    certainty: flow.certainty,
    hopCount: flow.hopCount,
    truncated: flow.truncated,
    steps: flow.segments.slice(0, L.flowSteps).map((segment) => ({
      from: segment.from.qualifiedName,
      to: segment.to === null ? null : segment.to.qualifiedName,
      edgeKind: segment.edge === null ? null : segment.edge.kind,
      resolution: segment.resolution,
      ...(segment.certainty === "gap" && segment.reason !== undefined
        ? { gap: segment.reason }
        : {}),
    })),
    evidenceIds: flow.evidenceIds.slice(0, L.flowEvidence),
  };
}

function buildBusinessFlows(
  snapshot: SnapshotGraph,
  extras: Extras,
  noData: NoData,
): void {
  const seeds = snapshot.nodes
    .filter((node) => node.kind === "Endpoint")
    .sort((a, b) => byString(a.id, b.id))
    .slice(0, FLOW_SEED_LIMIT);
  if (seeds.length === 0) {
    noData.business_flow =
      "the graph has no Endpoint entry point to seed business-flow tracing from (framework route extraction found none)";
    return;
  }
  const names = new Map(snapshot.nodes.map((node) => [node.id, node.qualifiedName]));
  const nameOf = (nodeId: string): string => names.get(nodeId) ?? nodeId;
  const seen = new Set<string>();
  const flows: ReturnType<typeof flowExtra>[] = [];
  let total = 0;
  for (const seed of seeds) {
    const result = traceBusinessFlow(snapshot, {
      flowSeed: seed.id,
      maxHops: FLOW_MAX_HOPS,
      maxFlows: FLOWS_PER_SEED,
      maxNodes: FLOW_MAX_NODES,
    });
    for (const flow of result.flows) {
      if (seen.has(flow.flowId)) continue;
      seen.add(flow.flowId);
      total += 1;
      if (flows.length < L.flows) flows.push(flowExtra(flow, nameOf));
    }
  }
  if (flows.length === 0) {
    noData.business_flow =
      "business-flow tracing found no flow from the Endpoint entry points (no ROUTES_TO/CALLS chain recorded)";
    return;
  }
  extras.businessFlows = { flows, omitted: total - flows.length };
}

function buildOnboarding(snapshot: SnapshotGraph, extras: Extras, noData: NoData): void {
  const report = generateOnboarding(snapshot, {
    profile: "intermediate",
    limits: {
      entryPointLimit: L.entryPoints,
      maxLearningSteps: L.learningSteps,
      maxCriticalFlows: L.criticalFlows,
    },
  });
  if (report.entryPoints.length === 0 && report.learningOrder.length === 0) {
    noData.onboarding =
      report.warnings.length > 0
        ? report.warnings.map((warning) => warning.message).join(" ")
        : "the graph has no entry point or learnable structure to build an onboarding path from";
    return;
  }
  extras.onboarding = {
    entryPoints: report.entryPoints.slice(0, L.entryPoints).map((entry) => ({
      name: entry.qualifiedName,
      kind: entry.kind,
      reason: entry.reason,
      ...(entry.relativePath === undefined ? {} : { path: entry.relativePath }),
    })),
    learningOrder: report.learningOrder.slice(0, L.learningSteps).map((step) => ({
      order: step.order,
      name: step.qualifiedName,
      kind: step.kind,
      ...(step.relativePath === undefined ? {} : { path: step.relativePath }),
      cycleSize: step.componentSize,
    })),
    criticalFlows: report.criticalFlows.slice(0, L.criticalFlows).map((flow) => ({
      entry: flow.entryQualifiedName,
      steps: flow.steps.slice(0, L.criticalFlowSteps).map((step) => step.qualifiedName),
    })),
    riskAreas: report.riskAreas.slice(0, L.riskAreas).map((area) => ({
      name: area.qualifiedName,
      kind: area.kind,
      unresolvedEdgeCount: area.unresolvedEdgeCount,
    })),
  };
}

function timelineExtra(
  timeline: ArchitectureTimeline,
  skippedRefs: number,
): NonNullable<WikiProjectionExtrasInput["timeline"]> {
  return {
    requestedPoints: timeline.requestedPoints,
    analyzedPoints: timeline.analyzedPoints,
    ...(skippedRefs > 0 ? { skippedRefs } : {}),
    points: timeline.points.slice(0, L.timelinePoints).map((point) => ({
      ref: point.ref,
      status: point.status,
      ...(point.nodeCount === undefined ? {} : { nodeCount: point.nodeCount }),
      ...(point.edgeCount === undefined ? {} : { edgeCount: point.edgeCount }),
      ...(point.unanalyzedReason === undefined ? {} : { reason: point.unanalyzedReason }),
    })),
    intervals: timeline.intervals.slice(0, L.timelineIntervals).map((interval) =>
      interval.kind === "diff"
        ? {
            fromRef: interval.fromRef,
            toRef: interval.toRef,
            kind: "diff" as const,
            added: interval.changes.added,
            removed: interval.changes.removed,
            changed: interval.changes.changed,
          }
        : {
            fromRef: interval.fromRef,
            toRef: interval.toRef,
            kind: "unanalyzed" as const,
            reason:
              interval.reasons.pair ?? interval.reasons.from ?? interval.reasons.to ?? "unanalyzed",
          },
    ),
  };
}

/** Distinct revision labels, newest first: the current build's, then the retained snapshots'. */
function candidateRefsNewestFirst(
  wikiStore: SqliteWikiStore,
  workspaceId: string,
  currentRevision: string,
): string[] {
  const retained = wikiStore.listPublishedWikiSnapshots(workspaceId, WIKI_SNAPSHOT_RETENTION_LIMIT);
  return [...new Set([currentRevision, ...retained.map((entry) => entry.revisionRef)])];
}

interface TimelineRefs {
  /** Commit refs git can resolve, oldest first (at most `L.timelinePoints`). */
  readonly refs: string[];
  /** Examined labels that are not commits (e.g. `working-tree`) or not resolvable here. */
  readonly skipped: number;
}

/**
 * Keeps only commit-like labels that git can resolve in this workspace. A
 * retained snapshot built without `revision` carries a non-commit label such
 * as `working-tree`; handing it to the timeline engine would abort the whole
 * timeline, so it is skipped and counted instead (C1).
 */
async function resolvableTimelineRefs(
  canonicalRoot: string,
  newestFirst: readonly string[],
): Promise<TimelineRefs> {
  const gitReader = createGitReader();
  const resolveCommit = gitReader.resolveGitCommitRef;
  if (resolveCommit === undefined) {
    throw new Error("the git reader does not provide resolveGitCommitRef");
  }
  const kept: string[] = [];
  let skipped = 0;
  for (const ref of newestFirst) {
    if (kept.length >= L.timelinePoints) break;
    if (!looksLikeCommitId(ref)) {
      skipped += 1;
      continue;
    }
    try {
      await resolveCommit.call(gitReader, canonicalRoot, ref);
      kept.push(ref);
    } catch {
      skipped += 1;
    }
  }
  return { refs: kept.reverse(), skipped };
}

function skippedNote(skipped: number): string {
  return skipped === 0
    ? ""
    : `; ${String(skipped)} retained revision(s) skipped (not a commit id, for example a build without a revision label, or not resolvable in this git repository)`;
}

async function buildTimeline(
  deps: ServiceDeps,
  workspaceId: string,
  canonicalRoot: string,
  currentRevision: string,
  extras: Extras,
  noData: NoData,
): Promise<void> {
  if (deps.wikiStore === null) return;
  const { refs, skipped } = await resolvableTimelineRefs(
    canonicalRoot,
    candidateRefsNewestFirst(deps.wikiStore, workspaceId, currentRevision),
  );
  if (refs.length < 2) {
    noData.timeline = `the timeline needs at least 2 distinct retained commit revisions; this data root holds ${String(refs.length)}${skippedNote(skipped)} (build with revision=<commit> or after the workspace changes to add points)`;
    return;
  }
  const trusted = createTrustedHistorySources(deps, workspaceId, canonicalRoot, {
    maxFreshAnalyses: 0,
  });
  const timeline = await buildArchitectureTimelineFromGit(
    canonicalRoot,
    {
      refs,
      snapshotLookup: trusted.snapshotLookup,
      reconstructFromGitTree: trusted.reconstructFromGitTree,
    },
    { gitReader: createGitReader() },
  );
  if (timeline.analyzedPoints < 1) {
    noData.timeline = `none of the ${String(timeline.requestedPoints)} retained commit revisions could be analyzed read-only from git or the cache (the wiki build never runs fresh commit analyses)${skippedNote(skipped)}; the timeline tool of the history tool profile populates the history cache`;
    return;
  }
  extras.timeline = timelineExtra(timeline, skipped);
}

function buildPolicies(
  deps: ServiceDeps,
  canonicalRoot: string,
  extras: Extras,
  noData: NoData,
): void {
  const read = readOptionalBoundedTextFileSync(
    path.join(canonicalRoot, ...POLICY_RELATIVE_PATH.split("/")),
    deps.config.maxFileBytes,
  );
  if (read.status === "missing") {
    noData.policy = `no ${POLICY_RELATIVE_PATH} policy file exists in the workspace`;
    return;
  }
  if (read.status === "too-large") {
    noData.policy = `${POLICY_RELATIVE_PATH} exceeds the config.maxFileBytes ceiling (${String(deps.config.maxFileBytes)} bytes)`;
    return;
  }
  const policy = parseArchitecturePolicy(read.text);
  if (policy.rules.length === 0) {
    noData.policy = `${POLICY_RELATIVE_PATH} declares no rules`;
    return;
  }
  const rules = policy.rules.slice(0, L.policyRules).map((rule) => ({
    id: rule.id,
    ruleType: rule.type,
    severity: rule.severity,
    ...(rule.description === undefined ? {} : { description: rule.description }),
    ...(rule.type === "no-cycles"
      ? { scope: rule.scope }
      : { from: rule.from.source, to: rule.to.source }),
    edgeKinds: [...rule.edgeKinds],
  }));
  extras.policies = {
    rules,
    omitted: policy.rules.length - rules.length,
    sourcePath: POLICY_RELATIVE_PATH,
  };
}

/** Failure class by the error's own code: input the workspace owner can fix vs. everything else. */
function failureClassOf(error: unknown): "invalid-input" | "internal" {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && code.startsWith("guard/") ? "invalid-input" : "internal";
}

/**
 * Degrades an engine failure to a FIXED reason per failure class (SEC-7). The
 * raw message can hold absolute paths, policy file content or git stderr, so it
 * goes to the stderr logger only and never into `noData` (which is shown on
 * wiki pages and mixed into the snapshot identity).
 */
async function guarded(
  deps: ServiceDeps,
  noData: NoData,
  key: keyof NoData,
  label: string,
  work: () => void | Promise<void>,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    deps.logger(`wiki_build: ${label} failed: ${errorText(error)}`);
    noData[key] =
      failureClassOf(error) === "invalid-input"
        ? `${label} is not valid input and was not used (the build itself succeeded); details are in the server log (stderr)`
        : `${label} could not be computed (the build itself succeeded); details are in the server log (stderr)`;
  }
}

export interface WikiExtrasBuildInput {
  readonly deps: ServiceDeps;
  readonly workspaceId: string;
  readonly canonicalRoot: string;
  readonly snapshot: SnapshotGraph;
  /** Revision label the build will record (`revision` input or graph meta). */
  readonly currentRevision: string;
}

/** Returns the extras (possibly only `noData` reasons); never throws for an engine. */
export async function buildWikiExtras(
  input: WikiExtrasBuildInput,
): Promise<WikiProjectionExtrasInput> {
  const extras: Extras = {};
  const noData: NoData = {};
  const { deps } = input;
  await guarded(deps, noData, "business_flow", "business-flow tracing", () =>
    buildBusinessFlows(input.snapshot, extras, noData),
  );
  await guarded(deps, noData, "onboarding", "the onboarding report", () =>
    buildOnboarding(input.snapshot, extras, noData),
  );
  await guarded(deps, noData, "timeline", "the architecture timeline", () =>
    buildTimeline(
      deps,
      input.workspaceId,
      input.canonicalRoot,
      input.currentRevision,
      extras,
      noData,
    ),
  );
  await guarded(deps, noData, "policy", "the policy file", () =>
    buildPolicies(deps, input.canonicalRoot, extras, noData),
  );
  return Object.keys(noData).length === 0 ? extras : { ...extras, noData };
}
