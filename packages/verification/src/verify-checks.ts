import type { SnapshotGraph } from "@causoryn/domain";
import {
  findGuardWarnings,
  findViolations,
  type ArchitectureBaseline,
  type ArchitectureDiff,
} from "@causoryn/graph";
import type {
  ContractDriftItem,
  ContractDriftResult,
} from "@causoryn/contracts";
import {
  deriveTestPlan,
  type TestPlanCandidate,
} from "@causoryn/preflight";

import type {
  TestPlanCheckResult,
  VerifyChangeInput,
  VerifyTestCandidateStatus,
} from "./test-status-schema.js";
import type {
  ArchitectureCheckResult,
  ContractsCheckResult,
  GraphDiffCheckResult,
  VerifyCheckName,
  VerifyContractDriftEntry,
  VerifyRulesProvenance,
} from "./types.js";
import {
  cmp,
  invalid,
  normalizeRulesProvenance,
  rulesProvenanceLimitation,
  sortedUnique,
  testStatusOf,
  type NormalizedObservedRun,
  type VerifyScope,
} from "./verify-inputs.js";

/** guardBaseline verilmediğinde uygulanan boş suppression kümesi. */
const EMPTY_BASELINE: ArchitectureBaseline = { version: 1, suppressions: [] };

/** D3 ContractDriftResult kabuk doğrulaması (array alanları). */
function assertDriftResult(drift: ContractDriftResult): void {
  const arrayFields = [
    "contractChanges",
    "breakingCandidates",
    "risks",
    "unknowns",
    "impactedEdges",
    "unconsumedChanges",
    "unattachedFindings",
    "evaluations",
  ] as const;
  for (const field of arrayFields) {
    if (!Array.isArray(drift[field])) {
      throw invalid(
        `contractDrift input failed validation: the ${field} array is required (expects detectContractDrift output)`,
      );
    }
  }
  if (!Array.isArray(drift.rationale)) {
    throw invalid(
      "contractDrift input failed validation: the rationale array is required",
    );
  }
}

function driftEntryOf(
  item: ContractDriftItem,
  compatibility: VerifyContractDriftEntry["compatibility"],
): VerifyContractDriftEntry {
  return {
    matchKey: item.matchKey,
    contractId: item.contractId,
    name: item.name,
    changeKind: item.changeKind,
    compatibility,
    summary: item.summary,
  };
}

export interface ArchitectureEvaluation {
  readonly architecture: ArchitectureCheckResult;
  readonly rulesProvenance: VerifyRulesProvenance | undefined;
  readonly untrustedRulesEvaluated: boolean;
}

/** 7) architecture denetimi: C2 guard kuralları hedef snapshot üzerinde. */
export function evaluateArchitectureCheck(
  requested: ReadonlySet<VerifyCheckName>,
  input: VerifyChangeInput,
  unknowns: string[],
  evidence: Set<string>,
): ArchitectureEvaluation {
  const rulesProvenance = requested.has("architecture")
    ? normalizeRulesProvenance(input.rulesProvenance)
    : undefined;
  let architecture: ArchitectureCheckResult;
  if (!requested.has("architecture")) {
    architecture = {
      status: "not_requested",
      findings: [],
      suppressedCount: 0,
      evidenceIds: [],
      limitations: [`"architecture" check not requested (checks parameter)`],
    };
  } else if (input.guardPolicy === undefined) {
    unknowns.push(
      "architecture check not evaluated: no guard policy provided (expects parseArchitecturePolicy output)",
    );
    architecture = {
      status: "not_evaluated",
      findings: [],
      suppressedCount: 0,
      evidenceIds: [],
      limitations: [
        "architecture check not evaluated: no guard policy provided (expects parseArchitecturePolicy output)",
      ],
    };
  } else {
    const usedDefaultBaseline = input.guardBaseline === undefined;
    const findings = findViolations(
      input.targetSnapshot,
      input.guardPolicy,
      input.guardBaseline ?? EMPTY_BASELINE,
    );
    const suppressedCount = findings.filter((finding) => finding.suppressed).length;
    for (const finding of findings) {
      for (const id of finding.evidenceIds) evidence.add(id);
    }
    const architectureLimitations: string[] = usedDefaultBaseline
      ? ["guardBaseline not provided; an empty suppression set was applied"]
      : [];
    // A rule whose scope holds no node was not evaluated; say so instead of letting the empty
    // finding set read as a clean pass.
    for (const warning of findGuardWarnings(input.targetSnapshot, input.guardPolicy)) {
      architectureLimitations.push(warning.message);
    }
    if (rulesProvenance !== undefined) {
      architectureLimitations.push(rulesProvenanceLimitation(rulesProvenance));
    }
    architecture = {
      status: "evaluated",
      findings,
      suppressedCount,
      evidenceIds: sortedUnique(findings.flatMap((finding) => [...finding.evidenceIds])),
      limitations: architectureLimitations,
    };
  }
  // Trust boundary: an architecture result computed from working-tree rules
  // is never a clean pass (the diff being verified may have edited them).
  const untrustedRulesEvaluated =
    architecture.status === "evaluated" && rulesProvenance?.source === "working-tree";
  return { architecture, rulesProvenance, untrustedRulesEvaluated };
}

