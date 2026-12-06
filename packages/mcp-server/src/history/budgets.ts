import os from "node:os";

import type { ServiceDeps } from "../tools/shared/service-deps.js";
import {
  DEFAULT_HISTORY_CACHE_QUOTA,
  DEFAULT_HISTORY_RESOURCE_LIMITS,
  HISTORY_ANALYSIS_BUDGET_ENV,
  HISTORY_BUSY_WAIT_MS_ENV,
  HISTORY_CACHE_MAX_BYTES_ENV,
  HISTORY_CACHE_MAX_ENTRIES_ENV,
  HISTORY_MAX_ANALYSIS_MS_ENV,
  HISTORY_MAX_COMMIT_BYTES_ENV,
  HISTORY_MAX_CONCURRENT_ENV,
  HISTORY_MAX_REQUEST_BYTES_ENV,
  HISTORY_MAX_REQUEST_MS_ENV,
  HistoryBudgetError,
  MAX_TIMER_MS,
  type CommitAnalysisMeter,
  type HistoryCacheQuota,
  type HistoryResourceLimits,
} from "./types.js";

const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;
const NON_NEGATIVE_INTEGER_PATTERN = /^(?:0|[1-9][0-9]*)$/;

/** Timeout of one git process when the deadline is further away (the git helpers' default). */
const GIT_PROCESS_TIMEOUT_MS = 15_000;
/** Calls that may wait for an analysis slot at the same time; more are busy at once. */
const MAX_WAITING_ANALYSES = 16;

/** Heap of the analysis worker without any source text (the analyzers and their libraries). */
const WORKER_BASE_HEAP_MB = 256;
/** Additional worker heap per MiB of the per-commit source text budget. */
const WORKER_HEAP_MB_PER_SOURCE_MIB = 24;
/**
 * Hard ceiling of the analysis worker heap (MiB), whatever the per-commit
 * budget: 8 GiB is far above what the default budget needs (1024 MiB) and
 * keeps a mistyped CAUSORYN_HISTORY_MAX_COMMIT_BYTES from asking V8 for an
 * absurd heap.
 */
export const HISTORY_ANALYSIS_WORKER_MAX_HEAP_MB = 8192;
/**
 * Share of the machine's memory (`os.totalmem()`) the analysis worker heap
 * may take at most: the rest is left for the MCP server's main thread (which
 * holds the accepted source text too) and the rest of the machine.
 */
const WORKER_MAX_HEAP_SHARE_OF_TOTAL_MEMORY = 0.5;
const MIB = 1024 * 1024;

/**
 * An integer setting from the environment; unset or empty keeps `fallback`,
 * an invalid value is logged and ignored (the same handling for every
 * `CAUSORYN_HISTORY_*` setting).
 */
function readIntegerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  kind: "positive" | "non-negative",
  logger: (message: string) => void,
): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw.length === 0) return fallback;
  const pattern = kind === "positive" ? POSITIVE_INTEGER_PATTERN : NON_NEGATIVE_INTEGER_PATTERN;
  const parsed = pattern.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    logger(`history: ${name} must be a ${kind} integer; ignoring ${JSON.stringify(raw)} and using ${String(fallback)}`);
    return fallback;
  }
  return parsed;
}

/**
 * Fresh analyses one call may run: the context override (test seam; 0
 * disables fresh analysis), then `CAUSORYN_HISTORY_MAX_ANALYSES` (positive
 * integer; an invalid value is logged and ignored), then the tool default.
 */
export function resolveHistoryAnalysisBudget(
  deps: Pick<ServiceDeps, "historyMaxFreshAnalyses" | "logger">,
  toolDefault: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (deps.historyMaxFreshAnalyses !== undefined) return deps.historyMaxFreshAnalyses;
  return readIntegerEnv(env, HISTORY_ANALYSIS_BUDGET_ENV, toolDefault, "positive", deps.logger);
}

