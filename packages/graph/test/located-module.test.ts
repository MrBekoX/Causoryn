import { describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { analyzeImpact, traceBusinessFlow } from "../src/index.js";

/**
 * One definition of a derived layer node: a Package/Module kind and no source location. A Module
 * that carries a location came from an analyzer and is an ordinary node, so every consumer that
 * skips or hides the layer (impact, business flow, name resolution) treats it like any other.
 */
function span(relativePath: string, line: number) {
  return { relativePath, startLine: line, endLine: line, sourceHash: `sha256:${relativePath}` };
}

const FILE = "src/orders/index.ts";

function snapshotWithLocatedModule(): SnapshotGraph {
  return createSnapshot({
    workspaceId: "ws_located_module",
    revision: { id: "r1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes: [
      { kind: "Workspace", qualifiedName: "ws" },
      { kind: "File", qualifiedName: FILE, relativePath: FILE, location: span(FILE, 1), language: "typescript" },
      {
        kind: "Function",
        qualifiedName: "placeOrder",
        relativePath: FILE,
        location: span(FILE, 3),
        language: "typescript",
      },
      {
        kind: "Module",
        qualifiedName: "app::orders",
        relativePath: FILE,
        location: span(FILE, 1),
        language: "typescript",
      },
    ],
    edges: [
      {
        kind: "CALLS",
        from: { kind: "Function", qualifiedName: "placeOrder", relativePath: FILE },
        to: { kind: "Module", qualifiedName: "app::orders", relativePath: FILE },
        resolution: "verified",
        evidence: [{ kind: "ast", span: span(FILE, 3), analyzerId: "ts", analyzerVersion: "1", rationale: "call" }],
      },
      {
        kind: "CONTAINS",
        from: { kind: "Module", qualifiedName: "app::orders", relativePath: FILE },
        to: { kind: "File", qualifiedName: FILE, relativePath: FILE },
        resolution: "verified",
        evidence: [{ kind: "ast", span: span(FILE, 1), analyzerId: "ts", analyzerVersion: "1", rationale: "contains" }],
      },
    ],
  });
}

describe("a Module node with a source location is an ordinary node", () => {
  it("analyze_impact resolves it by name and keeps the edge into it", () => {
    const impact = analyzeImpact(snapshotWithLocatedModule(), {
      targets: ["app::orders"],
      edgeKinds: ["CALLS"],
    });
    expect(impact.paths.length).toBeGreaterThan(0);
    expect(JSON.stringify(impact)).toContain("placeOrder");
  });

  it("trace_business_flow resolves it by name as a seed and walks its CONTAINS edge", () => {
    const flow = traceBusinessFlow(snapshotWithLocatedModule(), {
      flowSeed: "app::orders",
      boundaries: ["CONTAINS", "CALLS"],
      maxHops: 3,
    });
    expect(flow.flows.length).toBeGreaterThan(0);
  });
});
