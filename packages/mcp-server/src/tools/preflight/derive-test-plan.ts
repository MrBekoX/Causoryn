import { canonicalJson, sha256Hex, utf8Encode, type JsonValue } from "@causoryn/domain";
import {
  COVERAGE_FORMATS,
  deriveTestPlan as deriveTestPlanCore,
  MAX_COVERAGE_REPORTS,
  MAX_UNMAPPED_LISTED,
  type TestPlanCoverageSection,
  type TestPlanResult,
} from "@causoryn/preflight";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import { guardDeriveTestPlanParams } from "../shared/cross-mode-guards.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type VerificationServiceDeps,
} from "../shared/service-deps.js";
import {
  COVERAGE_BOUND_PLAN_LIMITATION,
  COVERAGE_FREE_REPLAY_WARNING,
  CoverageReportsInputSchema,
  loadCoverageReports,
} from "./coverage-input.js";
import { runPreflight } from "./errors.js";

const TestPlanEdgeRefSchema = z.strictObject({
  edgeId: z.string(),
  kind: z.string(),
  from: z.string(),
  to: z.string(),
  resolution: z.enum(["verified", "heuristic", "unresolved"]),
  evidenceIds: z.array(z.string()),
});

const TestPlanCandidateSchema = z.strictObject({
  candidateId: z.string(),
  testNodeId: z.string(),
  testQualifiedName: z.string(),
  testKind: z.string(),
  changedNodeId: z.string(),
  changedQualifiedName: z.string(),
  matchLevel: z.enum(["direct", "naming", "call-site"]),
  resolution: z.enum(["verified", "heuristic", "unresolved"]),
  depth: z.number().int().nonnegative(),
  reason: z.string(),
  evidenceIds: z.array(z.string()),
  edges: z.array(TestPlanEdgeRefSchema),
});

const CoverageSourceSchema = z.strictObject({
  reportIndex: z.number().int().positive(),
  format: z.enum(COVERAGE_FORMATS),
  file: z.string(),
});

const ObservedCandidateSchema = z.strictObject({
  candidateId: z.string(),
  testNodeId: z.string(),
  testQualifiedName: z.string(),
  testKind: z.string(),
  changedNodeId: z.string(),
  changedQualifiedName: z.string(),
  matchLevel: z.literal("observed"),
  resolution: z.enum(["verified", "heuristic", "unresolved"]),
  observedTestName: z.string(),
  coveredLines: z.number().int().nonnegative(),
  executableLines: z.number().int().nonnegative(),
  source: CoverageSourceSchema,
  evidenceIds: z.array(z.string()),
  reason: z.string(),
});

const SuiteCoveredSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
  testIdentity: z.enum(["unknown", "unmapped"]),
  coveredLines: z.number().int().nonnegative(),
  executableLines: z.number().int().nonnegative(),
  source: CoverageSourceSchema,
  reason: z.string(),
});

const CoverageReportSummarySchema = z.strictObject({
  index: z.number().int().positive(),
  format: z.enum(COVERAGE_FORMATS),
  testIdentity: z.enum(["recorded", "none"]),
  files: z.number().int().nonnegative(),
  mappedFiles: z.number().int().nonnegative(),
  unmatchedFiles: z.number().int().nonnegative(),
  ambiguousFiles: z.number().int().nonnegative(),
});

/** Present only when coverage reports were supplied (WP8 / D21). */
const TestPlanCoverageSchema = z.strictObject({
  reports: z.array(CoverageReportSummarySchema).max(MAX_COVERAGE_REPORTS),
  observedCandidates: z.array(ObservedCandidateSchema),
  suiteCovered: z.array(SuiteCoveredSchema),
  unmappedTests: z.array(z.string()).max(MAX_UNMAPPED_LISTED),
  unmappedTestCount: z.number().int().nonnegative(),
  diagnostics: z.array(z.string()),
});

export const TestPlanDataSchema = z.strictObject({
  planId: z.string().regex(/^testplan:[0-9a-f]{64}$/),
  snapshotId: z.string(),
  identifiedSymbols: z.array(
    z.strictObject({
      nodeId: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
    }),
  ),
  unresolvedSymbols: z.array(
    z.strictObject({ target: z.string(), reason: z.string() }),
  ),
  candidates: z.array(TestPlanCandidateSchema),
  missingCoverageCandidates: z.array(
    z.strictObject({
      nodeId: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
      reason: z.string(),
    }),
  ),
  summary: z.strictObject({
    direct: z.number().int().nonnegative(),
    naming: z.number().int().nonnegative(),
    callSite: z.number().int().nonnegative(),
    totalCandidates: z.number().int().nonnegative(),
    missingCoverageCandidates: z.number().int().nonnegative(),
    observed: z.number().int().nonnegative().optional(),
  }),
  truncated: z.boolean(),
  truncatedBy: z.array(z.enum(["maxCandidates", "maxDepth"])),
  limits: z.strictObject({
    maxDepth: z.number().int().positive(),
    maxCandidates: z.number().int().positive(),
  }),
  rationales: z.array(z.string()),
  coverage: TestPlanCoverageSchema.optional(),
});