/** Resource limits from the `CAUSORYN_HISTORY_*` settings over the defaults. */
export function resolveHistoryResourceLimits(
  logger: (message: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): HistoryResourceLimits {
  const defaults = DEFAULT_HISTORY_RESOURCE_LIMITS;
  const positive = (name: string, fallback: number): number =>
    readIntegerEnv(env, name, fallback, "positive", logger);
  return {
    maxCommitBytes: positive(HISTORY_MAX_COMMIT_BYTES_ENV, defaults.maxCommitBytes),
    maxRequestBytes: positive(HISTORY_MAX_REQUEST_BYTES_ENV, defaults.maxRequestBytes),
    maxAnalysisMs: positive(HISTORY_MAX_ANALYSIS_MS_ENV, defaults.maxAnalysisMs),
    maxRequestMs: positive(HISTORY_MAX_REQUEST_MS_ENV, defaults.maxRequestMs),
    maxConcurrentAnalyses: positive(HISTORY_MAX_CONCURRENT_ENV, defaults.maxConcurrentAnalyses),
    busyWaitMs: readIntegerEnv(env, HISTORY_BUSY_WAIT_MS_ENV, defaults.busyWaitMs, "non-negative", logger),
  };
}

/**
 * Slack added on top of the history request deadline when deriving the call
 * budget: the time a call needs after its own deadline to build and return the
 * partial answer (pending points as `unanalyzed`, the cache write).
 */
export const HISTORY_CALL_BUDGET_MARGIN_MS = 15_000;

/**
 * Wall-clock budget the server-wide call limiter gives a history analysis call.
 * The history subsystem enforces its own deadlines and answers a partial
 * envelope when one is reached: the request deadline (`maxRequestMs`, which
 * already includes the wait for an analysis slot) plus a margin to build that
 * answer. The call budget must never be shorter than that, or the limiter would
 * turn the designed partial answer into a non-retryable LIMIT_EXCEEDED; the
 * server uses `max(callBudgetMs, this)` for the history tools. `busyWaitMs` is
 * added as well, so raising CAUSORYN_HISTORY_BUSY_WAIT_MS never makes the
 * outer budget the binding one.
 *
 * A call first waits for the first index (`indexWaitMs`, CAUSORYN_INDEX_WAIT_MS)
 * and only then does its handler start the request clock, so that wait is part
 * of the same wall clock and is added too: with a raised index wait the call
 * budget would otherwise expire before the history deadline.
 *
 *   maxRequestMs + busyWaitMs + indexWaitMs + HISTORY_CALL_BUDGET_MARGIN_MS
 */
export function historyCallBudgetMs(limits: HistoryResourceLimits, indexWaitMs = 0): number {
  const indexWait = Number.isFinite(indexWaitMs) && indexWaitMs > 0 ? indexWaitMs : 0;
  return Math.min(
    limits.maxRequestMs + limits.busyWaitMs + indexWait + HISTORY_CALL_BUDGET_MARGIN_MS,
    MAX_TIMER_MS,
  );
}

/** History cache retention from the `CAUSORYN_HISTORY_CACHE_*` settings over the defaults. */
export function resolveHistoryCacheQuota(
  logger: (message: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): HistoryCacheQuota {
  return {
    maxEntries: readIntegerEnv(
      env,
      HISTORY_CACHE_MAX_ENTRIES_ENV,
      DEFAULT_HISTORY_CACHE_QUOTA.maxEntries,
      "positive",
      logger,
    ),
    maxTotalBytes: readIntegerEnv(
      env,
      HISTORY_CACHE_MAX_BYTES_ENV,
      DEFAULT_HISTORY_CACHE_QUOTA.maxTotalBytes,
      "positive",
      logger,
    ),
  };
}

/**
 * V8 old-generation heap limit (MiB) of the analysis worker for a per-commit
 * budget of `maxCommitBytes`: 256 MiB plus 24 MiB per started MiB of source
 * text (1024 MiB for the default 32 MiB), at most half of the machine's
 * memory (`totalMemoryBytes`, default `os.totalmem()`) and at most
 * HISTORY_ANALYSIS_WORKER_MAX_HEAP_MB, but never below the 256 MiB base. A
 * worker above it is stopped by V8 and the point becomes
 * `analysis-memory-exceeded`.
 */
export function historyAnalysisWorkerHeapMb(
  maxCommitBytes: number,
  totalMemoryBytes: number = os.totalmem(),
): number {
  const fromBudget =
    WORKER_BASE_HEAP_MB + WORKER_HEAP_MB_PER_SOURCE_MIB * Math.max(1, Math.ceil(maxCommitBytes / MIB));
  const machineShare = Math.floor((totalMemoryBytes / MIB) * WORKER_MAX_HEAP_SHARE_OF_TOTAL_MEMORY);
  return Math.max(WORKER_BASE_HEAP_MB, Math.min(fromBudget, machineShare, HISTORY_ANALYSIS_WORKER_MAX_HEAP_MB));
}

export function historyBusyError(limits: HistoryResourceLimits): HistoryBudgetError {
  return new HistoryBudgetError(
    "analysis-busy",
    `another fresh commit analysis is running in this server process (at most ${String(limits.maxConcurrentAnalyses)} at a time, ${HISTORY_MAX_CONCURRENT_ENV}); run the tool again`,
  );
}

/**
 * Byte and time budget of one tool call, shared by its fresh analyses. The
 * call's clock starts when the budget is created.
 */
export class HistoryRequestBudget {
  readonly limits: HistoryResourceLimits;
  private readonly now: () => number;
  private readonly deadline: number;
  private bytesAccepted = 0;

  constructor(limits: HistoryResourceLimits, now: () => number) {
    this.limits = limits;
    this.now = now;
    this.deadline = now() + limits.maxRequestMs;
  }

  /** Milliseconds left for this call's analyses (0 once the deadline has passed). */
  remainingMs(): number {
    return Math.max(0, this.deadline - this.now());
  }

  /** Throws HistoryBudgetError when this call may not start another fresh analysis. */
  assertCanStart(): void {
    if (this.now() >= this.deadline) throw this.requestDeadlineError();
    if (this.bytesAccepted >= this.limits.maxRequestBytes) throw this.requestBytesError();
  }

  /** Budget of an analysis that starts now (throws like assertCanStart). */
  startAnalysis(): CommitAnalysisMeter {
    this.assertCanStart();
    const analysisDeadline = this.now() + this.limits.maxAnalysisMs;
    const deadline = Math.min(analysisDeadline, this.deadline);
    const analysisLimitFirst = analysisDeadline <= this.deadline;
    let commitBytes = 0;
    const expiredError = (): HistoryBudgetError =>
      analysisLimitFirst
        ? new HistoryBudgetError(
            "analysis-deadline-exceeded",
            `the analysis took longer than ${HISTORY_MAX_ANALYSIS_MS_ENV} (${String(this.limits.maxAnalysisMs)} ms); raise ${HISTORY_MAX_ANALYSIS_MS_ENV} to analyze this commit`,
          )
        : this.requestDeadlineError();
    const deadlineError = (): HistoryBudgetError | undefined =>
      this.now() < deadline ? undefined : expiredError();
    const checkDeadline = (): void => {
      const error = deadlineError();
      if (error !== undefined) throw error;
    };
    return {
      checkDeadline,
      deadlineError,
      acceptBytes: (bytes) => {
        commitBytes += bytes;
        this.bytesAccepted += bytes;
        if (commitBytes > this.limits.maxCommitBytes) {
          throw new HistoryBudgetError(
            "commit-byte-budget-exceeded",
            `the commit's analyzable files hold more than ${HISTORY_MAX_COMMIT_BYTES_ENV} (${String(this.limits.maxCommitBytes)} bytes) of source text; raise ${HISTORY_MAX_COMMIT_BYTES_ENV} to analyze it`,
          );
        }
        if (this.bytesAccepted > this.limits.maxRequestBytes) throw this.requestBytesError();
        checkDeadline();
      },
      gitTimeoutMs: () => Math.max(1, Math.min(GIT_PROCESS_TIMEOUT_MS, Math.ceil(deadline - this.now()))),
      remainingMs: () => Math.max(0, deadline - this.now()),
      expiredError,
      workerHeapMb: historyAnalysisWorkerHeapMb(this.limits.maxCommitBytes),
    };
  }

  private requestDeadlineError(): HistoryBudgetError {
    return new HistoryBudgetError(
      "request-deadline-exceeded",
      `this call's fresh commit analyses took longer than ${HISTORY_MAX_REQUEST_MS_ENV} (${String(this.limits.maxRequestMs)} ms); run the tool again or raise ${HISTORY_MAX_REQUEST_MS_ENV}`,
    );
  }

  private requestBytesError(): HistoryBudgetError {
    return new HistoryBudgetError(
      "request-byte-budget-exceeded",
      `this call's fresh commit analyses read more than ${HISTORY_MAX_REQUEST_BYTES_ENV} (${String(this.limits.maxRequestBytes)} bytes) of source text; run the tool again (analyzed commits are cached with a data root) or raise ${HISTORY_MAX_REQUEST_BYTES_ENV}`,
    );
  }
}

/* Process-wide limit of running fresh analyses (FIFO, bounded waiting). */

interface SlotWaiter {
  readonly maxRunning: number;
  readonly grant: (release: () => void) => void;
  timer?: NodeJS.Timeout;
}

let runningAnalyses = 0;
const slotWaiters: SlotWaiter[] = [];

function slotRelease(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    runningAnalyses -= 1;
    grantWaitingSlots();
  };
}

function grantWaitingSlots(): void {
  for (;;) {
    const next = slotWaiters[0];
    if (next === undefined || runningAnalyses >= next.maxRunning) return;
    slotWaiters.shift();
    clearTimeout(next.timer);
    runningAnalyses += 1;
    next.grant(slotRelease());
  }
}

/**
 * Takes one of the process-wide fresh analysis slots (at most `maxRunning`
 * analyses run at a time), waiting at most `waitMs` behind earlier callers.
 * Resolves to the release function, or undefined when no slot became free in
 * time, too many calls are already waiting, or `signal` (the tool call's
 * cancellation) aborted while waiting.
 */
export function acquireHistoryAnalysisSlot(
  maxRunning: number,
  waitMs: number,
  signal?: AbortSignal,
): Promise<(() => void) | undefined> {
  if (signal?.aborted === true) return Promise.resolve(undefined);
  if (slotWaiters.length === 0 && runningAnalyses < maxRunning) {
    runningAnalyses += 1;
    return Promise.resolve(slotRelease());
  }
  if (!(waitMs > 0) || slotWaiters.length >= MAX_WAITING_ANALYSES) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const giveUp = (): void => {
      signal?.removeEventListener("abort", giveUp);
      const index = slotWaiters.indexOf(waiter);
      if (index >= 0) slotWaiters.splice(index, 1);
      clearTimeout(waiter.timer);
      resolve(undefined);
      grantWaitingSlots();
    };
    const waiter: SlotWaiter = {
      maxRunning,
      grant: (release) => {
        signal?.removeEventListener("abort", giveUp);
        resolve(release);
      },
    };
    waiter.timer = setTimeout(giveUp, Math.min(waitMs, MAX_TIMER_MS));
    waiter.timer.unref();
    signal?.addEventListener("abort", giveUp, { once: true });
    slotWaiters.push(waiter);
  });
}
