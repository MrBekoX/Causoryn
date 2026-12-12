import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import {
  isBuildInputPath,
  isCSharpBuildInputPath,
  selectCSharpBuildInputPaths,
} from "../src/build-inputs.js";
import { IndexService } from "../src/index-service.js";
import { IndexJobManager } from "../src/job-manager.js";
import { progressPercentFromEvent, RUNNING_PROGRESS_PERCENT } from "../src/job-model.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

const dirs: string[] = [];

function makeWorkspace(files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-r07-")));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("R-07: incremental refresh recovers from partial or worker-unavailable snapshots", () => {
  it("re-attempts a degraded C# adapter instead of returning unchanged when previous snapshot had worker-unavailable", async () => {
    const root = makeWorkspace({
      "src/app.ts": "export const ok = 1;\n",
      "src/Program.cs": "namespace Demo; public class Program { public static void Main() {} }\n",
    });
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
    const repository = new InMemoryGraphRepository();
    let roslynHealthy = false;
    let csharpCalls = 0;

    const service = new IndexService({
      workspaceId: "r07-degraded",
      policy,
      repository,
      adapters: createTestIndexingAdapters(),
      limits: { maxFiles: 100 },
      clock: () => "2026-12-11T00:00:00.000Z",
      csharp: {
        analyzeCSharp: async (input) => {
          csharpCalls += 1;
          if (!roslynHealthy) {
            return {
              analyzerId: "roslyn-worker",
              analyzerVersion: "0.2.0",
              workerAvailable: false,
              state: "partial",
              coverageRatio: 0,
              capabilities: {
                astParse: false,
                symbolResolution: false,
                containsEdges: false,
                callEdges: false,
                semanticSymbols: false,
                importEdges: false,
                routeDetection: "worker-unavailable",
                frameworkLinkers: false,
              },
              nodes: input.files.map((f) => ({
                kind: "File" as const,
                qualifiedName: f.path,
                language: "csharp" as const,
                location: { relativePath: f.path, startLine: 1, endLine: 1, sourceHash: "h" },
                attributes: {},
              })),
              edges: [],
              evidence: [],
              diagnostics: [],
              unsupportedConstructs: [],
              warnings: ["[csharp-roslyn-adapter] Roslyn worker unavailable (timeout)"],
            };
          }
          return {
            analyzerId: "roslyn-worker",
            analyzerVersion: "0.2.0",
            workerAvailable: true,
            state: "ready",
            coverageRatio: 1,
            capabilities: {
              astParse: true,
              symbolResolution: true,
              containsEdges: true,
              callEdges: true,
              semanticSymbols: true,
              importEdges: true,
              routeDetection: "l3",
              frameworkLinkers: true,
            },
            nodes: input.files.map((f) => ({
              kind: "File" as const,
              qualifiedName: f.path,
              language: "csharp" as const,
              location: { relativePath: f.path, startLine: 1, endLine: 1, sourceHash: "h" },
              attributes: {},
            })),
            edges: [],
            evidence: [],
            diagnostics: [],
            unsupportedConstructs: [],
            warnings: ["reference pack loaded: Microsoft.NETCore.App.Ref 10.0.0 (/dotnet/packs/net10.0)"],
          };
        },
      },
    });

    const first = await service.runIndexAsync(root);
    expect(first.state).toBe("partial");
    expect(first.snapshot.meta.analyzerFingerprint).toContain("refsrc=worker-unavailable");
    expect(csharpCalls).toBe(1);

    // Worker recovers without any file changes: incremental refresh MUST re-attempt C# and publish ready!
    roslynHealthy = true;
    const second = await service.runIncrementalIndexAsync(root);
    expect(csharpCalls).toBe(2);
    expect(second.outcome).toBe("published");
    expect(second.published).toBe(true);
    expect(second.state).toBe("ready");
    expect(second.snapshot.meta.analyzerFingerprint).not.toContain("worker-unavailable");

    // Once healthy and ready, a subsequent incremental refresh with no changes is a fast no-op.
    const third = await service.runIncrementalIndexAsync(root);
    expect(csharpCalls).toBe(2);
    expect(third.outcome).toBe("unchanged");
    expect(third.published).toBe(false);
  });

  it("does not return unchanged when the previous published snapshot state is partial", async () => {
    const root = makeWorkspace({
      "src/Program.cs": "namespace Demo; public class Program {}\n",
    });
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
    const repository = new InMemoryGraphRepository();
    let partialMode = true;
    let calls = 0;

    const service = new IndexService({
      workspaceId: "r07-partial",
      policy,
      repository,
      adapters: createTestIndexingAdapters(),
      limits: { maxFiles: 100 },
      clock: () => "2026-12-11T00:00:00.000Z",
      csharp: {
        analyzeCSharp: async (input) => {
          calls += 1;
          return {
            analyzerId: "roslyn-worker",
            analyzerVersion: "0.2.0",
            workerAvailable: true,
            state: partialMode ? "partial" : "ready",
            coverageRatio: partialMode ? 0.5 : 1,
            capabilities: {
              astParse: true,
              symbolResolution: true,
              containsEdges: true,
              callEdges: true,
              semanticSymbols: true,
              importEdges: true,
              routeDetection: "l3",
              frameworkLinkers: true,
            },
            nodes: input.files.map((f) => ({
              kind: "File" as const,
              qualifiedName: f.path,
              language: "csharp" as const,
              location: { relativePath: f.path, startLine: 1, endLine: 1, sourceHash: "h" },
              attributes: {},
            })),
            edges: [],
            evidence: [],
            diagnostics: [],
            unsupportedConstructs: [],
            warnings: ["reference pack loaded: Microsoft.NETCore.App.Ref 10.0.0 (/dotnet/packs/net10.0)"],
          };
        },
      },
    });

    const first = await service.runIndexAsync(root);
    expect(first.state).toBe("partial");
    partialMode = false;

    const recovered = await service.runIncrementalIndexAsync(root);
    expect(calls).toBe(2);
    expect(recovered.outcome).toBe("published");
    expect(recovered.state).toBe("ready");
  });
});

