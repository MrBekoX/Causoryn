import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { SymbolIndexEntry, SymbolSearchHit } from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IndexService } from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * The symbol full-text index feeds `causoryn_find_symbols` and the agent-context lookup. Package
 * and Module nodes are directories, not symbols: indexing them would make a search for "services"
 * answer with a directory entry that has no file and no span, and would change the result lists
 * of workspaces that were indexed before the layer existed.
 */
class RecordingSymbolStore extends InMemoryGraphRepository {
  readonly indexed: SymbolIndexEntry[] = [];

  indexSymbols(_snapshotId: string, entries: readonly SymbolIndexEntry[]): void {
    this.indexed.push(...entries);
  }

  searchSymbols(): readonly SymbolSearchHit[] {
    return [];
  }
}

describe("module layer — symbol full-text index", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "causoryn-modlayer-fts-"));
    mkdirSync(path.join(root, "src", "a"), { recursive: true });
    writeFileSync(path.join(root, "package.json"), '{"name":"fts-demo"}\n', "utf8");
    writeFileSync(path.join(root, "src", "a", "x.ts"), "export function x(): number {\n  return 1;\n}\n", "utf8");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("indexes files and symbols but never Package or Module nodes", async () => {
    const repository = new RecordingSymbolStore();
    const result = await new IndexService({
      workspaceId: "fts-ws",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository,
      adapters: createTestIndexingAdapters(),
      clock: () => "2026-12-05T00:00:00.000Z",
      limits: { maxFiles: 100 },
    }).runIndexAsync(root);

    const layerNodeIds = new Set(
      result.snapshot.nodes.filter((n) => n.kind === "Package" || n.kind === "Module").map((n) => n.id),
    );
    expect(layerNodeIds.size).toBeGreaterThan(0);
    expect(repository.indexed.length).toBeGreaterThan(0);
    expect(repository.indexed.filter((entry) => layerNodeIds.has(entry.nodeId))).toEqual([]);
    expect(repository.indexed.some((entry) => entry.symbol.includes("x"))).toBe(true);
  });
});
