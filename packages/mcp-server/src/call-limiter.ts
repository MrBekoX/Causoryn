import { abortReasonToError } from "./call-scope.js";
import { CausorynToolError, type ErrorGuidance } from "./errors.js";

/** Largest delay `setTimeout` accepts (a larger one fires at once). */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Server-wide limiter for tool calls (gate 12).
 *
 * Bounds how many tool calls run at once, how many may wait for a slot (FIFO,
 * with a wait timeout) and how long one call may take on the wall clock. A
 * saturated server answers with a clear, retryable LIMIT_EXCEEDED envelope
 * instead of queueing without bound. It composes with the history analysis
 * limiter (history/budgets.ts): that one limits fresh commit analyses inside a
 * call, this one limits the calls themselves.
 *
 * The limiter is pure scheduling: it never inspects arguments or results.
 */

export interface CallLimits {
  /** Tool calls that may run at the same time. */
  readonly maxConcurrent: number;
  /** Calls that may wait for a slot; the next one is refused. */
  readonly maxQueued: number;
  /** Longest a call waits for a slot before it is refused. */
  readonly queueWaitMs: number;
  /** Wall-clock budget of one call, queue wait excluded. */
  readonly callBudgetMs: number;
}

export const DEFAULT_CALL_LIMITS: CallLimits = {
  maxConcurrent: 8,
  maxQueued: 64,
  queueWaitMs: 30_000,
  callBudgetMs: 120_000,
};

/** Hard upper bounds a configured value is checked against. */
export const CALL_LIMIT_MAXIMA: CallLimits = {
  maxConcurrent: 64,
  maxQueued: 1_024,
  queueWaitMs: 600_000,
  callBudgetMs: 3_600_000,
};

/**
 * A cancelled or timed-out call whose work does not settle gives its slot back
 * after this long anyway (and logs it), so one stuck handler cannot take the
 * server's capacity away for good.
 */
const CANCEL_GRACE_MS = 5_000;

export interface CallLimiterOptions {
  readonly logger?: (message: string) => void;
}

export interface CallRunOptions {
  /**
   * The call takes no slot and never waits (status-type tools stay available on
   * a saturated server) but is still bounded by the wall-clock budget.
   */
  readonly bypassQueue?: boolean;
  /**
   * Wall-clock budget of this call instead of `callBudgetMs`: for tools whose own
   * deadlines are longer than the default (the history tools, which answer a
   * partial result at their own deadline) so that the outer budget never cuts
   * the inner, designed partial-result path short.
   */
  readonly budgetMs?: number;
}

interface Waiter {
  readonly start: () => void;
  readonly fail: (error: Error) => void;
}

/** A saturated server is a transient condition: the caller can simply retry. */
const SATURATION_GUIDANCE: ErrorGuidance = {
  retryable: true,
  userAction:
    "Retry in a few seconds or run fewer tool calls at the same time; operators can raise CAUSORYN_MAX_CONCURRENT_CALLS or CAUSORYN_MAX_QUEUED_CALLS",
};

/** Budget expiry: the same call would take as long again, so it is not retryable as is. */
const BUDGET_GUIDANCE: ErrorGuidance = {
  retryable: false,
  userAction:
    "Narrow the request (smaller scope or lower limits) or ask the operator to raise CAUSORYN_CALL_BUDGET_MS",
};

export class CallLimiter {
  private readonly queue: Waiter[] = [];
  private running = 0;

  constructor(
    private readonly limits: CallLimits,
    private readonly options: CallLimiterOptions = {},
  ) {}

  snapshot(): { readonly running: number; readonly queued: number } {
    return { running: this.running, queued: this.queue.length };
  }

  /**
   * Runs `work` once a slot is free. `work` receives a signal that aborts on
   * `signal` (client cancel / connection close) or when the wall-clock budget
   * runs out. The returned promise settles at the latest when that signal
   * aborts; the slot is released when `work` itself settles (or after the
   * grace period, for work that ignores the signal).
   */
  async run<T>(
    signal: AbortSignal,
    work: (callSignal: AbortSignal) => Promise<T>,
    options: CallRunOptions = {},
  ): Promise<T> {
    if (signal.aborted) throw abortReasonToError(signal.reason);
    const release = options.bypassQueue === true ? () => undefined : await this.acquire(signal);
    return this.execute(signal, work, release, options.budgetMs);
  }

