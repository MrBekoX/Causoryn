import { isMainThread, parentPort, workerData } from "node:worker_threads";

import type {
  GraphRepository,
  IndexingAdaptersPort,
} from "@causoryn/domain/ports";
import {
  InMemoryGraphRepository,
  serializeSnapshotContentSet,
} from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { buildInputNotesOf } from "./build-inputs.js";
import { IndexingError } from "./errors.js";
import {
  IndexService,
  type BuildLeaseEvent,
  type IndexProgressCallback,
  type IndexRunResult,
} from "./index-service.js";
import type {
  IndexWorkerMessage,
  IndexWorkerResultSummary,
  IndexWorkerTaskInput,
  InventoryAnalysisResult,
  InventoryAnalysisTask,
  InventoryAnalysisWorkerData,
} from "./index-worker-protocol.js";
import { serveIndexJob, serveInventoryAnalysisRequests } from "./index-worker-serve.js";

/**
 * Pure dependency-injected indexing worker core (Task 2.5 — Node.js `worker_threads` + SQLite WAL).
 *
 * Intentionally contains ZERO dynamic `import(...)` calls so bundlers (esbuild) keep the
 * entire ESM module graph flat and eager without wrapping `zod` in lazy `__esm` thunks.
 * Bundled production workers (`packages/mcp-server/src/index-worker-entry.ts`) statically
 * import `SqliteGraphRepository` and invoke `startIndexWorker(SqliteGraphRepository)`.
 */

/** The worker message protocol, re-exported for existing importers of this module. */
export type {
  IndexWorkerTaskInput,
  IndexWorkerResultSummary,
  InventoryAnalysisWorkerData,
  InventoryAnalysisTask,
  InventoryAnalysisResult,
  InventoryAnalysisRequest,
  InventoryAnalysisCancelRequest,
  InventoryAnalysisWorkerMessage,
  IndexWorkerCancelRequest,
  IndexWorkerMessage,
} from "./index-worker-protocol.js";

export interface CloseableGraphRepository extends GraphRepository {
  close(): void;
}

export type SqliteRepositoryConstructor = new (
  dbPath: string,
) => CloseableGraphRepository;

function summarizeRunResult(result: IndexRunResult): IndexWorkerResultSummary {
  return {
    snapshotId: result.snapshotId,
    stale: result.stale,
    fileCount: result.fileCount,
    tsFileCount: result.tsFileCount,
    csFileCount: result.csFileCount,
    state: result.state,
    warnings: [...result.warnings],
    diagnostics: result.diagnostics.map((d) => ({ ...d })),
    published: result.published,
    outcome: result.outcome,
    ...(result.reanalyzedFiles === undefined
      ? {}
      : { reanalyzedFiles: result.reanalyzedFiles }),
    ...(result.cachedFiles === undefined
      ? {}
      : { cachedFiles: result.cachedFiles }),
    ...(result.earlyCutoffApplied === undefined
      ? {}
      : { earlyCutoffApplied: result.earlyCutoffApplied }),
    ...(result.peerStatus === undefined ? {} : { peerStatus: result.peerStatus }),
    ...(result.waitingForPeer === undefined
      ? {}
      : { waitingForPeer: result.waitingForPeer }),
    ...(result.reused === undefined ? {} : { reused: result.reused }),
    ...(result.peerLease === undefined ? {} : { peerLease: { ...result.peerLease } }),
  };
}

/**
 * Executes a single indexing task using a dedicated single-writer SQLite WAL connection
 * supplied via `SqliteRepoCtor`.
 *
 * Aborting `signal` cancels the task: its connection is closed at once, so the run
 * writes and publishes nothing more (it fails at its next data store access) while
 * its sidecar processes are being stopped; the job manager that aborts it has
 * already released its build lease and settled the job. `payload.cancelFlag` covers
 * the time before the abort can be seen: the run checks it (and the signal) before
 * it persists file facts and inside its publish transaction (IndexServiceOptions.
 * isCancelled). A task that is already cancelled does not start.
 */
