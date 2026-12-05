import {
  buildPreflightManifest,
  deriveTestPlan as deriveTestPlanCore,
  type PreflightManifest,
  type TestPlanResult,
} from "@causoryn/preflight";
import { z } from "zod";

import { createSourceRevisionReader } from "../../composition/index.js";
import { buildEnvelope, type Envelope } from "../../envelope.js";
import { ContractClassificationSchema } from "../contracts/shared.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import { guardPreflightCoverageParams } from "../shared/cross-mode-guards.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  resolveEnvelopeSnapshot,
  type VerificationServiceDeps,
} from "../shared/service-deps.js";
import {
  COVERAGE_BOUND_PLAN_LIMITATION,
  CoverageReportsInputSchema,
  loadCoverageReports,
} from "./coverage-input.js";
import {
  testPlanDataOf,
  TestPlanDataSchema,
  testPlanIdOf,
} from "./derive-test-plan.js";
import { runPreflight } from "./errors.js";

export const PreflightChangeInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  intent: z.string().min(1),
  targetSymbols: z.array(z.string().min(1)).min(1).optional(),
  targetFiles: z.array(z.string().min(1)).min(1).optional(),
  baseSnapshot: z.string().min(1).optional(),
  includeContracts: z.boolean().optional(),
  includeTestPlan: z.boolean().optional(),
  maxDepth: z.number().int().positive().optional(),
  maxPaths: z.number().int().positive().optional(),
  maxNodes: z.number().int().positive().optional(),
  maxDisambiguationCandidates: z.number().int().positive().optional(),
  coverageReports: CoverageReportsInputSchema.optional(),
});

const PreflightManifestDataSchema = z.strictObject({
  preflightId: z.string().regex(/^preflight:[0-9a-f]{64}$/),
  baseSnapshotId: z.string(),
  intentLabel: z.string(),
  candidateOnly: z.literal(true),
  identifiedTargets: z.array(
    z.strictObject({
      nodeId: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
      origin: z.enum(["symbol", "file"]),
    }),
  ),
  impactCandidates: z.array(
    z.strictObject({
      id: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
      certainty: z.enum(["direct", "indirect", "possible"]),
      resolution: z.enum(["verified", "heuristic", "unresolved"]),
      minDepth: z.number().int().nonnegative(),
      pathCount: z.number().int().nonnegative(),
      pathEvidenceIds: z.array(z.string()),
      targetNodeIds: z.array(z.string()),
    }),
  ),
  contractChecks: z.array(
    z.strictObject({
      contractId: z.string(),
      status: z.enum(["at_risk", "backward_safe", "unknown"]),
      classification: ContractClassificationSchema,
      summary: z.string().optional(),
    }),
  ),
  testPlanId: z.string().optional(),
  requiresDisambiguation: z.boolean(),
  candidateTargets: z.array(
    z.strictObject({
      target: z.string(),
      reason: z.string(),
      candidates: z.array(
        z.strictObject({
          nodeId: z.string(),
          kind: z.string(),
          qualifiedName: z.string(),
          matchBasis: z.enum(["exact-name", "suffix-segment"]),
        }),
      ),
    }),
  ),
  limitations: z.array(z.string()),
  sourceRevision: z
    .strictObject({
      kind: z.literal("working-tree"),
      head: z.string(),
      dirty: z.boolean().optional(),
    })
    .optional(),
});

export const PreflightChangeDataSchema = PreflightManifestDataSchema.extend({
  testPlan: TestPlanDataSchema.nullable(),
});

