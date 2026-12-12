import type { WorkspaceAccessPolicy } from "@causoryn/workspace";

import type { IndexService } from "./index-service.js";
import type {
  IndexDiagnostic,
  IndexProgressEvent,
  IndexProgressPhase,
  IndexRunOutcome,
  IndexRunResult,
} from "./index-service-types.js";
import type { IndexWorkerResultSummary } from "./index-worker-core.js";

/** Refresh iş türleri (TŞ §10.2 "mode"). */
export type IndexJobMode = "full" | "incremental";

/**
 * Job lifecycle states. Terminal states:
 * - `done`: this job published a new snapshot (outcome `published`).
 * - `reused`: the job completed without publishing; an existing snapshot is
 *   current (outcome `unchanged` or `reused_peer`).
 * - `failed`: the job errored, was cancelled, or gave up waiting for a live
 *   peer build (outcome `failed` / `peer_busy`).
 */
export type IndexJobStatus = "queued" | "running" | "done" | "reused" | "failed";

/** Honest terminal outcome of a job (`null` while queued/running). */
export type IndexJobOutcome = IndexRunOutcome | "failed";

/** True for terminal job states (`done`, `reused`, `failed`). */
export function isTerminalIndexJobStatus(status: IndexJobStatus): boolean {
  return status === "done" || status === "reused" || status === "failed";
}

/** Başarısız işin uygulama düzeyi hata kaydı (IndexingError kodu). */
export interface IndexJobError {
  readonly code: string;
  readonly message: string;
}

/** Structured job progress snapshot (`job.progress`). */
export interface IndexJobProgress {
  readonly phase: IndexProgressPhase;
  readonly completed: number;
  readonly total: number;
  readonly message?: string;
}

/** Bir refresh işinin işletim kaydı (index_status çıktısının kaynağı). */
export interface IndexJobRecord {
  readonly jobId: string;
  readonly mode: IndexJobMode;
  /** Bu dilimde hep null (scope desteklenmez; sonraki dilim konusu). */
  readonly scope: string | null;
  /**
   * İşin tetiklendiği değişiklik kümesi (kök-göreceli POSIX yollar, sıralı).
   * full işlerde de tetikleyici dosyalar taşınır; Watcher dışı çağrıda boş.
   */
  readonly changeSet: readonly string[];
  readonly status: IndexJobStatus;
  /** Terminal outcome; `null` while queued/running. Only `published` means a new snapshot. */
  readonly outcome: IndexJobOutcome | null;
  /** True only when this job published a new snapshot (`outcome === "published"`). */
  readonly published: boolean;
  readonly progressPercent: number;
  /** Structured progress state updated continuously during worker/in-process indexing. */
  readonly progress: IndexJobProgress;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  /** İşin yayımladığı snapshot; koşarken/failed iken null. */
  readonly snapshotId: string | null;
  readonly snapshotState: "ready" | "partial" | null;
  /** Yayımlanan snapshot'ın publish anındaki staleness bayrağı. */
  readonly stale: boolean;
  readonly fileCount: number | null;
  readonly tsFileCount: number | null;
  /** Adapter'a verilen .cs dosya sayısı; koşarken/queued'da null (B9). */
  readonly csFileCount: number | null;
  readonly diagnostics: readonly IndexDiagnostic[];
  readonly warnings: readonly string[];
  readonly error: IndexJobError | null;
  /** Execution path used for this job (`worker` off-thread vs `in-process` fallback). */
  readonly executionMode?: "worker" | "in-process";
  /** Number of source files re-analyzed (Task 2.6). */
  readonly reanalyzedFiles?: number;
  /** Number of source files served from `file_facts` cache (Task 2.6). */
  readonly cachedFiles?: number;
  /** True when early cutoff avoided invalidating reverse dependents (Task 2.6). */
  readonly earlyCutoffApplied?: boolean;
  /**
   * Number of later identical refresh requests (same root and mode) that were
   * merged into this job while it was still queued; absent when none. A
   * coalesced request returns this job's record instead of opening a new job.
   */
  readonly coalescedRequests?: number;
}

