import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createEdge,
  evidenceId,
  nodeId,
  type EdgeKind,
  type Evidence,
  type GraphNode,
  type NodeKind,
  type Resolution,
  type SnapshotGraph,
  type SourceSpan,
} from "@causoryn/domain";
import { InMemoryGraphRepository, type GraphRepository } from "@causoryn/graph";
import { SqliteGraphRepository } from "@causoryn/storage-sqlite";

import { coverageOf } from "../packages/mcp-server/src/index.js";
import { coverageFromSummaryMeta } from "../packages/mcp-server/src/tools/shared/coverage.js";

/**
 * The Package/Module layer (gap G2) adds language-less nodes and structural edges
 * (`Workspace -> Package`, `Package -> Module`, `Module -> File` CONTAINS, `Module -> Module`
 * DEPENDS_ON). Per-language coverage describes what each analyzer resolved, so those edges must
 * not count towards any language bucket in ANY of the three places that compute it:
 * `coverageOf` (full snapshot), `buildMemoryWorkspaceSummaryMeta` (in-memory zero-hydration) and
 * the SQL aggregation of `SqliteGraphRepository`. The three must stay bit-for-bit equal.
 */
const WS = "ws_layer_coverage";
const T0 = "2026-12-05T00:00:00.000Z";

let tempRoot: string;
beforeEach(() => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "causoryn-layer-coverage-"));
});
afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function span(relativePath: string, line: number): SourceSpan {
  return { relativePath, startLine: line, endLine: line, sourceHash: `hash-${relativePath}-${String(line)}` };
}

function makeNode(
  kind: NodeKind,
  qualifiedName: string,
  relativePath: string | undefined,
  language: string | undefined,
  line = 1,
): GraphNode {
  return {
    id: nodeId({
      workspaceId: WS,
      kind,
      qualifiedName,
      ...(relativePath === undefined ? {} : { relativePath }),
    }),
    kind,
    qualifiedName,
    ...(language === undefined ? {} : { language }),
    ...(relativePath === undefined ? {} : { location: span(relativePath, line) }),
    attributes: {},
  };
}

interface Plan {
  readonly nodes: readonly GraphNode[];
  readonly edges: ReadonlyArray<{ kind: EdgeKind; from: GraphNode; to: GraphNode; resolution: Resolution }>;
}

function plan(withLayer: boolean, withLocatedModule = false, withContracts = false): Plan {
  const ws = makeNode("Workspace", WS, undefined, undefined);
  const x = makeNode("File", "src/a/x.ts", "src/a/x.ts", "typescript");
  const y = makeNode("File", "src/b/y.ts", "src/b/y.ts", "typescript");
  const z = makeNode("File", "src/b/z.ts", "src/b/z.ts", "typescript");
  const p = makeNode("File", "py/p.py", "py/p.py", "python");
  const fx = makeNode("Function", "fx", "src/a/x.ts", "typescript", 2);
  const fy = makeNode("Function", "fy", "src/b/y.ts", "typescript", 2);
  const fp = makeNode("Function", "fp", "py/p.py", "python", 2);
  const external = makeNode("UnknownExternal", "requests", undefined, undefined);
  const base = [ws, x, y, z, p, fx, fy, fp, external];
  const baseEdges: Plan["edges"] = [
    { kind: "CONTAINS", from: ws, to: x, resolution: "verified" },
    { kind: "CONTAINS", from: ws, to: y, resolution: "verified" },
    { kind: "CONTAINS", from: ws, to: z, resolution: "verified" },
    { kind: "CONTAINS", from: ws, to: p, resolution: "verified" },
    { kind: "CONTAINS", from: x, to: fx, resolution: "verified" },
    { kind: "CONTAINS", from: y, to: fy, resolution: "verified" },
    { kind: "CONTAINS", from: p, to: fp, resolution: "verified" },
    { kind: "CALLS", from: fx, to: fy, resolution: "verified" },
    { kind: "IMPORTS", from: x, to: y, resolution: "heuristic" },
    { kind: "IMPORTS", from: p, to: external, resolution: "unresolved" },
  ];
  // A Module node that carries a source location came from an analyzer: it is an ordinary node
  // whose edges count like any other edge (the layer's own nodes have no location).
  const located = withLocatedModule
    ? {
        nodes: [makeNode("Module", "app::orders", "src/a/orders.ts", "typescript", 3)],
        edges: (module: GraphNode): Plan["edges"] => [
          { kind: "CONTAINS", from: module, to: fx, resolution: "verified" },
          { kind: "DEPENDS_ON", from: module, to: y, resolution: "heuristic" },
          { kind: "DEPENDS_ON", from: module, to: external, resolution: "unresolved" },
        ],
      }
    : undefined;
  // Contract nodes (the contract index) sit at their spec file, carry no language, and are linked
  // to code by PRODUCES_CONTRACT / CONSUMES_CONTRACT: ordinary graph content, never the layer.
  const apiContract = makeNode("ApiContract", "createOrder", "openapi.yaml", undefined, 6);
  const sqlContract = makeNode("SchemaContract", "table:orders", "db/001.sql", undefined, 1);
  const contractNodes = withContracts ? [apiContract, sqlContract] : [];
  const contractEdges: Plan["edges"] = withContracts
    ? [
        { kind: "PRODUCES_CONTRACT", from: fx, to: apiContract, resolution: "verified" },
        { kind: "CONSUMES_CONTRACT", from: fy, to: sqlContract, resolution: "heuristic" },
      ]
    : [];
  const locatedNodes = [...(located?.nodes ?? []), ...contractNodes];
  const locatedEdges = [
    ...(located === undefined || located.nodes[0] === undefined ? [] : located.edges(located.nodes[0])),
    ...contractEdges,
  ];
  if (!withLayer) return { nodes: [...base, ...locatedNodes], edges: [...baseEdges, ...locatedEdges] };

  const pkg = makeNode("Package", ".", undefined, undefined);
  const modA = makeNode("Module", "src/a", undefined, undefined);
  const modB = makeNode("Module", "src/b", undefined, undefined);
  const modP = makeNode("Module", "py", undefined, undefined);
  return {
    nodes: [...base, ...locatedNodes, pkg, modA, modB, modP],
    edges: [
      ...baseEdges,
      ...locatedEdges,
      { kind: "CONTAINS", from: ws, to: pkg, resolution: "verified" },
      { kind: "CONTAINS", from: pkg, to: modA, resolution: "verified" },
      { kind: "CONTAINS", from: pkg, to: modB, resolution: "verified" },
      { kind: "CONTAINS", from: pkg, to: modP, resolution: "verified" },
      { kind: "CONTAINS", from: modA, to: x, resolution: "verified" },
      { kind: "CONTAINS", from: modB, to: y, resolution: "verified" },
      { kind: "CONTAINS", from: modB, to: z, resolution: "verified" },
      { kind: "CONTAINS", from: modP, to: p, resolution: "verified" },
      { kind: "DEPENDS_ON", from: modA, to: modB, resolution: "heuristic" },
      { kind: "DEPENDS_ON", from: modP, to: modA, resolution: "unresolved" },
    ],
  };
}