export async function runIndexWorkerTask(
  payload: IndexWorkerTaskInput,
  onProgress: IndexProgressCallback | undefined,
  SqliteRepoCtor: SqliteRepositoryConstructor,
  adapters: IndexingAdaptersPort,
  onLeaseEvent?: (event: BuildLeaseEvent) => void,
  signal?: AbortSignal,
): Promise<IndexWorkerResultSummary> {
  const cancelFlag =
    payload.cancelFlag instanceof SharedArrayBuffer && payload.cancelFlag.byteLength >= 4
      ? new Int32Array(payload.cancelFlag, 0, 1)
      : undefined;
  const isCancelled = (): boolean =>
    signal?.aborted === true || (cancelFlag !== undefined && Atomics.load(cancelFlag, 0) !== 0);
  if (isCancelled()) {
    throw new IndexingError("indexing/internal", "Indexing job cancelled before it started");
  }
  const repository = new SqliteRepoCtor(payload.dbPath);
  let repositoryClosed = false;
  const closeRepository = (): void => {
    if (repositoryClosed) return;
    repositoryClosed = true;
    repository.close();
  };
  const onAbort = (): void => {
    try {
      closeRepository();
    } catch {
      // The connection is unusable either way.
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const policy = WorkspaceAccessPolicy.create(payload.policyConfig);
    const clock =
      payload.fixedClockIso !== undefined
        ? () => payload.fixedClockIso as string
        : () => new Date().toISOString();
    const service = new IndexService({
      workspaceId: payload.workspaceId,
      policy,
      repository,
      adapters,
      clock,
      limits: payload.limits,
      ...(payload.csharp === undefined ? {} : { csharp: payload.csharp }),
      ...(payload.python === undefined ? {} : { python: payload.python }),
      ...(payload.go === undefined ? {} : { go: payload.go }),
      ...(payload.rust === undefined ? {} : { rust: payload.rust }),
      ...(payload.java === undefined ? {} : { java: payload.java }),
      ...(payload.kotlin === undefined ? {} : { kotlin: payload.kotlin }),
      ...(payload.php === undefined ? {} : { php: payload.php }),
      ...(payload.tolerateConcurrentPublishRace === undefined
        ? {}
        : { tolerateConcurrentPublishRace: payload.tolerateConcurrentPublishRace }),
      ...(payload.hostLabel === undefined ? {} : { hostLabel: payload.hostLabel }),
      ...(payload.leaseTtlMs === undefined ? {} : { leaseTtlMs: payload.leaseTtlMs }),
      ...(payload.leaseHeartbeatIntervalMs === undefined
        ? {}
        : { leaseHeartbeatIntervalMs: payload.leaseHeartbeatIntervalMs }),
      ...(payload.processInstanceId === undefined
        ? {}
        : { processInstanceId: payload.processInstanceId }),
      ...(payload.peerWaitTimeoutMs === undefined
        ? {}
        : { peerWaitTimeoutMs: payload.peerWaitTimeoutMs }),
      ...(payload.leaseStaleCeilingMs === undefined
        ? {}
        : { leaseStaleCeilingMs: payload.leaseStaleCeilingMs }),
      ...(onLeaseEvent === undefined ? {} : { onLeaseEvent }),
      ...(signal === undefined && cancelFlag === undefined ? {} : { isCancelled }),
    });

    const runOptions = onProgress === undefined ? {} : { onProgress };
    const result =
      payload.mode === "incremental"
        ? await service.runIncrementalIndexAsync(
            payload.rootPath,
            payload.changeSet,
            runOptions,
          )
        : await service.runIndexAsync(payload.rootPath, runOptions);

    return summarizeRunResult(result);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    closeRepository();
  }
}

/** Runs one inventory analysis (in the analysis worker, or in-process for tests). */
export async function runInventoryAnalysisTask(
  task: InventoryAnalysisTask,
  adapters: IndexingAdaptersPort,
  onProgress?: IndexProgressCallback,
  signal?: AbortSignal,
): Promise<InventoryAnalysisResult> {
  const cancelFlag =
    task.cancelFlag instanceof SharedArrayBuffer && task.cancelFlag.byteLength >= 4
      ? new Int32Array(task.cancelFlag, 0, 1)
      : undefined;
  const isCancelled = (): boolean =>
    signal?.aborted === true || (cancelFlag !== undefined && Atomics.load(cancelFlag, 0) !== 0);
  if (isCancelled()) {
    throw new IndexingError("indexing/internal", "Inventory analysis cancelled before it started");
  }
  const service = new IndexService({
    workspaceId: task.workspaceId,
    policy: WorkspaceAccessPolicy.create(task.policyConfig),
    repository: new InMemoryGraphRepository(),
    adapters,
    clock: () => task.fixedClockIso,
    limits: task.limits,
    inventorySource: () => Promise.resolve(task.entries),
    // The content set below never carries the derived layer; the layer must not decide the state.
    moduleLayer: false,
    ...(task.buildInputs === undefined ? {} : { buildInputs: task.buildInputs }),
    ...(signal === undefined && cancelFlag === undefined ? {} : { isCancelled }),
  });
  const run = await service.runIndexAsync(
    task.rootPath,
    onProgress === undefined ? {} : { onProgress },
  );
  return {
    contentSetJson: serializeSnapshotContentSet(run.snapshot),
    state: run.state,
    analyzerFingerprint: run.snapshot.meta.analyzerFingerprint,
    fileCount: run.fileCount,
    warningCount: run.warnings.length,
    buildInputNotes: task.buildInputs === undefined ? [] : buildInputNotesOf(run.warnings),
  };
}

/** workerData of the inventory analysis mode. */
export function isInventoryAnalysisWorkerData(value: unknown): value is InventoryAnalysisWorkerData {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Partial<InventoryAnalysisWorkerData>).kind === "inventory-analysis"
  );
}

