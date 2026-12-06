import { describe, expect, it } from "vitest";

import {
  DERIVATION_EVIDENCE_KIND_PREFIX,
  isDerivationEvidence,
  isLayerEdge,
  isStructuralContainment,
  layerEdgeFilter,
  withoutDerivedLayer,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "../src/index.js";

const node = (id: string, kind: GraphNode["kind"]): GraphNode => ({ id, kind, qualifiedName: id, attributes: {} });
const edge = (id: string, kind: GraphEdge["kind"], from: string, to: string, evidenceIds: string[]): GraphEdge => ({
  id,
  kind,
  from,
  to,
  resolution: "verified",
  evidenceIds,
});
const record = (id: string, kind = "ast"): Evidence => ({
  id,
  kind,
  analyzerId: "a",
  analyzerVersion: "1",
  rationale: "r",
});

function snapshot(nodes: GraphNode[], edges: GraphEdge[], evidence: Evidence[]): SnapshotGraph {
  return {
    meta: {
      id: "snapshot:x",
      workspaceId: "ws",
      revision: { id: "r", sequence: 1 },
      configHash: "c",
      analyzerFingerprint: "f",
      state: "ready",
      createdAt: "2026-12-06T00:00:00.000Z",
    },
    nodes,
    edges,
    evidence,
  };
}

const LAYERED = snapshot(
  [node("ws", "Workspace"), node("p", "Package"), node("m", "Module"), node("f", "File"), node("g", "File")],
  [
    edge("w-f", "CONTAINS", "ws", "f", ["file"]),
    edge("w-p", "CONTAINS", "ws", "p", ["anchor"]),
    edge("p-m", "CONTAINS", "p", "m", ["file"]),
    edge("m-f", "CONTAINS", "m", "f", ["file"]),
    edge("f-g", "IMPORTS", "f", "g", ["import"]),
    edge("m-m", "DEPENDS_ON", "m", "m", ["module-layer:IMPORTS", "import"]),
  ],
  [
    record("file", "inventory"),
    record("anchor", "inventory"),
    record("import"),
    record("module-layer:IMPORTS", "module-layer:IMPORTS"),
    record("unreferenced"),
  ],
);

describe("withoutDerivedLayer", () => {
  it("returns the very same snapshot when it holds no layer node", () => {
    const plain = snapshot([node("ws", "Workspace"), node("f", "File")], [edge("e", "CONTAINS", "ws", "f", ["file"])], [record("file")]);
    expect(withoutDerivedLayer(plain)).toBe(plain);
  });

  it("drops layer nodes, edges with a layer endpoint and evidence only those edges cite", () => {
    const view = withoutDerivedLayer(LAYERED);
    expect(view.nodes.map((n) => n.id)).toEqual(["ws", "f", "g"]);
    expect(view.edges.map((e) => e.id)).toEqual(["w-f", "f-g"]);
    // `file` and `import` are cited by kept edges too; `anchor` and the derivation record only by
    // layer edges; evidence no edge cites is not the layer's to remove.
    expect(view.evidence.map((e) => e.id)).toEqual(["file", "import", "unreferenced"]);
    expect(view.meta).toBe(LAYERED.meta);
  });
});

describe("derived-layer predicates", () => {
  const byId = new Map(LAYERED.nodes.map((n) => [n.id, n] as const));

  it("isLayerEdge: a Package or Module at either end, an unknown endpoint is not one", () => {
    expect(isLayerEdge({ from: "ws", to: "p" }, byId)).toBe(true);
    expect(isLayerEdge({ from: "m", to: "f" }, byId)).toBe(true);
    expect(isLayerEdge({ from: "f", to: "g" }, byId)).toBe(false);
    expect(isLayerEdge({ from: "f", to: "missing" }, byId)).toBe(false);
  });

  it("isStructuralContainment: CONTAINS out of the workspace, a Package or a Module only", () => {
    expect(isStructuralContainment({ kind: "CONTAINS", from: "ws" }, byId)).toBe(true);
    expect(isStructuralContainment({ kind: "CONTAINS", from: "m" }, byId)).toBe(true);
    expect(isStructuralContainment({ kind: "CONTAINS", from: "f" }, byId)).toBe(false);
    expect(isStructuralContainment({ kind: "IMPORTS", from: "ws" }, byId)).toBe(false);
  });

  it("isDerivationEvidence: only the module-layer prefix", () => {
    expect(DERIVATION_EVIDENCE_KIND_PREFIX).toBe("module-layer:");
    expect(isDerivationEvidence({ kind: "module-layer:CALLS+IMPORTS" })).toBe(true);
    expect(isDerivationEvidence({ kind: "inventory" })).toBe(false);
  });
});

describe("withoutDerivedLayer: only nodes the indexer synthesized are the layer", () => {
  it("keeps a Module-kind node that carries a source location (analyzer output, not the layer)", () => {
    const located: GraphNode = {
      id: "m-located",
      kind: "Module",
      qualifiedName: "app::orders",
      language: "typescript",
      location: { relativePath: "src/orders/index.ts", startLine: 1, endLine: 4, sourceHash: "h" },
      attributes: {},
    };
    const graph = snapshot(
      [node("ws", "Workspace"), located, node("f", "File")],
      [edge("m-f", "DEPENDS_ON", "m-located", "f", ["import"])],
      [record("import")],
    );
    expect(withoutDerivedLayer(graph)).toBe(graph);
  });
});

describe("located Package/Module nodes in the predicates", () => {
  const located: GraphNode = {
    id: "m-located",
    kind: "Module",
    qualifiedName: "app::orders",
    language: "typescript",
    location: { relativePath: "src/orders/index.ts", startLine: 1, endLine: 4, sourceHash: "h" },
    attributes: {},
  };
  const byId = new Map<string, GraphNode>(
    [...LAYERED.nodes, located].map((n) => [n.id, n] as const),
  );

  it("an edge to a located Module is not a layer edge, and CONTAINS out of it is not structural", () => {
    expect(isLayerEdge({ from: "f", to: "m-located" }, byId)).toBe(false);
    expect(isStructuralContainment({ kind: "CONTAINS", from: "m-located" }, byId)).toBe(false);
  });

  it("layerEdgeFilter skips layer edges unless a start node is one of the layer's nodes", () => {
    const layerEdge = { from: "m", to: "f" };
    const plainEdge = { from: "f", to: "g" };
    // Start at a file: the layer is hidden, ordinary edges stay.
    const fromFile = layerEdgeFilter(["f"], byId);
    expect(fromFile(layerEdge)).toBe(true);
    expect(fromFile(plainEdge)).toBe(false);
    // Start at a layer node (a direct lookup by id): nothing is skipped.
    expect(layerEdgeFilter(["g", "m"], byId)(layerEdge)).toBe(false);
    // A located Module is an ordinary start, and an unknown id starts nothing.
    expect(layerEdgeFilter(["m-located"], byId)(layerEdge)).toBe(true);
    expect(layerEdgeFilter(["missing"], byId)(layerEdge)).toBe(true);
  });
});
