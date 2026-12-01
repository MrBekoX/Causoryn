import {
  traceBusinessFlow as traceBusinessFlowCore,
  type FlowTrace,
} from "@causoryn/graph";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { coverageOf, staleWarningOf } from "../shared/coverage.js";
import { runGraph } from "../shared/graph-errors.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";
import { resolveSymbolNode } from "../shared/symbol-resolve.js";

const FLOW_BOUNDARIES = [
  "ROUTES_TO",
  "CALLS",
  "PRODUCES_CONTRACT",
  "CONSUMES_CONTRACT",
  "CONTAINS",
] as const;

export const TraceBusinessFlowInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  flowSeed: z.string().min(1),
  boundaries: z.enum(FLOW_BOUNDARIES).array().min(1).optional(),
  maxHops: z.number().int().positive().optional(),
  maxFlows: z.number().int().positive().optional(),
  maxNodes: z.number().int().positive().optional(),
});

const FlowNodeRefSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
});

const FlowEdgeRefSchema = z.strictObject({
  edgeId: z.string(),
  kind: z.string(),
  from: z.string(),
  to: z.string(),
  direction: z.enum(["forward", "reverse"]),
  evidenceIds: z.array(z.string()),
});

const FlowSegmentSchema = z.strictObject({
  segmentId: z.string(),
  certainty: z.enum(["verified", "heuristic", "possible", "gap"]),
  resolution: z.enum(["verified", "heuristic", "unresolved"]).nullable(),
  edge: FlowEdgeRefSchema.nullable(),
  from: FlowNodeRefSchema,
  to: FlowNodeRefSchema.nullable(),
  reason: z.string().optional(),
});

const FlowTraceSchema = z.strictObject({
  flowId: z.string(),
  seedNodeId: z.string(),
  chainKinds: z.array(z.enum(["request", "event"])),
  hopCount: z.number().int().nonnegative(),
  certainty: z.enum(["verified", "heuristic", "possible", "gap"]),
  resolution: z.enum(["verified", "heuristic", "unresolved"]).nullable(),
  hasGap: z.boolean(),
  truncated: z.boolean(),
  truncatedBy: z.array(z.enum(["maxHops", "maxFlows", "maxNodes"])),
  terminalNode: FlowNodeRefSchema,
  segments: z.array(FlowSegmentSchema),
  evidenceIds: z.array(z.string()),
});

export const TraceBusinessFlowDataSchema = z.strictObject({
  workspaceId: z.string(),
  snapshotId: z.string(),
  seed: FlowNodeRefSchema.nullable(),
  unresolvedSeed: z.strictObject({ seed: z.string(), reason: z.string() }).nullable(),
  flows: z.array(FlowTraceSchema),
  summary: z.strictObject({
    totalFlows: z.number().int().nonnegative(),
    segmentCounts: z.strictObject({
      verified: z.number().int().nonnegative(),
      heuristic: z.number().int().nonnegative(),
      possible: z.number().int().nonnegative(),
      gap: z.number().int().nonnegative(),
    }),
  }),
  truncated: z.boolean(),
  truncatedBy: z.array(z.enum(["maxHops", "maxFlows", "maxNodes"])),
  limits: z.strictObject({
    maxHops: z.number().int().positive(),
    maxFlows: z.number().int().positive(),
    maxNodes: z.number().int().positive(),
  }),
  rationales: z.array(z.string()),
});

function flowTraceOf(flow: FlowTrace): z.infer<typeof FlowTraceSchema> {
  return {
    flowId: flow.flowId,
    seedNodeId: flow.seedNodeId,
    chainKinds: [...flow.chainKinds],
    hopCount: flow.hopCount,
    certainty: flow.certainty,
    resolution: flow.resolution,
    hasGap: flow.hasGap,
    truncated: flow.truncated,
    truncatedBy: [...flow.truncatedBy],
    terminalNode: { ...flow.terminalNode },
    segments: flow.segments.map((segment) => ({
      segmentId: segment.segmentId,
      certainty: segment.certainty,
      resolution: segment.resolution,
      edge:
        segment.edge === null
          ? null
          : {
              edgeId: segment.edge.edgeId,
              kind: segment.edge.kind,
              from: segment.edge.from,
              to: segment.edge.to,
              direction: segment.edge.direction,
              evidenceIds: [...segment.edge.evidenceIds],
            },
      from: { ...segment.from },
      to: segment.to === null ? null : { ...segment.to },
      ...(segment.reason === undefined ? {} : { reason: segment.reason }),
    })),
    evidenceIds: [...flow.evidenceIds],
  };
}

export function traceBusinessFlow(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof TraceBusinessFlowInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);
  const snapshot = read.snapshot;

  const seed = resolveSymbolNode(snapshot, input.flowSeed);

  const result = runGraph(deps.logger, () =>
    traceBusinessFlowCore(snapshot, {
      flowSeed: seed.id,
      ...(input.boundaries === undefined ? {} : { boundaries: input.boundaries }),
      ...(input.maxHops === undefined ? {} : { maxHops: input.maxHops }),
      ...(input.maxFlows === undefined ? {} : { maxFlows: input.maxFlows }),
      ...(input.maxNodes === undefined ? {} : { maxNodes: input.maxNodes }),
    }),
  );

  const warnings = staleWarningOf(read);
  const gapFlowCount = result.flows.filter((flow) => flow.hasGap).length;
  if (gapFlowCount > 0) {
    warnings.push(
      `${String(gapFlowCount)} flow(s) contain a gap segment: the exact flow is unknown because of runtime feature flags, reflection, dynamic dispatch, or missing edges; the break is reported as a gap segment, NOT bridged with a guessed edge`,
    );
  }
  if (result.truncated) {
    warnings.push(
      `flow discovery truncated by limits (${result.truncatedBy.join(", ")}); more flows may exist (raise the limits; ceilings are set by the resource budget)`,
    );
  }

  const status: "ok" | "partial" =
    read.snapshot.meta.state === "partial" || result.truncated || gapFlowCount > 0
      ? "partial"
      : "ok";

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: snapshot.meta.id,
    status,
    coverage: coverageOf(snapshot),
    warnings,
    data: {
      workspaceId,
      snapshotId: snapshot.meta.id,
      seed:
        result.seed === null
          ? null
          : {
              nodeId: result.seed.nodeId,
              kind: result.seed.kind,
              qualifiedName: result.seed.qualifiedName,
            },
      unresolvedSeed:
        result.unresolvedSeed === null
          ? null
          : { seed: result.unresolvedSeed.seed, reason: result.unresolvedSeed.reason },
      flows: result.flows.map(flowTraceOf),
      summary: {
        totalFlows: result.summary.totalFlows,
        segmentCounts: { ...result.summary.segmentCounts },
      },
      truncated: result.truncated,
      truncatedBy: [...result.truncatedBy],
      limits: { ...result.limits },
      rationales: [...result.rationales],
    },
  });
}
