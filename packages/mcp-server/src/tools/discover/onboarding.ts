import { generateOnboarding } from "@causoryn/graph";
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

export const GenerateOnboardingInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  audience: z.enum(["beginner", "intermediate", "maintainer"]),
  focus: z.string().min(1).optional(),
  limits: z
    .strictObject({
      entryPointLimit: z.number().int().positive().optional(),
      topModuleCount: z.number().int().positive().optional(),
      maxLearningSteps: z.number().int().positive().optional(),
      maxCriticalFlows: z.number().int().positive().optional(),
    })
    .optional(),
});

const OnboardingEntrySchema = z.strictObject({
  nodeId: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
  relativePath: z.string().optional(),
  reason: z.string(),
});

export const GenerateOnboardingDataSchema = z.strictObject({
  profile: z.enum(["beginner", "intermediate", "maintainer"]),
  snapshotId: z.string(),
  snapshotState: z.string(),
  entryPoints: z.array(OnboardingEntrySchema),
  topModules: z.array(
    z.strictObject({
      nodeId: z.string(),
      qualifiedName: z.string(),
      relativePath: z.string().optional(),
      degree: z.number().int().nonnegative(),
      inDegree: z.number().int().nonnegative(),
      outDegree: z.number().int().nonnegative(),
      centrality: z.number(),
    }),
  ),
  learningOrder: z.array(
    z.strictObject({
      order: z.number().int().positive(),
      nodeId: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
      relativePath: z.string().optional(),
      componentId: z.number().int().nonnegative(),
      componentSize: z.number().int().positive(),
    }),
  ),
  criticalFlows: z.array(
    z.strictObject({
      entryNodeId: z.string(),
      entryQualifiedName: z.string(),
      steps: z.array(
        z.strictObject({
          nodeId: z.string(),
          qualifiedName: z.string(),
          depth: z.number().int().positive(),
        }),
      ),
    }),
  ),
  tests: z.array(
    z.strictObject({
      nodeId: z.string(),
      qualifiedName: z.string(),
      testedQualifiedNames: z.array(z.string()),
    }),
  ),
  unknownEdges: z.array(
    z.strictObject({
      resolution: z.enum(["heuristic", "unresolved"]),
      edgeCount: z.number().int().nonnegative(),
      affectedNodes: z.array(z.string()),
    }),
  ),
  riskAreas: z.array(
    z.strictObject({
      nodeId: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
      unresolvedEdgeCount: z.number().int().nonnegative(),
    }),
  ),
  warnings: z.array(
    z.strictObject({
      code: z.enum([
        "onboarding/no-entry-endpoint",
        "onboarding/learning-order-truncated",
        "onboarding/limit-clamped",
      ]),
      message: z.string(),
    }),
  ),
});

export function generateOnboardingTool(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof GenerateOnboardingInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);

  if (input.focus !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "focus is not supported by this tool yet (the report currently covers the whole published snapshot)",
    );
  }

  const limits =
    input.limits === undefined
      ? undefined
      : {
          ...(input.limits.entryPointLimit === undefined
            ? {}
            : { entryPointLimit: input.limits.entryPointLimit }),
          ...(input.limits.topModuleCount === undefined
            ? {}
            : { topModuleCount: input.limits.topModuleCount }),
          ...(input.limits.maxLearningSteps === undefined
            ? {}
            : { maxLearningSteps: input.limits.maxLearningSteps }),
          ...(input.limits.maxCriticalFlows === undefined
            ? {}
            : { maxCriticalFlows: input.limits.maxCriticalFlows }),
        };

  const report = runGraph(deps.logger, () =>
    generateOnboarding(read.snapshot, {
      profile: input.audience,
      ...(limits === undefined ? {} : { limits }),
    }),
  );

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: read.snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(read.snapshot),
    warnings: staleWarningOf(read),
    data: report,
  });
}
