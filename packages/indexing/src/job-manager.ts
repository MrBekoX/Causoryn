import type { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexingError } from "./errors.js";
import type {
  IndexProgressCallback,
  IndexProgressEvent,
  IndexRunResult,
  IndexService,
} from "./index-service.js";
import type { IndexWorkerResultSummary } from "./index-worker-core.js";
import {
  DEFAULT_MAX_JOBS,
  DEFAULT_MAX_PENDING_INDEX_JOBS,
  createCompletedJobRecord,
  createFailedJobRecord,
  createQueuedJobRecord,
  createRunningJobRecord,
  freezeRecord,
  isTerminalIndexJobStatus,
  progressPercentFromEvent,
  type IndexJobManagerOptions,
  type IndexJobMode,
  type IndexJobRecord,
} from "./job-model.js";
import {
  resolveWorkerEntry,
  runJobInWorkerThread,
  validateWorkerEntryPath,
} from "./job-worker-runner.js";

export {
  DEFAULT_MAX_PENDING_INDEX_JOBS,
  isTerminalIndexJobStatus,
  validateWorkerEntryPath,
};
export type {
  IndexJobError,
  IndexJobManagerOptions,
  IndexJobMode,
  IndexJobOutcome,
  IndexJobProgress,
  IndexJobRecord,
  IndexJobStatus,
} from "./job-model.js";

interface JobWaiter {
  readonly resolve: (record: IndexJobRecord) => void;
  readonly reject: (error: unknown) => void;
}

/**
 * IndexJobManager — snapshot iş yönetimi (TŞ v2.1 §10.2, sprint-2 B6).
 *
 * causoryn_refresh_index "Yeni snapshot işi" üretir; envanter → dil
 * adapter'ları → graph → snapshot pipeline'ı bir iş olarak SARMALANIR.
 * İşler kuyrukta sırayla (job başına bir iş, eşzamanlılık yok) boşalır ve
 * SQLite + worker giriş noktası mevcutsa `worker_threads` üzerinde yürür.
 */
export class IndexJobManager {
  private readonly indexService: IndexService;
  private readonly policy: WorkspaceAccessPolicy;
  private readonly clock: () => string;
  private readonly jobIdGenerator: () => string;
  private readonly scheduler: (task: () => void) => void;
  private readonly maxJobs: number;
  private readonly coalescePendingRefreshes: boolean;
  private readonly maxPendingJobs: number;
  private readonly workerDbPath: string | undefined;
  private readonly workerEntryPath: string | undefined;
  private readonly useWorkerThread: boolean;
  private readonly workerFixedClockIso: string | undefined;
  private readonly onProgressListener:
    | ((jobId: string, event: IndexProgressEvent) => void)
    | undefined;
  private readonly onWorkerReleased: IndexJobManagerOptions["onWorkerReleased"];
  private readonly onJobSettled: IndexJobManagerOptions["onJobSettled"];
  private readonly configWarnings: readonly string[];
  /** Sayaç tabanlı default jobId üretimi için monoton sayaç. */
  private counter = 0;

  /** jobId → kayıt; ekleme sırası = oluşturma sırası (FIFO evict için). */
  private readonly records = new Map<string, IndexJobRecord>();
  private readonly roots = new Map<string, string>();
  private readonly waiters = new Map<string, JobWaiter[]>();
  private readonly progressListeners = new Map<string, Set<IndexProgressCallback>>();
  private readonly queue: string[] = [];
  private draining = false;
  private lastJobId: string | undefined;
  /** Gives the active worker job up (close()): see runJobInWorkerThread. */
  private activeWorkerCancel: (() => void) | undefined;
  /** Stops lease tracking (main-thread heartbeat) of the active worker job. */
  private activeWorkerLeaseCleanup: ((release: boolean) => void) | undefined;
  private closed = false;

  constructor(options: IndexJobManagerOptions) {
    this.indexService = options.indexService;
    this.policy = options.policy;
    this.clock = options.clock;
    this.jobIdGenerator =
      options.jobIdGenerator ??
      (() => {
        this.counter += 1;
        return `job-${String(this.counter).padStart(6, "0")}`;
      });
    this.scheduler = options.scheduler ?? ((task) => setImmediate(task));
    this.maxJobs = options.maxJobs ?? DEFAULT_MAX_JOBS;
    this.coalescePendingRefreshes = options.coalescePendingRefreshes ?? true;
    const maxPendingJobs = options.maxPendingJobs ?? DEFAULT_MAX_PENDING_INDEX_JOBS;
    if (!Number.isInteger(maxPendingJobs) || maxPendingJobs < 1) {
      throw new IndexingError(
        "indexing/internal",
        `maxPendingJobs must be a positive integer: ${String(maxPendingJobs)}`,
      );
    }
    this.maxPendingJobs = maxPendingJobs;
    this.configWarnings = Object.freeze([...(options.configWarnings ?? [])]);
    this.workerDbPath = options.workerDbPath;
    this.workerEntryPath = options.workerEntryPath;
    this.useWorkerThread = options.useWorkerThread ?? true;
    this.workerFixedClockIso = options.workerFixedClockIso;
    this.onProgressListener = options.onProgress;
    this.onWorkerReleased = options.onWorkerReleased;
    this.onJobSettled = options.onJobSettled;
  }

