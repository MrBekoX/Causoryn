import { lstatSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import {
  clearBuildLeaseActiveLocally,
  markBuildLeaseActiveLocally,
} from "./build-lease-registry.js";
import { IndexingError } from "./errors.js";
import type {
  ExternalLeaseHeartbeat,
  IndexProgressEvent,
  IndexWorkerServiceConfig,
} from "./index-service-types.js";
import type {
  IndexWorkerCancelRequest,
  IndexWorkerMessage,
  IndexWorkerResultSummary,
  IndexWorkerTaskInput,
} from "./index-worker-core.js";
import { SIDECAR_CANCEL_GRACE_MS, trackSidecarWorker } from "./index-worker-sidecars.js";
import type { IndexJobManagerOptions, IndexJobRecord } from "./job-model.js";

/**
 * Static ESM bootstrap used ONLY when spawning `index-worker.ts` directly from
 * TypeScript source (Vitest / dev mode on Node 24+). Registers a relative `.js` -> `.ts`
 * resolver via `node:module` `registerHooks` and imports the trusted `workerData.__workerEntryUrl`.
 */
const TS_WORKER_BOOTSTRAP_CODE = `
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { workerData } from "node:worker_threads";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        specifier.endsWith(".js") &&
        context.parentURL &&
        context.parentURL.startsWith("file:")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const tsPath = path.resolve(parentDir, specifier.slice(0, -3) + ".ts");
        if (existsSync(tsPath)) {
          return nextResolve(pathToFileURL(tsPath).href, context);
        }
      }
      throw err;
    }
  },
});

await import(workerData.__workerEntryUrl);
`;

export interface ResolvedWorkerEntry {
  readonly kind: "js" | "ts-source";
  readonly path: string;
}

const UNC_OR_DEVICE_PATH_PATTERN = /^(?:\\\\|\/\/|\/\\|\\\/)/;

function stripWin32DevicePrefix(value: string): string {
  if (process.platform !== "win32") return value;
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

function normalizePathForContainment(value: string): string {
  const stripped = stripWin32DevicePrefix(path.resolve(value));
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function isStrictlyInsideDir(targetPath: string, parentDir: string): boolean {
  const normTarget = normalizePathForContainment(targetPath);
  const normParent = normalizePathForContainment(parentDir);
  if (normTarget === normParent) return false;
  const boundary = normParent.endsWith(path.sep)
    ? normParent
    : `${normParent}${path.sep}`;
  return normTarget.startsWith(boundary);
}

/**
 * Validates a `worker_threads` entrypoint file path fail-closed:
 * - rejects empty/whitespace strings, NUL bytes, and UNC/Windows device paths;
 * - checks `lstatSync` to reject symlinks and non-regular files (directories/FIFOs);
 * - canonicalizes via `realpathSync` and, when `allowedParentDir` is specified
 *   (default sibling discovery), verifies strict containment inside `realpathSync(allowedParentDir)`.
 */
export function validateWorkerEntryPath(
  candidate: string,
  allowedParentDir?: string,
): string | undefined {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return undefined;
  }
  if (candidate.includes("\0")) {
    return undefined;
  }
  if (UNC_OR_DEVICE_PATH_PATTERN.test(candidate)) {
    return undefined;
  }
  const resolved = path.resolve(candidate);
  if (UNC_OR_DEVICE_PATH_PATTERN.test(resolved)) {
    return undefined;
  }

  let stat: Stats;
  try {
    stat = lstatSync(resolved);
  } catch {
    return undefined;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return undefined;
  }

  let realCandidate: string;
  try {
    realCandidate = realpathSync(resolved);
  } catch {
    return undefined;
  }
  if (UNC_OR_DEVICE_PATH_PATTERN.test(stripWin32DevicePrefix(realCandidate))) {
    return undefined;
  }

  if (allowedParentDir !== undefined) {
    if (
      typeof allowedParentDir !== "string" ||
      allowedParentDir.trim().length === 0 ||
      allowedParentDir.includes("\0") ||
      UNC_OR_DEVICE_PATH_PATTERN.test(allowedParentDir)
    ) {
      return undefined;
    }
    let realParent: string;
    try {
      realParent = realpathSync(path.resolve(allowedParentDir));
    } catch {
      return undefined;
    }
    if (!isStrictlyInsideDir(realCandidate, realParent)) {
      return undefined;
    }
  }

  return realCandidate;
}

export function resolveWorkerEntry(
  workerEntryPath: string | undefined,
  callerModuleUrl: string,
): ResolvedWorkerEntry | undefined {
  if (workerEntryPath !== undefined) {
    const validated = validateWorkerEntryPath(workerEntryPath);
    if (validated === undefined) return undefined;
    return {
      kind: validated.endsWith(".ts") ? "ts-source" : "js",
      path: validated,
    };
  }
  let selfPath: string;
  try {
    selfPath = fileURLToPath(callerModuleUrl);
  } catch {
    return undefined;
  }
  const selfDir = path.dirname(selfPath);
  if (selfPath.endsWith(".ts")) {
    const tsWorker = validateWorkerEntryPath(
      path.join(selfDir, "index-worker.ts"),
      selfDir,
    );
    return tsWorker !== undefined
      ? { kind: "ts-source", path: tsWorker }
      : undefined;
  }
  if (selfPath.endsWith(".mjs")) {
    const mjsWorker = validateWorkerEntryPath(
      path.join(selfDir, "index-worker.mjs"),
      selfDir,
    );
    if (mjsWorker !== undefined) return { kind: "js", path: mjsWorker };
    const jsWorker = validateWorkerEntryPath(
      path.join(selfDir, "index-worker.js"),
      selfDir,
    );
    if (jsWorker !== undefined) return { kind: "js", path: jsWorker };
    return undefined;
  }
  const jsWorker = validateWorkerEntryPath(
    path.join(selfDir, "index-worker.js"),
    selfDir,
  );
  if (jsWorker !== undefined) return { kind: "js", path: jsWorker };
  const mjsWorker = validateWorkerEntryPath(
    path.join(selfDir, "index-worker.mjs"),
    selfDir,
  );
  if (mjsWorker !== undefined) return { kind: "js", path: mjsWorker };
  return undefined;
}

export interface JobWorkerRunHooks {
  readonly isClosed: () => boolean;
  readonly onProgress: (event: IndexProgressEvent) => void;
  readonly onWorkerReleased: IndexJobManagerOptions["onWorkerReleased"];
  readonly startExternalLeaseHeartbeat: (leaseId: string) => ExternalLeaseHeartbeat | undefined;
  readonly recoverOrphanBuildsNow: () => void;
  readonly setActiveWorkerCancel: (fn: (() => void) | undefined) => void;
  readonly getActiveWorkerCancel: () => (() => void) | undefined;
  readonly setActiveWorkerLeaseCleanup: (fn: ((release: boolean) => void) | undefined) => void;
  readonly getActiveWorkerLeaseCleanup: () => ((release: boolean) => void) | undefined;
}

export function runJobInWorkerThread(input: {
  readonly jobId: string;
  readonly rootPath: string;
  readonly running: IndexJobRecord;
  readonly workerEntry: ResolvedWorkerEntry;
  readonly dbPath: string;
  readonly serviceConfig: IndexWorkerServiceConfig;
  readonly workerFixedClockIso: string | undefined;
  readonly hooks: JobWorkerRunHooks;
}): Promise<IndexWorkerResultSummary> {
  const {
    jobId,
    rootPath,
    running,
    workerEntry,
    dbPath,
    serviceConfig,
    workerFixedClockIso,
    hooks,
  } = input;

  if (hooks.isClosed()) {
    return Promise.reject(
      new IndexingError(
        "indexing/internal",
        "Indexing job cancelled: job manager closed",
      ),
    );
  }

  // Shared with the worker (workerData shares a SharedArrayBuffer, it does
  // not copy it): set by cancel() without waiting for the worker's event loop.
  const cancelFlag = new SharedArrayBuffer(4);
  const payload: IndexWorkerTaskInput = {
    dbPath,
    rootPath,
    mode: running.mode,
    changeSet: [...running.changeSet],
    workspaceId: serviceConfig.workspaceId,
    policyConfig: serviceConfig.policyConfig,
    limits: serviceConfig.limits,
    ...(serviceConfig.csharp === undefined ? {} : { csharp: serviceConfig.csharp }),
    ...(serviceConfig.python === undefined ? {} : { python: serviceConfig.python }),
    ...(serviceConfig.go === undefined ? {} : { go: serviceConfig.go }),
    ...(serviceConfig.rust === undefined ? {} : { rust: serviceConfig.rust }),
    ...(serviceConfig.java === undefined ? {} : { java: serviceConfig.java }),
    ...(serviceConfig.kotlin === undefined ? {} : { kotlin: serviceConfig.kotlin }),
    ...(serviceConfig.php === undefined ? {} : { php: serviceConfig.php }),
    tolerateConcurrentPublishRace: serviceConfig.tolerateConcurrentPublishRace,
    ...(serviceConfig.hostLabel === undefined ? {} : { hostLabel: serviceConfig.hostLabel }),
    leaseTtlMs: serviceConfig.leaseTtlMs,
    leaseHeartbeatIntervalMs: serviceConfig.leaseHeartbeatIntervalMs,
    ...(serviceConfig.processInstanceId === undefined
      ? {}
      : { processInstanceId: serviceConfig.processInstanceId }),
    ...(serviceConfig.peerWaitTimeoutMs === undefined
      ? {}
      : { peerWaitTimeoutMs: serviceConfig.peerWaitTimeoutMs }),
    ...(serviceConfig.leaseStaleCeilingMs === undefined
      ? {}
      : { leaseStaleCeilingMs: serviceConfig.leaseStaleCeilingMs }),
    ...(workerFixedClockIso === undefined
      ? {}
      : { fixedClockIso: workerFixedClockIso }),
    cancelFlag,
  };

  return new Promise<IndexWorkerResultSummary>((resolve, reject) => {
    if (hooks.isClosed()) {
      reject(
        new IndexingError(
          "indexing/internal",
          "Indexing job cancelled: job manager closed",
        ),
      );
      return;
    }
    let settled = false;
    const worker =
      workerEntry.kind === "ts-source"
        ? new Worker(TS_WORKER_BOOTSTRAP_CODE, {
            eval: true,
            workerData: {
              ...payload,
              __workerEntryUrl: pathToFileURL(workerEntry.path).href,
              __causorynBootstrap: true,
            },
            execArgv: ["--experimental-transform-types", "--no-warnings"],
          })
        : new Worker(pathToFileURL(workerEntry.path), {
            workerData: payload,
          });

    // Sidecar processes (finding F33): the worker reports the pid of every
    // sidecar process it starts and exits. Giving the worker up (it
    // finished, failed or the job was cancelled) terminates it and kills,
    // from this thread, what it still reports as running.
    const tracked = trackSidecarWorker(worker);
    let cancelling = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    const stopWorker = (): void => {
      clearTimeout(cancelTimer);
      tracked.stop();
    };
    const releaseListener = hooks.onWorkerReleased;
    tracked.onReaped(({ orphanedSidecarPids }) => {
      clearTimeout(cancelTimer);
      try {
        releaseListener?.({ jobId, orphanedSidecarPids });
      } catch {
        // Listener errors must never crash the indexing job queue.
      }
    });

    // Main-thread lease tracking (finding 2): the worker reports the lease
    // it acquired; the main thread renews it on its own connection so a
    // worker whose event loop is busy analyzing never looks expired, and
    // releases it when the worker finishes, crashes or is terminated.
    let trackedLeaseId: string | undefined;
    let externalHeartbeat: ExternalLeaseHeartbeat | undefined;
    const stopLeaseTracking = (release: boolean): void => {
      externalHeartbeat?.stop({ release });
      externalHeartbeat = undefined;
      if (trackedLeaseId !== undefined) {
        clearBuildLeaseActiveLocally(trackedLeaseId);
        trackedLeaseId = undefined;
      }
    };
    hooks.setActiveWorkerLeaseCleanup(stopLeaseTracking);

    const clearActiveWorker = (): void => {
      if (hooks.getActiveWorkerCancel() === cancel) {
        hooks.setActiveWorkerCancel(undefined);
      }
      if (hooks.getActiveWorkerLeaseCleanup() === stopLeaseTracking) {
        hooks.setActiveWorkerLeaseCleanup(undefined);
      }
    };

    const finishResolve = (summary: IndexWorkerResultSummary): void => {
      if (settled) return;
      settled = true;
      stopLeaseTracking(true);
      clearActiveWorker();
      stopWorker();
      resolve(summary);
    };

    const finishReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      const heldLease = trackedLeaseId !== undefined;
      stopLeaseTracking(true);
      clearActiveWorker();
      stopWorker();
      if (heldLease && !hooks.isClosed()) {
        // The worker died holding the lease: its building row (if any) is
        // now lease-less, so recover it right away (stale flag stays honest).
        hooks.recoverOrphanBuildsNow();
      }
      reject(error);
    };

    const cancel = (): void => {
      if (cancelling) return;
      cancelling = true;
      // Before the lease is released: from here on the job never persists
      // file facts or publishes, even inside a synchronous segment.
      Atomics.store(new Int32Array(cancelFlag), 0, 1);
      if (!settled) {
        settled = true;
        stopLeaseTracking(true);
        clearActiveWorker();
        reject(
          new IndexingError(
            "indexing/internal",
            "Indexing job cancelled: job manager closed",
          ),
        );
      }
      const request: IndexWorkerCancelRequest = { type: "cancel" };
      try {
        worker.postMessage(request);
      } catch {
        stopWorker();
        return;
      }
      cancelTimer = setTimeout(stopWorker, SIDECAR_CANCEL_GRACE_MS);
      cancelTimer.unref();
    };
    hooks.setActiveWorkerCancel(cancel);

    worker.on("message", (raw: unknown) => {
      if (raw === null || typeof raw !== "object") return;
      const msg = raw as IndexWorkerMessage;
      if (msg.type === "cancelled") {
        // The worker closed the job's data store and stopped its sidecar
        // processes: it can go now.
        if (cancelling) stopWorker();
        return;
      }
      if (hooks.isClosed()) return;
      if (msg.type === "lease") {
        if (typeof msg.leaseId !== "string" || msg.leaseId.length === 0) return;
        if (msg.event === "acquired") {
          stopLeaseTracking(false);
          trackedLeaseId = msg.leaseId;
          markBuildLeaseActiveLocally(msg.leaseId);
          externalHeartbeat = hooks.startExternalLeaseHeartbeat(msg.leaseId);
        } else if (msg.leaseId === trackedLeaseId) {
          stopLeaseTracking(false);
        }
        return;
      }
      if (msg.type === "progress") {
        hooks.onProgress({
          phase: msg.phase,
          completed: msg.completed,
          total: msg.total,
          message: msg.message,
        });
        return;
      }
      if (msg.type === "done") {
        finishResolve(msg.result);
        return;
      }
      if (msg.type === "error") {
        finishReject(
          new IndexingError(
            msg.code === "indexing/root-not-authorized" ||
              msg.code === "indexing/limit-exceeded" ||
              msg.code === "indexing/unsupported-mode" ||
              msg.code === "indexing/internal"
              ? msg.code
              : "indexing/internal",
            msg.message,
          ),
        );
      }
    });

    worker.on("error", (err) => {
      clearActiveWorker();
      finishReject(err);
    });

    worker.on("exit", (exitCode) => {
      clearActiveWorker();
      if (!settled) {
        finishReject(
          new IndexingError(
            "indexing/internal",
            `Indexing worker exited unexpectedly with code ${String(exitCode)}`,
          ),
        );
      }
    });
  });
}