export async function preflightChange(
  deps: VerificationServiceDeps,
  requestId: string,
  input: z.infer<typeof PreflightChangeInputSchema>,
): Promise<Envelope> {
  guardPreflightCoverageParams(input);
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const root = requireAuthorizedWorkspace(deps, workspaceId);
  const read =
    input.baseSnapshot === undefined
      ? requireSnapshot(deps, workspaceId)
      : resolveEnvelopeSnapshot(deps, workspaceId, input.baseSnapshot);

  const revision = await createSourceRevisionReader().resolveSourceRevision(root);

  const hostLimitations: string[] = [...revision.limitations];
  const coverageWarnings: string[] = [];
  let plan: TestPlanResult | undefined;
  if (input.includeTestPlan !== false) {
    const coverage = await loadCoverageReports(deps, root, input.coverageReports);
    coverageWarnings.push(...coverage.warnings);
    if (coverage.reports.length > 0) hostLimitations.push(COVERAGE_BOUND_PLAN_LIMITATION);
    plan = runPreflight(deps.logger, () =>
      deriveTestPlanCore(read.snapshot, {
        ...(input.targetSymbols === undefined ? {} : { changedSymbols: input.targetSymbols }),
        ...(input.targetFiles === undefined ? {} : { changedFiles: input.targetFiles }),
        ...(coverage.reports.length === 0 ? {} : { coverage: coverage.reports }),
      }),
    );
  } else {
    hostLimitations.push(
      "test plan not derived (includeTestPlan=false); no testPlanId is attached to the manifest",
    );
  }
  if (input.includeContracts === false) {
    hostLimitations.push(
      "contract check not requested (includeContracts=false); contractChecks left empty",
    );
  } else {
    hostLimitations.push(
      "no contract check record derived: the preflight input has no contract version pair (contractChecks is empty; use causoryn_contracts to evaluate contracts)",
    );
  }

  const manifest: PreflightManifest = runPreflight(deps.logger, () =>
    buildPreflightManifest(read.snapshot, {
      intent: input.intent,
      ...(input.targetSymbols === undefined ? {} : { targetSymbols: input.targetSymbols }),
      ...(input.targetFiles === undefined ? {} : { targetFiles: input.targetFiles }),
      ...(input.includeContracts === undefined ? {} : { includeContracts: input.includeContracts }),
      ...(input.includeTestPlan === undefined ? {} : { includeTestPlan: input.includeTestPlan }),
      contractChecks: [],
      ...(plan === undefined ? {} : { testPlanId: testPlanIdOf(plan) }),
      limitations: hostLimitations,
      ...(revision.sourceRevision === undefined ? {} : { sourceRevision: revision.sourceRevision }),
      impactLimits: {
        ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
        ...(input.maxPaths === undefined ? {} : { maxPaths: input.maxPaths }),
        ...(input.maxNodes === undefined ? {} : { maxNodes: input.maxNodes }),
      },
      ...(input.maxDisambiguationCandidates === undefined
        ? {}
        : { maxDisambiguationCandidates: input.maxDisambiguationCandidates }),
      authorizeFile: (file) => {
        const decision = deps.policy.checkFile(root, file);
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
    }),
  );

  deps.preflightStore?.put(manifest);

  const warnings = [...staleWarningOf(read), ...coverageWarnings];
  if (manifest.requiresDisambiguation) {
    warnings.push(
      `${String(manifest.candidateTargets.length)} target(s) could not be linked to a single symbol; candidateTargets are only candidates and are not resolved automatically`,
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
      preflightId: manifest.preflightId,
      baseSnapshotId: manifest.baseSnapshotId,
      intentLabel: manifest.intentLabel,
      candidateOnly: manifest.candidateOnly,
      identifiedTargets: manifest.identifiedTargets.map((target) => ({ ...target })),
      impactCandidates: manifest.impactCandidates.map((candidate) => ({
        ...candidate,
        pathEvidenceIds: [...candidate.pathEvidenceIds],
        targetNodeIds: [...candidate.targetNodeIds],
      })),
      contractChecks: manifest.contractChecks.map((check) => ({
        ...check,
        ...(check.summary === undefined ? {} : { summary: check.summary }),
      })),
      ...(manifest.testPlanId === undefined ? {} : { testPlanId: manifest.testPlanId }),
      requiresDisambiguation: manifest.requiresDisambiguation,
      candidateTargets: manifest.candidateTargets.map((entry) => ({
        target: entry.target,
        reason: entry.reason,
        candidates: entry.candidates.map((candidate) => ({ ...candidate })),
      })),
      limitations: [...manifest.limitations],
      ...(manifest.sourceRevision === undefined
        ? {}
        : {
            sourceRevision: {
              kind: manifest.sourceRevision.kind,
              head: manifest.sourceRevision.head,
              ...(manifest.sourceRevision.dirty === undefined
                ? {}
                : { dirty: manifest.sourceRevision.dirty }),
            },
          }),
      testPlan: plan === undefined ? null : testPlanDataOf(plan),
    },
  });
}