function publish(
  repo: GraphRepository,
  withLayer: boolean,
  withLocatedModule = false,
  withContracts = false,
): SnapshotGraph {
  repo.registerWorkspace({ id: WS, rootPath: tempRoot, createdAt: T0 });
  const build = repo.beginBuild({
    workspaceId: WS,
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    createdAt: T0,
  });
  const { nodes, edges } = plan(withLayer, withLocatedModule, withContracts);
  for (const node of nodes) repo.addNode(build.buildId, node);
  const evidence: Evidence = {
    id: evidenceId({
      workspaceId: WS,
      kind: "ast-span",
      span: span("src/a/x.ts", 1),
      analyzerId: "test",
      analyzerVersion: "1",
      rationale: "fixture",
    }),
    kind: "ast-span",
    span: span("src/a/x.ts", 1),
    analyzerId: "test",
    analyzerVersion: "1",
    rationale: "fixture",
  };
  repo.addEvidence(build.buildId, evidence);
  for (const edge of edges) {
    repo.addEdge(
      build.buildId,
      createEdge({
        workspaceId: WS,
        kind: edge.kind,
        from: edge.from.id,
        to: edge.to.id,
        resolution: edge.resolution,
        evidenceIds: edge.resolution === "verified" ? [evidence.id] : [],
      }),
    );
  }
  return repo.publish(build.buildId, "ready", "2026-12-05T00:00:05.000Z");
}