export const DeriveTestPlanDataSchema = TestPlanDataSchema;

export function testPlanIdOf(plan: TestPlanResult): string {
  return `testplan:${sha256Hex(utf8Encode(canonicalJson(testPlanJsonValue(plan))))}`;
}

function testPlanJsonValue(plan: TestPlanResult): JsonValue {
  return {
    snapshotId: plan.snapshotId,
    identifiedSymbols: plan.identifiedSymbols.map((symbol) => ({
      nodeId: symbol.nodeId,
      kind: symbol.kind,
      qualifiedName: symbol.qualifiedName,
    })),
    unresolvedSymbols: plan.unresolvedSymbols.map((entry) => ({
      target: entry.target,
      reason: entry.reason,
    })),
    candidates: plan.candidates.map((candidate) => ({
      candidateId: candidate.candidateId,
      testNodeId: candidate.testNodeId,
      testQualifiedName: candidate.testQualifiedName,
      testKind: candidate.testKind,
      changedNodeId: candidate.changedNodeId,
      changedQualifiedName: candidate.changedQualifiedName,
      matchLevel: candidate.matchLevel,
      resolution: candidate.resolution,
      depth: candidate.depth,
      reason: candidate.reason,
      evidenceIds: [...candidate.evidenceIds],
      edges: candidate.edges.map((edge) => ({
        edgeId: edge.edgeId,
        kind: edge.kind,
        from: edge.from,
        to: edge.to,
        resolution: edge.resolution,
        evidenceIds: [...edge.evidenceIds],
      })),
    })),
    missingCoverageCandidates: plan.missingCoverageCandidates.map((entry) => ({
      nodeId: entry.nodeId,
      kind: entry.kind,
      qualifiedName: entry.qualifiedName,
      reason: entry.reason,
    })),
    summary: {
      direct: plan.summary.direct,
      naming: plan.summary.naming,
      callSite: plan.summary.callSite,
      totalCandidates: plan.summary.totalCandidates,
      missingCoverageCandidates: plan.summary.missingCoverageCandidates,
      ...(plan.summary.observed === undefined ? {} : { observed: plan.summary.observed }),
    },
    truncated: plan.truncated,
    truncatedBy: [...plan.truncatedBy],
    limits: { maxDepth: plan.limits.maxDepth, maxCandidates: plan.limits.maxCandidates },
    rationales: [...plan.rationales],
    // Only present with coverage, so the id of a plan without coverage never changes.
    ...(plan.coverage === undefined ? {} : { coverage: coverageDataOf(plan.coverage) }),
  };
}

function coverageDataOf(section: TestPlanCoverageSection): z.infer<typeof TestPlanCoverageSchema> {
  return {
    reports: section.reports.map((report) => ({ ...report })),
    observedCandidates: section.observedCandidates.map((candidate) => ({
      ...candidate,
      source: { ...candidate.source },
      evidenceIds: [...candidate.evidenceIds],
    })),
    suiteCovered: section.suiteCovered.map((entry) => ({ ...entry, source: { ...entry.source } })),
    unmappedTests: [...section.unmappedTests],
    unmappedTestCount: section.unmappedTestCount,
    diagnostics: [...section.diagnostics],
  };
}

export function testPlanDataOf(plan: TestPlanResult): z.infer<typeof TestPlanDataSchema> {
  return {
    planId: testPlanIdOf(plan),
    snapshotId: plan.snapshotId,
    identifiedSymbols: plan.identifiedSymbols.map((symbol) => ({ ...symbol })),
    unresolvedSymbols: plan.unresolvedSymbols.map((entry) => ({ ...entry })),
    candidates: plan.candidates.map((candidate) => ({
      ...candidate,
      evidenceIds: [...candidate.evidenceIds],
      edges: candidate.edges.map((edge) => ({ ...edge, evidenceIds: [...edge.evidenceIds] })),
    })),
    missingCoverageCandidates: plan.missingCoverageCandidates.map((entry) => ({ ...entry })),
    summary: { ...plan.summary },
    truncated: plan.truncated,
    truncatedBy: [...plan.truncatedBy],
    limits: { ...plan.limits },
    rationales: [...plan.rationales],
    ...(plan.coverage === undefined ? {} : { coverage: coverageDataOf(plan.coverage) }),
  };
}