  /**
   * Yeni snapshot işi başlatır. Yetkilendirme ve iş türü denetimi SENKRON
   * yapılır: reddedilen istek iş kaydı AÇMAZ ve IndexingError ile reddedilir.
   */
  refreshIndex(
    rootPath: string,
    input: {
      readonly mode: IndexJobMode;
      readonly scope?: string;
      readonly changeSet?: readonly string[];
      readonly onProgress?: IndexProgressCallback;
    },
  ): IndexJobRecord {
    if (this.closed) {
      throw new IndexingError(
        "indexing/internal",
        "IndexJobManager is closed; no new indexing jobs are accepted",
      );
    }
    if (input.mode !== "full" && input.mode !== "incremental") {
      throw new IndexingError(
        "indexing/unsupported-mode",
        `mode "${input.mode as string}" is not supported (full | incremental)`,
      );
    }
    if (input.scope !== undefined) {
      throw new IndexingError(
        "indexing/unsupported-mode",
        "scoped re-indexing (scope) is not supported; use mode=full or mode=incremental",
      );
    }
    const decision = this.policy.authorizeRoot(rootPath);
    if (!decision.allowed) {
      throw new IndexingError(
        "indexing/root-not-authorized",
        `root is not authorized (${decision.code}): ${decision.reason}`,
      );
    }

    if (this.coalescePendingRefreshes) {
      const pendingJobId = this.findQueuedJob(rootPath, input.mode);
      if (pendingJobId !== undefined) {
        return this.coalesceInto(pendingJobId, input.changeSet, input.onProgress);
      }
    }
    if (this.queue.length >= this.maxPendingJobs) {
      throw new IndexingError(
        "indexing/limit-exceeded",
        `indexing queue is full (${String(this.queue.length)} pending job(s), limit ${String(this.maxPendingJobs)}); wait for a queued job to finish before requesting another refresh`,
      );
    }

    const jobId = this.jobIdGenerator();
    const record = createQueuedJobRecord({
      jobId,
      mode: input.mode,
      changeSet: input.changeSet,
      createdAt: this.clock(),
      configWarnings: this.configWarnings,
    });
    this.records.set(jobId, record);
    this.roots.set(jobId, rootPath);
    if (input.onProgress !== undefined) {
      this.subscribeProgress(jobId, input.onProgress);
    }
    this.lastJobId = jobId;
    this.evictOverflow();
    this.enqueue(jobId);
    return this.records.get(jobId) as IndexJobRecord;
  }

  /** Subscribes to live structured progress updates for `jobId`; returns an unsubscribe function. */
  subscribeProgress(
    jobId: string,
    listener: IndexProgressCallback,
  ): () => void {
    if (this.closed) {
      return () => {};
    }
    let set = this.progressListeners.get(jobId);
    if (set === undefined) {
      set = new Set<IndexProgressCallback>();
      this.progressListeners.set(jobId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set !== undefined && set.size === 0) {
        this.progressListeners.delete(jobId);
      }
    };
  }

  /** jobId ile iş kaydı; bilinmeyen/düşen kimlikte undefined. */
  status(jobId: string): IndexJobRecord | undefined {
    return this.records.get(jobId);
  }

  /** En son başlatılan iş kaydı; hiç iş başlamadıysa undefined. */
  latest(): IndexJobRecord | undefined {
    return this.lastJobId === undefined
      ? undefined
      : this.records.get(this.lastJobId);
  }

  /** Güncel iş kayıtları (oluşturma sırasıyla). */
  jobs(): readonly IndexJobRecord[] {
    return [...this.records.values()];
  }

  /** İş terminal duruma (done/reused/failed) gelene dek bekler; bilinmeyen jobId reddeder. */
  waitForJob(jobId: string): Promise<IndexJobRecord> {
    const existing = this.records.get(jobId);
    if (existing === undefined) {
      return Promise.reject(new Error(`unknown jobId: ${jobId}`));
    }
    if (isTerminalIndexJobStatus(existing.status)) {
      return Promise.resolve(existing);
    }
    return new Promise<IndexJobRecord>((resolve, reject) => {
      const list = this.waiters.get(jobId) ?? [];
      list.push({ resolve, reject });
      this.waiters.set(jobId, list);
    });
  }

