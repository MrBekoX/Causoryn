import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IndexJobManager, IndexService, WorkspaceWatcher } from "../src/index.js";
import { TEST_INDEXING_ADAPTERS } from "./helpers/default-adapters.js";

/**
 * Live state of the WorkspaceWatcher that the MCP server reports in
 * causoryn_status (gate 5): the time of the last accepted event, the number
 * of changes not yet turned into a job, and the bounded pending window with
 * its full-reconciliation overflow. The OS watch stream is replaced by a stub
 * handle and the debounce runs on fake timers, so nothing here depends on file
 * system timing; jobs are queued but never run (manual scheduler).
 */

const DEBOUNCE_MS = 300;

type WatchListener = (event: string, filename: string | null) => void;

interface Harness {
  readonly root: string;
  readonly watcher: WorkspaceWatcher;
  readonly manager: IndexJobManager;
  readonly logs: string[];
  readonly emit: WatchListener;
  readonly closed: () => number;
  /** Advances the injected clock so every event gets its own timestamp. */
  readonly tick: () => string;
}

const roots: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeHarness(maxPendingPaths?: number, maxHashBytesPerFlush?: number): Harness {
  const root = mkdtempSync(path.join(tmpdir(), "causoryn-watcher-live-"));
  roots.push(root);
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "app.ts"), "export const a = 1;\n", "utf8");
  const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
  const repository = new InMemoryGraphRepository();
  let counter = 0;
  const clock = (): string => `2026-12-05T00:00:${String(counter).padStart(2, "0")}.000Z`;
  const manager = new IndexJobManager({
    indexService: new IndexService({
      workspaceId: "default",
      policy,
      repository,
      adapters: TEST_INDEXING_ADAPTERS,
      clock,
      limits: { maxFiles: 50_000 },
    }),
    policy,
    clock,
    scheduler: () => undefined,
  });
  const logs: string[] = [];
  let listener: WatchListener | undefined;
  let closes = 0;
  const watcher = new WorkspaceWatcher({
    rootPath: root,
    policy,
    jobManager: manager,
    repository,
    workspaceId: "default",
    clock,
    debounceMs: DEBOUNCE_MS,
    ...(maxPendingPaths === undefined ? {} : { maxPendingPaths }),
    ...(maxHashBytesPerFlush === undefined ? {} : { maxHashBytesPerFlush }),
    log: (line) => logs.push(line),
    watchFactory: (_root, onEvent) => {
      listener = onEvent;
      return { close: () => void (closes += 1), on: () => undefined };
    },
  });
  watcher.start();
  return {
    root,
    watcher,
    manager,
    logs,
    emit: (event, filename) => listener?.(event, filename),
    closed: () => closes,
    tick: () => {
      counter += 1;
      return clock();
    },
  };
}

describe("WorkspaceWatcher live state", () => {
  it("lastEventAt is null before any event, follows accepted events and ignores filtered ones", () => {
    const h = makeHarness();
    expect(h.watcher.lastEventAt).toBeNull();
    expect(h.watcher.pendingChanges).toBe(0);

    // Denied by the policy (node_modules): counted as filtered, no timestamp, nothing pending.
    h.emit("change", "node_modules/pkg/index.js");
    expect(h.watcher.lastEventAt).toBeNull();
    expect(h.watcher.pendingChanges).toBe(0);

    const stamp = h.tick();
    h.emit("change", "src/app.ts");
    expect(h.watcher.lastEventAt).toBe(stamp);
    expect(h.watcher.pendingChanges).toBe(1);

    const later = h.tick();
    h.emit("change", "src/other.ts");
    expect(h.watcher.lastEventAt).toBe(later);
    expect(h.watcher.pendingChanges).toBe(2);
    h.watcher.stop();
  });

  it("pendingChanges returns to zero once the debounce window turned the changes into a job", async () => {
    const h = makeHarness();
    h.emit("change", "src/app.ts");
    expect(h.watcher.pendingChanges).toBe(1);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    // src/app.ts is not in the (empty) fingerprint table: the batch is a change and queues one job.
    expect(h.watcher.pendingChanges).toBe(0);
    expect(h.watcher.stats().jobsEnqueued).toBe(1);
    h.watcher.stop();
  });

  it("stop() closes the handle, clears pending changes and is idempotent", () => {
    const h = makeHarness();
    h.emit("change", "src/app.ts");
    h.watcher.stop();
    h.watcher.stop();
    expect(h.watcher.state).toBe("stopped");
    expect(h.watcher.pendingChanges).toBe(0);
    expect(h.closed()).toBe(1);
    // An event delivered after stop() is ignored.
    h.emit("change", "src/app.ts");
    expect(h.watcher.pendingChanges).toBe(0);
  });
});

