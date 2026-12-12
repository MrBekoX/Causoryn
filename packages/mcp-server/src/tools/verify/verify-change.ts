import type { PreflightManifest } from "@causoryn/preflight";
import {
  verifyChange,
  type VerificationReport,
  type VerifyRulesProvenance,
} from "@causoryn/verification";
import type { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  type VerificationServiceDeps,
} from "../shared/service-deps.js";
import { loadContractInputs, type ContractVerifyInputs } from "./contract-inputs.js";
import {
  loadGuardInputs,
  projectWorkingTree,
  resolveBaseSnapshot,
  rethrowAsToolError,
  runVerification,
} from "./guard-inputs.js";
import { resolveTrustedCommit } from "./trusted-git.js";
import type { VerifyChangeInputSchema } from "./verify-schemas.js";

const DEFAULT_VERIFY_CHECKS = ["architecture", "graph-diff", "test-plan"] as const;
export const MAX_VERIFY_WARNINGS = 50;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministically orders and caps envelope warnings to `MAX_VERIFY_WARNINGS` (50).
 * High-priority verification warnings (stale snapshot, guard policy, untrusted rules,
 * contract gaps) always precede sorted working-tree projection warnings so they are
 * never truncated away by noisy compiler/adapter diagnostics.
 */
export function capVerifyWarnings(
  priorityWarnings: readonly string[],
  projectionWarnings: readonly string[],
): string[] {
  const sortedProjection = [...projectionWarnings].sort(compareCodeUnits);
  const combined = [...priorityWarnings, ...sortedProjection];
  if (combined.length <= MAX_VERIFY_WARNINGS) return combined;
  const keptCount = MAX_VERIFY_WARNINGS - 1;
  const omittedCount = combined.length - keptCount;
  return [
    ...combined.slice(0, keptCount),
    `... (+${String(omittedCount)} more warning(s) omitted; max ${String(MAX_VERIFY_WARNINGS)})`,
  ];
}

/** Produces a verdict-consistent note while preserving the honesty disclaimer on no_findings. */
export function verdictNoteOf(report: VerificationReport): string {
  switch (report.verdict) {
    case "no_findings":
      return report.verdictNote;
    case "inconclusive": {
      const missing = report.incompleteChecks.join(", ");
      return missing.length > 0
        ? `inconclusive: requested check(s) could not be evaluated (${missing}); resolve missing inputs or re-index before relying on verification`
        : "inconclusive: verification could not evaluate all requested checks; inspect verdictRationale and unknowns before relying on this result";
    }
    case "blocking_findings":
      return "blocking_findings: one or more blocking architecture errors or breaking_candidate contract changes were detected; address blocking findings before proceeding";
    case "review_required": {
      const primaryRule = report.verdictRationale[0]?.rule;
      return primaryRule === undefined
        ? "review_required: manual review is required; inspect verdictRationale, findings, and limitations before proceeding"
        : `review_required: manual review is required (${primaryRule}); inspect verdictRationale, findings, and limitations before proceeding`;
    }
  }
}