describe("R-20(3): job progressPercent is strictly monotonic", () => {
  it("never drops backwards from RUNNING_PROGRESS_PERCENT (10) to 5 on inventory start", () => {
    const afterStart = progressPercentFromEvent(
      { phase: "inventory", completed: 0, total: 0, message: "Scanning workspace inventory" },
      RUNNING_PROGRESS_PERCENT,
    );
    expect(afterStart).toBeGreaterThanOrEqual(RUNNING_PROGRESS_PERCENT);

    const afterWait = progressPercentFromEvent(
      { phase: "waiting_for_peer", completed: 0, total: 0, message: "Waiting" },
      25,
    );
    expect(afterWait).toBeGreaterThanOrEqual(25);
  });

  it("emits non-decreasing progressPercent values throughout an IndexJobManager run", async () => {
    const root = makeWorkspace({ "src/a.ts": "export const a = 1;\n" });
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
    const repository = new InMemoryGraphRepository();
    const service = new IndexService({
      workspaceId: "r20-progress",
      policy,
      repository,
      adapters: createTestIndexingAdapters(),
      limits: { maxFiles: 100 },
      clock: () => "2026-12-11T00:00:00.000Z",
    });

    const observed: number[] = [];
    const manager = new IndexJobManager({
      indexService: service,
      policy,
      clock: () => "2026-12-11T00:00:00.000Z",
      useWorkerThread: false,
      onProgress: (jobId) => {
        const rec = manager.status(jobId);
        if (rec !== undefined) observed.push(rec.progressPercent);
      },
    });

    const queued = manager.refreshIndex(root, { mode: "full" });
    observed.push(queued.progressPercent);
    const final = await manager.waitForJob(queued.jobId);
    observed.push(final.progressPercent);

    expect(observed.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < observed.length; i += 1) {
      expect(observed[i]).toBeGreaterThanOrEqual(observed[i - 1] as number);
    }
    expect(final.progressPercent).toBe(100);
  });
});

describe("A-06(3): Directory.Build.targets is included as a C# build input", () => {
  it("recognizes Directory.Build.targets at root and nested paths", () => {
    expect(isCSharpBuildInputPath("Directory.Build.props")).toBe(true);
    expect(isCSharpBuildInputPath("Directory.Build.targets")).toBe(true);
    expect(isCSharpBuildInputPath("src/backend/Directory.Build.targets")).toBe(true);
    expect(isBuildInputPath("Directory.Build.targets")).toBe(true);
    expect(
      selectCSharpBuildInputPaths(
        ["Directory.Build.targets", "src/App.csproj", "unrelated/Directory.Build.targets"],
        ["src/Program.cs"],
      ),
    ).toEqual(["Directory.Build.targets", "src/App.csproj"]);
  });
});