describe("module layer is invisible to per-language coverage", () => {
  it("coverageOf: byLanguage of a layered snapshot equals the one without the layer", () => {
    const without = publish(new InMemoryGraphRepository(), false);
    const withLayer = publish(new InMemoryGraphRepository(), true);
    expect(withLayer.edges.length).toBeGreaterThan(without.edges.length);
    expect(coverageOf(withLayer).byLanguage).toEqual(coverageOf(without).byLanguage);
    expect(coverageOf(withLayer).tier).toBe(coverageOf(without).tier);
    // Sanity: the typescript bucket really counts its code edges (1 CALLS + 2 File -> symbol
    // CONTAINS verified, 1 IMPORTS heuristic), and nothing of the layer.
    expect(coverageOf(withLayer).byLanguage?.["typescript"]).toMatchObject({
      files: 3,
      verifiedEdges: 3,
      heuristicEdges: 1,
    });
  });

  it("memory and sqlite summary metadata agree with each other and with coverageOf, layer or not", () => {
    for (const withLayer of [false, true]) {
      const dbFile = path.join(tempRoot, `layer-${String(withLayer)}.sqlite`);
      const sqlite = new SqliteGraphRepository(dbFile);
      const memory = new InMemoryGraphRepository();
      try {
        const snapshot = publish(sqlite, withLayer);
        publish(memory, withLayer);
        const sqliteMeta = sqlite.getLatestWorkspaceSummaryMeta(WS);
        const memoryMeta = memory.getLatestWorkspaceSummaryMeta(WS);
        expect(sqliteMeta, `layer=${String(withLayer)}`).toEqual(memoryMeta);
        expect(sqliteMeta).toBeDefined();
        if (sqliteMeta === undefined) continue;
        expect(coverageFromSummaryMeta(sqliteMeta)).toEqual(coverageOf(snapshot));
        expect(coverageFromSummaryMeta(sqliteMeta).byLanguage?.["python"]).toEqual({
          tier: "L2",
          files: 1,
          verifiedEdges: 1,
          heuristicEdges: 0,
          unresolvedEdges: 1,
          coverageRatio: 0.5,
        });
      } finally {
        sqlite.close();
      }
    }
  });

  it("the per-language buckets are identical with and without the layer in every implementation", () => {
    const buckets = (withLayer: boolean): unknown[] => {
      const sqlite = new SqliteGraphRepository(path.join(tempRoot, `cmp-${String(withLayer)}.sqlite`));
      const memory = new InMemoryGraphRepository();
      try {
        publish(sqlite, withLayer);
        publish(memory, withLayer);
        return [
          sqlite.getLatestWorkspaceSummaryMeta(WS)?.languageCoverage,
          memory.getLatestWorkspaceSummaryMeta(WS)?.languageCoverage,
        ];
      } finally {
        sqlite.close();
      }
    };
    expect(buckets(true)).toEqual(buckets(false));
  });

  it("headline edge totals and ratio exclude every edge with a Package/Module endpoint, in all three implementations", () => {
    const headlines = (withLayer: boolean): unknown[] => {
      const sqlite = new SqliteGraphRepository(path.join(tempRoot, `head-${String(withLayer)}.sqlite`));
      const memory = new InMemoryGraphRepository();
      try {
        const snapshot = publish(sqlite, withLayer);
        publish(memory, withLayer);
        const pick = (c: ReturnType<typeof coverageOf>): unknown => ({
          tier: c.tier,
          resolvedEdges: c.resolvedEdges,
          unresolvedEdges: c.unresolvedEdges,
          totalEdges: c.totalEdges,
          coverageRatio: c.coverageRatio,
        });
        const sqliteMeta = sqlite.getLatestWorkspaceSummaryMeta(WS);
        const memoryMeta = memory.getLatestWorkspaceSummaryMeta(WS);
        if (sqliteMeta === undefined || memoryMeta === undefined) throw new Error("summary meta missing");
        return [pick(coverageOf(snapshot)), pick(coverageFromSummaryMeta(sqliteMeta)), pick(coverageFromSummaryMeta(memoryMeta))];
      } finally {
        sqlite.close();
      }
    };
    const without = headlines(false);
    const withLayer = headlines(true);
    // 10 code edges, 1 unresolved: the same numbers whether or not the layer was derived.
    expect(without[0]).toEqual({ tier: "L2", resolvedEdges: 9, unresolvedEdges: 1, totalEdges: 10, coverageRatio: 0.9 });
    expect(withLayer).toEqual(without);
    // The three implementations agree with each other as well.
    expect(withLayer[1]).toEqual(withLayer[0]);
    expect(withLayer[2]).toEqual(withLayer[0]);
  });

  it("the layer's own edges stay visible in the summary: edge kinds are counted, not hidden", () => {
    const memory = new InMemoryGraphRepository();
    publish(memory, true);
    const meta = memory.getLatestWorkspaceSummaryMeta(WS);
    expect(meta?.edgesByKind["DEPENDS_ON"]).toBe(2);
    expect(meta?.edgesByKind["CONTAINS"]).toBe(7 + 1 + 3 + 4);
    // The summary tool data stays raw: only the headline coverage figures leave the layer out.
    expect(meta?.edgeCount).toBe(10 + 1 + 3 + 4 + 2);
    expect(meta?.resolutions).toEqual({ verified: 8 + 8, heuristic: 1 + 1, unresolved: 1 + 1 });
  });
});

