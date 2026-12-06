import { describe, expect, it } from "vitest";

import { createSnapshot, type NodeKind, type SnapshotGraph } from "@causoryn/domain";

import { analyzeImpact } from "../src/impact.js";
import { traceBusinessFlow } from "../src/index.js";

/**
 * A graph with both layers: the derived Package/Module layer (location-less nodes) and the
 * contract layer. Name resolution applies the layer exclusion FIRST, then the contract-versus-code
 * tie-break on what remains, so a directory named like a contract (`createOrder/`) is neither a
 * competitor nor a "workspace definition" that outranks the contract or a placeholder. A layer
 * node is still reachable by its node id.
 */

interface FixtureNode {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

const LAYER_MODULE: FixtureNode = { kind: "Module", qualifiedName: "createOrder" };
const CONTRACT: FixtureNode = { kind: "ApiContract", qualifiedName: "createOrder", relativePath: "api/openapi.yaml" };
const EXTERNAL: FixtureNode = { kind: "UnknownExternal", qualifiedName: "createOrder" };
const FUNCTION: FixtureNode = { kind: "Function", qualifiedName: "createOrder", relativePath: "src/orders.ts" };

function snapshotOf(nodes: readonly FixtureNode[]): SnapshotGraph {
  return createSnapshot({
    workspaceId: "ws_layer_contract_names",
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp4|derive=contracts1+modules1",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes: [...nodes],
    edges: [],
  });
}

describe("analyzeImpact over both layers", () => {
  it("resolves the contract: the layer module of the same name neither competes nor outranks it", () => {
    const result = analyzeImpact(snapshotOf([LAYER_MODULE, CONTRACT, EXTERNAL]), { targets: ["createOrder"] });
    expect(result.unresolvedTargets).toEqual([]);
    expect(result.targets.map((target) => target.kind)).toEqual(["ApiContract"]);
  });

  it("still prefers a code symbol over the contract, with the layer module present", () => {
    const result = analyzeImpact(snapshotOf([LAYER_MODULE, CONTRACT, FUNCTION]), { targets: ["createOrder"] });
    expect(result.targets.map((target) => target.kind)).toEqual(["Function"]);
  });

  it("does not resolve a bare directory name by name (the layer is structure, not a symbol)", () => {
    const result = analyzeImpact(snapshotOf([LAYER_MODULE]), { targets: ["createOrder"] });
    expect(result.targets).toEqual([]);
    expect(result.unresolvedTargets).toHaveLength(1);
  });

  it("reaches the layer node by its node id (a direct lookup)", () => {
    const snapshot = snapshotOf([LAYER_MODULE, CONTRACT]);
    const moduleId = snapshot.nodes.find((node) => node.kind === "Module")?.id as string;
    const result = analyzeImpact(snapshot, { targets: [moduleId] });
    expect(result.targets.map((target) => target.kind)).toEqual(["Module"]);
  });
});

describe("traceBusinessFlow over both layers", () => {
  it("seeds from the contract, not from the layer module of the same name", () => {
    const result = traceBusinessFlow(snapshotOf([LAYER_MODULE, CONTRACT, EXTERNAL]), { flowSeed: "createOrder" });
    expect(result.unresolvedSeed).toBeNull();
    expect(result.seed?.kind).toBe("ApiContract");
  });

  it("still prefers a code symbol over the contract, with the layer module present", () => {
    expect(traceBusinessFlow(snapshotOf([LAYER_MODULE, CONTRACT, FUNCTION]), { flowSeed: "createOrder" }).seed?.kind).toBe(
      "Function",
    );
  });

  it("does not seed from a bare directory name", () => {
    const result = traceBusinessFlow(snapshotOf([LAYER_MODULE]), { flowSeed: "createOrder" });
    expect(result.seed).toBeNull();
  });
});