export interface ContractsEvaluation {
  readonly contracts: ContractsCheckResult;
  readonly contractDriftEntries: VerifyContractDriftEntry[];
}

/** 8) contracts denetimi: D2/D3 kayıtlarının sınıflama eşlemesi. */
export function evaluateContractsCheck(
  requested: ReadonlySet<VerifyCheckName>,
  contractDrift: ContractDriftResult | undefined,
  unknowns: string[],
): ContractsEvaluation {
  if (!requested.has("contracts")) {
    return {
      contracts: {
        status: "not_requested",
        drift: [],
        unconsumedChanges: [],
        evidenceIds: [],
        limitations: [`"contracts" check not requested (checks parameter)`],
      },
      contractDriftEntries: [],
    };
  }
  if (contractDrift === undefined) {
    const note =
      "contracts check not evaluated: no contract drift result provided (expects detectContractDrift output)";
    unknowns.push(note);
    return {
      contracts: {
        status: "not_evaluated",
        drift: [],
        unconsumedChanges: [],
        evidenceIds: [],
        limitations: [note],
      },
      contractDriftEntries: [],
    };
  }
  assertDriftResult(contractDrift);
  const contractDriftEntries: VerifyContractDriftEntry[] = [
    ...contractDrift.breakingCandidates.map((item) => driftEntryOf(item, "breaking_candidate")),
    ...contractDrift.risks.map((item) => driftEntryOf(item, "risk")),
    ...contractDrift.unknowns.map((item) => driftEntryOf(item, "unknown")),
  ].sort(
    (a, b) =>
      cmp(a.matchKey, b.matchKey) ||
      cmp(a.contractId, b.contractId) ||
      cmp(a.compatibility, b.compatibility),
  );
  const unconsumedChanges = [...contractDrift.unconsumedChanges].sort(
    (a, b) =>
      cmp(a.contractId, b.contractId) ||
      cmp(a.changeKind, b.changeKind) ||
      cmp(a.summary, b.summary),
  );
  for (const entry of contractDriftEntries) {
    if (entry.compatibility === "unknown") {
      unknowns.push(
        `contract "${entry.contractId}" (${entry.matchKey}): classification unknown — ${entry.summary}`,
      );
    }
  }
  for (const change of unconsumedChanges) {
    unknowns.push(
      `contract "${change.contractId}": no consumer edge found; impact could not be evaluated (unresolved consumers)`,
    );
  }
  return {
    contracts: {
      status: "evaluated",
      drift: contractDriftEntries,
      unconsumedChanges,
      evidenceIds: [],
      limitations: [
        "the contracts check reflects contract drift records; actual compatibility can differ by framework, serializer, or runtime, so cases that cannot be decided statically are reported as unknown",
      ],
    },
    contractDriftEntries,
  };
}

/** 9) graph-diff denetimi: her zaman değerlendirilebilir (girdi veridir). */
export function evaluateGraphDiffCheck(
  requested: ReadonlySet<VerifyCheckName>,
  baseSnapshot: SnapshotGraph,
  targetSnapshot: SnapshotGraph,
  diff: ArchitectureDiff,
  diffStrings: ReadonlySet<string>,
  diffWarnings: readonly string[],
  evidence: Set<string>,
): GraphDiffCheckResult {
  const graphDiffEvidenceIds: string[] = [];
  if (requested.has("graph-diff")) {
    for (const record of [...baseSnapshot.evidence, ...targetSnapshot.evidence]) {
      if (record.span !== undefined && diffStrings.has(record.span.relativePath)) {
        graphDiffEvidenceIds.push(record.id);
        evidence.add(record.id);
      }
    }
  }
  const diffTotal =
    diff.summary.added +
    diff.summary.removed +
    diff.summary.changed +
    diff.summary.renamed +
    diff.summary.uncertain +
    diff.summary.edgeAdded +
    diff.summary.edgeRemoved +
    diff.summary.edgeChanged;
  return {
    status: requested.has("graph-diff") ? "evaluated" : "not_requested",
    diffSummary: diff.summary,
    apiSurfaceChanges: diff.summary.apiSurfaceChanges,
    evidenceIds: sortedUnique(graphDiffEvidenceIds),
    limitations: requested.has("graph-diff")
      ? diffTotal === 0
        ? ["graph-diff: base and target content sets are identical (no node or edge changes)"]
        : [...diffWarnings]
      : [`"graph-diff" check not requested (checks parameter)`],
  };
}

