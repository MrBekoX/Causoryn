import {
  canonicalJson,
  sha256Hex,
  utf8Encode,
  type JsonValue,
} from "@causoryn/domain";
import type { GuardFinding } from "@causoryn/graph";

import type {
  TestPlanCheckResult,
  VerificationReport,
  VerifyTestStatus,
} from "./test-status-schema.js";
import type {
  ArchitectureCheckResult,
  ContractsCheckResult,
  GraphDiffCheckResult,
  PreflightAlignment,
  VerifyRulesProvenance,
} from "./types.js";

/* ------------------------------------------------------------------ */
/* Canonical JSON gövde kurucuları (manifest.ts örüntüsü; cast yok)    */
/* ------------------------------------------------------------------ */

function findingJsonValue(finding: GuardFinding): JsonValue {
  return {
    id: finding.id,
    ruleId: finding.ruleId,
    ruleType: finding.ruleType,
    severity: finding.severity,
    from: finding.from,
    to: finding.to,
    ...(finding.fromPath === undefined ? {} : { fromPath: finding.fromPath }),
    ...(finding.toPath === undefined ? {} : { toPath: finding.toPath }),
    evidenceIds: [...finding.evidenceIds],
    ...(finding.cycle === undefined ? {} : { cycle: [...finding.cycle] }),
    suppressed: finding.suppressed,
    ...(finding.suppression === undefined
      ? {}
      : {
          suppression: {
            reason: finding.suppression.reason,
            owner: finding.suppression.owner,
            date: finding.suppression.date,
          },
        }),
    snapshotId: finding.snapshotId,
  };
}

function architectureCheckJsonValue(check: ArchitectureCheckResult): JsonValue {
  return {
    status: check.status,
    findings: check.findings.map(findingJsonValue),
    suppressedCount: check.suppressedCount,
    evidenceIds: [...check.evidenceIds],
    limitations: [...check.limitations],
  };
}

function contractsCheckJsonValue(check: ContractsCheckResult): JsonValue {
  return {
    status: check.status,
    drift: check.drift.map((entry) => ({
      matchKey: entry.matchKey,
      contractId: entry.contractId,
      name: entry.name,
      changeKind: entry.changeKind,
      compatibility: entry.compatibility,
      summary: entry.summary,
    })),
    unconsumedChanges: check.unconsumedChanges.map((change) => ({
      contractId: change.contractId,
      changeKind: change.changeKind,
      summary: change.summary,
    })),
    evidenceIds: [...check.evidenceIds],
    limitations: [...check.limitations],
    // `specs` and `links` are written only when present, so a report without them keeps its reportId.
    ...(check.specs === undefined
      ? {}
      : {
          specs: check.specs.map((spec) => ({
            relativePath: spec.relativePath,
            change: spec.change,
            classification: spec.classification,
            ...(spec.reason === undefined ? {} : { reason: spec.reason }),
          })),
        }),
    ...(check.links === undefined
      ? {}
      : {
          links: check.links.map((link) => ({
            contractId: link.contractId,
            contractName: link.contractName,
            specPath: link.specPath,
            edgeKind: link.edgeKind,
            from: {
              nodeId: link.from.nodeId,
              kind: link.from.kind,
              qualifiedName: link.from.qualifiedName,
              ...(link.from.relativePath === undefined ? {} : { relativePath: link.from.relativePath }),
            },
            state: link.state,
            resolution: link.resolution,
            evidenceIds: [...link.evidenceIds],
          })),
        }),
  };
}

function graphDiffCheckJsonValue(check: GraphDiffCheckResult): JsonValue {
  const summary = check.diffSummary;
  return {
    status: check.status,
    diffSummary: {
      added: summary.added,
      removed: summary.removed,
      changed: summary.changed,
      renamed: summary.renamed,
      uncertain: summary.uncertain,
      unchangedNodes: summary.unchangedNodes,
      edgeAdded: summary.edgeAdded,
      edgeRemoved: summary.edgeRemoved,
      edgeChanged: summary.edgeChanged,
      edgeUnchanged: summary.edgeUnchanged,
      apiSurfaceChanges: summary.apiSurfaceChanges,
    },
    apiSurfaceChanges: check.apiSurfaceChanges,
    evidenceIds: [...check.evidenceIds],
    limitations: [...check.limitations],
  };
}

function testStatusJsonValue(status: VerifyTestStatus): JsonValue {
  if (status.state === "not_run") {
    return {
      state: status.state,
      recommendedCount: status.recommendedCount,
      observedCount: status.observedCount,
    };
  }
  return {
    state: status.state,
    engineVerified: status.engineVerified,
    hostAssertedPassed: status.hostAssertedPassed,
    recommendedCount: status.recommendedCount,
    observedCount: status.observedCount,
    evidenceRef: status.evidenceRef,
    ...(status.evidenceSha256 === undefined ? {} : { evidenceSha256: status.evidenceSha256 }),
    ...(status.evidenceIds === undefined ? {} : { evidenceIds: [...status.evidenceIds] }),
    ...(status.passedCount === undefined ? {} : { passedCount: status.passedCount }),
    ...(status.failedCount === undefined ? {} : { failedCount: status.failedCount }),
  };
}

