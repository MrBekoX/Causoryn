/**
 * The restore-state fingerprint (the history cache key's view of the working
 * tree's NuGet restore outputs) runs synchronously on the MCP server's main
 * thread. Its work is bounded: a directory with thousands of children costs
 * no more file system calls than a small one, and a scan that would pass its
 * entry budget fails instead of returning a fingerprint that may miss outputs.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const counts = vi.hoisted(() => ({ lstat: 0, realpath: 0, readdir: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      counts.lstat += 1;
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    realpathSync: Object.assign(
      (...args: Parameters<typeof actual.realpathSync>) => {
        counts.realpath += 1;
        return actual.realpathSync(...args);
      },
      { native: actual.realpathSync.native },
    ) as typeof actual.realpathSync,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      counts.readdir += 1;
      return (actual.readdirSync as (...inner: unknown[]) => unknown)(...args);
    }) as typeof actual.readdirSync,
  };
});

import { fingerprintRestoreOutputs } from "../src/index.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function wideWorkspace(children: number): string {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "causoryn-fingerprint-bounds-")));
  temps.push(ws);
  for (let index = 0; index < children; index += 1) {
    mkdirSync(join(ws, "wide", `d${String(index).padStart(5, "0")}`), { recursive: true });
  }
  return ws;
}

describe("fingerprintRestoreOutputs: bounded work", () => {
  it("costs no more file system calls for a directory with thousands of subdirectories than for a few hundred", () => {
    const ws = wideWorkspace(3000);
    counts.lstat = 0;
    counts.realpath = 0;
    counts.readdir = 0;
    expect(fingerprintRestoreOutputs(ws)).toBe("none");
    // At most 512 directories are visited (one obj/ probe each) and at most as many are queued.
    expect(counts.lstat).toBeLessThanOrEqual(1200);
    expect(counts.realpath).toBeLessThanOrEqual(1200);
    expect(counts.readdir).toBeLessThanOrEqual(520);
  });

  it("fails, never guesses, when a scan would pass its entry budget", () => {
    const ws = wideWorkspace(200);
    expect(() => fingerprintRestoreOutputs(ws, { maxEntries: 100 })).toThrow(/more than 100 directory entries/);
    // Within a larger budget the same tree is fingerprinted (no output: "none").
    expect(fingerprintRestoreOutputs(ws, { maxEntries: 1000 })).toBe("none");
  });

  it("still finds a restore output next to a wide directory and notices when it changes", () => {
    const ws = wideWorkspace(300);
    mkdirSync(join(ws, "app", "obj"), { recursive: true });
    writeFileSync(join(ws, "app", "obj", "project.assets.json"), '{"version":3}\n', "utf8");
    const first = fingerprintRestoreOutputs(ws);
    expect(first).not.toBe("none");
    writeFileSync(join(ws, "app", "obj", "project.assets.json"), '{"version":3,"x":1}\n', "utf8");
    expect(fingerprintRestoreOutputs(ws)).not.toBe(first);
  });
});
