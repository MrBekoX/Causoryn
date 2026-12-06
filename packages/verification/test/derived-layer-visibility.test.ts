import {
  createSnapshot,
  type SnapshotEdgeInput,
  type SnapshotGraph,
  type SnapshotNodeInput,
  type SourceSpan,
} from "@causoryn/domain";
import { describe, expect, it } from "vitest";

import { verifyChange } from "../src/index.js";

/**
 * The derived Package/Module layer is visible to the architecture rules (`scope: modules`) and
 * nowhere else in verification: a directory the change adds brings a Module node, and that node
 * must not turn into a graph-diff change or an unresolved test-plan target. The report for a
 * layered base and target reads the same as for the same snapshots without the layer.
 */

function span(relativePath: string): SourceSpan {
  return { relativePath, startLine: 1, endLine: 20, sourceHash: `sha256:${relativePath}` };
}

const MARKER = { kind: "module-layer:IMPORTS", analyzerId: "indexing", analyzerVersion: "1", rationale: "derived" };
const ANCHOR = {
  kind: "inventory",
  span: span("package.json"),
  analyzerId: "indexing",
  analyzerVersion: "1",
  rationale: "package manifest",
};

function fileNodes(directories: readonly string[]): SnapshotNodeInput[] {
  return directories.flatMap((directory) => [
    {
      kind: "File" as const,
      qualifiedName: `${directory}/index.ts`,
      relativePath: `${directory}/index.ts`,
      language: "typescript",
      location: span(`${directory}/index.ts`),
    },
    {
      kind: "Class" as const,
      qualifiedName: `${directory}/index.ts#Thing`,
      relativePath: `${directory}/index.ts`,
      language: "typescript",
      location: span(`${directory}/index.ts`),
    },
  ]);
}

function plainEdges(directories: readonly string[]): SnapshotEdgeInput[] {
  return directories.map((directory) => ({
    kind: "DECLARES" as const,
    from: { kind: "File" as const, qualifiedName: `${directory}/index.ts`, relativePath: `${directory}/index.ts` },
    to: { kind: "Class" as const, qualifiedName: `${directory}/index.ts#Thing`, relativePath: `${directory}/index.ts` },
    resolution: "verified" as const,
    evidence: [{ kind: "ast", span: span(`${directory}/index.ts`), analyzerId: "ts", analyzerVersion: "1", rationale: "declares" }],
  }));
}

function layerOf(directories: readonly string[]): { nodes: SnapshotNodeInput[]; edges: SnapshotEdgeInput[] } {
  const nodes: SnapshotNodeInput[] = [
    { kind: "Package", qualifiedName: ".", attributes: { directory: "." } },
    ...directories.map((directory) => ({ kind: "Module" as const, qualifiedName: directory, attributes: { directory } })),
  ];
  const edges: SnapshotEdgeInput[] = directories.flatMap((directory) => [
    {
      kind: "CONTAINS" as const,
      from: { kind: "Package" as const, qualifiedName: "." },
      to: { kind: "Module" as const, qualifiedName: directory },
      resolution: "verified" as const,
      evidence: [ANCHOR],
    },
    {
      kind: "CONTAINS" as const,
      from: { kind: "Module" as const, qualifiedName: directory },
      to: { kind: "File" as const, qualifiedName: `${directory}/index.ts`, relativePath: `${directory}/index.ts` },
      resolution: "verified" as const,
      evidence: [ANCHOR],
    },
  ]);
  if (directories.length > 1) {
    edges.push({
      kind: "DEPENDS_ON" as const,
      from: { kind: "Module" as const, qualifiedName: directories[0] as string },
      to: { kind: "Module" as const, qualifiedName: directories[1] as string },
      resolution: "unresolved" as const,
      evidence: [MARKER],
    });
  }
  return { nodes, edges };
}

function snapshotOf(directories: readonly string[], withLayer: boolean, sequence: number): SnapshotGraph {
  const layer = withLayer ? layerOf(directories) : { nodes: [], edges: [] };
  return createSnapshot({
    workspaceId: "ws-layer-visibility",
    revision: { id: `rev-${String(sequence)}`, sequence },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: "2026-12-06T00:00:00.000Z",
    nodes: [{ kind: "Workspace", qualifiedName: "ws" }, ...fileNodes(directories), ...layer.nodes],
    edges: [...plainEdges(directories), ...layer.edges],
  });
}

/** The report without the snapshot ids and the report id (both hash the content, layer included). */
function comparable(report: ReturnType<typeof verifyChange>): unknown {
  const {
    baseSnapshotId: _base,
    targetSnapshotId: _target,
    reportId: _id,
    ...rest
  } = report as unknown as Record<string, unknown>;
  return JSON.parse(JSON.stringify(rest));
}

describe("verifyChange over a snapshot with the derived module layer", () => {
  const BASE = ["src/orders", "src/billing"];
  const TARGET = ["src/orders", "src/billing", "src/shipping"];

  it("reports the same graph diff and test plan for a change that adds a directory", () => {
    const checks = ["graph-diff", "test-plan"] as const;
    const layered = verifyChange({
      baseSnapshot: snapshotOf(BASE, true, 1),
      targetSnapshot: snapshotOf(TARGET, true, 2),
      checks,
    });
    const plain = verifyChange({
      baseSnapshot: snapshotOf(BASE, false, 1),
      targetSnapshot: snapshotOf(TARGET, false, 2),
      checks,
    });
    expect(plain.checks.testPlan.status).toBeDefined();
    expect(comparable(layered)).toEqual(comparable(plain));
    expect(JSON.stringify(layered)).not.toContain('"Module"');
  });

  it("does not turn an added Module into an unresolved test-plan target", () => {
    const report = verifyChange({
      baseSnapshot: snapshotOf(BASE, true, 1),
      targetSnapshot: snapshotOf(TARGET, true, 2),
      checks: ["test-plan"],
    });
    expect(report.checks.testPlan.unresolvedTargets).toEqual([]);
    expect(report.verdict).not.toBe("review_required");
  });
});
