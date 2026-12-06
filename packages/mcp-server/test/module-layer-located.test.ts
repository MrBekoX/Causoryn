import { describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { coverageOf } from "../src/tools/shared/coverage.js";
import { resolveSymbolNode } from "../src/tools/shared/symbol-resolve.js";

/**
 * A Package/Module node that carries a source location came from an analyzer: it is an ordinary
 * symbol. Name resolution finds it and coverage counts its edges; only the location-less nodes
 * the indexer derives are the layer.
 */
function span(relativePath: string, line: number) {
  return { relativePath, startLine: line, endLine: line, sourceHash: `sha256:${relativePath}` };
}

const FILE = "src/orders/index.ts";

function snapshot(withDerivedModule: boolean): SnapshotGraph {
  return createSnapshot({
    workspaceId: "ws_located_resolution",
    revision: { id: "r1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes: [
      { kind: "Workspace", qualifiedName: "ws" },
      { kind: "File", qualifiedName: FILE, relativePath: FILE, location: span(FILE, 1), language: "typescript" },
      {
        kind: "Module",
        qualifiedName: "orders",
        relativePath: FILE,
        location: span(FILE, 1),
        language: "typescript",
      },
      ...(withDerivedModule ? [{ kind: "Module" as const, qualifiedName: "src/orders" }] : []),
    ],
    edges: [
      {
        kind: "CONTAINS",
        from: { kind: "Module", qualifiedName: "orders", relativePath: FILE },
        to: { kind: "File", qualifiedName: FILE, relativePath: FILE },
        resolution: "unresolved",
        evidence: [],
      },
      ...(withDerivedModule
        ? [
            {
              kind: "CONTAINS" as const,
              from: { kind: "Module" as const, qualifiedName: "src/orders" },
              to: { kind: "File" as const, qualifiedName: FILE, relativePath: FILE },
              resolution: "verified" as const,
              evidence: [
                { kind: "inventory", span: span(FILE, 1), analyzerId: "indexing", analyzerVersion: "1", rationale: "file" },
              ],
            },
          ]
        : []),
    ],
  });
}

describe("a Module node with a source location is an ordinary symbol", () => {
  it("resolves by name; the location-less derived Module of a directory does not", () => {
    const graph = snapshot(true);
    expect(resolveSymbolNode(graph, "orders").kind).toBe("Module");
    expect(() => resolveSymbolNode(graph, "src/orders")).toThrowError(/not found/i);
  });

  it("counts its edges in the headline coverage, and leaves the derived layer's edges out", () => {
    const withLayer = coverageOf(snapshot(true));
    const without = coverageOf(snapshot(false));
    expect(without.totalEdges).toBe(1);
    expect(without.unresolvedEdges).toBe(1);
    expect(withLayer.totalEdges).toBe(without.totalEdges);
    expect(withLayer.unresolvedEdges).toBe(without.unresolvedEdges);
  });
});
