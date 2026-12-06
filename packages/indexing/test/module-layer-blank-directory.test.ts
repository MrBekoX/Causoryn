import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IndexService } from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";
import { moduleLayerOf } from "./helpers/module-layer-view.js";

/**
 * A top-level directory whose name is only whitespace has no usable node name: building a Module
 * or Package for it used to throw and crash the whole index run. The directory is left out of the
 * layer (its files stay in the graph), the run says so and is published partial.
 *
 * U+3000 (ideographic space) is whitespace to `String.prototype.trim` and a valid directory name
 * on every platform, unlike a directory of ASCII spaces which some file systems normalise away.
 */
const BLANK = "　";
const FIXED_NOW = "2026-12-06T00:00:00.000Z";

describe("module layer — blank directory names", () => {
  let root: string;
  const write = (relativePath: string, body: string): void => {
    const target = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body, "utf8");
  };
  const service = (repository: InMemoryGraphRepository): IndexService =>
    new IndexService({
      workspaceId: "blank-ws",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository,
      adapters: createTestIndexingAdapters(),
      clock: () => FIXED_NOW,
      limits: { maxFiles: 1000 },
    });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "causoryn-blank-"));
    write("package.json", '{"name":"demo-root"}\n');
    write("src/a/x.ts", "export const x = 1;\n");
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("does not crash the run for a directory of source files with a blank name", async () => {
    write(`${BLANK}/hidden.ts`, "export const hidden = 1;\n");
    const repository = new InMemoryGraphRepository();
    const result = await service(repository).runIndexAsync(root);
    const snapshot = repository.getLatestPublished("blank-ws")?.snapshot;
    expect(snapshot).toBeDefined();
    if (snapshot === undefined) return;
    // The file is still indexed; only the layer leaves its directory out.
    expect(snapshot.nodes.some((node) => node.kind === "File" && node.qualifiedName === `${BLANK}/hidden.ts`)).toBe(true);
    const layer = moduleLayerOf(snapshot);
    expect(layer.modules).toEqual(["src/a"]);
    expect(snapshot.meta.state).toBe("partial");
    const note = result.warnings.find((line) => line.includes("blank name"));
    expect(note).toBe("module layer: 1 directory with a blank name was left out");
  });

  it("does not crash the run for a package manifest in a blank directory", async () => {
    write(`${BLANK}/package.json`, '{"name":"ghost"}\n');
    const repository = new InMemoryGraphRepository();
    const result = await service(repository).runIndexAsync(root);
    const snapshot = repository.getLatestPublished("blank-ws")?.snapshot;
    expect(snapshot).toBeDefined();
    if (snapshot === undefined) return;
    const layer = moduleLayerOf(snapshot);
    expect(layer.packages.some((name) => name.trim().length === 0)).toBe(false);
    expect(layer.packages).toContain(".");
    expect(snapshot.meta.state).toBe("partial");
    expect(result.warnings.some((line) => line.includes("1 directory with a blank name"))).toBe(true);
  });

  it("counts every blank directory once, whatever its files and manifests", async () => {
    write(`${BLANK}/a.ts`, "export const a = 1;\n");
    write(`${BLANK}/b.ts`, "export const b = 1;\n");
    write(`${BLANK}${BLANK}/c.ts`, "export const c = 1;\n");
    write(`${BLANK}${BLANK}/package.json`, '{"name":"ghost"}\n');
    const repository = new InMemoryGraphRepository();
    const result = await service(repository).runIndexAsync(root);
    expect(result.warnings).toContain("module layer: 2 directories with a blank name were left out");
  });

  it("adds no such note while no directory has a blank name", async () => {
    const repository = new InMemoryGraphRepository();
    const result = await service(repository).runIndexAsync(root);
    expect(result.warnings.some((line) => line.includes("blank name"))).toBe(false);
    expect(repository.getLatestPublished("blank-ws")?.snapshot.meta.state).toBe("ready");
  });
});
