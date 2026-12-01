import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { WorkspaceAccessPolicy, type OnDiskSpellingFs } from "@causoryn/workspace";
import { afterEach, describe, expect, it } from "vitest";

import { collectInventory, collectInventoryAsync } from "../src/inventory.js";

/**
 * The inventory walk takes every name from a directory listing, so it already
 * has the stored spelling: it skips the policy's on-disk spelling re-check
 * (Claude Security F44, option B), which lists the parent directory of each
 * component of a caller-supplied path. A listing that fails on every call would
 * deny every path if the walk used it.
 */

const cleanups: string[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "causoryn-inventory-spelling-"));
  cleanups.push(dir);
  return realpathSync(dir);
}

function failingListing(calls: string[]): OnDiskSpellingFs {
  return {
    listNames: (dir) => {
      calls.push(`list ${dir}`);
      throw new Error("the inventory must not list directories for the spelling check");
    },
    identity: (target) => {
      calls.push(`identity ${target}`);
      throw new Error("the inventory must not look up identities for the spelling check");
    },
  };
}

describe("inventory — no on-disk spelling re-check for listed names (F44)", () => {
  it("collects every allowed file without consulting the spelling check (sync and async)", async () => {
    const root = makeRoot();
    mkdirSync(path.join(root, "src", "Nested"), { recursive: true });
    writeFileSync(path.join(root, "src", "app.ts"), "export const a = 1;\n");
    writeFileSync(path.join(root, "src", "Nested", "Mixed-Case.ts"), "export const m = 1;\n");
    const calls: string[] = [];
    const policy = WorkspaceAccessPolicy.create(
      { allowRoots: [root] },
      { onDiskSpelling: { enabled: true, fs: failingListing(calls) } },
    );
    const expected = ["src/Nested/Mixed-Case.ts", "src/app.ts"];
    expect(collectInventory(policy, root, 100).map((entry) => entry.relativePath).sort()).toEqual(expected);
    expect((await collectInventoryAsync(policy, root, 100)).map((entry) => entry.relativePath).sort()).toEqual(expected);
    expect(calls).toEqual([]);
    // A caller-supplied path still goes through it (and fails closed here).
    expect(policy.checkFile(root, "src/app.ts")).toMatchObject({ allowed: false, rule: "on-disk-spelling" });
  });
});