  /**
   * Shuts down the job manager idempotently: cancels queued and in-flight jobs,
   * sets the active worker's shared cancel flag before releasing its lease, and
   * settles pending waiters cleanly.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;

    const cancelWorker = this.activeWorkerCancel;
    this.activeWorkerCancel = undefined;
    // Cancel first: the worker's shared cancel flag must be set before its
    // lease is released (a cancelled job then never publishes).
    cancelWorker?.();
    const leaseCleanup = this.activeWorkerLeaseCleanup;
    this.activeWorkerLeaseCleanup = undefined;
    leaseCleanup?.(true);

    const cancelledMessage = "Indexing job cancelled: job manager closed";
    const cancelJob = (jobId: string): void => {
      const current = this.records.get(jobId);
      if (current !== undefined && !isTerminalIndexJobStatus(current.status)) {
        this.records.set(
          jobId,
          createFailedJobRecord(current, this.clock(), "indexing/internal", cancelledMessage),
        );
      }
      this.settle(jobId);
    };

    const pendingQueued = this.queue.splice(0);
    for (const queuedJobId of pendingQueued) {
      cancelJob(queuedJobId);
    }
    for (const [jobId, record] of this.records) {
      if (record.status === "queued" || record.status === "running") {
        cancelJob(jobId);
      }
    }
    for (const jobId of [...this.waiters.keys()]) {
      this.settle(jobId);
    }
    this.waiters.clear();
    this.progressListeners.clear();
  }

  /** Oldest job still waiting in the queue for the same root and mode. */
  private findQueuedJob(rootPath: string, mode: IndexJobMode): string | undefined {
    for (const jobId of this.queue) {
      const record = this.records.get(jobId);
      if (
        record !== undefined &&
        record.status === "queued" &&
        record.mode === mode &&
        this.roots.get(jobId) === rootPath
      ) {
        return jobId;
      }
    }
    return undefined;
  }

  /** Merges one refresh request into a queued job and returns its updated record. */
  private coalesceInto(
    jobId: string,
    changeSet: readonly string[] | undefined,
    onProgress: IndexProgressCallback | undefined,
  ): IndexJobRecord {
    const current = this.records.get(jobId) as IndexJobRecord;
    const merged = Object.freeze(
      [...new Set([...current.changeSet, ...(changeSet ?? [])])].sort(),
    );
    const updated = freezeRecord({
      ...current,
      changeSet: merged,
      coalescedRequests: (current.coalescedRequests ?? 0) + 1,
    });
    this.records.set(jobId, updated);
    if (onProgress !== undefined) {
      this.subscribeProgress(jobId, onProgress);
    }
    return updated;
  }