  private acquire(signal: AbortSignal): Promise<() => void> {
    if (this.running < this.limits.maxConcurrent) {
      this.running += 1;
      return Promise.resolve(this.slotRelease());
    }
    if (this.queue.length >= this.limits.maxQueued) {
      return Promise.reject(
        CausorynToolError.withGuidance({
          code: "LIMIT_EXCEEDED",
          message: `the server is busy: ${String(this.running)} tool call(s) running and ${String(this.queue.length)} queued (limits: ${String(this.limits.maxConcurrent)} concurrent, ${String(this.limits.maxQueued)} queued); retry shortly`,
          guidance: SATURATION_GUIDANCE,
        }),
      );
    }
    return new Promise<() => void>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
      };
      const waiter: Waiter = {
        start: () => {
          cleanup();
          this.running += 1;
          resolve(this.slotRelease());
        },
        fail: (error) => {
          cleanup();
          reject(error);
        },
      };
      const onAbort = (): void => {
        waiter.fail(abortReasonToError(signal.reason));
      };
      const timer = setTimeout(() => {
        waiter.fail(
          CausorynToolError.withGuidance({
            code: "LIMIT_EXCEEDED",
            message: `the call waited ${String(this.limits.queueWaitMs)} ms for a free slot (${String(this.running)} running, ${String(this.queue.length)} queued) and was not started; retry shortly`,
            guidance: SATURATION_GUIDANCE,
          }),
        );
      }, this.limits.queueWaitMs);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  /** A release function that frees the slot once and then starts the next waiter. */
  private slotRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running -= 1;
      this.queue[0]?.start();
    };
  }

  private execute<T>(
    signal: AbortSignal,
    work: (callSignal: AbortSignal) => Promise<T>,
    release: () => void,
    budgetOverrideMs: number | undefined,
  ): Promise<T> {
    if (signal.aborted) {
      // Cancelled between admission and start: nothing ran, so give the slot back.
      release();
      return Promise.reject(abortReasonToError(signal.reason));
    }
    const budget = new AbortController();
    const budgetMs = Math.min(Math.max(budgetOverrideMs ?? this.limits.callBudgetMs, 1), MAX_TIMER_MS);
    const budgetTimer = setTimeout(() => {
      budget.abort(
        CausorynToolError.withGuidance({
          code: "LIMIT_EXCEEDED",
          message: `the call exceeded its wall-clock budget of ${String(budgetMs)} ms and was stopped`,
          guidance: BUDGET_GUIDANCE,
        }),
      );
    }, budgetMs);
    // None of the limiter's timers may keep the process alive: after stdin EOF a stuck call
    // must not delay the exit by its budget or its grace period (the work itself, not a
    // timer, is what the process is waiting for).
    budgetTimer.unref();
    const combined = AbortSignal.any([signal, budget.signal]);

    return new Promise<T>((resolve, reject) => {
      let answered = false;
      let graceTimer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        clearTimeout(budgetTimer);
        combined.removeEventListener("abort", onAbort);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        release();
      };
      const onAbort = (): void => {
        if (answered) return;
        answered = true;
        clearTimeout(budgetTimer);
        reject(abortReasonToError(combined.reason));
        // The work should stop on its own; if it does not, free the slot anyway.
        graceTimer = setTimeout(() => {
          this.options.logger?.(
            "a cancelled tool call did not stop within the grace period; its slot was released",
          );
          release();
        }, CANCEL_GRACE_MS);
        graceTimer.unref();
      };
      combined.addEventListener("abort", onAbort, { once: true });
      let started: Promise<T>;
      try {
        started = work(combined);
      } catch (error) {
        finish();
        reject(error);
        return;
      }
      started.then(
        (value) => {
          finish();
          if (!answered) {
            answered = true;
            resolve(value);
          }
        },
        (error: unknown) => {
          finish();
          if (!answered) {
            answered = true;
            reject(error);
          }
        },
      );
    });
  }
}

