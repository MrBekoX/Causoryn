import { AsyncLocalStorage } from "node:async_hooks";

import { CausorynToolError } from "./errors.js";

/**
 * Ambient cancellation scope of one tool call.
 *
 * The server wraps every tool call in `runWithCallScope` so deep code that has
 * no signal parameter (history commit analysis, git reads) can still observe
 * that the request was cancelled or ran out of its wall-clock budget. The
 * scope only carries the call's AbortSignal; it never carries request data.
 *
 * This is the ONE cancellation channel. It is ambient on purpose: the code that
 * has to stop (the commit runner, the trusted-history reads, the verify
 * projection) sits several layers below the handler, and threading an explicit
 * signal through every signature on the way would widen the history and verify
 * modules for no gain. Handlers do not receive a signal parameter, so there is
 * no second route to keep in step.
 */

/**
 * The call was cancelled by the client (`notifications/cancelled`) or the
 * connection closed. Internal control flow only: the SDK drops the response
 * of a cancelled request, so this never reaches a client as an envelope.
 */
export class CallCancelledError extends Error {
  constructor(message = "the tool call was cancelled") {
    super(message);
    this.name = "CallCancelledError";
  }
}

const scope = new AsyncLocalStorage<AbortSignal>();

/** Runs `fn` with `signal` as the ambient call signal (nested scopes shadow). */
export function runWithCallScope<T>(signal: AbortSignal, fn: () => T): T {
  return scope.run(signal, fn);
}

/**
 * Runs `fn` outside the ambient call scope: `currentCallSignal()` is `undefined`
 * inside it and inside everything it starts (timers, promise chains, OS handles).
 *
 * The scope belongs to ONE call. Work that outlives that call and serves everybody
 * (the index job drain loop, the file watcher and its timers) must start through
 * this, or it would run for ever under the signal of whichever call happened to
 * start it: its job steps and timers would observe that finished request's
 * cancellation and budget, and a late abort would reach work that is not the
 * call's.
 */
export function runOutsideCallScope<T>(fn: () => T): T {
  return scope.exit(fn);
}

/** The ambient call signal, or `undefined` outside a tool call. */
export function currentCallSignal(): AbortSignal | undefined {
  return scope.getStore();
}

/**
 * Throws when the ambient call was cancelled or exceeded its budget. A budget
 * expiry rethrows the budget's own reason (a CausorynToolError the server maps
 * to an envelope); anything else becomes a CallCancelledError.
 */
export function throwIfCallCancelled(signal: AbortSignal | undefined = currentCallSignal()): void {
  if (signal?.aborted !== true) return;
  throw abortReasonToError(signal.reason);
}

/** Maps an AbortSignal reason to the error a cancelled call should surface. */
export function abortReasonToError(reason: unknown): Error {
  return reason instanceof CausorynToolError || reason instanceof CallCancelledError
    ? reason
    : new CallCancelledError();
}
