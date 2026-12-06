import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  openHistoryCache,
  type CommitContentAnalysis,
} from "../src/history-commit-analysis.js";
import type { ServiceDeps } from "../src/services.js";

/**
 * The history cache binds a directory (and an entry) to its (device, inode).
 * On Windows an NTFS file ID is 64 bits wide, so a plain (number) stat rounds
 * two adjacent IDs to the same double: a directory swapped for a freshly
 * created one looks unchanged. `node:fs/promises` is wrapped to report exact
 * IDs only to a bigint stat and the rounded double to a number stat, which
 * makes that failure deterministic on every platform.
 */
const io = vi.hoisted(() => ({
  /** Exact inode reported for the cache directory by every lstat; undefined: the real one. */
  dirIno: undefined as bigint | undefined,
  /** Exact inode reported for an entry file by lstat. */
  entryLstatIno: undefined as bigint | undefined,
  /** Exact inode reported for an opened entry file by its handle's stat. */
  entryOpenedIno: undefined as bigint | undefined,
  historyDir: undefined as string | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  /** Copy of a stat with `ino` replaced; a number stat gets the (rounded) double. */
  const withIno = <T>(stats: T, exact: bigint | undefined): T => {
    if (exact === undefined) return stats;
    const copy = Object.create(Object.getPrototypeOf(stats) as object) as Record<string, unknown>;
    Object.assign(copy, stats);
    copy["ino"] = typeof copy["ino"] === "bigint" ? exact : Number(exact);
    return copy as T;
  };
  const isEntryOf = (target: string): boolean =>
    io.historyDir !== undefined && path.dirname(target) === io.historyDir && target.endsWith(".json");
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    const stats = await actual.lstat(...args);
    const target = String(args[0]);
    if (target === io.historyDir) return withIno(stats, io.dirIno);
    return isEntryOf(target) ? withIno(stats, io.entryLstatIno) : stats;
  }) as typeof actual.lstat;
  const open = (async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    if (!isEntryOf(String(args[0]))) return handle;
    return new Proxy(handle, {
      get(target, property) {
        if (property === "stat") {
          return async (...statArgs: Parameters<typeof handle.stat>) =>
            withIno(await target.stat(...statArgs), io.entryOpenedIno);
        }
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }) as typeof actual.open;
  return { ...actual, default: { ...actual, lstat, open }, lstat, open };
});

/** Two inode numbers that are equal as doubles (2^60 + 1 and 2^60 + 2 both round to 2^60). */
const INO_A = 2n ** 60n + 1n;
const INO_B = 2n ** 60n + 2n;

const dirs: string[] = [];
afterEach(() => {
  io.dirIno = undefined;
  io.entryLstatIno = undefined;
  io.entryOpenedIno = undefined;
  io.historyDir = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  readonly root: string;
  readonly historyDir: string;
  readonly logs: string[];
  readonly deps: ServiceDeps;
}

function makeFixture(): Fixture {
  const root = makeTempDir("causoryn-hci-root-");
  const dataDir = makeTempDir("causoryn-hci-data-");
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
        extensionFilterMode: "allowlist",
        allowedExtensions: [".ts"],
        maxFileBytes: 1000,
      },
    },
    logger: (message: string) => logs.push(message),
    repository: { getLatestPublished: () => undefined },
  } as unknown as ServiceDeps;
  const historyDir = path.join(dataDir, "history");
  io.historyDir = historyDir;
  return { root, historyDir, logs, deps };
}

const ANALYSIS: CommitContentAnalysis = {
  state: "ready",
  fileCount: 1,
  skippedFiles: 0,
  degradedWorkers: [],
  buildInputNotes: [],
  contentSet: {
    nodes: [{ kind: "Function", qualifiedName: "alpha", relativePath: "src/a.ts", signature: "alpha(): number" }],
    edges: [],
  } as unknown as CommitContentAnalysis["contentSet"],
};

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

describe("history cache identity of 64-bit inode numbers", () => {
  it("a cache directory whose inode differs from the checked one only below double precision counts as swapped", async () => {
    const fixture = makeFixture();
    // The inode reported for the directory changes once the trust check has read it.
    io.dirIno = INO_A;
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root, {
      fileSystem: {
        getuid: () => {
          io.dirIno = INO_B;
          return undefined;
        },
      },
    });
    expect(await cache!.store(SHA_A, ANALYSIS)).toBe(false);
    expect(fixture.logs.some((line) => line.includes("changed after its trust check"))).toBe(true);
  });

  it("a cache directory that keeps its inode is written to (control)", async () => {
    const fixture = makeFixture();
    io.dirIno = INO_A;
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root);
    expect(await cache!.store(SHA_A, ANALYSIS)).toBe(true);
  });

  it("an entry whose opened inode differs from the checked one only below double precision is not served", async () => {
    const fixture = makeFixture();
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root);
    expect(await cache!.store(SHA_B, ANALYSIS)).toBe(true);
    io.entryLstatIno = INO_A;
    io.entryOpenedIno = INO_B;
    expect(await cache!.lookup(SHA_B)).toBeUndefined();
    expect(fixture.logs.some((line) => line.includes("the opened file is not the checked entry"))).toBe(true);
  });

  it("an entry whose opened inode equals the checked one is served (control)", async () => {
    const fixture = makeFixture();
    const cache = openHistoryCache(fixture.deps, "ws", fixture.root);
    expect(await cache!.store(SHA_B, ANALYSIS)).toBe(true);
    io.entryLstatIno = INO_A;
    io.entryOpenedIno = INO_A;
    expect(await cache!.lookup(SHA_B)).toBeDefined();
  });
});
