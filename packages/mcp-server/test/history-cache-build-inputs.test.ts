import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { BUILD_INPUT_NOTE_PREFIX } from "@causoryn/domain";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildInputNoteDetails,
  COMMIT_ANALYSIS_NOTE,
  openHistoryCache,
  type CommitContentAnalysis,
} from "../src/history-commit-analysis.js";
import type { ServiceDeps } from "../src/services.js";

/**
 * WP5 (gate 8), cache part: a cached commit analysis depends on the restore
 * state of the working tree (a commit analysis uses NuGet restore outputs only
 * where they match the commit), so the cache key covers it; the entry records
 * the build input notes so a cache hit reports the same degradations as the
 * fresh analysis did.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  readonly root: string;
  readonly dataDir: string;
  readonly historyDir: string;
  readonly logs: string[];
  readonly deps: ServiceDeps;
}

function makeFixture(): Fixture {
  const root = makeTempDir("causoryn-hcb-root-");
  const dataDir = makeTempDir("causoryn-hcb-data-");
  const logs: string[] = [];
  const deps = {
    config: {
      storage: { dataDbPath: path.join(dataDir, "graph.sqlite") },
      allowRoots: [root],
      index: { maxFiles: 100 },
    },
    policy: {
      config: {
        ignore: [],
        extraIgnore: [],
        binaryExtensions: [],
        extensionFilterMode: "blacklist",
        allowedExtensions: [],
        maxFileBytes: 1000,
      },
    },
    logger: (message: string) => logs.push(message),
    repository: { getLatestPublished: () => undefined },
  } as unknown as ServiceDeps;
  return { root, dataDir, historyDir: path.join(dataDir, "history"), logs, deps };
}

const SHA = "a".repeat(40);
const NOTE = `${BUILD_INPUT_NOTE_PREFIX}app/app.csproj: restore output does not match the project's package references`;

function analysisWith(buildInputNotes: readonly string[]): CommitContentAnalysis {
  return {
    state: "ready",
    fileCount: 1,
    skippedFiles: 0,
    degradedWorkers: [],
    buildInputNotes,
    contentSet: {
      nodes: [{ kind: "Function", qualifiedName: "alpha", relativePath: "src/a.ts", signature: "alpha(): number" }],
      edges: [],
    } as unknown as CommitContentAnalysis["contentSet"],
  };
}

function entryNames(historyDir: string): string[] {
  return readdirSync(historyDir).filter((name) => name.endsWith(".json"));
}

describe("history cache: build inputs and the restore state", { timeout: 30_000 }, () => {
  it("round-trips the build input notes of an analysis", async () => {
    const fixture = makeFixture();
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root, { restoreFingerprint: () => "none" });
    expect(cache).not.toBeNull();
    expect(await cache!.store(SHA, analysisWith([NOTE]))).toBe(true);
    const hit = await cache!.lookup(SHA);
    expect(hit?.analysis.buildInputNotes).toEqual([NOTE]);
    const json = JSON.parse(readFileSync(path.join(fixture.historyDir, entryNames(fixture.historyDir)[0] as string), "utf8")) as {
      formatVersion: number;
      buildInputNotes: string[];
    };
    expect(json.formatVersion).toBe(3);
    expect(json.buildInputNotes).toEqual([NOTE]);
  });

  it("keys entries by the restore state: another state neither reads nor overwrites the entry", async () => {
    const fixture = makeFixture();
    let state = "none";
    const open = () => openHistoryCache(fixture.deps, "ws", fixture.root, { restoreFingerprint: () => state })!;
    expect(await open().store(SHA, analysisWith([NOTE]))).toBe(true);
    expect((await open().lookup(SHA))?.analysis.buildInputNotes).toEqual([NOTE]);

    // `dotnet restore` ran: another digest. The earlier entry is not used for it.
    state = "restored-state";
    expect(await open().lookup(SHA)).toBeUndefined();
    expect(await open().store(SHA, analysisWith([]))).toBe(true);
    expect((await open().lookup(SHA))?.analysis.buildInputNotes).toEqual([]);
    expect(entryNames(fixture.historyDir)).toHaveLength(2);

    // Back to the earlier state: its own entry is still there and unchanged.
    state = "none";
    expect((await open().lookup(SHA))?.analysis.buildInputNotes).toEqual([NOTE]);
  });

  it("reads the restore state once per handle, at the first use", async () => {
    const fixture = makeFixture();
    const reads: string[] = [];
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root, {
      restoreFingerprint: (root) => {
        reads.push(root);
        return "none";
      },
    })!;
    expect(reads).toEqual([]);
    await cache.lookup(SHA);
    await cache.store(SHA, analysisWith([]));
    await cache.lookup(SHA);
    expect(reads).toEqual([fixture.root]);
  });

  it("does not use the cache when the restore state cannot be read", async () => {
    const fixture = makeFixture();
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root, {
      restoreFingerprint: () => {
        throw new Error("unreadable restore state");
      },
    })!;
    expect(cache.unavailableReason()).toBeUndefined();
    expect(await cache.lookup(SHA)).toBeUndefined();
    expect(await cache.store(SHA, analysisWith([]))).toBe(false);
    expect(fixture.logs.filter((line) => line.includes("restore state of the workspace could not be read"))).toHaveLength(1);
    expect(() => readdirSync(fixture.historyDir)).toThrow();
    // The reason is available for the envelope's "not cached" note (and names no path).
    expect(cache.unavailableReason()).toMatch(/restore state could not be read within its limits/);
    expect(cache.unavailableReason()).not.toContain(fixture.root);
  });

  it("has no reason to report while the restore state is readable", async () => {
    const fixture = makeFixture();
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root, { restoreFingerprint: () => "none" })!;
    expect(await cache.store(SHA, analysisWith([]))).toBe(true);
    expect(cache.unavailableReason()).toBeUndefined();
  });

  it("removes an entry whose build input notes are malformed", async () => {
    const fixture = makeFixture();
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root, { restoreFingerprint: () => "none" })!;
    expect(await cache.store(SHA, analysisWith([NOTE]))).toBe(true);
    const file = path.join(fixture.historyDir, entryNames(fixture.historyDir)[0] as string);
    const original = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const variants: unknown[] = [
      undefined,
      "not an array",
      [42],
      ["no prefix"],
      [`${BUILD_INPUT_NOTE_PREFIX}${"x".repeat(500)}`],
      Array.from({ length: 21 }, (_, index) => `${BUILD_INPUT_NOTE_PREFIX}note ${String(index)}`),
    ];
    for (const variant of variants) {
      writeFileSync(file, JSON.stringify({ ...original, buildInputNotes: variant }), "utf8");
      expect(await cache.lookup(SHA), JSON.stringify(variant)?.slice(0, 40)).toBeUndefined();
      expect(readdirSync(fixture.historyDir).filter((name) => name.endsWith(".json"))).toEqual([]);
      expect(fixture.logs.some((line) => line.includes("invalid build input notes"))).toBe(true);
      mkdirSync(fixture.historyDir, { recursive: true });
      writeFileSync(file, JSON.stringify(original), "utf8");
    }
  });
});

describe("envelope note of build inputs", () => {
  it("states what comes from the commit and what does not", () => {
    expect(COMMIT_ANALYSIS_NOTE).toContain("source files and build files from the commit");
    expect(COMMIT_ANALYSIS_NOTE).toContain("NuGet restore outputs are used only when they match the commit's package references");
    expect(COMMIT_ANALYSIS_NOTE).toContain("node_modules type declarations come from the working tree");
    expect(COMMIT_ANALYSIS_NOTE).not.toContain("project files and installed packages from the working tree");
  });

  it("shows the first notes of a point and counts the rest", () => {
    const notes = Array.from({ length: 8 }, (_, index) => `${BUILD_INPUT_NOTE_PREFIX}note ${String(index)}`);
    expect(buildInputNoteDetails([])).toEqual([]);
    expect(buildInputNoteDetails(notes.slice(0, 5))).toEqual(notes.slice(0, 5));
    expect(buildInputNoteDetails(notes)).toEqual([...notes.slice(0, 5), "3 more build input note(s) were left out"]);
  });
});
