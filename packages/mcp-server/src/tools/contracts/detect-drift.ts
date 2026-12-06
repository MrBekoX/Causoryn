import {
  DEFAULT_CONTRACT_INDEX_LIMITS,
  detectContractDrift,
  discoverContractsFromTexts,
  MAX_ANCHOR_ROUTE_CHARS,
  matchAnchorGroups,
  readContractFiles,
  remainingAnchorBudget,
  scanServiceAnchors,
  type GroupedMatch,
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
import { snapshotEndpointAnchors } from "./snapshot-anchors.js";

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

function isCut(match: GroupedMatch): boolean {
  return match.pairTruncated || match.droppedEdges > 0;
}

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
    // The route registrations the language adapters resolved into the snapshot join the
    // regex anchors; a registration anchorFiles already covers is not added again. One whose handler no
    // adapter proved (it may be a client call) is capped at heuristic, exactly as at index time.
    const fromFiles = anchors.length;
    const indexed = snapshotEndpointAnchors(
      read.snapshot,
      anchors,
      remainingAnchorBudget(DEFAULT_CONTRACT_INDEX_LIMITS.maxAnchors, anchors.length),
    );
    const groups = { strong: [...anchors, ...indexed.anchors], unprovenEndpoints: indexed.unproven };
    // Bounded like the index layer: a hostile snapshot (20,000 same-shape registrations) must not
    // turn the matching into millions of edges.
    const baseMatch = matchAnchorGroups(base.contracts, groups, DEFAULT_CONTRACT_INDEX_LIMITS.maxEdges);
    const targetMatch = matchAnchorGroups(target.contracts, groups, DEFAULT_CONTRACT_INDEX_LIMITS.maxEdges);
    return {
      base,
      target,
      drift: detectContractDrift({ base, target, baseEdges: baseMatch.edges, targetEdges: targetMatch.edges }),
      anchorSources: {
        fromFiles,
        indexed: indexed.anchors.length + indexed.unproven.length,
        indexedTruncated: indexed.truncated,
        matchingCut: isCut(baseMatch) || isCut(targetMatch),
        // The anchors are matched on both sides, so the same ones are skipped on each; the operations
        // differ per side, so the larger count of the two stands.
        skippedRoutes: indexed.skippedRoutes + Math.max(baseMatch.skippedRoutes, targetMatch.skippedRoutes),
      },
    };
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
  const { fromFiles, indexed, indexedTruncated, matchingCut, skippedRoutes } = result.anchorSources;
  if (indexed > 0 || indexedTruncated) {
    // The anchors are what the index saw: the working tree may have moved on (the specs are read now).
    // With nothing kept and the list cut, the anchorFiles anchors alone filled the cap.
    warnings.push(
      `anchors: ${String(indexed)} indexed endpoint(s), ${String(fromFiles)} from anchorFiles` +
        (indexedTruncated
          ? `; the indexed list was cut at ${String(DEFAULT_CONTRACT_INDEX_LIMITS.maxAnchors)} anchors` +
            (indexed === 0 ? ": anchorFiles already reached the cap" : "")
          : "") +
        (input.anchorFiles === undefined
          ? "; publish/subscribe and table consumers are read only from anchorFiles"
          : "") +
        `; indexed anchors come from snapshot ${read.snapshot.meta.id} (indexed at ${read.snapshot.meta.createdAt}) and may predate edits in the working tree: run causoryn_status action: "refresh" to update them`,
    );
  }
  if (skippedRoutes > 0) {
    warnings.push(
      `skipped ${String(skippedRoutes)} route(s) over the ${String(MAX_ANCHOR_ROUTE_CHARS)}-character limit (a registration from the snapshot or anchorFiles, or a contract's route); they are not matched`,
    );
  }
  if (matchingCut) {
    warnings.push(
      `anchor matching was cut at ${String(DEFAULT_CONTRACT_INDEX_LIMITS.maxEdges)} edges per spec side; impactedEdges lists a deterministic part of the impact (too many registrations share the changed routes)`,
    );
  }
  if (input.anchorFiles === undefined && contractChanges.length > 0 && impactedEdges.length === 0) {
    warnings.push(
      "anchorFiles not provided: consumer/producer anchors could not be scanned and no indexed route registration links to the changed contracts; the impact graph is empty and every change is listed in unconsumedChanges (unresolved consumers)",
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
