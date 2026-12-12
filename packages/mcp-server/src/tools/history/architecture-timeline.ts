import {
  buildArchitectureTimelineFromGit,
  type ArchitectureTimeline,
} from "@causoryn/graph";
import { z } from "zod";

import { createGitReader } from "../../composition/index.js";
import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import {
  DEFAULT_TIMELINE_FRESH_ANALYSES,
  resolveHistoryAnalysisBudget,
} from "../../history-commit-analysis.js";
import { createTrustedHistorySources } from "../../trusted-history.js";
import { runGraphAsync } from "../shared/graph-errors.js";
import {
  requireAuthorizedWorkspace,
  type ServiceDeps,
} from "../shared/service-deps.js";

export const ArchitectureTimelineInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  refs: z.array(z.string().min(1)).min(2).optional(),
  range: z
    .strictObject({ from: z.string().min(1), to: z.string().min(1) })
    .optional(),
  maxRevisions: z.number().int().min(2).optional(),
  maxRangeWalk: z.number().int().min(2).optional(),
  granularity: z.string().min(1).optional(),
});

const TimelinePointSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  sourceIndex: z.number().int().nonnegative(),
  ref: z.string(),
  status: z.enum(["analyzed", "unanalyzed"]),
  nodeCount: z.number().int().nonnegative().optional(),
  edgeCount: z.number().int().nonnegative().optional(),
  apiSurfaceNodeCount: z.number().int().nonnegative().optional(),
  unanalyzedReason: z.string().optional(),
  trustWarning: z.string().optional(),
});

const TimelineChangesSchema = z.strictObject({
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  renamed: z.number().int().nonnegative(),
  uncertain: z.number().int().nonnegative(),
  unchangedNodes: z.number().int().nonnegative(),
  edgeAdded: z.number().int().nonnegative(),
  edgeRemoved: z.number().int().nonnegative(),
  edgeChanged: z.number().int().nonnegative(),
  edgeUnchanged: z.number().int().nonnegative(),
  apiSurfaceChanges: z.number().int().nonnegative(),
});

const TimelineIntervalSchema = z.union([
  z.strictObject({
    kind: z.literal("diff"),
    fromIndex: z.number().int().nonnegative(),
    toIndex: z.number().int().nonnegative(),
    fromSourceIndex: z.number().int().nonnegative(),
    toSourceIndex: z.number().int().nonnegative(),
    fromRef: z.string(),
    toRef: z.string(),
    changes: TimelineChangesSchema,
  }),
  z.strictObject({
    kind: z.literal("unanalyzed-interval"),
    fromIndex: z.number().int().nonnegative(),
    toIndex: z.number().int().nonnegative(),
    fromSourceIndex: z.number().int().nonnegative(),
    toSourceIndex: z.number().int().nonnegative(),
    fromRef: z.string(),
    toRef: z.string(),
    reasons: z.strictObject({
      from: z.string().optional(),
      to: z.string().optional(),
      pair: z.string().optional(),
    }),
  }),
]);

const TimelineTrendSeriesValueSchema = z.union([
  z.strictObject({
    index: z.number().int().nonnegative(),
    ref: z.string(),
    count: z.number().int().nonnegative(),
  }),
  z.strictObject({
    index: z.number().int().nonnegative(),
    ref: z.string(),
    count: z.null(),
    reason: z.string(),
  }),
]);

const TimelineTrendStepSchema = z.strictObject({
  fromIndex: z.number().int().nonnegative(),
  toIndex: z.number().int().nonnegative(),
  fromRef: z.string(),
  toRef: z.string(),
  fromCount: z.number().int().nonnegative(),
  toCount: z.number().int().nonnegative(),
  direction: z.enum(["increasing", "decreasing", "flat"]),
});

const TimelineTrendSeriesSchema = z.strictObject({
  metric: z.enum(["no-cycles", "forbidden-dependency"]),
  values: z.array(TimelineTrendSeriesValueSchema),
  steps: z.array(TimelineTrendStepSchema),
  direction: z.enum(["increasing", "decreasing", "flat", "undetermined"]),
});

