import {
  detectContractDrift,
  discoverContractsFromTexts,
  matchContractEdges,
  readContractFiles,
  scanServiceAnchors,
  type ServiceAnchor,
} from "@causoryn/contracts";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";
import {
  CompatibilityFindingSchema,
  ContractChangeRecordSchema,
  DIFFERENTIATION_TOOL_MAX_ITEMS,
  DriftItemSchema,
  findingOf,
  ImpactedEdgeSchema,
  runContractsAsync,
} from "./shared.js";

export const DetectContractDriftInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  base: z.array(z.string().min(1)).min(1).max(DIFFERENTIATION_TOOL_MAX_ITEMS),
  target: z.array(z.string().min(1)).min(1).max(DIFFERENTIATION_TOOL_MAX_ITEMS),
  scope: z.array(z.string().min(1)).min(1).optional(),
  anchorFiles: z
    .array(z.string().min(1))
    .min(1)
    .max(DIFFERENTIATION_TOOL_MAX_ITEMS)
    .optional(),
});

export const DetectContractDriftDataSchema = z.strictObject({
  snapshotId: z.string(),
  contractChanges: z.array(ContractChangeRecordSchema),
  breakingCandidates: z.array(DriftItemSchema),
  risks: z.array(DriftItemSchema),
  unknowns: z.array(DriftItemSchema),
  impactedEdges: z.array(ImpactedEdgeSchema),
  unconsumedChanges: z.array(ContractChangeRecordSchema),
  unattachedFindings: z.array(CompatibilityFindingSchema),
  rationale: z.array(z.string()),
  summary: z.strictObject({
    changedCount: z.number().int().nonnegative(),
    breakingCount: z.number().int().nonnegative(),
    riskCount: z.number().int().nonnegative(),
    unknownCount: z.number().int().nonnegative(),
    impactedEdgeCount: z.number().int().nonnegative(),
    unconsumedCount: z.number().int().nonnegative(),
  }),
});

function anchorSymbolOf(relativePath: string): string {
  const posix = relativePath.replace(/\\/g, "/");
  const base = posix.slice(posix.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return base;
  return base.slice(0, dot);
}

export async function detectContractDriftTool(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof DetectContractDriftInputSchema>,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const root = requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);

  const result = await runContractsAsync(deps.logger, async () => {
    const baseFiles = await readContractFiles(root, deps.policy, input.base);
    const targetFiles = await readContractFiles(root, deps.policy, input.target);
    const base = discoverContractsFromTexts(workspaceId, baseFiles);
    const target = discoverContractsFromTexts(workspaceId, targetFiles);

    const anchors: ServiceAnchor[] = [];
    if (input.anchorFiles !== undefined) {
      const anchorFiles = await readContractFiles(root, deps.policy, input.anchorFiles);
      for (const file of anchorFiles) {
        anchors.push(
          ...scanServiceAnchors(file.relativePath, file.text, anchorSymbolOf(file.relativePath)),
        );
      }
    }
    const baseEdges = matchContractEdges(base.contracts, anchors);
    const targetEdges = matchContractEdges(target.contracts, anchors);
    return { base, target, drift: detectContractDrift({ base, target, baseEdges, targetEdges }) };
  });

  const drift = result.drift;
  let contractChanges = [...drift.contractChanges];
  let breakingCandidates = [...drift.breakingCandidates];
  let risks = [...drift.risks];
  let unknowns = [...drift.unknowns];
  let impactedEdges = [...drift.impactedEdges];
  let unconsumedChanges = [...drift.unconsumedChanges];
  const rationale = [...drift.rationale];

  if (input.scope !== undefined) {
    const scopedKeys = new Set(input.scope);
    const scopedContractIds = new Set<string>();
    for (const evaluation of drift.evaluations) {
      if (!scopedKeys.has(evaluation.matchKey)) continue;
      if (evaluation.baseContractId !== undefined) scopedContractIds.add(evaluation.baseContractId);
      if (evaluation.targetContractId !== undefined) {
        scopedContractIds.add(evaluation.targetContractId);
      }
    }
    contractChanges = contractChanges.filter((record) => scopedContractIds.has(record.contractId));
    const keepItem = (item: { matchKey: string }): boolean => scopedKeys.has(item.matchKey);
    breakingCandidates = breakingCandidates.filter(keepItem);
    risks = risks.filter(keepItem);
    unknowns = unknowns.filter(keepItem);
    impactedEdges = impactedEdges.filter(keepItem);
    unconsumedChanges = unconsumedChanges.filter((record) =>
      scopedContractIds.has(record.contractId),
    );
    rationale.push(
      `scope filter applied: ${String(input.scope.length)} matchKey(s); records of non-matching pairs were dropped from the report`,
    );
  }

  const warnings = staleWarningOf(read);
  if (input.anchorFiles === undefined && contractChanges.length > 0) {
    warnings.push(
      "anchorFiles not provided: consumer/producer anchors could not be scanned; the impact graph is empty and every change is listed in unconsumedChanges (unresolved consumers)",
    );
  }

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: read.snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(read.snapshot),
    warnings,
    data: {
      snapshotId: read.snapshot.meta.id,
      contractChanges,
      breakingCandidates,
      risks,
      unknowns,
      impactedEdges,
      unconsumedChanges,
      unattachedFindings: drift.unattachedFindings.map(findingOf),
      rationale,
      summary: {
        changedCount: contractChanges.length,
        breakingCount: breakingCandidates.length,
        riskCount: risks.length,
        unknownCount: unknowns.length,
        impactedEdgeCount: impactedEdges.length,
        unconsumedCount: unconsumedChanges.length,
      },
    },
  });
}
