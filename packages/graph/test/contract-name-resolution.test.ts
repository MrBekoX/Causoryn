import { describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { analyzeImpact } from "../src/impact.js";
import { traceBusinessFlow } from "../src/index.js";

/**
 * WP7b review R2-C3: name resolution in the graph queries ranks a workspace definition first, a
 * contract node (an operationId, a message name) second and an `UnknownExternal` placeholder last.
 * A placeholder of the same name must never make a contract name ambiguous or win against it.
 */

const WS = "ws_contract_names";

function snapshotOf(
  nodes: ReadonlyArray<{ kind: "ApiContract" | "UnknownExternal" | "EventContract" | "Function"; qualifiedName: string; relativePath?: string }>,
): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg-contract-names",
    analyzerFingerprint: "fp-contract-names",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes: [...nodes],
    edges: [],
  });
}

describe("analyzeImpact resolves a contract name next to a placeholder", () => {
  it("picks the ApiContract over an UnknownExternal of the same name", () => {
    const snapshot = snapshotOf([
      { kind: "UnknownExternal", qualifiedName: "createOrder" },
      { kind: "ApiContract", qualifiedName: "createOrder", relativePath: "api/openapi.yaml" },
    ]);
    const result = analyzeImpact(snapshot, { targets: ["createOrder"] });
    expect(result.unresolvedTargets).toEqual([]);
    expect(result.targets.map((target) => target.kind)).toEqual(["ApiContract"]);
  });

  it("still prefers a code symbol over the contract, and reports two contracts as ambiguous", () => {
    const withCode = snapshotOf([
      { kind: "ApiContract", qualifiedName: "createOrder", relativePath: "api/openapi.yaml" },
      { kind: "Function", qualifiedName: "createOrder", relativePath: "src/orders.ts" },
    ]);
    expect(analyzeImpact(withCode, { targets: ["createOrder"] }).targets.map((target) => target.kind)).toEqual(["Function"]);
    const twoContracts = snapshotOf([
      { kind: "ApiContract", qualifiedName: "createOrder", relativePath: "api/a.yaml" },
      { kind: "EventContract", qualifiedName: "createOrder", relativePath: "api/b.yaml" },
    ]);
    const ambiguous = analyzeImpact(twoContracts, { targets: ["createOrder"] });
    expect(ambiguous.targets).toEqual([]);
    expect(ambiguous.unresolvedTargets).toHaveLength(1);
  });
});

describe("traceBusinessFlow resolves a contract seed next to a placeholder", () => {
  it("picks the ApiContract over an UnknownExternal of the same name", () => {
    const snapshot = snapshotOf([
      { kind: "UnknownExternal", qualifiedName: "createOrder" },
      { kind: "ApiContract", qualifiedName: "createOrder", relativePath: "api/openapi.yaml" },
    ]);
    const result = traceBusinessFlow(snapshot, { flowSeed: "createOrder" });
    expect(result.unresolvedSeed).toBeNull();
    expect(result.seed?.kind).toBe("ApiContract");
  });

  it("still prefers a code symbol over the contract", () => {
    const snapshot = snapshotOf([
      { kind: "ApiContract", qualifiedName: "createOrder", relativePath: "api/openapi.yaml" },
      { kind: "Function", qualifiedName: "createOrder", relativePath: "src/orders.ts" },
    ]);
    expect(traceBusinessFlow(snapshot, { flowSeed: "createOrder" }).seed?.kind).toBe("Function");
  });
});
