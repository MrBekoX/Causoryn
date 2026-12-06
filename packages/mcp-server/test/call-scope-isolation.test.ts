import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { IndexJobManager } from "@causoryn/indexing";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, describe, expect, it } from "vitest";

import { currentCallSignal, runOutsideCallScope, runWithCallScope } from "../src/call-scope.js";
import { parseCausorynServerConfig } from "../src/config.js";
import { startLiveWatch } from "../src/context/live-watch.js";
import { createCausorynContext } from "../src/index.js";

/**
 * L6 — the ambient call scope (`call-scope.ts`) belongs to one tool call. Work
 * that outlives the call and serves everybody (the index job drain loop, the
 * file watcher with its timers and OS handle) must not run inside the scope of
 * whichever call happened to start it: that call's signal would leak into
 * every later job and timer and keep a long-finished request's budget "live" there.
 */

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeWorkspace(): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-scope-isolation-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "a.ts"), "export function alpha(): number {\n  return 1;\n}\n", "utf8");
  return root;
}

describe("runOutsideCallScope", () => {
  it("hides the ambient call signal from the callback and from what it starts, and leaves the caller's scope alone", async () => {
    const controller = new AbortController();
    await runWithCallScope(controller.signal, async () => {
      expect(runOutsideCallScope(() => currentCallSignal())).toBeUndefined();
      const later = await runOutsideCallScope(
        () => new Promise<AbortSignal | undefined>((resolve) => setImmediate(() => resolve(currentCallSignal()))),
      );
      expect(later).toBeUndefined();
      expect(currentCallSignal()).toBe(controller.signal);
    });
  });
});

describe("an index job started by a call runs outside that call's scope (L6)", () => {
  it("the drain loop that the first call starts never sees that call's signal", async () => {
    const root = makeWorkspace();
    const seen: Array<AbortSignal | undefined> = [];
    let startingJob = false;
    const context = createCausorynContext(
      { workspaceId: "scope-isolation", allowRoots: [root], autoIndex: true },
      {
        deferAutoIndex: true,
        logger: () => undefined,
        // Called while the job runs (start and finish stamps): records the ambient signal.
        clock: () => {
          if (!startingJob) seen.push(currentCallSignal());
          return new Date().toISOString();
        },
      },
    );
    cleanups.push(() => context.close());

    const call = new AbortController();
    await runWithCallScope(call.signal, async () => {
      startingJob = true;
      const waiting = context.waitForInitialIndex?.({ timeoutMs: 60_000 });
      startingJob = false; // the synchronous part (job creation) is over; what follows is the job itself
      await waiting;
    });

    expect(seen.length, "the job ran and stamped times").toBeGreaterThan(0);
    expect(seen.every((signal) => signal === undefined), "no job step inherited the call's signal").toBe(true);
  }, 60_000);
});

describe("the live watcher starts outside the call scope (L6)", () => {
  function watcherDeps(root: string, published: { value: boolean }, seen: Array<AbortSignal | undefined>) {
    const config = parseCausorynServerConfig({ workspaceId: "scope-isolation", allowRoots: [root] });
    return {
      config,
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository: { listFiles: () => [] } as never,
      jobManager: { refreshIndex: () => ({ jobId: "j1" }), waitForJob: () => new Promise(() => undefined) } as unknown as IndexJobManager,
      clock: () => new Date().toISOString(),
      logger: () => undefined,
      getActiveIndexJob: () => null,
      hasPublishedSnapshot: () => published.value,
      watchFactory: () => {
        seen.push(currentCallSignal());
        return { close: () => undefined, on: () => undefined };
      },
    };
  }

  it("an initial start inside a call (context created while a call is running)", () => {
    const root = makeWorkspace();
    const seen: Array<AbortSignal | undefined> = [];
    const controller = new AbortController();
    const watch = runWithCallScope(controller.signal, () =>
      startLiveWatch(watcherDeps(root, { value: true }, seen)),
    );
    cleanups.push(() => watch.stop());
    expect(seen).toEqual([undefined]);
  });

  it("a late start triggered inside a call (first snapshot published)", () => {
    const root = makeWorkspace();
    const seen: Array<AbortSignal | undefined> = [];
    const published = { value: false };
    const watch = startLiveWatch(watcherDeps(root, published, seen));
    cleanups.push(() => watch.stop());
    expect(seen).toEqual([]);

    published.value = true;
    const controller = new AbortController();
    runWithCallScope(controller.signal, () => watch.onIndexJobSettled({ jobId: "j0", status: "done" }));
    expect(seen).toEqual([undefined]);
  });
});
