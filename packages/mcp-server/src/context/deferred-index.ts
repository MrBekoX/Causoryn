import type { GraphRepository } from "@causoryn/domain/ports";
import {
  isTerminalIndexJobStatus,
  type IndexJobManager,
  type IndexJobStatus,
  type IndexService,
} from "@causoryn/indexing";

import type { CausorynServerConfig } from "../config.js";
import type {
  ActiveIndexJobInfo,
  ContextOverrides,
  WaitForInitialIndexOptions,
} from "./types.js";

export interface DeferredIndexControllerDeps {
  readonly config: CausorynServerConfig;
  readonly overrides: ContextOverrides;
  readonly repository: GraphRepository;
  readonly indexService: IndexService;
  readonly jobManager: IndexJobManager;
  readonly logger: (message: string) => void;
}

export interface DeferredIndexController {
  readonly startDeferredIndex: () => void;
  readonly waitForInitialIndex: (
    timeoutOrOptions?: number | WaitForInitialIndexOptions,
  ) => Promise<void>;
  readonly getActiveIndexJob: () => ActiveIndexJobInfo | null;
  /** True once the workspace has a published snapshot (a cheap metadata check). */
  readonly hasPublishedSnapshot: () => boolean;
}

/**
 * Runs synchronous boot indexing when `autoIndex` is enabled and not deferred,
 * and returns the deferred background index starter, active job inspector, and
 * bounded initial-index waiter bound to the same `IndexJobManager`.
 */
