import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  createCausorynContext,
  createCausorynMcpServer,
  createDynamicCausorynContext,
  type CausorynContext,
} from "../src/index.js";

/**
 * Gate 5 — the opt-in live file watcher (`--watch`) of the MCP server.
 *
 * Most tests replace the OS watch stream with a stub handle (`liveWatchFactory`)
 * so every step is driven by the test; the last test uses the real
 * `fs.watch` and waits for a condition with a deadline, like the existing
 * watcher tests.
 */

type WatchListener = (event: string, filename: string | null) => void;

interface StubWatch {
  readonly factory: (root: string, listener: WatchListener) => {
    close(): void;
    on(event: "error", listener: (error: Error) => void): unknown;
  };
  readonly roots: string[];
  readonly emit: WatchListener;
  readonly closed: () => number;
}

function stubWatch(): StubWatch {
  const roots: string[] = [];
  let listener: WatchListener | undefined;
  let closes = 0;
  return {
    roots,
    factory: (root, onEvent) => {
      roots.push(root);
      listener = onEvent;
      return { close: () => void (closes += 1), on: () => undefined };
    },
    emit: (event, filename) => listener?.(event, filename),
    closed: () => closes,
  };
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeWorkspace(): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-live-watch-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "a.ts"), "export function alpha(): number {\n  return 1;\n}\n", "utf8");
  return root;
}

function makeContext(
  root: string | undefined,
  overrides: Parameters<typeof createCausorynContext>[1] = {},
  autoIndex = false,
): CausorynContext {
  const context = createCausorynContext(
    { workspaceId: "live-watch", allowRoots: root === undefined ? [] : [root], autoIndex },
    { logger: () => undefined, ...overrides },
  );
  cleanups.push(() => context.close());
  return context;
}

