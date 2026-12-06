/**
 * Abort recovery. A tree-sitter parse that exhausts the wasm memory poisons the worker process,
 * so the worker stops parsing, answers `partial` with `abortedPath` and the host re-sends the whole
 * request to a fresh process with that file in `skipPaths` (it then gets its File node only). The
 * host repeats this at most `MAX_ABORT_RESTARTS` times; every other file keeps complete facts and
 * the result stays deterministic because the same file aborts for the same input.
 */
import type { WorkerRunOutcome } from "@causoryn/sidecar-ipc";
import { MAX_ABORT_RESTARTS } from "./types.js";

export interface RestartInput {
  /** Every path of the request; an `abortedPath` outside this set is not trusted. */
  readonly requestPaths: Iterable<string>;
  /** Runs the whole request once in a fresh process with `skipPaths` set. */
  readonly runOnce: (skipPaths: readonly string[]) => Promise<WorkerRunOutcome>;
  /** Defaults to `MAX_ABORT_RESTARTS`. */
  readonly maxRestarts?: number;
}

export interface RestartResult {
  /** The last usable outcome (a restart that could not run keeps the previous partial one). */
  readonly outcome: WorkerRunOutcome;
  readonly restarts: number;
  /** The files that were re-sent in `skipPaths`, in the order they aborted. */
  readonly skipped: readonly string[];
  /** Plain-English notes for the result's warnings. */
  readonly notes: readonly string[];
}

/** The `abortedPath` of a worker response that asks for a restart, if there is one. */
function abortedPathOf(outcome: WorkerRunOutcome): string | undefined {
  const response = outcome.response;
  if (outcome.status !== "ok" || typeof response !== "object" || response === null) return undefined;
  const record = response as Record<string, unknown>;
  const aborted = record["abortedPath"];
  return record["status"] === "partial" && typeof aborted === "string" ? aborted : undefined;
}

export async function runWithRestarts(input: RestartInput): Promise<RestartResult> {
  const limit = input.maxRestarts ?? MAX_ABORT_RESTARTS;
  const known = new Set(input.requestPaths);
  const skipped: string[] = [];
  const notes: string[] = [];
  let outcome = await input.runOnce([]);
  let restarts = 0;
  for (;;) {
    const aborted = abortedPathOf(outcome);
    if (aborted === undefined) break;
    if (!known.has(aborted)) {
      notes.push("the worker aborted on a file that is not a path of the request; no restart was attempted");
      break;
    }
    if (skipped.includes(aborted)) {
      notes.push(`the worker aborted on ${aborted} again after it was skipped; no further restart was attempted`);
      break;
    }
    if (restarts >= limit) {
      notes.push(
        `the worker aborted on ${aborted}; the restart limit of ${String(limit)} was reached, so that file and the files after it were not analyzed`,
      );
      break;
    }
    skipped.push(aborted);
    restarts += 1;
    notes.push(`the worker aborted on ${aborted} (memory limit); the request was re-sent to a fresh worker without parsing that file`);
    const next = await input.runOnce([...skipped]);
    if (next.status !== "ok") {
      notes.push(`the restart after the abort on ${aborted} could not run (${next.detail}); the earlier partial result is kept`);
      break;
    }
    outcome = next;
  }
  return { outcome, restarts, skipped, notes };
}
