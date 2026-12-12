import type { PublishableState } from "@causoryn/domain/ports";
import type { WorkspacePolicyConfig } from "@causoryn/workspace";

import type { BuildInputFile } from "./build-inputs.js";
import type { InventoryEntry } from "./inventory.js";
import type {
  BuildLeaseInfo,
  GoIndexOptions,
  IndexDiagnostic,
  IndexLimits,
  IndexPeerStatus,
  IndexProgressPhase,
  IndexRunOutcome,
  PythonIndexOptions,
  RustIndexOptions,
} from "./index-service.js";
import type { JavaIndexOptions, KotlinIndexOptions, PhpIndexOptions } from "./index-service-types.js";

/**
 * Message protocol between the main thread and the index worker (types only).
 *
 * `index-worker-core.ts` (the worker) and `index-worker-serve.ts` (its request loops) both speak
 * this protocol; keeping it in its own module means the two do not import each other (no module
 * cycle: tests/repo-architecture-policy.test.ts). `index-worker-core.ts` re-exports every type.
 */

export interface IndexWorkerTaskInput {
  readonly dbPath: string;
  readonly rootPath: string;
  readonly mode: "full" | "incremental";
  readonly changeSet: readonly string[];
  readonly workspaceId: string;
  readonly policyConfig: WorkspacePolicyConfig;
  readonly limits: IndexLimits;
  readonly csharp?: {
    readonly dotnetCommand?: string;
    readonly requestTimeoutMs?: number;
    readonly workerDllPath?: string;
  };
  readonly python?: PythonIndexOptions;
  readonly go?: GoIndexOptions;
  readonly rust?: RustIndexOptions;
  readonly java?: JavaIndexOptions;
  readonly kotlin?: KotlinIndexOptions;
  readonly php?: PhpIndexOptions;
  readonly tolerateConcurrentPublishRace?: boolean;
  readonly hostLabel?: string;
  readonly leaseTtlMs?: number;
  readonly leaseHeartbeatIntervalMs?: number;
  /** Main thread's process instance id (lease owner identity shared by the process). */
  readonly processInstanceId?: string;
  readonly peerWaitTimeoutMs?: number;
  readonly leaseStaleCeilingMs?: number;
  /** Optional fixed ISO timestamp for deterministic clock injection in tests. */
  readonly fixedClockIso?: string;
  /**
   * Shared cancel flag of the job (an Int32 at index 0; non-zero = cancelled).
   * The job manager sets it synchronously before it releases the job's build
   * lease; the job reads it without its event loop (Atomics.load) before it
   * persists file facts and inside its publish transaction, so it holds even
   * while the job is in a synchronous segment that cannot read `cancel`.
   */
  readonly cancelFlag?: SharedArrayBuffer;
}

export interface IndexWorkerResultSummary {
  readonly snapshotId: string;
  readonly stale: boolean;
  readonly fileCount: number;
  readonly tsFileCount: number;
  readonly csFileCount: number;
  readonly state: PublishableState;
  readonly warnings: readonly string[];
  readonly diagnostics: readonly IndexDiagnostic[];
  readonly published: boolean;
  /** Explicit run outcome (see `IndexRunOutcome`); only `published` publishes. */
  readonly outcome?: IndexRunOutcome;
  readonly reanalyzedFiles?: number;
  readonly cachedFiles?: number;
  readonly earlyCutoffApplied?: boolean;
  readonly peerStatus?: IndexPeerStatus;
  readonly waitingForPeer?: boolean;
  readonly reused?: boolean;
  readonly peerLease?: BuildLeaseInfo;
}

/**
 * Inventory analysis mode of the index worker. A worker started with this
 * workerData serves `analyze` requests one at a time: for each it runs a
 * scratch `IndexService` over an in-memory repository on the request's
 * inventory entries (e.g. the files of a git commit read from its objects)
 * and answers with the serialized content set of the snapshot it built.
 * Nothing is published to a data store; the mode needs no SQLite connection.
 * The worker stays alive between requests, so a caller can reuse it.
 */
export interface InventoryAnalysisWorkerData {
  readonly kind: "inventory-analysis";
}

