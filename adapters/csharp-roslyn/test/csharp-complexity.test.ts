/**
 * adapters/csharp-roslyn cyclomatic complexity (WP9c, gap D20): the worker's
 * `attributes.cyclomatic` reaches the adapter result and a published
 * snapshot (createSnapshot) unchanged; a declaration without a body carries
 * no key. The worker itself is pinned by tests/roslyn-worker-complexity.test.ts.
 *
 * The real Roslyn worker runs (fixed `dotnet exec`, argument array, no shell).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createSnapshot } from "@causoryn/domain";
import { buildRoslynWorkerBinary } from "../../../tests/roslyn-worker-build.js";
import { analyzeCSharpWorkspace, CSHARP_ROSLYN_ADAPTER_VERSION, type RoslynAdapterResult } from "../src/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKER_DLL = join(REPO_ROOT, "native", "roslyn-worker", "bin", "Debug", "net10.0", "Causoryn.RoslynWorker.dll");

const dotnetAvailable = spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!dotnetAvailable) {
  console.error("[csharp-complexity] dotnet SDK not found; the suite is skipped (not run)");
} else {
  const build = buildRoslynWorkerBinary();
  if (build.status !== 0 || !existsSync(WORKER_DLL)) {
    throw new Error(`worker build failed (exit=${String(build.status)}); complexity tests are not run against a stale binary`);
  }
}

const FILES = [
  {
    path: "src/Service.cs",
    content: [
      "namespace Acme;",
      "",
      "public interface IService",
      "{",
      "    int Run(int a);",
      "}",
      "",
      "public class Service : IService",
      "{",
      "    public int Run(int a)",
      "    {",
      "        if (a > 0 && a < 10)",
      "        {",
      "            return 1;",
      "        }",
      "",
      "        return 0;",
      "    }",
      "",
      "    public int Twice(int a) => a * 2;",
      "}",
      "",
    ].join("\n"),
  },
];

describe.skipIf(!dotnetAvailable)("adapters/csharp-roslyn complexity (WP9c)", () => {
  let result: RoslynAdapterResult;

  beforeAll(async () => {
    result = await analyzeCSharpWorkspace({
      workspaceId: "adapter-csharp-complexity",
      files: FILES,
      options: { requestTimeoutMs: 60_000 },
    });
  }, 120_000);

  it("the adapter version that enters the fingerprint matches the worker (0.2.0)", () => {
    expect(result.workerAvailable).toBe(true);
    expect(CSHARP_ROSLYN_ADAPTER_VERSION).toBe("0.2.0");
    expect(result.analyzerVersion).toBe("0.2.0");
  });

  it("the adapter result carries attributes.cyclomatic on bodied methods and none on the interface method", () => {
    const attributesOf = (name: string): Record<string, unknown> | undefined =>
      result.nodes.find((node) => node.kind === "Method" && node.qualifiedName === name)?.attributes;
    expect(attributesOf("Acme.Service.Run")?.["cyclomatic"]).toBe(3);
    expect(attributesOf("Acme.Service.Twice")?.["cyclomatic"]).toBe(1);
    expect(attributesOf("Acme.IService.Run")).toEqual({});
  });

  it("the attribute survives createSnapshot into the published snapshot", () => {
    const snapshot = createSnapshot({
      workspaceId: "adapter-csharp-complexity-snapshot",
      revision: { id: "rev-complexity", sequence: 0 },
      configHash: "adapter-csharp-complexity-config",
      analyzerFingerprint: `roslyn-worker@${result.analyzerVersion}`,
      state: result.state === "partial" ? "partial" : "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
      nodes: result.nodes,
      edges: result.edges,
      evidence: result.evidence,
    });
    const carrying = snapshot.nodes.filter((node) => typeof node.attributes["cyclomatic"] === "number");
    expect(carrying.map((node) => `${node.kind}:${node.qualifiedName}=${String(node.attributes["cyclomatic"])}`).sort()).toEqual([
      "Method:Acme.Service.Run=3",
      "Method:Acme.Service.Twice=1",
    ]);
  });
});
