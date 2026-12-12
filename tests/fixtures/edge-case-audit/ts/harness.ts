/**
 * Real-pipeline test harness for TypeScript / JavaScript edge-case audit suites.
 *
 * Writes a mock project into an isolated OS temp directory, runs Causoryn's full
 * `IndexService.runIndexAsync` pipeline (WorkspaceAccessPolicy -> inventory ->
 * tsconfig/package.json discovery -> real ts-adapter -> createSnapshot ->
 * derived Package/Module & contract layers), asserts graph integrity, and cleans
 * up the temp directory in `finally`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";

import type {
  EdgeKind,
  GraphEdge,
  GraphNode,
  NodeKind,
} from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import {
  IndexService,
  type IndexDiagnostic,
  type IndexRunResult,
} from "@causoryn/indexing";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { TEST_INDEXING_ADAPTERS } from "../../../../packages/indexing/test/helpers/default-adapters.js";

export type MockFiles = Readonly<Record<string, string>>;

export interface IndexedTsWorkspace {
  readonly run: IndexRunResult;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly byId: ReadonlyMap<string, GraphNode>;
  readonly warnings: readonly string[];
  readonly diagnostics: readonly IndexDiagnostic[];
  readonly unsupportedConstructs: readonly string[];
  findNode(kind: NodeKind, qualifiedName: string): GraphNode | undefined;
  findNodes(kind: NodeKind): readonly GraphNode[];
  findEdge(
    kind: EdgeKind,
    fromQualifiedName: string,
    toQualifiedName: string,
  ): GraphEdge | undefined;
  findEdges(kind: EdgeKind, fromQualifiedName?: string): readonly GraphEdge[];
  targetOf(edge: GraphEdge): GraphNode | undefined;
  sourceOf(edge: GraphEdge): GraphNode | undefined;
}

const FIXED_NOW = "2026-12-11T00:00:00.000Z";

function writeMockFiles(root: string, files: MockFiles): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.resolve(root, relativePath);
    if (!fullPath.startsWith(root + path.sep)) {
      throw new Error(`mock file escapes temp root: ${relativePath}`);
    }
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
}

function assertGraphIntegrity(run: IndexRunResult): void {
  const nodeIds = new Set(run.snapshot.nodes.map((node) => node.id));
  for (const edge of run.snapshot.edges) {
    expect(nodeIds.has(edge.from), `dangling edge.from on ${edge.kind}`).toBe(true);
    expect(nodeIds.has(edge.to), `dangling edge.to on ${edge.kind}`).toBe(true);
    if (edge.resolution === "verified") {
      expect(
        edge.evidenceIds.length,
        `verified ${edge.kind} edge missing evidence`,
      ).toBeGreaterThanOrEqual(1);
    }
  }
}

export async function indexTsWorkspace(
  files: MockFiles,
  workspaceId = "audit-ts",
): Promise<IndexedTsWorkspace> {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-ts-"));
  let unsupportedConstructs: readonly string[] = [];
  try {
    writeMockFiles(root, files);
    const repository = new InMemoryGraphRepository();
    const baseTs = TEST_INDEXING_ADAPTERS.typescript;
    const adapters = {
      ...TEST_INDEXING_ADAPTERS,
      typescript: {
        ...baseTs,
        analyzeProgram(input: Parameters<typeof baseTs.analyzeProgram>[0]) {
          const result = baseTs.analyzeProgram(input);
          unsupportedConstructs = result.unsupportedConstructs;
          return result;
        },
      },
    };
    const service = new IndexService({
      workspaceId,
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository,
      adapters,
      clock: () => FIXED_NOW,
      limits: { maxFiles: 10_000 },
    });
    const run = await service.runIndexAsync(root);
    assertGraphIntegrity(run);

    const nodes = run.snapshot.nodes;
    const edges = run.snapshot.edges;
    const byId = new Map<string, GraphNode>(nodes.map((node) => [node.id, node]));

    return {
      run,
      nodes,
      edges,
      byId,
      warnings: run.warnings,
      diagnostics: run.diagnostics,
      unsupportedConstructs,
      findNode(kind, qualifiedName) {
        return nodes.find(
          (node) => node.kind === kind && node.qualifiedName === qualifiedName,
        );
      },
      findNodes(kind) {
        return nodes.filter((node) => node.kind === kind);
      },
      findEdge(kind, fromQualifiedName, toQualifiedName) {
        return edges.find(
          (edge) =>
            edge.kind === kind &&
            byId.get(edge.from)?.qualifiedName === fromQualifiedName &&
            byId.get(edge.to)?.qualifiedName === toQualifiedName,
        );
      },
      findEdges(kind, fromQualifiedName) {
        return edges.filter(
          (edge) =>
            edge.kind === kind &&
            (fromQualifiedName === undefined ||
              byId.get(edge.from)?.qualifiedName === fromQualifiedName),
        );
      },
      targetOf(edge) {
        return byId.get(edge.to);
      },
      sourceOf(edge) {
        return byId.get(edge.from);
      },
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
