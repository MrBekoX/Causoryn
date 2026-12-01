import {
  checkContractCompatibility,
  discoverContractsFromTexts,
  readContractFiles,
  type DiscoveryOutput,
} from "@causoryn/contracts";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  resolveEnvelopeSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";
import {
  CompatibilityFindingSchema,
  ContractClassificationSchema,
  DIFFERENTIATION_TOOL_MAX_ITEMS,
  evaluationOf,
  findingOf,
  PairEvaluationSchema,
  runContractsAsync,
  runContractsSync,
} from "./shared.js";

export const CheckContractsInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  contracts: z
    .array(
      z.strictObject({
        name: z.string().min(1).optional(),
        base: z.string().min(1),
        target: z.string().min(1),
      }),
    )
    .min(1)
    .max(DIFFERENTIATION_TOOL_MAX_ITEMS),
  snapshotId: z.string().min(1).optional(),
});

export const CheckContractsDataSchema = z.strictObject({
  snapshotId: z.string(),
  pairs: z.array(
    z.strictObject({
      name: z.string().optional(),
      baseFile: z.string(),
      targetFile: z.string(),
      classification: ContractClassificationSchema,
      evaluations: z.array(PairEvaluationSchema),
      unattachedFindings: z.array(CompatibilityFindingSchema),
    }),
  ),
  summary: z.strictObject({
    pairCount: z.number().int().nonnegative(),
    evaluationsCount: z.number().int().nonnegative(),
    byClassification: z.strictObject({
      backwardSafe: z.number().int().nonnegative(),
      risk: z.number().int().nonnegative(),
      breakingCandidate: z.number().int().nonnegative(),
      unknown: z.number().int().nonnegative(),
    }),
  }),
});

export async function checkContracts(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof CheckContractsInputSchema>,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const root = requireAuthorizedWorkspace(deps, workspaceId);
  const read = resolveEnvelopeSnapshot(deps, workspaceId, input.snapshotId);

  const pairs = await Promise.all(
    input.contracts.map(async (pair) => {
      const files = await runContractsAsync(deps.logger, () =>
        readContractFiles(root, deps.policy, [pair.base, pair.target]),
      );
      const baseDecision = deps.policy.checkFile(root, pair.base);
      const targetDecision = deps.policy.checkFile(root, pair.target);
      const baseRelative =
        baseDecision.allowed && baseDecision.relativePath !== "." ? baseDecision.relativePath : pair.base;
      const targetRelative =
        targetDecision.allowed && targetDecision.relativePath !== "."
          ? targetDecision.relativePath
          : pair.target;
      const baseOutput: DiscoveryOutput = runContractsSync(deps.logger, () =>
        discoverContractsFromTexts(
          workspaceId,
          files.filter((file) => file.relativePath === baseRelative),
        ),
      );
      const targetOutput: DiscoveryOutput = runContractsSync(deps.logger, () =>
        discoverContractsFromTexts(
          workspaceId,
          files.filter((file) => file.relativePath === targetRelative),
        ),
      );
      const report = runContractsSync(deps.logger, () =>
        checkContractCompatibility(baseOutput, targetOutput),
      );
      return {
        ...(pair.name === undefined ? {} : { name: pair.name }),
        baseFile: baseRelative,
        targetFile: targetRelative,
        classification: report.classification,
        evaluations: report.evaluations.map(evaluationOf),
        unattachedFindings: report.unattachedFindings.map(findingOf),
      };
    }),
  );

  const byClassification = { backwardSafe: 0, risk: 0, breakingCandidate: 0, unknown: 0 };
  let evaluationsCount = 0;
  for (const pair of pairs) {
    for (const evaluation of pair.evaluations) {
      evaluationsCount += 1;
      if (evaluation.classification === "backward-safe") byClassification.backwardSafe += 1;
      else if (evaluation.classification === "risk") byClassification.risk += 1;
      else if (evaluation.classification === "breaking_candidate") {
        byClassification.breakingCandidate += 1;
      } else {
        byClassification.unknown += 1;
      }
    }
  }

  const warnings = staleWarningOf(read);
  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: read.snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(read.snapshot),
    warnings,
    data: {
      snapshotId: read.snapshot.meta.id,
      pairs,
      summary: {
        pairCount: pairs.length,
        evaluationsCount,
        byClassification,
      },
    },
  });
}