export async function verifyChangeTool(
  deps: VerificationServiceDeps,
  requestId: string,
  input: z.infer<typeof VerifyChangeInputSchema>,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const canonicalRoot = requireAuthorizedWorkspace(deps, workspaceId);

  if (input.preflightId === undefined && input.baseSnapshot === undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "preflightId or baseSnapshot is required: provide at least one; to get a preflightId, call causoryn_preflight_change first",
    );
  }

  let baseSnapshotId = input.baseSnapshot;
  let manifest: PreflightManifest | undefined;
  if (input.preflightId !== undefined) {
    manifest = deps.preflightStore?.get(input.preflightId);
    if (manifest === undefined) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `preflightId could not be resolved: unknown ID ${input.preflightId}; a manifest can only be resolved if causoryn_preflight_change created it in this server process (the store is in-memory); otherwise identify the change set with a baseSnapshot ID`,
      );
    }
    if (baseSnapshotId === undefined) {
      baseSnapshotId = manifest.baseSnapshotId;
    } else if (baseSnapshotId !== manifest.baseSnapshotId) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `preflightId and baseSnapshot do not match: the manifest base is ${manifest.baseSnapshotId} but baseSnapshot is ${baseSnapshotId}; pass the same base snapshot ID or only one of them`,
      );
    }
  }
  if (baseSnapshotId === undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "preflightId or baseSnapshot is required: provide at least one",
    );
  }
  const baseRead = resolveBaseSnapshot(deps, workspaceId, baseSnapshotId);
  const baseSnapshot = baseRead.snapshot;

  const projection = await projectWorkingTree(deps, canonicalRoot).catch((error: unknown) =>
    rethrowAsToolError(error, requestId),
  );

  const requestedChecks = input.checks ?? [...DEFAULT_VERIFY_CHECKS];
  const architectureRequested = requestedChecks.includes("architecture");
  const contractsRequested = requestedChecks.includes("contracts");
  const manifestHead = manifest?.sourceRevision?.head;
  const trustedBaseRef = input.baseRef ?? manifestHead ?? "HEAD";
  const refOrigin: NonNullable<VerifyRulesProvenance["refOrigin"]> =
    input.baseRef !== undefined
      ? "explicit"
      : manifestHead !== undefined
        ? "preflight-manifest"
        : "default-head";
  // One SHA for every check that reads from git: rules and contract specs can never come from two commits.
  const trustedCommit =
    architectureRequested || contractsRequested
      ? await resolveTrustedCommit(canonicalRoot, trustedBaseRef, input.baseRef).catch(
          (error: unknown) => rethrowAsToolError(error, requestId),
        )
      : undefined;
  const guard = await loadGuardInputs(
    deps,
    canonicalRoot,
    architectureRequested,
    trustedBaseRef,
    refOrigin,
    trustedCommit,
  ).catch((error: unknown) => rethrowAsToolError(error, requestId));
  const contracts: ContractVerifyInputs | undefined = contractsRequested
    ? await loadContractInputs({
        deps,
        canonicalRoot,
        baseSnapshot,
        targetSnapshot: projection.snapshot,
        projection: { diagnostics: projection.diagnostics, fileHashes: projection.fileHashes },
        trustedBaseRef,
        // Only a baseRef the caller passed is the user's own choice of before state; the manifest head and the HEAD default are not.
        explicitBaseRef: input.baseRef !== undefined,
        trustedCommit,
      }).catch((error: unknown) => rethrowAsToolError(error, requestId))
    : undefined;

  const report: VerificationReport = runVerification(() =>
    verifyChange({
      baseSnapshot,
      targetSnapshot: projection.snapshot,
      checks: requestedChecks,
      ...(input.preflightId === undefined ? {} : { preflightId: input.preflightId }),
      resolvePreflight: (id: string) => deps.preflightStore?.get(id),
      authorizeFile: (file: string) => {
        const decision = deps.policy.checkFile(canonicalRoot, file);
        return decision.allowed
          ? {
              allowed: true,
              ...(decision.relativePath === undefined ? {} : { relativePath: decision.relativePath }),
            }
          : {
              allowed: false,
              ...(decision.code === undefined ? {} : { code: decision.code }),
              ...(decision.reason === undefined ? {} : { reason: decision.reason }),
            };
      },
      ...(guard.guardPolicy === undefined ? {} : { guardPolicy: guard.guardPolicy }),
      ...(guard.guardBaseline === undefined ? {} : { guardBaseline: guard.guardBaseline }),
      ...(guard.provenance === undefined ? {} : { rulesProvenance: guard.provenance }),
      ...(contracts?.contractDrift === undefined ? {} : { contractDrift: contracts.contractDrift }),
      ...(contracts?.contractSpecs === undefined ? {} : { contractSpecs: contracts.contractSpecs }),
      ...(contracts === undefined || contracts.contractNotes.length === 0
        ? {}
        : { contractNotes: contracts.contractNotes }),
      ...(contracts === undefined || contracts.contractCoverageGaps.length === 0
        ? {}
        : { contractCoverageGaps: contracts.contractCoverageGaps }),
      ...(input.observedTestRun === undefined
        ? {}
        : {
            observedTestRun: {
              state: input.observedTestRun.state,
              evidenceRef: input.observedTestRun.evidenceRef,
              ...(input.observedTestRun.evidenceSha256 === undefined
                ? {}
                : { evidenceSha256: input.observedTestRun.evidenceSha256 }),
              ...(input.observedTestRun.evidenceIds === undefined
                ? {}
                : { evidenceIds: [...input.observedTestRun.evidenceIds] }),
              observedCount: input.observedTestRun.observedCount,
              ...(input.observedTestRun.passedCount === undefined
                ? {}
                : { passedCount: input.observedTestRun.passedCount }),
              ...(input.observedTestRun.failedCount === undefined
                ? {}
                : { failedCount: input.observedTestRun.failedCount }),
              ...(input.observedTestRun.testNames === undefined
                ? {}
                : { testNames: [...input.observedTestRun.testNames] }),
            },
          }),
    }),
  requestId);

  const priorityWarnings = staleWarningOf(baseRead);
  if (guard.warning !== undefined) priorityWarnings.push(guard.warning);
  if (report.trustWarning !== undefined) {
    const reason =
      guard.provenance?.fallbackReason === "rules-not-in-ref"
        ? `not found in git ref ${trustedBaseRef}`
        : `git ref ${trustedBaseRef} could not be read`;
    priorityWarnings.push(
      `${report.trustWarning}: .causoryn/architecture.rules.yaml was loaded from the untrusted working tree (${reason}); the verdict cannot be no_findings, verify rules were not weakened in this diff`,
    );
  }
  if (contracts?.warning !== undefined) priorityWarnings.push(contracts.warning);
  const warnings = capVerifyWarnings(priorityWarnings, projection.warnings);
  const data: VerificationReport = {
    ...report,
    verdictNote: verdictNoteOf(report),
  };

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: baseSnapshot.meta.id,
    status: envelopeStatusOf(baseRead),
    coverage: coverageOf(baseSnapshot),
    warnings,
    data,
  });
}