/** One analysis of the inventory analysis mode. */
export interface InventoryAnalysisTask {
  readonly workspaceId: string;
  /** Canonical workspace root the entries are relative to. */
  readonly rootPath: string;
  readonly policyConfig: WorkspacePolicyConfig;
  readonly limits: IndexLimits;
  /** Inventory contract of `IndexServiceOptions.inventorySource`. */
  readonly entries: readonly InventoryEntry[];
  /**
   * Build/project files of the analyzed commit (`IndexServiceOptions.buildInputs`);
   * absent: the analyzers read the working tree under `rootPath`.
   */
  readonly buildInputs?: readonly BuildInputFile[];
  /** Clock of the scratch index (the caller's time, so results stay deterministic). */
  readonly fixedClockIso: string;
  /**
   * Shared cancel flag (Int32 at index 0; non-zero = cancelled). Set atomically
   * by the main thread when the analysis deadline or call cancellation fires so
   * the worker stops spawning further sidecars even before processing `cancel`.
   */
  readonly cancelFlag?: SharedArrayBuffer;
}

export interface InventoryAnalysisResult {
  /** `serializeSnapshotContentSet` of the built snapshot. */
  readonly contentSetJson: string;
  readonly state: PublishableState;
  readonly analyzerFingerprint: string;
  readonly fileCount: number;
  readonly warningCount: number;
  /**
   * Analyzer warnings that say a build input was degraded (they start with
   * BUILD_INPUT_NOTE_PREFIX): sorted, de-duplicated, bounded. Always empty
   * when the task had no `buildInputs`.
   */
  readonly buildInputNotes: readonly string[];
}

/** Main thread → inventory analysis worker. */
export interface InventoryAnalysisRequest {
  readonly type: "analyze";
  readonly taskId: number;
  readonly task: InventoryAnalysisTask;
}

/**
 * Main thread → inventory analysis worker: stop the sidecar processes of the
 * running analysis (the worker is terminated afterwards; see
 * index-worker-serve.ts).
 */
export interface InventoryAnalysisCancelRequest {
  readonly type: "cancel";
  readonly taskId: number;
}

/**
 * Inventory analysis worker → main thread (every message names its request;
 * a `sidecar` message names the request that was running, or -1).
 */
export type InventoryAnalysisWorkerMessage =
  | {
      /** A sidecar process of the worker started or exited (its pid, for the main thread's cleanup). */
      readonly type: "sidecar";
      readonly taskId: number;
      readonly event: "spawned" | "exited";
      readonly pid: number;
    }
  | {
      /** Answer to a `cancel` request: the worker's sidecar processes were stopped. */
      readonly type: "cancelled";
      readonly taskId: number;
    }
  | {
      readonly type: "progress";
      readonly taskId: number;
      readonly phase: IndexProgressPhase;
      readonly completed: number;
      readonly total: number;
      readonly message: string;
    }
  | {
      readonly type: "analysis-done";
      readonly taskId: number;
      readonly result: InventoryAnalysisResult;
    }
  | {
      readonly type: "error";
      readonly taskId: number;
      readonly code: string;
      readonly message: string;
    };

/**
 * Main thread → index job worker: the job is given up (its job manager
 * closed). The worker closes the job's data store, so the run writes and
 * publishes nothing more, stops its sidecar processes and answers
 * `cancelled`; the main thread terminates it then (see serveIndexJob).
 */
export interface IndexWorkerCancelRequest {
  readonly type: "cancel";
}

export type IndexWorkerMessage =
  | {
      readonly type: "progress";
      readonly phase: IndexProgressPhase;
      readonly completed: number;
      readonly total: number;
      readonly message: string;
    }
  | {
      /** The worker acquired/released the workspace build lease (main thread renews it). */
      readonly type: "lease";
      readonly event: "acquired" | "released";
      readonly leaseId: string;
    }
  | {
      /** A sidecar process of the worker started or exited (its pid, for the main thread's cleanup). */
      readonly type: "sidecar";
      readonly event: "spawned" | "exited";
      readonly pid: number;
    }
  | {
      /** Answer to a `cancel` request: the job's data store is closed and its sidecar processes were stopped. */
      readonly type: "cancelled";
    }
  | {
      readonly type: "done";
      readonly result: IndexWorkerResultSummary;
    }
  | {
      readonly type: "error";
      readonly message: string;
      readonly code: string;
    };