  private enqueue(jobId: string): void {
    if (this.closed) return;
    this.queue.push(jobId);
    if (this.draining) return;
    this.draining = true;
    this.scheduler(() => {
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    try {
      while (!this.closed && this.queue.length > 0) {
        const jobId = this.queue.shift() as string;
        try {
          await this.runJob(jobId);
        } catch (error) {
          if (!this.closed) {
            this.failSafely(jobId, error);
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private emitProgress(jobId: string, event: IndexProgressEvent): void {
    if (this.closed) return;
    const existing = this.records.get(jobId);
    if (existing !== undefined && existing.status === "running") {
      const updated = freezeRecord({
        ...existing,
        progressPercent: progressPercentFromEvent(event, existing.progressPercent),
        progress: {
          phase: event.phase,
          completed: event.completed,
          total: event.total,
          message: event.message,
        },
      });
      this.records.set(jobId, updated);
    }
    try {
      this.onProgressListener?.(jobId, event);
    } catch {
      // Listener errors must never crash the indexing job queue.
    }
    const perJob = this.progressListeners.get(jobId);
    if (perJob !== undefined) {
      for (const listener of perJob) {
        try {
          listener(event);
        } catch {
          // Listener errors must never crash the indexing job queue.
        }
      }
    }
  }

  private async runJob(jobId: string): Promise<void> {
    if (this.closed) return;
    const current = this.records.get(jobId);
    const rootPath = this.roots.get(jobId);
    if (current === undefined || rootPath === undefined) return;

    const serviceConfig = this.useWorkerThread
      ? this.indexService.getWorkerConfig()
      : undefined;
    const effectiveDbPath = this.workerDbPath ?? serviceConfig?.dbPath;
    const workerEntry =
      this.useWorkerThread &&
      effectiveDbPath !== undefined &&
      serviceConfig !== undefined
        ? resolveWorkerEntry(this.workerEntryPath, import.meta.url)
        : undefined;
    const executionMode: "worker" | "in-process" =
      workerEntry !== undefined &&
      effectiveDbPath !== undefined &&
      serviceConfig !== undefined
        ? "worker"
        : "in-process";

    const running = createRunningJobRecord(current, this.clock(), executionMode);
    this.records.set(jobId, running);

    let result: IndexRunResult | IndexWorkerResultSummary;
    try {
      if (
        executionMode === "worker" &&
        workerEntry !== undefined &&
        effectiveDbPath !== undefined &&
        serviceConfig !== undefined
      ) {
        result = await runJobInWorkerThread({
          jobId,
          rootPath,
          running,
          workerEntry,
          dbPath: effectiveDbPath,
          serviceConfig,
          workerFixedClockIso: this.workerFixedClockIso,
          hooks: {
            isClosed: () => this.closed,
            onProgress: (event) => this.emitProgress(jobId, event),
            onWorkerReleased: this.onWorkerReleased,
            startExternalLeaseHeartbeat: (leaseId) =>
              this.indexService.startExternalLeaseHeartbeat(leaseId),
            recoverOrphanBuildsNow: () => this.indexService.recoverOrphanBuildsNow(),
            setActiveWorkerCancel: (fn) => {
              this.activeWorkerCancel = fn;
            },
            getActiveWorkerCancel: () => this.activeWorkerCancel,
            setActiveWorkerLeaseCleanup: (fn) => {
              this.activeWorkerLeaseCleanup = fn;
            },
            getActiveWorkerLeaseCleanup: () => this.activeWorkerLeaseCleanup,
          },
        });
        if (this.closed) return;
        this.indexService.syncRunCountFromRepository();
      } else {
        const onProgress: IndexProgressCallback = (event) => {
          this.emitProgress(jobId, event);
        };
        result =
          running.mode === "incremental"
            ? await this.indexService.runIncrementalIndexAsync(
                rootPath,
                running.changeSet,
                { onProgress },
              )
            : await this.indexService.runIndexAsync(rootPath, { onProgress });
        if (this.closed) return;
      }
    } catch (error) {
      if (this.closed) return;
      const code = error instanceof IndexingError ? error.code : "indexing/internal";
      const message = error instanceof Error ? error.message : String(error);
      const latestBeforeFail = this.records.get(jobId) ?? running;
      this.records.set(
        jobId,
        createFailedJobRecord(latestBeforeFail, this.clock(), code, message),
      );
      this.progressListeners.delete(jobId);
      this.settle(jobId);
      this.evictOverflow();
      return;
    }

    const latestBeforeDone = this.records.get(jobId) ?? running;
    const done = createCompletedJobRecord({
      current: latestBeforeDone,
      result,
      finishedAt: this.clock(),
      executionMode,
      configWarnings: this.configWarnings,
    });
    this.records.set(jobId, done);
    this.progressListeners.delete(jobId);
    this.settle(jobId);
    this.evictOverflow();
  }

  private failSafely(jobId: string, error: unknown): void {
    const current = this.records.get(jobId);
    if (current !== undefined) {
      const message = error instanceof Error ? error.message : String(error);
      this.records.set(
        jobId,
        createFailedJobRecord(current, this.clock(), "indexing/internal", message),
      );
    }
    this.progressListeners.delete(jobId);
    this.settle(jobId);
    this.evictOverflow();
  }

  /** Bekleyen waiter'ları terminal kayıtla çözer. */
  private settle(jobId: string): void {
    const record = this.records.get(jobId);
    if (record !== undefined && isTerminalIndexJobStatus(record.status)) {
      try {
        this.onJobSettled?.(record);
      } catch {
        // A listener bug must not fail the job or the queue.
      }
    }
    const list = this.waiters.get(jobId);
    if (list === undefined) return;
    this.waiters.delete(jobId);
    for (const waiter of list) {
      if (record === undefined) {
        waiter.reject(new Error(`job record was lost: ${jobId}`));
      } else {
        waiter.resolve(record);
      }
    }
  }

  /** maxJobs aşımında en eski TERMINAL kaydı FIFO düşürür (güvenlik bulgusu 5). */
  private evictOverflow(): void {
    while (this.records.size > this.maxJobs) {
      let oldestTerminal: string | undefined;
      for (const [jobId, record] of this.records) {
        if (isTerminalIndexJobStatus(record.status)) {
          oldestTerminal = jobId;
          break;
        }
      }
      if (oldestTerminal === undefined) break;
      const jobId = oldestTerminal;
      this.records.delete(jobId);
      this.roots.delete(jobId);
      const list = this.waiters.get(jobId);
      if (list !== undefined) {
        this.waiters.delete(jobId);
        for (const waiter of list) {
          waiter.reject(new Error(`job record was evicted (maxJobs limit): ${jobId}`));
        }
      }
    }
  }
}
