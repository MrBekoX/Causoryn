import { GraphRepositoryError } from "@causoryn/domain/ports";
import type { CompareContentSet } from "@causoryn/graph";
import {
  buildInputNotesOf,
  IndexingError,
  InventoryAnalysisWorkerError,
  runInventoryAnalysisInWorker,
} from "@causoryn/indexing";

import { abortReasonToError, currentCallSignal, throwIfCallCancelled } from "../call-scope.js";
import { resolveDefaultWorkerEntryPath } from "../composition/index.js";
import type { ServiceDeps } from "../tools/shared/service-deps.js";
import { readCommitBuildInputs } from "./commit-build-inputs.js";
import { collectCommitInventory } from "./commit-inventory.js";
import {
  COMMIT_SHA_PATTERN,
  CommitAnalysisLimitError,
  degradedWorkersOf,
  HISTORY_MAX_COMMIT_BYTES_ENV,
  HistoryBudgetError,
  MAX_TIMER_MS,
  type CommitAnalysisMeter,
  type CommitContentAnalysis,
} from "./types.js";

/** Worker entry replacing the index worker of fresh analyses (test seam). */
let analysisWorkerEntryOverride: string | undefined;

/**
 * Replaces the worker entry that fresh commit analyses run in (a test seam,
 * like setGitProcessRunnerForTesting); undefined restores the index worker.
 */
export function setHistoryAnalysisWorkerEntryForTesting(entryPath: string | undefined): void {
  analysisWorkerEntryOverride = entryPath;
}

/** The point's limit error for a worker that produced no result (details go to the log). */
function workerFailureError(
  deps: ServiceDeps,
  commitSha: string,
  error: InventoryAnalysisWorkerError,
  heapMb: number,
): HistoryBudgetError {
  deps.logger(`history: the analysis worker of commit ${commitSha} produced no result (${error.failure}): ${error.message}`);
  if (error.failure === "out-of-memory") {
    return new HistoryBudgetError(
      "analysis-memory-exceeded",
      `the analysis worker reached its heap limit of ${String(heapMb)} MiB, derived from ${HISTORY_MAX_COMMIT_BYTES_ENV}; raise ${HISTORY_MAX_COMMIT_BYTES_ENV} to give the analysis more memory`,
    );
  }
  return new HistoryBudgetError(
    "analysis-worker-failed",
    error.failure === "unavailable"
      ? "the analysis worker could not be started (see the server log)"
      : "the analysis worker stopped without a result (see the server log); run the tool again",
  );
}

/**
 * A fresh analysis slot is given back at the latest this long after its
 * analysis ended, even when the worker thread of a failed analysis has not
 * exited yet (logged); a thread blocked in a synchronous call normally exits
 * well within it (a cargo probe times out after 15 s).
 */
const WORKER_RELEASE_MAX_WAIT_MS = 60_000;

/**
 * Analyzes `commitSha` from its git objects within the budget of `meter`:
 * the inventory is read on this thread, the scratch index runs in the index
 * worker's inventory analysis mode (runInventoryAnalysisInWorker) with
 * `meter.workerHeapMb` as its heap limit. The worker is stopped at the
 * deadline (a timer, and a check at each of its progress messages), its
 * sidecar processes included. Throws GraphRepositoryError (git reads),
 * IndexingError (analysis), CommitAnalysisLimitError or HistoryBudgetError
 * (a byte budget, the deadline, or a worker that ran out of memory, crashed
 * or exited); the caller decides how a failure is reported.
 *
 * `holdSlotUntil` is called (before the worker starts) with a promise that
 * resolves once the analysis no longer occupies a worker thread: right away
 * for a worker that answered, but for a failed or stopped one only when its
 * thread has exited, which can be after this function has thrown (a thread
 * blocked in a synchronous call cannot be stopped before it returns), at
 * the latest WORKER_RELEASE_MAX_WAIT_MS after. The caller keeps its analysis
 * slot until then.
 */