describe("WorkspaceWatcher bounded pending window", () => {
  it("rejects a maxPendingPaths outside [1, 100000]", () => {
    for (const bad of [0, -1, 1.5, 100_001, Number.NaN]) {
      expect(() => makeHarness(bad), String(bad)).toThrow(RangeError);
    }
  });

  it("repeated events for the same path never overflow", async () => {
    const h = makeHarness(2);
    for (let i = 0; i < 50; i += 1) h.emit("change", "src/app.ts");
    expect(h.watcher.pendingChanges).toBe(1);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(h.logs.some((line) => /distinct paths changed in one window/.test(line))).toBe(false);
    h.watcher.stop();
  });

  it("more distinct paths than the bound drop the set and queue exactly one full reconciliation job", async () => {
    const h = makeHarness(3);
    for (let i = 0; i < 10; i += 1) h.emit("change", `src/file${String(i)}.ts`);
    // The window holds the bound at most; the reconciliation is already owed.
    expect(h.watcher.pendingChanges).toBe(3);
    expect(h.watcher.stats().pendingPaths).toBe(0);

    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(h.watcher.pendingChanges).toBe(0);
    expect(h.watcher.stats().jobsEnqueued).toBe(1);
    expect(h.logs.filter((line) => /distinct paths changed in one window/.test(line))).toHaveLength(1);
    const jobs = h.manager.jobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.mode).toBe("full");

    // The next window starts clean: one more event is an ordinary single-path window.
    h.emit("change", "src/app.ts");
    expect(h.watcher.pendingChanges).toBe(1);
    h.watcher.stop();
  });
});

describe("WorkspaceWatcher bounded hashing per flush", () => {
  it("rejects a maxHashBytesPerFlush that is not a positive integer", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => makeHarness(undefined, bad), String(bad)).toThrow(RangeError);
    }
  });

  it("hashes at most the byte budget in one flush and defers the remaining paths to the next flush", async () => {
    // A 20-byte budget and 20-byte files: every flush reads exactly one file.
    const h = makeHarness(undefined, 20);
    const names = ["one", "two", "three"];
    for (const name of names) {
      writeFileSync(path.join(h.root, "src", `${name}.ts`), "x".repeat(20), "utf8");
      h.emit("change", `src/${name}.ts`);
    }
    expect(h.watcher.pendingChanges).toBe(3);

    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(h.watcher.pendingChanges).toBe(2);
    expect(h.watcher.stats().jobsEnqueued).toBe(1);

    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(h.watcher.pendingChanges).toBe(1);

    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(h.watcher.pendingChanges).toBe(0);
    expect(h.watcher.stats().jobsEnqueued).toBe(3);
    // Nothing is lost: the (coalesced) incremental job carries all three paths.
    const jobs = h.manager.jobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.changeSet).toEqual(["src/one.ts", "src/three.ts", "src/two.ts"]);
    h.watcher.stop();
  });

  it("a deferred path is hashed first in the next flush, so churn on earlier-named paths cannot starve it (L1)", async () => {
    // 65-byte files and a 100-byte budget: a flush reads two files and defers the rest. `zz.ts`
    // sorts after the churning `a1.ts` / `a2.ts`, so with plain sorted order it lost every window.
    const h = makeHarness(undefined, 100);
    const pad = "x".repeat(60);
    const write = (name: string, tag: string): void =>
      writeFileSync(path.join(h.root, "src", name), `//${tag}${pad}\n`, "utf8");
    const changeSet = (): readonly string[] => h.manager.jobs()[0]?.changeSet ?? [];

    write("zz.ts", "zz");
    h.emit("change", "src/zz.ts");
    for (let window = 0; window < 2; window += 1) {
      write("a1.ts", `v${String(window)}`);
      write("a2.ts", `v${String(window)}`);
      h.emit("change", "src/a1.ts");
      h.emit("change", "src/a2.ts");
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      if (window === 0) expect(changeSet(), "first flush: zz.ts is deferred").not.toContain("src/zz.ts");
    }
    // The second flush started from the deferred path, one window after it was deferred.
    expect(changeSet()).toContain("src/zz.ts");
    h.watcher.stop();
  });

  it("a flush under the budget hashes everything at once", async () => {
    const h = makeHarness(undefined, 1_000);
    for (const name of ["one", "two", "three"]) {
      writeFileSync(path.join(h.root, "src", `${name}.ts`), "x".repeat(20), "utf8");
      h.emit("change", `src/${name}.ts`);
    }
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(h.watcher.pendingChanges).toBe(0);
    expect(h.watcher.stats().jobsEnqueued).toBe(1);
    h.watcher.stop();
  });
});
