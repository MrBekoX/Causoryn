import { nodeId, type GraphNode } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { describe, expect, it } from "vitest";

import { addAdapterGraph } from "../src/graph-assembly.js";
import { IndexingError } from "../src/index.js";
import type { AdapterOutput } from "../src/index-service-types.js";
import { ModuleLayerCollector } from "../src/module-layer.js";

/**
 * The derived Package/Module layer is the indexer's own: a node of that kind with no source file is
 * what the layer emits, and everything that hides the layer relies on it. An adapter that emitted
 * one would be hidden as if it were layer output (and collide with the layer's node of the same
 * directory), so the assembly refuses it. A Module that sits in a file is an ordinary node.
 */
const WS = "guard-ws";
const FILE = "src/orders/index.ts";
const HASH = "sha256:abc";

function open(repository: InMemoryGraphRepository): { buildId: string; workspaceNode: GraphNode } {
  repository.registerWorkspace({ id: WS, rootPath: "/guard-root", createdAt: "2026-12-06T00:00:00.000Z" });
  const build = repository.beginBuild({
    workspaceId: WS,
    revision: { id: "r1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    createdAt: "2026-12-06T00:00:00.000Z",
  });
  const workspaceNode: GraphNode = {
    id: nodeId({ workspaceId: WS, kind: "Workspace", qualifiedName: "ws" }),
    kind: "Workspace",
    qualifiedName: "ws",
    attributes: {},
  };
  repository.addNode(build.buildId, workspaceNode);
  return { buildId: build.buildId, workspaceNode };
}

function output(nodes: AdapterOutput["nodes"]): AdapterOutput {
  return { analyzerId: "test", analyzerVersion: "1", state: "ready", nodes, edges: [], evidence: [] };
}

function assemble(nodes: AdapterOutput["nodes"]): void {
  const repository = new InMemoryGraphRepository();
  const { buildId, workspaceNode } = open(repository);
  addAdapterGraph(
    repository,
    WS,
    buildId,
    workspaceNode,
    output(nodes),
    new Map([[FILE, HASH]]),
    new Map(),
    new ModuleLayerCollector(),
  );
}

describe("addAdapterGraph — nodes of a derived layer kind", () => {
  for (const kind of ["Module", "Package"] as const) {
    it(`refuses an adapter ${kind} node that has no source file`, () => {
      expect(() => assemble([{ kind, qualifiedName: "src/orders" }])).toThrowError(IndexingError);
      expect(() => assemble([{ kind, qualifiedName: "src/orders" }])).toThrowError(/derived layer/);
    });

    it(`accepts an adapter ${kind} node that sits in a source file`, () => {
      expect(() =>
        assemble([
          { kind: "File", qualifiedName: FILE, relativePath: FILE, language: "typescript" },
          { kind, qualifiedName: "app::orders", relativePath: FILE, language: "typescript" },
        ]),
      ).not.toThrow();
    });
  }
});
