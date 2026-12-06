import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256Hex, utf8Encode } from "@causoryn/domain";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { afterEach, describe, expect, it } from "vitest";

import { IndexService, runInventoryAnalysisTask, type InventoryEntry } from "../src/index.js";
import { TEST_INDEXING_ADAPTERS } from "./helpers/default-adapters.js";

/**
 * The history tools (compare, timeline) analyze a commit with the inventory analysis task. Their
 * content set is built without the derived Package/Module layer, so the analysis must also not
 * take the layer's own outcome: a limit of the layer (a blank directory name, too many modules)
 * must not make a commit point partial or add a warning that the layer-free content set does not
 * explain. The task therefore skips the layer entirely.
 */
const FIXED_NOW = "2026-12-06T00:00:00.000Z";
/** U+3000: whitespace to `trim`, a valid directory name on every platform. */
const BLANK = "　";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function entryOf(relativePath: string, content: string): InventoryEntry {
  return {
    relativePath,
    sizeBytes: Buffer.byteLength(content, "utf8"),
    contentHash: sha256Hex(utf8Encode(content)),
    content,
  };
}

async function analyze(entries: readonly InventoryEntry[]) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "causoryn-inventory-layer-free-")));
  roots.push(root);
  return runInventoryAnalysisTask(
    {
      workspaceId: "layer-free",
      rootPath: root,
      policyConfig: WorkspaceAccessPolicy.create({ allowRoots: [root] }).config,
      limits: { maxFiles: 100 },
      entries,
      fixedClockIso: FIXED_NOW,
    },
    TEST_INDEXING_ADAPTERS,
  );
}

const SOURCE = "export const value = 1;\n";

describe("inventory analysis (history commit points) never takes the module layer's outcome", () => {
  it("reports the same state and warnings for a workspace with a blank-named directory as without it", async () => {
    const plain = [entryOf("src/a/x.ts", SOURCE)];
    const withBlank = [...plain, entryOf(`${BLANK}/hidden.ts`, SOURCE)];
    const without = await analyze(plain);
    const blank = await analyze(withBlank);
    expect(without.state).toBe("ready");
    expect(blank.state).toBe("ready");
    expect(blank.warningCount).toBe(without.warningCount);
  });

  it("carries no Package or Module node in its content set", async () => {
    const result = await analyze([entryOf("src/a/x.ts", SOURCE), entryOf("src/b/y.ts", SOURCE)]);
    expect(result.contentSetJson).not.toContain('"Module"');
    expect(result.contentSetJson).not.toContain('"Package"');
  });
});

describe("IndexServiceOptions.moduleLayer: false skips the layer in every pipeline", () => {
  const layerKinds = (repository: InMemoryGraphRepository): number =>
    (repository.getLatestPublished("switch-ws")?.snapshot.nodes ?? []).filter(
      (node) => node.kind === "Module" || node.kind === "Package",
    ).length;

  function makeRoot(): string {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "causoryn-layer-switch-")));
    roots.push(root);
    mkdirSync(path.join(root, "src", "a"), { recursive: true });
    writeFileSync(path.join(root, "package.json"), '{"name":"demo"}\n', "utf8");
    writeFileSync(path.join(root, "src", "a", "x.ts"), SOURCE, "utf8");
    return root;
  }

  function service(root: string, repository: InMemoryGraphRepository, moduleLayer?: boolean): IndexService {
    return new IndexService({
      workspaceId: "switch-ws",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository,
      adapters: TEST_INDEXING_ADAPTERS,
      clock: () => FIXED_NOW,
      limits: { maxFiles: 100 },
      ...(moduleLayer === undefined ? {} : { moduleLayer }),
    });
  }

  it("builds the layer by default (the control)", async () => {
    const root = makeRoot();
    const repository = new InMemoryGraphRepository();
    await service(root, repository).runIndexAsync(root);
    expect(layerKinds(repository)).toBeGreaterThan(0);
  });

  it("builds no layer in the full async, full sync and both incremental pipelines", async () => {
    const root = makeRoot();
    const repository = new InMemoryGraphRepository();
    const off = service(root, repository, false);
    await off.runIndexAsync(root);
    expect(layerKinds(repository)).toBe(0);
    off.runIndex(root);
    expect(layerKinds(repository)).toBe(0);
    writeFileSync(path.join(root, "src", "a", "x.ts"), `${SOURCE}export const more = 2;\n`, "utf8");
    off.runIncrementalIndex(root, ["src/a/x.ts"]);
    expect(layerKinds(repository)).toBe(0);
    writeFileSync(path.join(root, "src", "a", "x.ts"), `${SOURCE}export const more = 3;\n`, "utf8");
    await off.runIncrementalIndexAsync(root, ["src/a/x.ts"]);
    expect(layerKinds(repository)).toBe(0);
  });
});