describe("a Package/Module node with a source location is an ordinary node in all three implementations", () => {
  const pick = (c: ReturnType<typeof coverageOf>): unknown => ({
    tier: c.tier,
    resolvedEdges: c.resolvedEdges,
    unresolvedEdges: c.unresolvedEdges,
    totalEdges: c.totalEdges,
    byLanguage: c.byLanguage,
  });

  for (const withLayer of [false, true]) {
    it(`its edges count in the headline and in the language bucket (layer=${String(withLayer)})`, () => {
      const sqlite = new SqliteGraphRepository(path.join(tempRoot, `located-${String(withLayer)}.sqlite`));
      const memory = new InMemoryGraphRepository();
      try {
        const snapshot = publish(sqlite, withLayer, true);
        publish(memory, withLayer, true);
        const sqliteMeta = sqlite.getLatestWorkspaceSummaryMeta(WS);
        const memoryMeta = memory.getLatestWorkspaceSummaryMeta(WS);
        if (sqliteMeta === undefined || memoryMeta === undefined) throw new Error("summary meta missing");
        expect(sqliteMeta).toEqual(memoryMeta);
        expect(pick(coverageFromSummaryMeta(sqliteMeta))).toEqual(pick(coverageOf(snapshot)));
        expect(pick(coverageFromSummaryMeta(memoryMeta))).toEqual(pick(coverageOf(snapshot)));
        // The 10 code edges of the base graph plus the 3 edges of the located Module; the layer's
        // own edges (when present) are structure and stay out of the headline.
        const headline = coverageOf(snapshot);
        expect(headline.totalEdges).toBe(13);
        expect(headline.unresolvedEdges).toBe(2);
        // Only the layer's edges are layer edges: the located Module's are not.
        expect(sqliteMeta.layerEdges?.total ?? 0).toBe(withLayer ? 1 + 3 + 4 + 2 : 0);
        expect(memoryMeta.layerEdges?.total ?? 0).toBe(sqliteMeta.layerEdges?.total ?? 0);
        // typescript bucket: base 3 verified + 1 heuristic, plus the located Module's 1 verified,
        // 1 heuristic and 1 unresolved edge.
        expect(headline.byLanguage?.["typescript"]).toMatchObject({
          files: 3,
          verifiedEdges: 4,
          heuristicEdges: 2,
          unresolvedEdges: 1,
        });
      } finally {
        sqlite.close();
      }
    });
  }
});

describe("contract nodes next to the layer are ordinary content in all three implementations", () => {
  const pick = (c: ReturnType<typeof coverageOf>): unknown => ({
    tier: c.tier,
    resolvedEdges: c.resolvedEdges,
    unresolvedEdges: c.unresolvedEdges,
    totalEdges: c.totalEdges,
    coverageRatio: c.coverageRatio,
    byLanguage: c.byLanguage,
  });

  for (const withLayer of [false, true]) {
    it(`contract edges count in the headline and the language bucket; the layer's do not (layer=${String(withLayer)})`, () => {
      const sqlite = new SqliteGraphRepository(path.join(tempRoot, `contracts-${String(withLayer)}.sqlite`));
      const memory = new InMemoryGraphRepository();
      try {
        const snapshot = publish(sqlite, withLayer, false, true);
        publish(memory, withLayer, false, true);
        const sqliteMeta = sqlite.getLatestWorkspaceSummaryMeta(WS);
        const memoryMeta = memory.getLatestWorkspaceSummaryMeta(WS);
        if (sqliteMeta === undefined || memoryMeta === undefined) throw new Error("summary meta missing");
        expect(sqliteMeta).toEqual(memoryMeta);
        expect(pick(coverageFromSummaryMeta(sqliteMeta))).toEqual(pick(coverageOf(snapshot)));
        expect(pick(coverageFromSummaryMeta(memoryMeta))).toEqual(pick(coverageOf(snapshot)));
        // The 10 code edges of the base graph plus the 2 contract edges; the layer's own edges
        // (when present) are structure and stay out of the headline.
        const headline = coverageOf(snapshot);
        expect(headline.totalEdges).toBe(12);
        expect(headline.unresolvedEdges).toBe(1);
        // A contract node is no layer node and a contract edge is no layer edge.
        expect(sqliteMeta.layerEdges?.total ?? 0).toBe(withLayer ? 1 + 3 + 4 + 2 : 0);
        expect(memoryMeta.layerEdges?.total ?? 0).toBe(sqliteMeta.layerEdges?.total ?? 0);
        // typescript bucket: base 3 verified + 1 heuristic, plus the contract edges (1 verified
        // PRODUCES_CONTRACT, 1 heuristic CONSUMES_CONTRACT), attributed to the code end's language.
        expect(headline.byLanguage?.["typescript"]).toMatchObject({
          files: 3,
          verifiedEdges: 4,
          heuristicEdges: 2,
          unresolvedEdges: 0,
        });
      } finally {
        sqlite.close();
      }
    });
  }

  it("the headline and the buckets are the same with and without the layer", () => {
    const view = (withLayer: boolean): unknown => {
      const snapshot = publish(new InMemoryGraphRepository(), withLayer, false, true);
      return pick(coverageOf(snapshot));
    };
    expect(view(true)).toEqual(view(false));
  });
});