export interface IndexJobManagerOptions {
  readonly indexService: IndexService;
  /** Senkron kök yetkilendirmesi için (reddedilen kök iş açmaz). */
  readonly policy: WorkspaceAccessPolicy;
  readonly clock: () => string;
  /** Varsayılan: per-manager monoton sayaç (`job-000001`). */
  readonly jobIdGenerator?: () => string;
  /** Varsayılan: setImmediate (in-process async). Testler manuel kuyruk verir. */
  readonly scheduler?: (task: () => void) => void;
  /** İşletim kaydı sınırı; en eski kayıt FIFO düşer. Varsayılan 100. */
  readonly maxJobs?: number;
  /**
   * Optional SQLite DB path for off-thread `worker_threads` indexing.
   * When omitted, automatically derived from `SqliteGraphRepository.dbPath` if available.
   */
  readonly workerDbPath?: string;
  /** Optional explicit override path to compiled/bundled `index-worker` entrypoint. */
  readonly workerEntryPath?: string;
  /** Set `false` to disable `worker_threads` execution and force in-process async mode. */
  readonly useWorkerThread?: boolean;
  /** Optional fixed ISO timestamp forwarded to worker-thread clock (test seam). */
  readonly workerFixedClockIso?: string;
  /** Optional progress listener notified whenever any job emits a progress event. */
  readonly onProgress?: (jobId: string, event: IndexProgressEvent) => void;
  /**
   * Called once for every job that reached a terminal status (done, reused or
   * failed), after its record is final and readable through `status()`. Unlike
   * the progress events (emitted before the record is final and absent on
   * failure) it is a reliable "the indexed state may have changed" signal.
   * Listener errors are ignored.
   */
  readonly onJobSettled?: (record: IndexJobRecord) => void;
  /**
   * Merge a refresh request into an already QUEUED job for the same root and
   * mode (default true). A running job is never a merge target: changes made
   * after a run started need a new run.
   */
  readonly coalescePendingRefreshes?: boolean;
  /**
   * Upper bound for jobs waiting in the queue (default
   * DEFAULT_MAX_PENDING_INDEX_JOBS). A request that would open a new job
   * beyond it is rejected with indexing/limit-exceeded; coalesced requests
   * are never rejected.
   */
  readonly maxPendingJobs?: number;
  /**
   * Warnings about the configuration this manager indexes with (an ignore
   * discovery that ran out of a work budget, so the ignore rules may be
   * incomplete), put in front of every job's warnings so a job report never
   * hides them.
   */
  readonly configWarnings?: readonly string[];
  /**
   * Called once per index job worker thread, after the thread has exited and
   * the sidecar processes it still reported as running were killed from this
   * thread (`orphanedSidecarPids`; empty when the worker's sidecars had
   * exited, or it stopped them itself on a cancel). It may come after the job
   * settled: a cancelled or failed job settles first. Listener errors are
   * ignored.
   */
  readonly onWorkerReleased?: (release: {
    readonly jobId: string;
    readonly orphanedSidecarPids: readonly number[];
  }) => void;
}

/** İş "running" aşamasına geçtiğinde raporlanan başlangıç yüzdesi. */
export const RUNNING_PROGRESS_PERCENT = 10;

/** Varsayılan işletim kaydı sınırı. */
export const DEFAULT_MAX_JOBS = 100;

/**
 * Default bound for queued (not yet running) jobs. With coalescing, at most
 * one queued job exists per (root, mode), so the bound only matters for many
 * roots or when coalescing is disabled.
 */
export const DEFAULT_MAX_PENDING_INDEX_JOBS = 16;

export function progressPercentFromEvent(
  event: IndexProgressEvent,
  fallbackPercent: number,
): number {
  const clamp = (next: number): number => Math.max(fallbackPercent, next);
  switch (event.phase) {
    case "queued":
      return 0;
    case "waiting_for_peer":
      return clamp(5);
    case "inventory":
      return clamp(event.total > 0 && event.completed >= event.total ? 15 : RUNNING_PROGRESS_PERCENT);
    case "analyzing": {
      const ratio =
        event.total > 0 ? Math.min(1, Math.max(0, event.completed / event.total)) : 0.5;
      return clamp(Math.round(15 + ratio * 60));
    }
    case "building":
      return clamp(85);
    case "publishing":
      return clamp(95);
    case "done":
    case "reused":
      return 100;
    case "failed":
      return fallbackPercent;
  }
}

/**
 * Outcome of a finished run. Results always carry `outcome`; the fallback
 * derivation only guards against a summary without it (never reports a
 * non-publishing run as published).
 */
export function runOutcomeOf(
  result: IndexRunResult | IndexWorkerResultSummary,
): IndexRunOutcome {
  if (result.outcome !== undefined) return result.outcome;
  if (result.published) return "published";
  if (result.waitingForPeer === true) return "peer_busy";
  if (result.reused === true) return "reused_peer";
  return "unchanged";
}

export interface TerminalJobView {
  readonly status: "done" | "reused" | "failed";
  readonly phase: IndexProgressPhase;
  readonly message: string;
  readonly error: IndexJobError | null;
}

