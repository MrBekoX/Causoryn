import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { nodeId, type GraphNode } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, describe, expect, it } from "vitest";

import { workspaceSummary } from "../src/tools/status/workspace-summary.js";
import type { ServiceDeps } from "../src/tools/shared/service-deps.js";

const WS = "r14-ws";
const NOW = "2026-12-11T10:00:00.000Z";
const tempDirs: string[] = [];

function createTempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "causoryn-r14-summary-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function publishNodes(repo: InMemoryGraphRepository, root: string, nodes: readonly GraphNode[]): void {
  repo.registerWorkspace({ id: WS, rootPath: root, createdAt: NOW });
  const build = repo.beginBuild({
    workspaceId: WS,
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    createdAt: NOW,
  });
  repo.addNode(build.buildId, {
    id: nodeId({ workspaceId: WS, kind: "Workspace", qualifiedName: WS }),
    kind: "Workspace",
    qualifiedName: WS,
    attributes: { rootPath: root },
  });
  for (const node of nodes) {
    repo.addNode(build.buildId, node);
  }
  repo.publish(build.buildId, "ready", NOW);
}

function makeDeps(root: string, repository: ServiceDeps["repository"]): ServiceDeps {
  const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
  return {
    config: {
      workspaceId: WS,
      allowRoots: [root],
      results: { maxNodes: 250, maxSymbols: 100 },
      autoIndex: false,
    } as ServiceDeps["config"],
    policy,
    repository,
    jobManager: {
      latest: () => undefined,
      status: () => undefined,
      refreshIndex: () => {
        throw new Error("not used");
      },
    } as unknown as ServiceDeps["jobManager"],
    outputPolicy: null,
    wikiStore: null,
    wikiSearch: null,
    clock: () => NOW,
    logger: () => undefined,
  };
}

function makeNode(
  kind: "Endpoint" | "Handler",
  qualifiedName: string,
  relativePath: string,
  language: string,
  attributes: GraphNode["attributes"] = {},
): GraphNode {
  return {
    id: nodeId({ workspaceId: WS, kind, qualifiedName, relativePath }),
    kind,
    qualifiedName,
    language,
    location: {
      relativePath,
      startLine: 1,
      endLine: 1,
      sourceHash: `hash:${relativePath}`,
    },
    attributes,
  };
}