export async function analyzeCommitContentSet(
  deps: ServiceDeps,
  workspaceId: string,
  canonicalRoot: string,
  commitSha: string,
  meter: CommitAnalysisMeter,
  holdSlotUntil?: (threadReleased: Promise<void>) => void,
): Promise<CommitContentAnalysis> {
  if (!COMMIT_SHA_PATTERN.test(commitSha)) {
    throw new GraphRepositoryError("compare/invalid-ref", `not a canonical commit SHA: ${commitSha}`);
  }
  const maxFiles = deps.config.index.maxFiles;
  const inventory = await collectCommitInventory(deps, canonicalRoot, commitSha, maxFiles, meter);
  // A call cancelled (or out of budget) while its inventory was read starts no worker.
  throwIfCallCancelled();
  meter.checkDeadline();
  // The build files the analyzers read (project files, package.json) come from the commit too.
  const buildInputs = await readCommitBuildInputs({
    canonicalRoot,
    commitSha,
    candidates: inventory.buildInputPaths,
    inventory: inventory.entries,
    meter,
  });
  throwIfCallCancelled();
  meter.checkDeadline();
  const fileCount = inventory.entries.length;
  const heapMb = meter.workerHeapMb;
  const controller = new AbortController();
  const stop = (error: HistoryBudgetError): void => {
    if (!controller.signal.aborted) controller.abort(error);
  };
  const timer = setTimeout(() => {
    stop(meter.expiredError());
  }, Math.min(MAX_TIMER_MS, Math.ceil(meter.remainingMs())));
  // The tool call's own cancellation (client cancel, closed connection, call
  // budget) stops the worker the same way the analysis deadline does; the run
  // then rejects with the call's reason and the caller rethrows it.
  const callSignal = currentCallSignal();
  const onCallAbort = (): void => {
    if (!controller.signal.aborted) controller.abort(abortReasonToError(callSignal?.reason));
  };
  callSignal?.addEventListener("abort", onCallAbort, { once: true });
  if (callSignal?.aborted === true) onCallAbort();
  deps.logger(
    `history: analyzing commit ${commitSha} in a worker thread (${String(fileCount)} file(s), heap limit ${String(heapMb)} MiB)`,
  );
  let threadReleased = false;
  let markThreadReleased!: () => void;
  const released = new Promise<void>((resolve) => {
    markThreadReleased = (): void => {
      threadReleased = true;
      resolve();
    };
  });
  holdSlotUntil?.(released);
  const workerEntryPath = analysisWorkerEntryOverride ?? resolveDefaultWorkerEntryPath();
  let result: Awaited<ReturnType<typeof runInventoryAnalysisInWorker>>;
  try {
    result = await runInventoryAnalysisInWorker(
      {
        workspaceId,
        rootPath: canonicalRoot,
        policyConfig: deps.policy.config,
        limits: { maxFiles },
        entries: inventory.entries,
        buildInputs: buildInputs.files,
        fixedClockIso: deps.clock(),
      },
      {
        maxHeapMb: heapMb,
        signal: controller.signal,
        // Phase boundaries of the scratch index (also an injected clock's deadline).
        onProgress: () => {
          const error = meter.deadlineError();
          if (error !== undefined) stop(error);
        },
        ...(workerEntryPath === undefined ? {} : { workerEntryPath }),
        onWorkerReleased: ({ orphanedSidecarPids }) => {
          if (orphanedSidecarPids.length > 0) {
            deps.logger(
              `history: the analysis worker of commit ${commitSha} left ${String(orphanedSidecarPids.length)} sidecar process(es) running; they were killed (pid ${orphanedSidecarPids.join(", ")})`,
            );
          }
          markThreadReleased();
        },
      },
    );
  } catch (error) {
    if (error instanceof InventoryAnalysisWorkerError) throw workerFailureError(deps, commitSha, error, heapMb);
    throw error;
  } finally {
    clearTimeout(timer);
    callSignal?.removeEventListener("abort", onCallAbort);
    if (!threadReleased) {
      const bound = setTimeout(() => {
        deps.logger(
          `history: the analysis worker of commit ${commitSha} has not exited ${String(WORKER_RELEASE_MAX_WAIT_MS)} ms after its analysis ended; its analysis slot is released anyway`,
        );
        markThreadReleased();
      }, WORKER_RELEASE_MAX_WAIT_MS);
      bound.unref();
      void released.then(() => {
        clearTimeout(bound);
      });
    }
  }
  const contentSet = JSON.parse(result.contentSetJson) as CompareContentSet;
  const degradedWorkers = degradedWorkersOf(result.analyzerFingerprint);
  const buildInputNotes = buildInputNotesOf([...buildInputs.notes, ...result.buildInputNotes]);
  deps.logger(
    `history: commit ${commitSha} analyzed from git objects: ${String(fileCount)} file(s), state ${result.state}, ${String(result.warningCount)} warning(s)${degradedWorkers.length === 0 ? "" : `, worker(s) that could not run: ${degradedWorkers.join(", ")}`}`,
  );
  return {
    contentSet,
    state: result.state,
    fileCount,
    skippedFiles: inventory.skippedFiles,
    degradedWorkers,
    buildInputNotes,
  };
}

/** Client-safe failure reason (details go to the server log). */
export function describeCommitAnalysisFailure(error: unknown): string {
  if (error instanceof CommitAnalysisLimitError) return error.message;
  if (error instanceof IndexingError) {
    return error.code === "indexing/limit-exceeded"
      ? error.message
      : `${error.code} (see the server log)`;
  }
  if (error instanceof GraphRepositoryError) {
    return error.code === "compare/tree-too-large"
      ? "the commit tree is too large to list"
      : `${error.code} (see the server log)`;
  }
  return "unexpected error (see the server log)";
}