export interface TestPlanEvaluation {
  readonly testPlan: TestPlanCheckResult;
  readonly scopeUnresolved: number;
}

/** 10) test-plan denetimi: D6 adayları; kapsam yoksa diff'ten türetilir. */
export function evaluateTestPlanCheck(
  requested: ReadonlySet<VerifyCheckName>,
  targetSnapshot: SnapshotGraph,
  scopeSymbols: readonly string[],
  scopeFiles: readonly string[],
  targetSideSymbols: ReadonlySet<string>,
  targetSidePaths: ReadonlySet<string>,
  observedRun: NormalizedObservedRun | undefined,
  unknowns: string[],
  limitations: string[],
  evidence: Set<string>,
): TestPlanEvaluation {
  let testPlan: TestPlanCheckResult;
  let scopeUnresolved = 0;
  if (!requested.has("test-plan")) {
    testPlan = {
      status: "not_requested",
      run: testStatusOf(0, observedRun),
      derivedFrom: scopeSymbols.length > 0 || scopeFiles.length > 0 ? "scope" : "graph-diff",
      recommendedCount: 0,
      candidates: [],
      candidateStatuses: [],
      missingCoverageCandidates: [],
      unresolvedTargets: [],
      evidenceIds: [],
      limitations: [`"test-plan" check not requested (checks parameter)`],
    };
  } else {
    const derivedScope: VerifyScope =
      scopeSymbols.length > 0 || scopeFiles.length > 0
        ? { source: "scope", changedSymbols: scopeSymbols, changedFiles: scopeFiles }
        : {
            source: "graph-diff",
            changedSymbols: sortedUnique(targetSideSymbols),
            changedFiles: sortedUnique(targetSidePaths),
          };
    if (derivedScope.changedSymbols.length === 0 && derivedScope.changedFiles.length === 0) {
      testPlan = {
        status: "evaluated",
        run: testStatusOf(0, observedRun),
        derivedFrom: derivedScope.source,
        recommendedCount: 0,
        candidates: [],
        candidateStatuses: [],
        missingCoverageCandidates: [],
        unresolvedTargets: [],
        evidenceIds: [],
        limitations: [
          "test plan is empty: base and target are identical (empty change set), so no test candidate can be derived; deciding which tests to run is up to the user or host workflow",
        ],
      };
    } else {
      const plan = deriveTestPlan(targetSnapshot, {
        changedSymbols: derivedScope.changedSymbols,
        changedFiles: derivedScope.changedFiles,
      });
      scopeUnresolved = plan.unresolvedSymbols.length;
      for (const unresolved of plan.unresolvedSymbols) {
        unknowns.push(unresolved.reason);
      }
      const boundNames = new Set(observedRun?.testNames ?? []);
      const candidateStatuses: VerifyTestCandidateStatus[] = plan.candidates.map((candidate) => ({
        candidateId: candidate.candidateId,
        testNodeId: candidate.testNodeId,
        testQualifiedName: candidate.testQualifiedName,
        status:
          boundNames.has(candidate.testNodeId) || boundNames.has(candidate.testQualifiedName)
            ? ("host_asserted" as const)
            : ("not_run" as const),
      }));
      const planEvidence = plan.candidates.flatMap(
        (candidate: TestPlanCandidate) => [...candidate.evidenceIds],
      );
      for (const id of planEvidence) evidence.add(id);
      testPlan = {
        status: scopeUnresolved > 0 ? "partial" : "evaluated",
        run: testStatusOf(plan.summary.totalCandidates, observedRun),
        derivedFrom: derivedScope.source,
        recommendedCount: plan.summary.totalCandidates,
        candidates: plan.candidates,
        candidateStatuses,
        missingCoverageCandidates: plan.missingCoverageCandidates,
        unresolvedTargets: plan.unresolvedSymbols,
        evidenceIds: sortedUnique(planEvidence),
        limitations: plan.rationales,
      };
    }
  }
  limitations.push(...testPlan.limitations);
  if (observedRun !== undefined && observedRun.testNames.length > 0) {
    for (const name of observedRun.testNames) {
      const matched = testPlan.candidates.some(
        (candidate) => candidate.testNodeId === name || candidate.testQualifiedName === name,
      );
      if (!matched) {
        limitations.push(
          `host_asserted test run entry testNames member did not match any test candidate: "${name}" (explicit exact match only; no fabricated coverage)`,
        );
      }
    }
  }
  if (observedRun !== undefined) {
    limitations.push(
      `host_asserted test run recorded (not verified by Causoryn): ${String(observedRun.observedCount)} test(s); evidenceRef: ${observedRun.evidenceRef}` +
        `${observedRun.evidenceSha256 === undefined ? "" : ` (sha256: ${observedRun.evidenceSha256})`}` +
        " (Causoryn does not execute or independently verify tests; engineVerified=false)",
    );
  }
  return { testPlan, scopeUnresolved };
}
