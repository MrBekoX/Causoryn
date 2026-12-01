import { analyzeImpact } from "@causoryn/graph";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import { runGraph } from "../shared/graph-errors.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";

export const AnalyzeImpactInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  targets: z.array(z.string().min(1)).min(1),
  depth: z.number().int().positive().optional(),
  maxPaths: z.number().int().positive().optional(),
  maxNodes: z.number().int().positive().optional(),
  edgeKinds: z.array(z.string().min(1)).optional(),
});

const ImpactTargetRefSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
});

const ImpactEdgeRefSchema = z.strictObject({
  edgeId: z.string(),
  kind: z.string(),
  from: z.string(),
  to: z.string(),
  resolution: z.string(),
  evidenceIds: z.array(z.string()),
});

const ImpactPathSchema = z.strictObject({
  pathId: z.string(),
  targetNodeId: z.string(),
  endpointNodeId: z.string(),
  endpointQualifiedName: z.string(),
  endpointKind: z.string(),
  depth: z.number().int().nonnegative(),
  certainty: z.enum(["direct", "indirect", "possible"]),
  resolution: z.enum(["verified", "heuristic", "unresolved"]),
  truncated: z.boolean(),
  edges: z.array(ImpactEdgeRefSchema),
  evidenceIds: z.array(z.string()),
});

const ImpactAffectedNodeSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
  minDepth: z.number().int().nonnegative(),
  pathCount: z.number().int().nonnegative(),
  certainty: z.enum(["direct", "indirect", "possible"]),
  resolution: z.enum(["verified", "heuristic", "unresolved"]),
  truncated: z.boolean(),
  pathEvidenceIds: z.array(z.string()),
  targetNodeIds: z.array(z.string()),
});

const ImpactSummaryCellSchema = z.strictObject({
  verified: z.number().int().nonnegative(),
  heuristic: z.number().int().nonnegative(),
  unresolved: z.number().int().nonnegative(),
});

export const AnalyzeImpactDataSchema = z.strictObject({
  snapshotId: z.string(),
  targets: z.array(ImpactTargetRefSchema),
  unresolvedTargets: z.array(
    z.strictObject({ target: z.string(), reason: z.string() }),
  ),
  affectedNodes: z.array(ImpactAffectedNodeSchema),
  paths: z.array(ImpactPathSchema),
  summary: z.strictObject({
    paths: z.strictObject({
      direct: z.number().int().nonnegative(),
      indirect: z.number().int().nonnegative(),
      possible: z.number().int().nonnegative(),
    }),
    affectedNodes: z.strictObject({
      direct: ImpactSummaryCellSchema,
      indirect: ImpactSummaryCellSchema,
      possible: ImpactSummaryCellSchema,
    }),
    totalPaths: z.number().int().nonnegative(),
    totalAffectedNodes: z.number().int().nonnegative(),
  }),
  truncated: z.boolean(),
  truncatedBy: z.array(z.enum(["maxDepth", "maxNodes", "maxPaths"])),
  limits: z.strictObject({
    maxDepth: z.number().int().positive(),
    maxPaths: z.number().int().positive(),
    maxNodes: z.number().int().positive(),
  }),
  rationales: z.array(z.string()),
});

export function analyzeImpactTool(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof AnalyzeImpactInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);
  const result = runGraph(deps.logger, () =>
    analyzeImpact(read.snapshot, {
      targets: input.targets,
      ...(input.depth === undefined ? {} : { maxDepth: input.depth }),
      ...(input.maxPaths === undefined ? {} : { maxPaths: input.maxPaths }),
      ...(input.maxNodes === undefined ? {} : { maxNodes: input.maxNodes }),
      ...(input.edgeKinds === undefined ? {} : { edgeKinds: input.edgeKinds }),
    }),
  );
  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: read.snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(read.snapshot),
    warnings: staleWarningOf(read),
    data: result,
  });
}
