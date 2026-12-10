/**
 * The wall clock of the worker, and the deadline of one request. The worker's output is a pure
 * function of its input except where one of its two time guards fires (the parse time budget of a
 * file and this deadline); every such cut is announced by a diagnostic of the file it touched. The
 * clock is injected so the cut points can be reproduced in tests; production uses a monotonic clock.
 */
import { performance } from "node:perf_hooks";
import { PARSE_SHARE_OF_DEADLINE } from "./limits.js";

/** Milliseconds from an arbitrary but fixed origin, never going backwards. */
export type Clock = () => number;

/** The monotonic clock of the process. */
export const monotonicClock: Clock = () => performance.now();

/** What the parse and the walks ask about the request's time. */
export interface DeadlineView {
  /** True once the whole allowance of the request is spent (sticky). */
  readonly expired: boolean;
  /** True once the share of the allowance that is meant for parsing and outlining is spent (sticky). */
  readonly parseExpired: boolean;
}

/** A request without a deadline: nothing expires and no clock is read. */
export const NO_DEADLINE: DeadlineView = { expired: false, parseExpired: false };

/**
 * The time allowance of one request, counted from the moment the worker received it. Reads the
 * clock once per question and remembers an answer of "spent", so a cut is never undone.
 */
export class RequestDeadline implements DeadlineView {
  private readonly startedAt: number;
  private spent = false;
  private parseSpent = false;

  /**
   * @param allowanceMs allowance in milliseconds; `undefined` means the request has no deadline.
   * @param clock time source.
   * @param startedAt clock value at which the request was received; defaults to the clock's current value.
   */
  constructor(
    private readonly allowanceMs: number | undefined,
    private readonly clock: Clock = monotonicClock,
    startedAt?: number,
  ) {
    this.startedAt = allowanceMs === undefined ? 0 : (startedAt ?? clock());
  }

  get expired(): boolean {
    if (this.allowanceMs === undefined) return false;
    if (!this.spent && this.clock() - this.startedAt > this.allowanceMs) this.spent = true;
    if (this.spent) this.parseSpent = true;
    return this.spent;
  }

  get parseExpired(): boolean {
    if (this.allowanceMs === undefined) return false;
    if (!this.parseSpent && this.clock() - this.startedAt > this.allowanceMs * PARSE_SHARE_OF_DEADLINE) this.parseSpent = true;
    return this.parseSpent;
  }
}
