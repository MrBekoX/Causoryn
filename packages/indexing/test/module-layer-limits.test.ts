import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IndexService, type IndexRunResult } from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * The module layer's caps reach every pipeline: with `moduleLayerLimits: { maxModules: 1 }` the
 * run is published `partial` and the layer's truncation warning is the last warning, whichever of
 * the four pipelines (sync full, async full, async incremental, TS incremental) built the graph.
 */
const FIXED_NOW = "2026-12-05T00:00:00.000Z";

describe("module layer caps reach every pipeline", () => {
  let root: string;
  const adapters = createTestIndexingAdapters();

  const write = (relativePath: string, body: string): void => {
    const target = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body, "utf8");
  };

  const service = (
    repository: InMemoryGraphRepository,
    moduleLayerLimits?: { readonly maxModules: number },
  ): IndexService =>
    new IndexService({
      workspaceId: "limits-ws",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository,
      adapters,
      clock: () => FIXED_NOW,
      limits: { maxFiles: 1000 },
      ...(moduleLayerLimits === undefined ? {} : { moduleLayerLimits }),
    });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "causoryn-modlimits-"));
    write("a/x.ts", 'import { y } from "../b/y";\nexport const x = y;\n');
    write("a/x2.ts", "export const x2 = 2;\n");
    write("b/y.ts", "export const y = 1;\n");
    write("c/z.ts", "export const z = 3;\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function expectTruncated(result: IndexRunResult): void {
    expect(result.state).toBe("partial");
    expect(result.snapshot.meta.state).toBe("partial");
    const last = result.warnings[result.warnings.length - 1] ?? "";
    expect(last).toContain("module layer truncated");
    expect(result.snapshot.nodes.filter((n) => n.kind === "Module")).toHaveLength(1);
  }

  it("sync full pipeline (runIndex)", () => {
    expectTruncated(service(new InMemoryGraphRepository(), { maxModules: 1 }).runIndex(root));
  });

  it("async full pipeline (runIndexAsync)", async () => {
    expectTruncated(await service(new InMemoryGraphRepository(), { maxModules: 1 }).runIndexAsync(root));
  });

  it("async incremental pipeline (runIncrementalIndexAsync)", async () => {
    const repository = new InMemoryGraphRepository();
    const first = await service(repository).runIndexAsync(root);
    expect(first.state).toBe("ready");
    write("a/x2.ts", "export const x2 = 22;\n");
    const result = await service(repository, { maxModules: 1 }).runIncrementalIndexAsync(root, ["a/x2.ts"]);
    // The incremental path ran (cached facts were reused), and its layer was capped.
    expect(result.cachedFiles).toBeGreaterThan(0);
    expectTruncated(result);
  });

  it("TS incremental pipeline (runIncrementalIndex)", async () => {
    const repository = new InMemoryGraphRepository();
    const first = await service(repository).runIndexAsync(root);
    expect(first.state).toBe("ready");
    write("a/x2.ts", "export const x2 = 22;\n");
    const result = service(repository, { maxModules: 1 }).runIncrementalIndex(root, ["a/x2.ts"]);
    expect(result.cachedFiles).toBeGreaterThan(0);
    expectTruncated(result);
  });

  it("without an override the same workspace stays ready", async () => {
    const result = await service(new InMemoryGraphRepository()).runIndexAsync(root);
    expect(result.state).toBe("ready");
    expect(result.snapshot.nodes.filter((n) => n.kind === "Module")).toHaveLength(3);
  });
});
