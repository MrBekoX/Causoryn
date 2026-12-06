import { describe, expect, it } from "vitest";

import type { EdgeKind, GraphEdge, GraphNode, NodeKind, SnapshotGraph } from "@causoryn/domain";

import { generateOnboarding } from "../src/index.js";

/**
 * `topModules` over the derived Module layer (gap G2). The ranking is the module's dependency
 * degree (fan-in + fan-out over every non-CONTAINS edge), then the number of nodes it contains,
 * then the lexical key; structural containment (Package -> Module, Module -> File) never counts
 * as centrality.
 */
function node(id: string, kind: NodeKind, qualifiedName: string): GraphNode {
  return { id, kind, qualifiedName, attributes: {} };
}

function edge(id: string, from: string, to: string, kind: EdgeKind): GraphEdge {
  return { id, from, to, kind, resolution: "verified", evidenceIds: [`ev-${id}`] };
}

function snapshot(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): SnapshotGraph {
  return {
    meta: {
      id: "snapshot:onboarding-modules",
      workspaceId: "ws_onboarding",
      revision: { id: "rev-1", sequence: 1 },
      configHash: "cfg",
      analyzerFingerprint: "fp",
      state: "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
    },
    nodes: [...nodes],
    edges: [...edges],
    evidence: [],
  };
}

function layerSnapshot(): SnapshotGraph {
  const modules = ["core", "api", "jobs", "util", "big"].map((name) => node(`m-${name}`, "Module", `src/${name}`));
  const files: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const filesPerModule: Record<string, number> = { core: 1, api: 1, jobs: 3, util: 1, big: 6 };
  for (const [name, count] of Object.entries(filesPerModule)) {
    for (let index = 0; index < count; index += 1) {
      const id = `f-${name}-${String(index)}`;
      files.push(node(id, "File", `src/${name}/f${String(index)}.ts`));
      edges.push(edge(`c-${id}`, `m-${name}`, id, "CONTAINS"));
    }
    edges.push(edge(`pc-${name}`, "p-root", `m-${name}`, "CONTAINS"));
  }
  edges.push(
    edge("d1", "m-api", "m-core", "DEPENDS_ON"),
    edge("d2", "m-api", "m-jobs", "DEPENDS_ON"),
    edge("d3", "m-jobs", "m-core", "DEPENDS_ON"),
    edge("d4", "m-util", "m-core", "DEPENDS_ON"),
  );
  return snapshot([node("p-root", "Package", "."), ...modules, ...files], edges);
}

describe("onboarding topModules over the derived module layer", () => {
  it("ranks modules by dependency degree, then contained nodes, then name; containment is not centrality", () => {
    const report = generateOnboarding(layerSnapshot(), { profile: "beginner" });
    expect(report.topModules.map((m) => m.qualifiedName)).toEqual([
      "src/core",
      "src/jobs",
      "src/api",
      "src/util",
      "src/big",
    ]);
    const [core, jobs, api, util, big] = report.topModules;
    expect([core?.degree, core?.inDegree, core?.outDegree]).toEqual([3, 3, 0]);
    // jobs and api tie on degree 2 (in 1 / out 1 and in 0 / out 2); jobs contains more files.
    expect([jobs?.degree, jobs?.inDegree, jobs?.outDegree]).toEqual([2, 1, 1]);
    expect([api?.degree, api?.inDegree, api?.outDegree]).toEqual([2, 0, 2]);
    expect(util?.degree).toBe(1);
    // 6 files and a Package edge, but no dependency: last, degree 0.
    expect([big?.degree, big?.inDegree, big?.outDegree]).toEqual([0, 0, 0]);
  });

  it("is non-empty for a workspace whose modules have no dependency at all", () => {
    const only = snapshot(
      [node("m-one", "Module", "src"), node("f-1", "File", "src/a.ts")],
      [edge("c1", "m-one", "f-1", "CONTAINS")],
    );
    const report = generateOnboarding(only, { profile: "beginner" });
    expect(report.topModules.map((m) => [m.qualifiedName, m.degree])).toEqual([["src", 0]]);
  });

  it("is byte-identical for the same snapshot whatever the node and edge order", () => {
    const graph = layerSnapshot();
    const reversed = snapshot([...graph.nodes].reverse(), [...graph.edges].reverse());
    expect(generateOnboarding(reversed, { profile: "beginner" }).topModules).toEqual(
      generateOnboarding(graph, { profile: "beginner" }).topModules,
    );
  });
});