const TimelineTrendPointSchema = z.union([
  z.strictObject({
    index: z.number().int().nonnegative(),
    ref: z.string(),
    status: z.literal("evaluated"),
    evaluatedRules: z.number().int().nonnegative(),
    noCyclesViolations: z.number().int().nonnegative(),
    noCyclesSuppressed: z.number().int().nonnegative(),
    forbiddenDependencyViolations: z.number().int().nonnegative(),
    forbiddenDependencySuppressed: z.number().int().nonnegative(),
  }),
  z.strictObject({
    index: z.number().int().nonnegative(),
    ref: z.string(),
    status: z.literal("unavailable"),
    reason: z.string(),
  }),
]);

const TimelineViolationTrendSchema = z.strictObject({
  evaluatedPoints: z.number().int().nonnegative(),
  unavailablePoints: z.number().int().nonnegative(),
  points: z.array(TimelineTrendPointSchema),
  series: z.array(TimelineTrendSeriesSchema),
});

const ArchitectureTimelineSchema = z.strictObject({
  requestedPoints: z.number().int().nonnegative(),
  analyzedPoints: z.number().int().nonnegative(),
  unanalyzedPoints: z.number().int().nonnegative(),
  points: z.array(TimelinePointSchema),
  intervals: z.array(TimelineIntervalSchema),
  sampling: z.strictObject({
    applied: z.boolean(),
    maxRevisions: z.number().int().min(2),
    requestedPoints: z.number().int().nonnegative(),
    selectedCount: z.number().int().nonnegative(),
    skipped: z.array(
      z.strictObject({
        sourceIndex: z.number().int().nonnegative(),
        ref: z.string(),
      }),
    ),
  }),
  limits: z.strictObject({
    maxRevisions: z.number().int().min(2),
    maxRangeWalk: z.number().int().min(2),
  }),
  trend: TimelineViolationTrendSchema,
  warnings: z.array(z.string()).optional(),
});

export const ArchitectureTimelineDataSchema = z.strictObject({
  refs: z.array(z.string()).nullable(),
  range: z.strictObject({ from: z.string(), to: z.string() }).nullable(),
  timeline: ArchitectureTimelineSchema,
});

export async function architectureTimeline(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof ArchitectureTimelineInputSchema>,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const canonicalRoot = requireAuthorizedWorkspace(deps, workspaceId);

  if (input.granularity !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `granularity is not supported by this tool yet (${input.granularity}); timeline points currently follow the order of refs`,
    );
  }

  const trusted = createTrustedHistorySources(deps, workspaceId, canonicalRoot, {
    maxFreshAnalyses: resolveHistoryAnalysisBudget(deps, DEFAULT_TIMELINE_FRESH_ANALYSES),
  });
  const timeline: ArchitectureTimeline = await runGraphAsync(deps.logger, () =>
    buildArchitectureTimelineFromGit(
      canonicalRoot,
      {
        ...(input.refs === undefined ? {} : { refs: input.refs }),
        ...(input.range === undefined ? {} : { range: input.range }),
        ...(input.maxRevisions === undefined ? {} : { maxRevisions: input.maxRevisions }),
        ...(input.maxRangeWalk === undefined ? {} : { maxRangeWalk: input.maxRangeWalk }),
        snapshotLookup: trusted.snapshotLookup,
        reconstructFromGitTree: trusted.reconstructFromGitTree,
      },
      { gitReader: createGitReader() },
    ),
  );

  const status: "ok" | "partial" =
    timeline.analyzedPoints === 0 && timeline.unanalyzedPoints > 0 ? "partial" : "ok";

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: null,
    status,
    coverage: null,
    warnings: [...timeline.warnings, ...trusted.notes()],
    data: {
      refs: input.refs === undefined ? null : [...input.refs],
      range: input.range === undefined ? null : { ...input.range },
      timeline,
    },
  });
}
