import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexService } from "../src/index-service.js";
import {
  collectInventory,
  collectInventoryAsync,
  collectInventoryForPathsAsync,
} from "../src/inventory.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

const dirs: string[] = [];

function makeWorkspace(files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-inv-r02-")));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("R-02: collectInventory* skips EPERM/EACCES/ENOENT subdirectories with sanitized warnings", () => {
  it.each(["EPERM", "EACCES", "ENOENT"] as const)(
    "skips a subdirectory raising %s in both sync and async walks without leaking raw absolute paths",
    async (code) => {
      const root = makeWorkspace({
        "src/good.ts": "export const ok = 1;\n",
        "out/restricted/hidden.ts": "export const hidden = 2;\n",
      });
      const blockedAbs = path.join(root, "out", "restricted");
      const failingReadDir = (dir: string): readonly Dirent[] => {
        if (path.resolve(dir).toLowerCase() === path.resolve(blockedAbs).toLowerCase()) {
          const err = new Error(`${code}: operation not permitted, scandir '${dir}'`) as NodeJS.ErrnoException;
          err.code = code;
          throw err;
        }
        return readdirSync(dir, { withFileTypes: true });
      };
      const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });

      const syncWarnings: string[] = [];
      const syncEntries = collectInventory(policy, root, 100, undefined, undefined, {
        onWarning: (w) => syncWarnings.push(w),
        readDirSync: failingReadDir,
      });
      expect(syncEntries.map((e) => e.relativePath)).toEqual(["src/good.ts"]);
      expect(syncWarnings).toHaveLength(1);
      expect(syncWarnings[0]).toContain("out/restricted");
      expect(syncWarnings[0]).toContain(code);
      expect(syncWarnings[0]).not.toContain(root);
      expect(syncWarnings[0]).not.toMatch(/[A-Za-z]:[\\/]/);

      const asyncWarnings: string[] = [];
      const asyncEntries = await collectInventoryAsync(policy, root, 100, 1, undefined, undefined, {
        onWarning: (w) => asyncWarnings.push(w),
        readDirSync: failingReadDir,
      });
      expect(asyncEntries.map((e) => e.relativePath)).toEqual(["src/good.ts"]);
      expect(asyncWarnings).toEqual(syncWarnings);
    },
  );
});

describe("R-01: collectInventoryForPathsAsync reads only requested paths with full policy invariants", () => {
  it("reads only the given relative paths and ignores untracked files on disk", async () => {
    const files: Record<string, string> = {
      "src/tracked.ts": "export const tracked = 1;\n",
    };
    for (let i = 0; i < 40; i += 1) {
      files[`out/untracked_${String(i)}.ts`] = `export const u${String(i)} = ${String(i)};\n`;
    }
    const root = makeWorkspace(files);
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });

    // maxFiles is 5: a full walk of 41 files would fail with indexing/limit-exceeded.
    const entries = await collectInventoryForPathsAsync(
      policy,
      root,
      ["src/tracked.ts"],
      5,
    );
    expect(entries.map((e) => e.relativePath)).toEqual(["src/tracked.ts"]);
  });

  it("still enforces ignore rules, maxFiles, and rejects escaping paths", async () => {
    const root = makeWorkspace({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
      "vendor/ignored.ts": "export const v = 3;\n",
    });
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });

    const entries = await collectInventoryForPathsAsync(
      policy,
      root,
      ["src/a.ts", "vendor/ignored.ts", "../outside.ts"],
      10,
    );
    expect(entries.map((e) => e.relativePath)).toEqual(["src/a.ts"]);

    await expect(
      collectInventoryForPathsAsync(policy, root, ["src/a.ts", "src/b.ts"], 1),
    ).rejects.toThrow(/maxFiles/i);
  });
});

describe("R-02: IndexService surfaces sanitized unreadable-directory warnings across sync, async, and incremental runs", () => {
  it("reports unreadable EPERM/EACCES subdirectories in IndexRunResult.warnings without leaking raw absolute paths", async () => {
    const root = makeWorkspace({
      "src/good.ts": "export const ok = 1;\n",
      "restricted/secret.ts": "export const nope = 2;\n",
    });
    const blockedAbs = path.join(root, "restricted");
    const failingReadDir = (dir: string): readonly Dirent[] => {
      if (path.resolve(dir).toLowerCase() === path.resolve(blockedAbs).toLowerCase()) {
        const err = new Error(`EPERM: operation not permitted, scandir '${dir}'`) as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      return readdirSync(dir, { withFileTypes: true });
    };

    const makeService = (workspaceId: string) =>
      new IndexService({
        workspaceId,
        policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
        repository: new InMemoryGraphRepository(),
        adapters: createTestIndexingAdapters(),
        clock: () => "2026-12-11T00:00:00.000Z",
        limits: { maxFiles: 100 },
        inventoryReadDirSync: failingReadDir,
      });

    const assertHasSanitizedWarning = (warnings: readonly string[]): void => {
      const matched = warnings.filter(
        (w) => w.includes("inventory skipped unreadable directory") && w.includes("restricted") && w.includes("EPERM"),
      );
      expect(matched.length).toBeGreaterThanOrEqual(1);
      for (const w of matched) {
        expect(w).not.toContain(root);
        expect(w).not.toMatch(/[A-Za-z]:[\\/]/);
      }
    };

    const syncSvc = makeService("r02-sync");
    const syncFull = syncSvc.runIndex(root);
    assertHasSanitizedWarning(syncFull.warnings);
    const syncNoOp = syncSvc.runIncrementalIndex(root);
    assertHasSanitizedWarning(syncNoOp.warnings);

    const asyncSvc = makeService("r02-async");
    const asyncFull = await asyncSvc.runIndexAsync(root);
    assertHasSanitizedWarning(asyncFull.warnings);
    const asyncNoOp = await asyncSvc.runIncrementalIndexAsync(root);
    assertHasSanitizedWarning(asyncNoOp.warnings);
  });
});
