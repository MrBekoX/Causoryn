import { generateAgentContext } from "@causoryn/graph";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import { runGraph } from "../shared/graph-errors.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";

export const GetAgentContextInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  task: z.string().min(1),
  candidateScope: z.string().min(1).optional(),
  tokenBudget: z.number().int().positive(),
  maxProximityDepth: z.number().int().positive().optional(),
});

const AgentContextLegSchema = z.enum([
  "exact-symbol",
  "graph-proximity",
  "contract",
  "freshness",
  "fts",
]);

const AgentContextItemSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
  relativePath: z.string().optional(),
  span: z
    .strictObject({ startLine: z.number().int(), endLine: z.number().int() })
    .optional(),
  legs: z.array(AgentContextLegSchema),
  scores: z.strictObject({
    exact: z.number(),
    proximity: z.number(),
    contract: z.number(),
    freshness: z.number(),
    fts: z.number(),
  }),
  proximityDepth: z.number().int().nonnegative().optional(),
  evidenceIds: z.array(z.string()),
  reason: z.string(),
  estimatedTokens: z.number().int().positive(),
});

export const GetAgentContextDataSchema = z.strictObject({
  snapshotId: z.string(),
  snapshotState: z.string(),
  queryTokens: z.array(z.string()),
  tokenBudget: z.number().int().positive(),
  estimatedTokens: z.number().int().nonnegative(),
  contextItems: z.array(AgentContextItemSchema),
  omittedCount: z.number().int().nonnegative(),
  candidateCount: z.number().int().nonnegative(),
  legsApplied: z.array(AgentContextLegSchema),
  degradedLegs: z.array(
    z.strictObject({ leg: AgentContextLegSchema, reason: z.string() }),
  ),
  rationales: z.array(z.string()),
});

export function getAgentContext(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof GetAgentContextInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);

  if (input.candidateScope !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "candidateScope is not supported by this tool yet (candidates currently come from the whole published snapshot); narrow the task through the task text instead",
    );
  }

  const fileFreshness = deps.repository
    .listFiles(workspaceId)
    .map((file) => ({ relativePath: file.relativePath, updatedAt: file.updatedAt }));

  const result = runGraph(deps.logger, () =>
    generateAgentContext(read.snapshot, {
      task: input.task,
      tokenBudget: input.tokenBudget,
      ...(input.maxProximityDepth === undefined
        ? {}
        : { maxProximityDepth: input.maxProximityDepth }),
      ...(deps.symbolSearch != null ? { symbolSearch: deps.symbolSearch } : {}),
      fileFreshness,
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