function testPlanCheckJsonValue(check: TestPlanCheckResult): JsonValue {
  return {
    status: check.status,
    run: testStatusJsonValue(check.run),
    derivedFrom: check.derivedFrom,
    recommendedCount: check.recommendedCount,
    candidates: check.candidates.map((candidate) => ({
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
      edges: candidate.edges.map((edgeRef) => ({
        edgeId: edgeRef.edgeId,
        kind: edgeRef.kind,
        from: edgeRef.from,
        to: edgeRef.to,
        resolution: edgeRef.resolution,
        evidenceIds: [...edgeRef.evidenceIds],
      })),
    })),
    candidateStatuses: check.candidateStatuses.map((entry) => ({
      candidateId: entry.candidateId,
      testNodeId: entry.testNodeId,
      testQualifiedName: entry.testQualifiedName,
      status: entry.status,
    })),
    missingCoverageCandidates: check.missingCoverageCandidates.map((candidate) => ({
      nodeId: candidate.nodeId,
      kind: candidate.kind,
      qualifiedName: candidate.qualifiedName,
      reason: candidate.reason,
    })),
    unresolvedTargets: check.unresolvedTargets.map((unresolved) => ({
      target: unresolved.target,
      reason: unresolved.reason,
    })),
    evidenceIds: [...check.evidenceIds],
    limitations: [...check.limitations],
  };
}

function alignmentJsonValue(alignment: PreflightAlignment): JsonValue {
  return {
    preflightId: alignment.preflightId,
    targets: alignment.targets.map((target) => ({
      target: target.target,
      origin: target.origin,
      observedInDiff: target.observedInDiff,
    })),
    anyObserved: alignment.anyObserved,
  };
}

function rulesProvenanceJsonValue(provenance: VerifyRulesProvenance): JsonValue {
  return {
    source: provenance.source,
    ...(provenance.ref === undefined ? {} : { ref: provenance.ref }),
    ...(provenance.commit === undefined ? {} : { commit: provenance.commit }),
    ...(provenance.refOrigin === undefined ? {} : { refOrigin: provenance.refOrigin }),
    ...(provenance.fallbackReason === undefined
      ? {}
      : { fallbackReason: provenance.fallbackReason }),
  };
}

/** reportId karmasına giren gövde (kimlik alanı hariç tüm rapor). */
export function reportBodyJsonValue(
  body: Omit<VerificationReport, "reportId">,
): Record<string, JsonValue> {
  return {
    baseSnapshotId: body.baseSnapshotId,
    targetSnapshotId: body.targetSnapshotId,
    targetRevision: body.targetRevision,
    ...(body.preflightId === undefined ? {} : { preflightId: body.preflightId }),
    requestedChecks: [...body.requestedChecks],
    verdict: body.verdict,
    verdictNote: body.verdictNote,
    verdictRationale: body.verdictRationale.map((rule) => ({
      rule: rule.rule,
      detail: rule.detail,
    })),
    incompleteChecks: [...body.incompleteChecks],
    disclaimers: [...body.disclaimers],
    architectureFindings: body.architectureFindings.map(findingJsonValue),
    contractDrift: body.contractDrift.map((entry) => ({
      matchKey: entry.matchKey,
      contractId: entry.contractId,
      name: entry.name,
      changeKind: entry.changeKind,
      compatibility: entry.compatibility,
      summary: entry.summary,
    })),
    tests: testStatusJsonValue(body.tests),
    unknowns: [...body.unknowns],
    evidenceIds: [...body.evidenceIds],
    checks: {
      architecture: architectureCheckJsonValue(body.checks.architecture),
      contracts: contractsCheckJsonValue(body.checks.contracts),
      graphDiff: graphDiffCheckJsonValue(body.checks.graphDiff),
      testPlan: testPlanCheckJsonValue(body.checks.testPlan),
    },
    ...(body.preflightAlignment === undefined
      ? {}
      : { preflightAlignment: alignmentJsonValue(body.preflightAlignment) }),
    limitations: [...body.limitations],
    ...(body.rulesProvenance === undefined
      ? {}
      : { rulesProvenance: rulesProvenanceJsonValue(body.rulesProvenance) }),
    ...(body.trustWarning === undefined ? {} : { trustWarning: body.trustWarning }),
  };
}

/** Computes the deterministic `verification:<sha256>` report ID. */
export function computeVerificationReportId(
  body: Omit<VerificationReport, "reportId">,
): string {
  const contentHash = sha256Hex(utf8Encode(canonicalJson(reportBodyJsonValue(body))));
  return `verification:${contentHash}`;
}

/**
 * Raporun canonical JSON seri hâli — sprint kapısı (Faz E "before/after
 * reproducibility") bu çıktının iki koşumda byte-deterministik olduğunu
 * test ile kanıtlar. Saat/rastgelelik alanı içermez.
 */
export function serializeVerificationReport(report: VerificationReport): string {
  return canonicalJson({
    ...reportBodyJsonValue(report),
    reportId: report.reportId,
  });
}