export const DeriveTestPlanInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  changeSet: z
    .strictObject({
      changedSymbols: z.array(z.string().min(1)).min(1).optional(),
      changedFiles: z.array(z.string().min(1)).min(1).optional(),
    })
    .optional(),
  preflightId: z.string().min(1).optional(),
  maxDepth: z.number().int().positive().optional(),
  maxCandidates: z.number().int().positive().optional(),
  coverageReports: CoverageReportsInputSchema.optional(),
});

export async function deriveTestPlan(
  deps: VerificationServiceDeps,
  requestId: string,
  input: z.infer<typeof DeriveTestPlanInputSchema>,
): Promise<Envelope> {
  guardDeriveTestPlanParams(input);
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const root = requireAuthorizedWorkspace(deps, workspaceId);

  const changeSet = input.changeSet;
  if (input.preflightId !== undefined && changeSet !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "changeSet and preflightId cannot both be provided; supply exactly one",
    );
  }
  if (input.preflightId === undefined && changeSet === undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "Either changeSet (changedSymbols and/or changedFiles) or preflightId is required",
    );
  }

  let read = requireSnapshot(deps, workspaceId);
  const replayWarnings: string[] = [];
  let resolvedChangedSymbols: readonly string[] | undefined = changeSet?.changedSymbols;
  let resolvedChangedFiles: readonly string[] | undefined = changeSet?.changedFiles;

  if (input.preflightId !== undefined) {
    const manifest = deps.preflightStore?.get(input.preflightId);
    if (manifest === undefined) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `preflightId not found or expired in this server process: ${input.preflightId}; run causoryn_preflight_change first or provide changeSet directly`,
      );
    }

    if (manifest.limitations.includes(COVERAGE_BOUND_PLAN_LIMITATION)) {
      replayWarnings.push(COVERAGE_FREE_REPLAY_WARNING);
    }

    const baseSnapshotRead = deps.repository.getSnapshot(manifest.baseSnapshotId);
    if (baseSnapshotRead !== undefined) {
      if (baseSnapshotRead.snapshot.meta.workspaceId !== workspaceId) {
        throw new CausorynToolError(
          "INVALID_ARGUMENT",
          `preflightId belongs to a different workspace: ${input.preflightId}`,
        );
      }
      read = baseSnapshotRead;
    }

    const snapshotNodeIds = new Set(read.snapshot.nodes.map((node) => node.id));
    const symbols = new Set<string>();
    const files = new Set<string>();

    for (const target of manifest.identifiedTargets) {
      if (target.origin === "file") {
        const decision = deps.policy.checkFile(root, target.qualifiedName);
        if (!decision.allowed) {
          throw new CausorynToolError(
            "PATH_DENIED",
            `preflight target file is not authorized: ${target.qualifiedName}${decision.reason ? ` (${decision.reason})` : ""}`,
          );
        }
        files.add(decision.relativePath ?? target.qualifiedName);
      } else {
        symbols.add(snapshotNodeIds.has(target.nodeId) ? target.nodeId : target.qualifiedName);
      }
    }
    for (const unresolved of manifest.candidateTargets) {
      symbols.add(unresolved.target);
    }

    const sortedSymbols = [...symbols].sort();
    const sortedFiles = [...files].sort();
    if (sortedSymbols.length === 0 && sortedFiles.length === 0) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `preflightId ${input.preflightId} contains no target symbols or files to derive a test plan from`,
      );
    }
    resolvedChangedSymbols = sortedSymbols.length > 0 ? sortedSymbols : undefined;
    resolvedChangedFiles = sortedFiles.length > 0 ? sortedFiles : undefined;
  }

  const coverage = await loadCoverageReports(deps, root, input.coverageReports);
  const plan = runPreflight(deps.logger, () =>
    deriveTestPlanCore(read.snapshot, {
      ...(resolvedChangedSymbols === undefined ? {} : { changedSymbols: resolvedChangedSymbols }),
      ...(resolvedChangedFiles === undefined ? {} : { changedFiles: resolvedChangedFiles }),
      ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
      ...(input.maxCandidates === undefined ? {} : { maxCandidates: input.maxCandidates }),
      ...(coverage.reports.length === 0 ? {} : { coverage: coverage.reports }),
    }),
  );

  const warnings = [...staleWarningOf(read), ...coverage.warnings, ...replayWarnings];
  if (plan.truncated) {
    warnings.push(
      `test plan truncated by limits (${plan.truncatedBy.join(", ")}); more candidates may exist (raise the limits; ceilings are set by the resource budget)`,
    );
  }

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: read.snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(read.snapshot),
    warnings,
    data: testPlanDataOf(plan),
  });
}