describe("R-14: workspaceSummary deduplicates entrypoints and filters arbitrary TS Handler symbols", () => {
  it("deduplicates routes and excludes unattributed TS Handler helpers on the snapshot fallback path", () => {
    const root = createTempRoot();
    const repo = new InMemoryGraphRepository();
    publishNodes(repo, root, [
      makeNode("Endpoint", "GET /rss", "src/seo.cs", "csharp", { framework: "aspnet-core" }),
      makeNode("Endpoint", "GET /rss", "src/seo2.cs", "csharp", { framework: "aspnet-core" }),
      makeNode("Endpoint", "* /health", "src/Program.cs", "csharp"),
      makeNode("Handler", "Command", "src/ui/command.tsx", "typescript"),
      makeNode("Handler", "Toaster", "src/ui/toaster.tsx", "typescript"),
      makeNode("Handler", "getServerSnapshot", "src/a.ts", "typescript"),
      makeNode("Handler", "getServerSnapshot", "src/b.ts", "typescript"),
      makeNode("Handler", "handleOrder", "src/routes.ts", "typescript", { framework: "express" }),
    ]);

    // Exercise the snapshot path (without getLatestWorkspaceSummaryMeta).
    const repoWithoutMeta: ServiceDeps["repository"] = {
      registerWorkspace: repo.registerWorkspace.bind(repo),
      upsertFile: repo.upsertFile.bind(repo),
      listFiles: repo.listFiles.bind(repo),
      deleteFile: repo.deleteFile.bind(repo),
      beginBuild: repo.beginBuild.bind(repo),
      getBuild: repo.getBuild.bind(repo),
      addNode: repo.addNode.bind(repo),
      addEdge: repo.addEdge.bind(repo),
      addEvidence: repo.addEvidence.bind(repo),
      publish: repo.publish.bind(repo),
      failBuild: repo.failBuild.bind(repo),
      getSnapshot: repo.getSnapshot.bind(repo),
      getLatestPublished: repo.getLatestPublished.bind(repo),
    };

    const envelope = workspaceSummary(makeDeps(root, repoWithoutMeta), "req-r14-snap", {});
    const data = envelope.data as { entrypoints: string[] };
    expect(data.entrypoints).toEqual(["* /health", "GET /rss"]);
  });

  it("deduplicates routes and excludes arbitrary TS Handler names on the zero-hydration summaryMeta path", () => {
    const root = createTempRoot();
    const repo = new InMemoryGraphRepository();
    publishNodes(repo, root, [
      makeNode("Endpoint", "GET /rss", "src/seo.cs", "csharp"),
      makeNode("Endpoint", "GET /rss", "src/seo-dup.cs", "csharp"),
      makeNode("Endpoint", "POST /orders", "src/orders.ts", "typescript", { framework: "express" }),
      makeNode("Handler", "Command", "src/ui/command.tsx", "typescript"),
      makeNode("Handler", "getServerSnapshot", "src/a.ts", "typescript"),
      makeNode("Handler", "getServerSnapshot", "src/b.ts", "typescript"),
    ]);

    let hydrated = 0;
    const origGetLatest = repo.getLatestPublished.bind(repo);
    repo.getLatestPublished = (wsId: string) => {
      hydrated += 1;
      return origGetLatest(wsId);
    };

    const envelope = workspaceSummary(makeDeps(root, repo), "req-r14-meta", {});
    const data = envelope.data as { entrypoints: string[] };
    expect(hydrated).toBe(0);
    expect(data.entrypoints).toEqual(["GET /rss", "POST /orders"]);
  });

  it("returns empty entrypoints (not UI Handler noise) when only unattributed TS Handler nodes exist", () => {
    const root = createTempRoot();
    const repo = new InMemoryGraphRepository();
    publishNodes(repo, root, [
      makeNode("Handler", "badgeVariants", "src/ui/badge.tsx", "typescript"),
      makeNode("Handler", "useAuthStore", "src/store.ts", "typescript"),
    ]);

    const envelope = workspaceSummary(makeDeps(root, repo), "req-r14-empty", {});
    const data = envelope.data as { entrypoints: string[] };
    expect(data.entrypoints).toEqual([]);
  });

  it("produces bit-for-bit identical output between summaryMeta and snapshot fallback paths (including attributed Handlers)", () => {
    const root = createTempRoot();
    const repo = new InMemoryGraphRepository();
    publishNodes(repo, root, [
      makeNode("Endpoint", "DELETE /orders", "src/routes.ts", "typescript", { framework: "express" }),
      makeNode("Endpoint", "GET /orders", "src/routes.ts", "typescript", { framework: "express" }),
      makeNode("Endpoint", "POST /orders", "src/routes.ts", "typescript", { framework: "fastify" }),
      makeNode("Handler", "handleOrder", "src/routes.ts", "typescript", {
        framework: "should-not-appear-from-handler",
      }),
    ]);

    const fallbackRepo: ServiceDeps["repository"] = {
      registerWorkspace: repo.registerWorkspace.bind(repo),
      upsertFile: repo.upsertFile.bind(repo),
      listFiles: repo.listFiles.bind(repo),
      deleteFile: repo.deleteFile.bind(repo),
      beginBuild: repo.beginBuild.bind(repo),
      getBuild: repo.getBuild.bind(repo),
      addNode: repo.addNode.bind(repo),
      addEdge: repo.addEdge.bind(repo),
      addEvidence: repo.addEvidence.bind(repo),
      publish: repo.publish.bind(repo),
      failBuild: repo.failBuild.bind(repo),
      getSnapshot: repo.getSnapshot.bind(repo),
      getLatestPublished: repo.getLatestPublished.bind(repo),
    };

    const fastEnv = workspaceSummary(makeDeps(root, repo), "req-r14-parity", {});
    const fallbackEnv = workspaceSummary(makeDeps(root, fallbackRepo), "req-r14-parity", {});
    expect(JSON.stringify(fastEnv)).toBe(JSON.stringify(fallbackEnv));
    expect((fastEnv.data as { entrypoints: string[] }).entrypoints).toEqual([
      "DELETE /orders",
      "GET /orders",
      "POST /orders",
    ]);
  });
});