/** Honest terminal status/message for a completed run (finding: no `done` without publish). */
export function terminalViewOf(
  outcome: IndexRunOutcome,
  result: IndexRunResult | IndexWorkerResultSummary,
): TerminalJobView {
  switch (outcome) {
    case "published":
      return {
        status: "done",
        phase: "done",
        message: `Published snapshot ${result.snapshotId}`,
        error: null,
      };
    case "unchanged":
      return {
        status: "reused",
        phase: "reused",
        message: `No changes; snapshot ${result.snapshotId} is current`,
        error: null,
      };
    case "reused_peer":
      return {
        status: "reused",
        phase: "reused",
        message: `A concurrent build published snapshot ${result.snapshotId} first; reused it`,
        error: null,
      };
    case "peer_busy": {
      const holder = result.peerLease;
      const holderText =
        holder === undefined
          ? "a live peer"
          : `pid=${String(holder.ownerPid)} on ${holder.hostname ?? "unknown host"}`;
      const message = `A concurrent index build (${holderText}) still holds the build lease; this job gave up waiting and published nothing. Snapshot ${result.snapshotId} is still served`;
      return {
        status: "failed",
        phase: "failed",
        message,
        error: { code: "indexing/peer-busy", message },
      };
    }
  }
}

/** Kaydı derin dondurur (dizi kopyalarıyla; ADR-005 stili). */
export function freezeRecord(record: IndexJobRecord): IndexJobRecord {
  return Object.freeze({
    ...record,
    progress: Object.freeze({ ...record.progress }),
    diagnostics: Object.freeze(record.diagnostics.map((item) => ({ ...item }))),
    warnings: Object.freeze([...record.warnings]),
    error: record.error === null ? null : Object.freeze({ ...record.error }),
  }) as IndexJobRecord;
}

export function createQueuedJobRecord(input: {
  readonly jobId: string;
  readonly mode: IndexJobMode;
  readonly changeSet: readonly string[] | undefined;
  readonly createdAt: string;
  readonly configWarnings: readonly string[];
}): IndexJobRecord {
  return freezeRecord({
    jobId: input.jobId,
    mode: input.mode,
    scope: null,
    changeSet: Object.freeze([...(input.changeSet ?? [])].sort()),
    status: "queued",
    outcome: null,
    published: false,
    progressPercent: 0,
    progress: {
      phase: "queued",
      completed: 0,
      total: 0,
      message: "Queued for indexing",
    },
    createdAt: input.createdAt,
    startedAt: null,
    finishedAt: null,
    snapshotId: null,
    snapshotState: null,
    stale: false,
    fileCount: null,
    tsFileCount: null,
    csFileCount: null,
    diagnostics: [],
    warnings: [...input.configWarnings],
    error: null,
  });
}

export function createRunningJobRecord(
  current: IndexJobRecord,
  startedAt: string,
  executionMode: "worker" | "in-process",
): IndexJobRecord {
  return freezeRecord({
    ...current,
    status: "running",
    progressPercent: RUNNING_PROGRESS_PERCENT,
    progress: {
      phase: "inventory",
      completed: 0,
      total: 0,
      message: "Starting indexing job",
    },
    startedAt,
    executionMode,
  });
}

export function createFailedJobRecord(
  current: IndexJobRecord,
  finishedAt: string,
  code: string,
  message: string,
): IndexJobRecord {
  return freezeRecord({
    ...current,
    status: "failed",
    outcome: "failed",
    published: false,
    progress: {
      phase: "failed",
      completed: current.progress.completed,
      total: current.progress.total,
      message,
    },
    finishedAt,
    error: { code, message },
  });
}

export function createCompletedJobRecord(input: {
  readonly current: IndexJobRecord;
  readonly result: IndexRunResult | IndexWorkerResultSummary;
  readonly finishedAt: string;
  readonly executionMode: "worker" | "in-process";
  readonly configWarnings: readonly string[];
}): IndexJobRecord {
  const { current, result, finishedAt, executionMode, configWarnings } = input;
  const totalFiles = result.fileCount;
  const outcome = runOutcomeOf(result);
  const terminal = terminalViewOf(outcome, result);
  return freezeRecord({
    ...current,
    status: terminal.status,
    outcome,
    published: outcome === "published",
    progressPercent: terminal.status === "failed" ? current.progressPercent : 100,
    progress: {
      phase: terminal.phase,
      completed: totalFiles,
      total: totalFiles,
      message: terminal.message,
    },
    finishedAt,
    snapshotId: terminal.status === "failed" ? null : result.snapshotId,
    snapshotState: terminal.status === "failed" ? null : result.state,
    stale: result.stale,
    fileCount: result.fileCount,
    tsFileCount: result.tsFileCount,
    csFileCount: result.csFileCount,
    diagnostics: result.diagnostics,
    warnings: [...configWarnings, ...result.warnings],
    error: terminal.error,
    executionMode,
    ...(result.reanalyzedFiles === undefined
      ? {}
      : { reanalyzedFiles: result.reanalyzedFiles }),
    ...(result.cachedFiles === undefined ? {} : { cachedFiles: result.cachedFiles }),
    ...(result.earlyCutoffApplied === undefined
      ? {}
      : { earlyCutoffApplied: result.earlyCutoffApplied }),
  });
}
