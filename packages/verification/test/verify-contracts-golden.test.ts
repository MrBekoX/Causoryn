import { describe, expect, it } from "vitest";

import {
  createSnapshot,
  type NodeKind,
  type SnapshotEdgeInput,
  type SnapshotGraph,
  type SnapshotNodeInput,
} from "@causoryn/domain";
import type { ContractDriftItem, ContractDriftResult } from "@causoryn/contracts";
import { parseArchitecturePolicy } from "@causoryn/graph";

import { serializeVerificationReport, verifyChange } from "../src/index.js";

/**
 * Byte-identity guard: reports of callers that do not use the new contract inputs keep the
 * `reportId` they had before the contracts check learned `specs`, `links` and notes. The expected values
 * were captured from the implementation that existed BEFORE that change; they must never be edited to
 * make a failing run pass.
 */

const WS = "ws_verify_golden";

function node(kind: NodeKind, qualifiedName: string, relativePath: string): SnapshotNodeInput {
  return {
    kind,
    qualifiedName,
    relativePath,
    language: "typescript",
    location: { relativePath, startLine: 1, endLine: 10, sourceHash: `sha256:${qualifiedName}` },
  };
}

function edge(
  kind: SnapshotEdgeInput["kind"],
  from: { kind: NodeKind; qualifiedName: string; relativePath: string },
  to: { kind: NodeKind; qualifiedName: string; relativePath: string },
): SnapshotEdgeInput {
  return {
    kind,
    from,
    to,
    resolution: "verified",
    evidence: [{ kind: "source", analyzerId: "fixture", analyzerVersion: "0.0.0", rationale: "golden edge" }],
  };
}

function snapshot(nodes: readonly SnapshotNodeInput[], edges: readonly SnapshotEdgeInput[]): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-golden", sequence: 1 },
    configHash: "cfg-golden",
    analyzerFingerprint: "fp-golden",
    state: "ready",
    createdAt: "2026-11-08T09:00:00.000Z",
    nodes,
    edges,
  });
}

const SVC = { kind: "Class" as NodeKind, qualifiedName: "App.Svc", relativePath: "src/svc.ts" };
const REPO = { kind: "Class" as NodeKind, qualifiedName: "App.Repo", relativePath: "src/repo.ts" };

const BASE = snapshot([node("Class", SVC.qualifiedName, SVC.relativePath), node("Class", REPO.qualifiedName, REPO.relativePath)], [
  edge("CALLS", SVC, REPO),
]);
const TARGET = snapshot(
  [
    node("Class", SVC.qualifiedName, SVC.relativePath),
    { ...node("Class", REPO.qualifiedName, REPO.relativePath), attributes: { signature: "find(): void v2" } },
  ],
  [edge("CALLS", SVC, REPO)],
);

const POLICY = parseArchitecturePolicy(
  [
    "version: 1",
    "rules:",
    "  - id: src-must-not-call-tests",
    "    type: forbidden-dependency",
    "    severity: error",
    '    from: "**/src/**"',
    '    to: "**/tests/**"',
    "    edgeKinds: [CALLS]",
    "",
  ].join("\n"),
);

function driftItem(compatibility: "breaking_candidate" | "risk"): ContractDriftItem {
  return {
    matchKey: "event EventContract OrderCreated",
    contractId: "c_order_created",
    name: "OrderCreated",
    changeKind: "modified",
    summary: "golden drift",
    findings: [{ ruleId: "golden-rule", classification: compatibility, summary: "golden drift", evidence: [] }],
  };
}

function riskDrift(): ContractDriftResult {
  return {
    contractChanges: [{ contractId: "c_order_created", changeKind: "modified", summary: "golden drift" }],
    breakingCandidates: [],
    risks: [driftItem("risk")],
    unknowns: [],
    impactedEdges: [],
    unconsumedChanges: [{ contractId: "c_order_created", changeKind: "modified", summary: "golden drift" }],
    unattachedFindings: [],
    evaluations: [],
    rationale: ["golden"],
  };
}

const GOLDEN = {
  defaultChecks: "verification:cb081e7ec549e81f82a9a78db1c191b2db31730219917acf0385738996092e87",
  contractsNotEvaluated: "verification:c685ae00b66d8ba4b25f720b10da83a517e8d07d667c00539f7ddab5755e5989",
  contractsWithRiskDrift: "verification:a94fac6af1bce2270550c92c7bb12cea36d09580bddb913c0f142875c62793c1",
};

describe("verifyChange reportId golden values (callers without the new contract inputs)", () => {
  it("default checks (contracts not requested)", () => {
    const report = verifyChange({
      baseSnapshot: BASE,
      targetSnapshot: TARGET,
      changedSymbols: [REPO.qualifiedName],
      guardPolicy: POLICY,
      checks: ["architecture", "graph-diff", "test-plan"],
    });
    expect(report.reportId).toBe(GOLDEN.defaultChecks);
    expect(report.checks.contracts.status).toBe("not_requested");
  });

  it("contracts requested without a drift result stays not_evaluated", () => {
    const report = verifyChange({
      baseSnapshot: BASE,
      targetSnapshot: TARGET,
      changedSymbols: [REPO.qualifiedName],
      guardPolicy: POLICY,
      checks: ["architecture", "contracts", "graph-diff", "test-plan"],
    });
    expect(report.reportId).toBe(GOLDEN.contractsNotEvaluated);
    expect(report.checks.contracts.status).toBe("not_evaluated");
    expect(serializeVerificationReport(report)).toContain(report.reportId);
  });

  it("contracts requested with a risk drift result", () => {
    const report = verifyChange({
      baseSnapshot: BASE,
      targetSnapshot: TARGET,
      changedSymbols: [REPO.qualifiedName],
      guardPolicy: POLICY,
      checks: ["architecture", "contracts", "graph-diff", "test-plan"],
      contractDrift: riskDrift(),
    });
    expect(report.reportId).toBe(GOLDEN.contractsWithRiskDrift);
    expect(report.checks.contracts.status).toBe("evaluated");
    expect(report.verdict).toBe("review_required");
  });
});
