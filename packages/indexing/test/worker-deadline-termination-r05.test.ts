import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import {
  runInventoryAnalysisInWorker,
  terminateAllInventoryAnalysisWorkers,
} from "../src/index-worker-analysis.js";

const cleanups: Array<() => void> = [];
const spawnedPids: number[] = [];

/**
 * Whether `pid` is a running process. A sidecar that was killed after its parent worker thread
 * was terminated stays a zombie on POSIX until its parent process exits; it no longer runs, so a
 * zombie (`Z`) or dead (`X`) state counts as stopped.
 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      return state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  }
  if (process.platform === "darwin") {
    try {
      return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
    } catch {
      return false;
    }
  }
  return true;
}

async function waitUntilDead(pid: number, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isAlive(pid);
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already dead.
    }
  }
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe("R-05: history analysis worker deadline aborts sidecar tree and hard-terminates worker", { timeout: 60_000 }, () => {
  it("kills a hanging sidecar process tree and hard-terminates a spinning worker that ignores cancel", async () => {
    const dir = makeTempDir("causoryn-r05-spin-");
    const pidFile = path.join(dir, "pids.json");
    const sidecarScript = path.join(dir, "sidecar.mjs");
    writeFileSync(
      sidecarScript,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        `const pidFile = ${JSON.stringify(pidFile)};`,
        'const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000);"], { stdio: "ignore" });',
        'writeFileSync(pidFile, JSON.stringify({ child: process.pid, grand: grand.pid }), "utf8");',
        'setTimeout(() => {}, 60000);',
        "",
      ].join("\n"),
      "utf8",
    );

    const workerFile = path.join(dir, "hanging-worker.mjs");
    writeFileSync(
      workerFile,
      [
        'import { spawn } from "node:child_process";',
        'import { existsSync } from "node:fs";',
        'import { parentPort } from "node:worker_threads";',
        `const sidecarScript = ${JSON.stringify(sidecarScript)};`,
        `const pidFile = ${JSON.stringify(pidFile)};`,
        'parentPort.on("message", (msg) => {',
        '  if (msg.type !== "analyze") return;',
        '  const child = spawn(process.execPath, [sidecarScript], { stdio: "pipe" });',
        '  parentPort.postMessage({ type: "sidecar", taskId: msg.taskId, event: "spawned", pid: child.pid });',
        '  // Wait until grandchild PID file exists, then enter an infinite CPU spin (ignores cancel).',
        '  const start = Date.now();',
        '  while (!existsSync(pidFile) && Date.now() - start < 5000) {}',
        '  parentPort.postMessage({ type: "progress", taskId: msg.taskId, phase: "analyzing", completed: 0, total: 1, message: "ready-to-spin" });',
        '  for (;;) {}',
        '});',
        "",
      ].join("\n"),
      "utf8",
    );

    const policy = WorkspaceAccessPolicy.create({ allowRoots: [dir] });
    const controller = new AbortController();
    let releasedInfo: { readonly orphanedSidecarPids: readonly number[] } | undefined;
    let markReleased!: () => void;
    const releasedPromise = new Promise<void>((resolve) => {
      markReleased = resolve;
    });

    const startedAt = Date.now();
    const run = runInventoryAnalysisInWorker(
      {
        workspaceId: "r05-spin",
        rootPath: dir,
        policyConfig: policy.config,
        limits: { maxFiles: 10 },
        entries: [],
        fixedClockIso: "2026-12-11T00:00:00.000Z",
      },
      {
        maxHeapMb: 256,
        signal: controller.signal,
        workerEntryPath: workerFile,
        onProgress: (ev) => {
          if (ev.message === "ready-to-spin" && !controller.signal.aborted) {
            controller.abort(new Error("injected-deadline-exceeded"));
          }
        },
        onWorkerReleased: (info) => {
          releasedInfo = info;
          markReleased();
        },
      },
    );

    await expect(run).rejects.toThrow("injected-deadline-exceeded");
    await Promise.race([
      releasedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("worker thread was not reaped within 10s")), 10_000),
      ),
    ]);
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(12_000);

    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { child: number; grand: number };
    spawnedPids.push(pids.child, pids.grand);
    expect(releasedInfo?.orphanedSidecarPids).toContain(pids.child);
    expect(await waitUntilDead(pids.child), `sidecar child ${String(pids.child)} still alive`).toBe(true);
    if (process.platform === "win32") {
      expect(await waitUntilDead(pids.grand), `sidecar grandchild ${String(pids.grand)} still alive`).toBe(true);
    }
  });

  it("shares a SharedArrayBuffer cancelFlag with the worker so cancellation stops subsequent phases synchronously", async () => {
    const dir = makeTempDir("causoryn-r05-flag-");
    const markerFile = path.join(dir, "cancel-flag-seen.txt");
    const workerFile = path.join(dir, "flag-worker.mjs");
    writeFileSync(
      workerFile,
      [
        'import { writeFileSync } from "node:fs";',
        'import { parentPort } from "node:worker_threads";',
        `const markerFile = ${JSON.stringify(markerFile)};`,
        'parentPort.on("message", (msg) => {',
        '  if (msg.type !== "analyze") return;',
        '  const flag = msg.task.cancelFlag instanceof SharedArrayBuffer ? new Int32Array(msg.task.cancelFlag, 0, 1) : null;',
        '  parentPort.postMessage({ type: "progress", taskId: msg.taskId, phase: "analyzing", completed: 0, total: 1, message: "started" });',
        '  const deadline = Date.now() + 5000;',
        '  while (Date.now() < deadline) {',
        '    if (flag !== null && Atomics.load(flag, 0) !== 0) {',
        '      writeFileSync(markerFile, "observed-synchronously", "utf8");',
        '      parentPort.postMessage({ type: "cancelled", taskId: msg.taskId });',
        '      return;',
        '    }',
        '  }',
        '});',
        "",
      ].join("\n"),
      "utf8",
    );

    const policy = WorkspaceAccessPolicy.create({ allowRoots: [dir] });
    const controller = new AbortController();
    const run = runInventoryAnalysisInWorker(
      {
        workspaceId: "r05-flag",
        rootPath: dir,
        policyConfig: policy.config,
        limits: { maxFiles: 10 },
        entries: [],
        fixedClockIso: "2026-12-11T00:00:00.000Z",
      },
      {
        maxHeapMb: 256,
        signal: controller.signal,
        workerEntryPath: workerFile,
        onProgress: (ev) => {
          if (ev.message === "started" && !controller.signal.aborted) {
            controller.abort(new Error("deadline-hit"));
          }
        },
      },
    );

    await expect(run).rejects.toThrow("deadline-hit");
    expect(readFileSync(markerFile, "utf8")).toBe("observed-synchronously");
  });

  it("terminateAllInventoryAnalysisWorkers stops active spinning workers immediately (server shutdown path)", async () => {
    const dir = makeTempDir("causoryn-r05-shutdown-");
    const workerFile = path.join(dir, "spin-forever.mjs");
    writeFileSync(
      workerFile,
      [
        'import { parentPort } from "node:worker_threads";',
        'parentPort.on("message", (msg) => {',
        '  if (msg.type !== "analyze") return;',
        '  parentPort.postMessage({ type: "progress", taskId: msg.taskId, phase: "analyzing", completed: 0, total: 1, message: "spinning" });',
        '  for (;;) {}',
        '});',
        "",
      ].join("\n"),
      "utf8",
    );

    const policy = WorkspaceAccessPolicy.create({ allowRoots: [dir] });
    let markReleased!: () => void;
    const released = new Promise<void>((resolve) => {
      markReleased = resolve;
    });

    const run = runInventoryAnalysisInWorker(
      {
        workspaceId: "r05-shutdown",
        rootPath: dir,
        policyConfig: policy.config,
        limits: { maxFiles: 10 },
        entries: [],
        fixedClockIso: "2026-12-11T00:00:00.000Z",
      },
      {
        maxHeapMb: 256,
        workerEntryPath: workerFile,
        onProgress: (ev) => {
          if (ev.message === "spinning") {
            terminateAllInventoryAnalysisWorkers();
          }
        },
        onWorkerReleased: () => markReleased(),
      },
    );

    await expect(run).rejects.toThrow();
    await Promise.race([
      released,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("worker not reaped on shutdown")), 8_000),
      ),
    ]);
  });

  it("terminateAllInventoryAnalysisWorkers terminates immediately even during the post-abort cancel grace window", async () => {
    const dir = makeTempDir("causoryn-r05-grace-shutdown-");
    const pidFile = path.join(dir, "sidecar-pid.json");
    const workerFile = path.join(dir, "grace-hang-worker.mjs");
    writeFileSync(
      workerFile,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'import { parentPort } from "node:worker_threads";',
        `const pidFile = ${JSON.stringify(pidFile)};`,
        'parentPort.on("message", (msg) => {',
        '  if (msg.type !== "analyze") return;',
        '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000);"], { stdio: "ignore", windowsHide: true });',
        '  writeFileSync(pidFile, JSON.stringify({ pid: child.pid }), "utf8");',
        '  parentPort.postMessage({ type: "sidecar", event: "spawned", pid: child.pid });',
        '  parentPort.postMessage({ type: "progress", taskId: msg.taskId, phase: "analyzing", completed: 0, total: 1, message: "ready-for-abort" });',
        '  // Stay alive and ignore cancel messages so only hard termination stops us.',
        '  setInterval(() => {}, 60000);',
        '});',
        "",
      ].join("\n"),
      "utf8",
    );

    const policy = WorkspaceAccessPolicy.create({ allowRoots: [dir] });
    const controller = new AbortController();
    let shutdownStartedAt = 0;
    let releasedInfo: { readonly orphanedSidecarPids: readonly number[] } | undefined;
    let markReleased!: () => void;
    const released = new Promise<void>((resolve) => {
      markReleased = resolve;
    });

    const run = runInventoryAnalysisInWorker(
      {
        workspaceId: "r05-grace-shutdown",
        rootPath: dir,
        policyConfig: policy.config,
        limits: { maxFiles: 10 },
        entries: [],
        fixedClockIso: "2026-12-11T00:00:00.000Z",
      },
      {
        maxHeapMb: 256,
        signal: controller.signal,
        workerEntryPath: workerFile,
        onProgress: (ev) => {
          if (ev.message === "ready-for-abort" && !controller.signal.aborted) {
            // 1) Abort enters the 1,000 ms cancel grace window (`failure !== undefined`, `terminated === false`).
            controller.abort(new Error("deadline-before-shutdown"));
            // 2) Server shutdown fires immediately during the grace window: MUST NOT wait out 1,000 ms.
            shutdownStartedAt = Date.now();
            terminateAllInventoryAnalysisWorkers();
          }
        },
        onWorkerReleased: (info) => {
          releasedInfo = info;
          markReleased();
        },
      },
    );

    await expect(run).rejects.toThrow("deadline-before-shutdown");
    await Promise.race([
      released,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("worker not reaped on grace-window shutdown")), 8_000),
      ),
    ]);
    const elapsedAfterShutdownMs = Date.now() - shutdownStartedAt;
    // Strictly faster than the 1,000 ms ANALYSIS_CANCEL_GRACE_MS window.
    expect(elapsedAfterShutdownMs).toBeLessThan(800);

    const { pid } = JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number };
    spawnedPids.push(pid);
    expect(releasedInfo?.orphanedSidecarPids).toContain(pid);
    expect(await waitUntilDead(pid), `sidecar ${String(pid)} still alive`).toBe(true);
  });
});