async function statusData(context: CausorynContext): Promise<Record<string, unknown>> {
  const server = createCausorynMcpServer(context, { toolProfile: "core", outputSchemaProfile: "full" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "live-watch-test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = (await client.callTool({ name: "causoryn_status", arguments: {} })) as CallToolResult;
    const envelope = result.structuredContent as { data: Record<string, unknown>; error: unknown };
    expect(envelope.error).toBeNull();
    return envelope.data;
  } finally {
    await client.close();
    await server.close();
  }
}

/** Polls `condition` until it holds; fails with `what` after `timeoutMs`. */
async function until(condition: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function snapshotNames(context: CausorynContext): string[] {
  const latest = context.repository.getLatestPublished("live-watch");
  return latest?.snapshot.nodes.map((node) => node.qualifiedName) ?? [];
}

describe("live watcher is opt-in", () => {
  it("is off by default: no watch handle, no liveWatch key in causoryn_status", async () => {
    const root = makeWorkspace();
    const watch = stubWatch();
    const context = makeContext(root, { liveWatchFactory: watch.factory });
    expect(watch.roots).toEqual([]);
    expect(context.liveWatchStatus).toBeUndefined();
    expect((await statusData(context))["liveWatch"]).toBeUndefined();
  });

  it("with liveWatch it watches exactly the authorized root and reports its state in causoryn_status", async () => {
    const root = makeWorkspace();
    const watch = stubWatch();
    // A snapshot is published synchronously at boot, so the watcher starts at once.
    const context = makeContext(root, { liveWatch: true, liveWatchFactory: watch.factory }, true);
    expect(watch.roots).toEqual([root]);
    const data = await statusData(context);
    expect(data["liveWatch"]).toEqual({
      enabled: true,
      state: "watching",
      lastEventAt: null,
      pendingChanges: 0,
      stale: false,
    });
  });

  it("without an authorized root the watcher is unavailable (and reports stale), watching nothing", async () => {
    const watch = stubWatch();
    const context = makeContext(undefined, { liveWatch: true, liveWatchFactory: watch.factory });
    expect(watch.roots).toEqual([]);
    expect(context.liveWatchStatus?.()).toEqual({
      enabled: true,
      state: "unavailable",
      lastEventAt: null,
      pendingChanges: 0,
      stale: true,
    });
    expect((await statusData(context))["liveWatch"]).toMatchObject({ state: "unavailable" });
  });
});

describe("live watcher state", () => {
  it("accepted changes show as pending, stale and stamped; ignored paths change nothing", () => {
    const root = makeWorkspace();
    const watch = stubWatch();
    const context = makeContext(root, { liveWatch: true, liveWatchFactory: watch.factory }, true);

    watch.emit("change", "node_modules/pkg/index.js");
    expect(context.liveWatchStatus?.()).toMatchObject({ pendingChanges: 0, lastEventAt: null, stale: false });

    watch.emit("change", "src/a.ts");
    watch.emit("change", "src/b.ts");
    const status = context.liveWatchStatus?.();
    expect(status?.pendingChanges).toBe(2);
    expect(status?.stale).toBe(true);
    expect(typeof status?.lastEventAt).toBe("string");
    expect(Number.isNaN(Date.parse(status?.lastEventAt ?? ""))).toBe(false);
  });
});

describe("live watcher lifetime", () => {
  it("stops when the context closes", () => {
    const root = makeWorkspace();
    const watch = stubWatch();
    const context = makeContext(root, { liveWatch: true, liveWatchFactory: watch.factory }, true);
    expect(watch.closed()).toBe(0);
    context.close();
    expect(watch.closed()).toBe(1);
    expect(context.liveWatchStatus?.()?.state).toBe("stopped");
    context.close();
    expect(watch.closed()).toBe(1);
  });

  it("a root rebind stops the previous watcher at once, even with a call still in flight, and the new one keeps watching", async () => {
    const rootA = makeWorkspace();
    const rootB = makeWorkspace();
    const watchA = stubWatch();
    const watchB = stubWatch();
    const contextA = makeContext(rootA, { liveWatch: true, liveWatchFactory: watchA.factory }, true);
    const contextB = makeContext(rootB, { liveWatch: true, liveWatchFactory: watchB.factory }, true);
    const dynamic = createDynamicCausorynContext(contextA);

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inFlight = dynamic.runPinned(async () => {
      await gate;
    });

    dynamic.rebind(contextB);
    // The old generation is still pinned by the call, yet its watcher is already stopped.
    expect(watchA.closed()).toBe(1);
    expect(contextA.liveWatchStatus?.()?.state).toBe("stopped");
    expect(watchB.closed()).toBe(0);
    expect(dynamic.liveWatchStatus?.()).toMatchObject({ state: "watching" });
    expect(watchB.roots).toEqual([rootB]);

    release();
    await inFlight;
    dynamic.close();
    expect(watchB.closed()).toBe(1);
  });
});

describe("live watcher starts after the first published snapshot (plan D9)", () => {
  it("waits without a snapshot (waiting, stale) and starts once one is published", async () => {
    const root = makeWorkspace();
    const watch = stubWatch();
    const context = makeContext(root, { liveWatch: true, liveWatchFactory: watch.factory });
    expect(watch.roots).toEqual([]);
    expect(context.liveWatchStatus?.()).toEqual({
      enabled: true,
      state: "waiting",
      lastEventAt: null,
      pendingChanges: 0,
      stale: true,
    });

    const job = context.jobManager.refreshIndex(root, { mode: "full" });
    await context.jobManager.waitForJob(job.jobId);
    expect(watch.roots).toEqual([root]);
    expect(context.liveWatchStatus?.()?.state).toBe("watching");
  });

  it("a file deleted after the first deferred index is noticed: a job is queued and the file leaves the snapshot", async () => {
    const root = makeWorkspace();
    writeFileSync(path.join(root, "src", "b.ts"), "export function beta(): number {\n  return 2;\n}\n", "utf8");
    const watch = stubWatch();
    const context = makeContext(
      root,
      { liveWatch: true, liveWatchFactory: watch.factory, deferAutoIndex: true },
      true,
    );
    await context.waitForInitialIndex?.({ timeoutMs: 60_000 });
    await until(
      () => watch.roots.length === 1 && context.getActiveIndexJob?.() === null,
      "the watcher started and the index is idle",
    );
    expect(snapshotNames(context).some((name) => name.includes("beta"))).toBe(true);

    rmSync(path.join(root, "src", "b.ts"));
    watch.emit("rename", "src/b.ts");
    await until(
      () => !snapshotNames(context).some((name) => name.includes("beta")),
      "the deleted file to leave the snapshot",
      20_000,
    );
    expect(snapshotNames(context).some((name) => name.includes("alpha"))).toBe(true);
  }, 60_000);

  it("an index job the watcher did not queue refreshes its fingerprints: a file restored to its old content is noticed", async () => {
    const root = makeWorkspace();
    const file = path.join(root, "src", "a.ts");
    const original = readFileSync(file, "utf8");
    const watch = stubWatch();
    const context = makeContext(root, { liveWatch: true, liveWatchFactory: watch.factory }, true);

    // The file changes without a watch event; a manual refresh indexes the new content.
    writeFileSync(file, `${original}export function gamma(): number {\n  return 3;\n}\n`, "utf8");
    const manual = context.jobManager.refreshIndex(root, { mode: "full" });
    await context.jobManager.waitForJob(manual.jobId);
    expect(snapshotNames(context).some((name) => name.includes("gamma"))).toBe(true);

    // Back to the original content: the indexed state holds the new text, so this event must queue a job.
    writeFileSync(file, original, "utf8");
    watch.emit("change", "src/a.ts");
    await until(
      () => !snapshotNames(context).some((name) => name.includes("gamma")),
      "the restored file to be re-indexed",
      20_000,
    );
  }, 60_000);
});

describe("live watcher log lines", () => {
  it("are escaped and bounded: an error text cannot forge a log line", () => {
    const root = makeWorkspace();
    const logs: string[] = [];
    makeContext(
      root,
      {
        liveWatch: true,
        logger: (message) => void logs.push(message),
        liveWatchFactory: () => {
          throw new Error(`boom\n[causoryn] forged line ${"x".repeat(2_000)}`);
        },
      },
      true,
    );
    const watchLines = logs.filter((line) => line.includes("[causoryn-watch]"));
    expect(watchLines.length).toBeGreaterThan(0);
    expect(logs.some((line) => /[\r\n]/.test(line))).toBe(false);
    expect(watchLines.some((line) => line.includes("boom\\n[causoryn] forged line"))).toBe(true);
    for (const line of watchLines) expect(line.length).toBeLessThanOrEqual(501);
  });
});

describe("live watcher re-indexes through the job manager (real fs.watch)", () => {
  it("a changed file is picked up by an incremental job and the new snapshot contains it", async () => {
    const root = makeWorkspace();
    // The initial index is built synchronously; the watcher starts after it.
    const context = makeContext(root, { liveWatch: true }, true);
    const file = path.join(root, "src", "a.ts");
    const content = "export function alpha(): number {\n  return 1;\n}\nexport function addedByWatch(): number {\n  return 3;\n}\n";
    const deadline = Date.now() + 60_000;
    let lastWrite = 0;
    for (;;) {
      // Rewrite the same content every 2 s until the watch stream is live (macOS FSEvents starts late).
      if (Date.now() - lastWrite >= 2_000) {
        writeFileSync(file, content, "utf8");
        lastWrite = Date.now();
      }
      const done = context.jobManager
        .jobs()
        .some((job) => job.status === "done" && job.mode === "incremental");
      if (done) break;
      if (Date.now() > deadline) throw new Error("no incremental index job finished after the file change");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const latest = context.repository.getLatestPublished("live-watch");
    const names = latest?.snapshot.nodes.map((node) => node.qualifiedName) ?? [];
    expect(names.some((name) => name.includes("addedByWatch"))).toBe(true);
    expect(context.liveWatchStatus?.()?.lastEventAt).not.toBeNull();
  }, 90_000);
});