export function createDeferredIndexController(
  deps: DeferredIndexControllerDeps,
): DeferredIndexController {
  const { config, overrides, repository, indexService, jobManager, logger } = deps;

  let initialBootJobId: string | undefined;
  let deferredBootRoot: string | undefined;
  if (config.autoIndex && config.allowRoots.length > 0) {
    if (overrides.deferAutoIndex === true) {
      deferredBootRoot = config.allowRoots[0] as string;
    } else {
      const existing =
        overrides.repository === undefined && config.storage.dataDbPath !== undefined
          ? repository.getLatestPublished(config.workspaceId)
          : undefined;
      if (existing !== undefined) {
        logger(
          `persistent index loaded: workspace=${config.workspaceId} snapshot=${existing.snapshot.meta.id} state=${existing.snapshot.meta.state}`,
        );
      } else {
        const run = indexService.runIndex(config.allowRoots[0] as string);
        logger(
          `index ready: workspace=${config.workspaceId} snapshot=${run.snapshotId} files=${String(run.fileCount)} state=${run.state}`,
        );
      }
    }
  }

  const hasPublishedSnapshotFast = (): boolean => {
    const maybeMeta = (
      repository as unknown as {
        getLatestSnapshotMeta?: (wsId: string) => unknown;
      }
    ).getLatestSnapshotMeta;
    if (typeof maybeMeta === "function") {
      return maybeMeta.call(repository, config.workspaceId) !== undefined;
    }
    return repository.getLatestPublished(config.workspaceId) !== undefined;
  };

  const getActiveIndexJob = (): ActiveIndexJobInfo | null => {
    const jobs = jobManager.jobs();
    for (let i = jobs.length - 1; i >= 0; i -= 1) {
      const job = jobs[i];
      if (job !== undefined && (job.status === "running" || job.status === "queued")) {
        return {
          jobId: job.jobId,
          status: job.status,
          progressPercent: job.progressPercent,
          phase: job.progress?.phase ?? (job.status === "queued" ? "queued" : "indexing"),
        };
      }
    }
    return null;
  };

  const startDeferredIndex = (): void => {
    if (deferredBootRoot === undefined || initialBootJobId !== undefined) return;
    const rootToIndex = deferredBootRoot;
    deferredBootRoot = undefined;
    try {
      if (
        overrides.repository === undefined &&
        config.storage.dataDbPath !== undefined &&
        hasPublishedSnapshotFast()
      ) {
        // Warm start: never block; verify freshness in the background.
        const freshnessJob = jobManager.refreshIndex(rootToIndex, { mode: "incremental" });
        logger(
          `persistent index loaded: workspace=${config.workspaceId}; background freshness check started (jobId=${freshnessJob.jobId})`,
        );
        return;
      }
      const bootJob = jobManager.refreshIndex(rootToIndex, { mode: "full" });
      initialBootJobId = bootJob.jobId;
      logger(
        `background initial index started: workspace=${config.workspaceId} jobId=${bootJob.jobId}`,
      );
    } catch (error) {
      logger(
        `background initial index failed to start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const waitForInitialIndex = async (
    timeoutOrOptions: number | WaitForInitialIndexOptions = 15_000,
  ): Promise<void> => {
    const opts: WaitForInitialIndexOptions =
      typeof timeoutOrOptions === "number"
        ? { timeoutMs: timeoutOrOptions }
        : timeoutOrOptions;
    // Warm start fast-path: if a published snapshot already exists, serve immediately.
    if (hasPublishedSnapshotFast()) {
      return;
    }
    startDeferredIndex();
    if (hasPublishedSnapshotFast()) {
      return;
    }
    const targetJobId = initialBootJobId ?? getActiveIndexJob()?.jobId;
    if (targetJobId === undefined) return;
    const initialRecord = jobManager.status(targetJobId);
    if (initialRecord === undefined || isTerminalIndexJobStatus(initialRecord.status)) {
      return;
    }
    if (opts.signal?.aborted) return;

    const rawTimeout = opts.timeoutMs;
    const boundedMs =
      rawTimeout !== undefined && Number.isFinite(rawTimeout) && rawTimeout >= 0
        ? rawTimeout
        : 15_000;

    const emitProgress = async (
      status: IndexJobStatus,
      progress: number,
      message: string,
      phase?: string,
    ): Promise<void> => {
      if (opts.onProgress === undefined) return;
      try {
        await opts.onProgress({
          jobId: targetJobId,
          status,
          ...(phase === undefined ? {} : { phase }),
          progress,
          total: 100,
          message,
        });
      } catch {
        // Ignore progress consumer failures.
      }
    };

    const formatPhaseMessage = (
      phase: string,
      detail: string | undefined,
      percent: number,
    ): string => {
      if (detail !== undefined && detail.length > 0) {
        return `[${phase}] ${detail}`;
      }
      return `[${phase}] Indexing workspace (${String(percent)}%)`;
    };

    let lastStatus: IndexJobStatus = initialRecord.status;
    let lastProgress: number = initialRecord.progressPercent;
    let lastPhase: string = initialRecord.progress?.phase ?? initialRecord.status;

    if (boundedMs === 0) {
      await emitProgress(
        lastStatus,
        lastProgress,
        formatPhaseMessage(lastPhase, initialRecord.progress?.message, lastProgress),
        lastPhase,
      );
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribeProgress: (() => void) | undefined;
    let abortCleanup: (() => void) | undefined;
    let completed = false;
    const pendingProgress = new Set<Promise<void>>();
    const scheduleProgress = (promise: Promise<void>): void => {
      pendingProgress.add(promise);
      void promise.finally(() => {
        pendingProgress.delete(promise);
      });
    };

    try {
      if (
        opts.onProgress !== undefined &&
        typeof (jobManager as { subscribeProgress?: unknown }).subscribeProgress === "function"
      ) {
        unsubscribeProgress = jobManager.subscribeProgress(targetJobId, (event) => {
          const snap = jobManager.status(targetJobId);
          const status: IndexJobStatus =
            snap?.status ??
            (event.phase === "done"
              ? "done"
              : event.phase === "reused"
                ? "reused"
                : event.phase === "failed"
                  ? "failed"
                  : event.phase === "queued"
                    ? "queued"
                    : "running");
          const progress = snap?.progressPercent ?? lastProgress;
          lastStatus = status;
          lastProgress = progress;
          lastPhase = event.phase;
          scheduleProgress(
            emitProgress(
              status,
              progress,
              formatPhaseMessage(event.phase, event.message, progress),
              event.phase,
            ),
          );
        });
      }

      await emitProgress(
        lastStatus,
        lastProgress,
        formatPhaseMessage(lastPhase, initialRecord.progress?.message, lastProgress),
        lastPhase,
      );

      const racers: Promise<void>[] = [
        jobManager.waitForJob(targetJobId).then(
          () => {
            completed = true;
          },
          () => {
            completed = true;
          },
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, boundedMs);
          timer.unref();
        }),
      ];
      if (opts.signal !== undefined) {
        const signal = opts.signal;
        if (signal.aborted) {
          return;
        }
        racers.push(
          new Promise<void>((resolve) => {
            const onAbort = (): void => resolve();
            signal.addEventListener("abort", onAbort, { once: true });
            abortCleanup = () => signal.removeEventListener("abort", onAbort);
          }),
        );
      }
      await Promise.race(racers);
      if (pendingProgress.size > 0) {
        let flushTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all([...pendingProgress]),
            new Promise<void>((resolve) => {
              flushTimer = setTimeout(resolve, 50);
              flushTimer.unref();
            }),
          ]);
        } finally {
          if (flushTimer !== undefined) clearTimeout(flushTimer);
        }
      }
      if (completed) {
        const finalRecord = jobManager.status(targetJobId);
        const finalPhase = finalRecord?.progress?.phase ?? finalRecord?.status;
        if (
          finalRecord !== undefined &&
          (finalRecord.status !== lastStatus ||
            finalRecord.progressPercent !== lastProgress ||
            finalPhase !== lastPhase)
        ) {
          await emitProgress(
            finalRecord.status,
            finalRecord.progressPercent,
            finalRecord.status === "done"
              ? `[${finalPhase ?? "done"}] Workspace indexing complete`
              : finalRecord.status === "reused"
                ? `[${finalPhase ?? "reused"}] Workspace index is current; no new snapshot was published`
                : `[${finalPhase ?? finalRecord.status}] Workspace indexing ${finalRecord.status}`,
            finalPhase,
          );
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      unsubscribeProgress?.();
      abortCleanup?.();
    }
  };

  return {
    startDeferredIndex,
    waitForInitialIndex,
    getActiveIndexJob,
    hasPublishedSnapshot: hasPublishedSnapshotFast,
  };
}