export function isWorkerTaskPayload(value: unknown): value is IndexWorkerTaskInput {
  if (value === null || typeof value !== "object") return false;
  const record = value as Partial<IndexWorkerTaskInput>;
  return (
    typeof record.dbPath === "string" &&
    typeof record.rootPath === "string" &&
    (record.mode === "full" || record.mode === "incremental") &&
    typeof record.workspaceId === "string"
  );
}

let workerStarted = false;

export function hasIndexWorkerStarted(): boolean {
  return workerStarted;
}

export function markIndexWorkerStarted(): void {
  workerStarted = true;
}

/**
 * Serves the inventory analysis mode in this worker thread (workerData is
 * InventoryAnalysisWorkerData) with runInventoryAnalysisTask: see
 * serveInventoryAnalysisRequests (index-worker-serve.ts) for the protocol,
 * the sidecar process reports and the `cancel` request. Idempotent per
 * worker thread.
 */
export function startInventoryAnalysisWorker(adapters: IndexingAdaptersPort): void {
  if (workerStarted) return;
  if (isMainThread || parentPort === null) return;
  workerStarted = true;
  serveInventoryAnalysisRequests(parentPort, (task, onProgress, signal) =>
    runInventoryAnalysisTask(task, adapters, onProgress, signal),
  );
}

/**
 * Starts the `worker_threads` indexing loop using a statically injected
 * `SqliteGraphRepository` constructor and `IndexingAdaptersPort`. Idempotent
 * per worker thread. A worker started with InventoryAnalysisWorkerData serves
 * the inventory analysis mode instead (it uses no SQLite connection). The job
 * runs under serveIndexJob (index-worker-serve.ts): progress, lease and result
 * messages, sidecar process reports and the `cancel` request.
 */
export function startIndexWorker(
  SqliteRepoCtor: SqliteRepositoryConstructor,
  adapters: IndexingAdaptersPort,
): void {
  if (workerStarted) return;
  if (isMainThread || parentPort === null) return;
  if (isInventoryAnalysisWorkerData(workerData)) {
    startInventoryAnalysisWorker(adapters);
    return;
  }
  workerStarted = true;
  const port = parentPort;
  if (!isWorkerTaskPayload(workerData)) {
    const errorMsg: IndexWorkerMessage = {
      type: "error",
      code: "indexing/internal",
      message: "Invalid indexing worker payload",
    };
    port.postMessage(errorMsg);
    return;
  }
  serveIndexJob(port, workerData, (payload, hooks) =>
    runIndexWorkerTask(
      payload,
      hooks.onProgress,
      SqliteRepoCtor,
      adapters,
      hooks.onLeaseEvent,
      hooks.signal,
    ),
  );
}
