/**
 * Worker process management for the tree-sitter worker: the fixed command line, the allowlisted
 * environment and the request time. The IPC itself (fresh process per request, line framing,
 * timeout kill, response and stderr budgets, stdin EPIPE handling) is the shared
 * `@causoryn/sidecar-ipc` core.
 *
 * Security: the command is the running Node binary (`process.execPath`, absolute, never looked up
 * through the current directory or the analyzed workspace); the arguments are fixed; source text
 * and paths travel only over stdin; the process gets no secrets, no `NODE_OPTIONS` and no shell.
 * The permission model allows reading the worker directory only, and denies writes, child
 * processes, worker threads and native addons.
 */
import path from "node:path";
import {
  executeSidecarAnalyze,
  isFullyQualifiedPath,
  workerUnavailable,
  type WorkerRunOutcome,
} from "@causoryn/sidecar-ipc";
import type { TreeSitterLanguage } from "@causoryn/domain";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_MAX_CHARS,
  LANGUAGE_V8_FLAGS,
  WORKER_ENV_ALLOWLIST,
  WORKER_HEAP_FLAG,
  WORKER_SIZE_FLAG,
  type SpawnFunction,
} from "./types.js";

export type { WorkerRunOutcome } from "@causoryn/sidecar-ipc";

/** Worker request time floor, in milliseconds. */
const REQUEST_TIME_FLOOR_MS = 30_000;
/** Fixed part of the request time, in milliseconds. */
const REQUEST_TIME_BASE_MS = 20_000;
/**
 * Parse speed the request time assumes, in bytes per second. Measured end to end with generated
 * sources (20 MB in ten files near the 2 MB file cap): Kotlin with parse-only facts about 0.5 MiB/s,
 * PHP with all facts about 0.33 MiB/s. At 64 KiB per second the margin to the slowest measured
 * run is about 5x; at 256 KiB per second it was 2.4-2.8x and at 128 KiB per second still 2.8x.
 */
const ASSUMED_BYTES_PER_SECOND = 64 * 1024;

/**
 * Time a request may take before the worker is killed: `max(30 s, 20 s + totalSourceBytes /
 * 64 KiB per second)`. This protects against a hung process; it is not part of the deterministic
 * output. A negative or non-finite size counts as an empty request.
 */
export function requestTimeoutMs(totalSourceBytes: number): number {
  const bytes = Number.isFinite(totalSourceBytes) && totalSourceBytes > 0 ? totalSourceBytes : 0;
  const scaled = REQUEST_TIME_BASE_MS + Math.ceil((bytes / ASSUMED_BYTES_PER_SECOND) * 1000);
  return Math.max(REQUEST_TIME_FLOOR_MS, scaled);
}

/**
 * The time to use for a request: the size-based `requestTimeoutMs` when no value or the port
 * default was configured, otherwise the explicit value as given.
 */
export function resolveRequestTimeoutMs(explicit: number | undefined, totalSourceBytes: number): number {
  return explicit === undefined || explicit === DEFAULT_REQUEST_TIMEOUT_MS
    ? requestTimeoutMs(totalSourceBytes)
    : explicit;
}

/** Least time the host keeps for serializing and sending the response after the worker's deadline, in milliseconds. */
const RESPONSE_RESERVE_FLOOR_MS = 5_000;
/** Share of the request time the host keeps for the response when that is more than the floor. */
const RESPONSE_RESERVE_SHARE = 0.2;
/** Largest `deadlineMs` the worker accepts. */
const MAX_WORKER_DEADLINE_MS = 3_600_000;

/**
 * The `deadlineMs` a request carries: the time the worker may spend, counted from the moment it
 * receives the request. It is the request time minus a reserve for serializing and sending the
 * response (the larger of 5 s and 20 % of the request time; writing a 27 MB response took about
 * 1.6 s), but never less than half of the request time, so a short explicit timeout still lets the
 * worker work. The result is an integer from 1 to the largest value the worker accepts. A time that
 * is not a positive number counts as the request time floor.
 */
export function requestDeadlineMs(timeoutMs: number): number {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REQUEST_TIME_FLOOR_MS;
  const reserve = Math.max(RESPONSE_RESERVE_FLOOR_MS, Math.ceil(timeout * RESPONSE_RESERVE_SHARE));
  const deadline = Math.max(Math.floor(timeout / 2), Math.floor(timeout) - reserve);
  return Math.min(MAX_WORKER_DEADLINE_MS, Math.max(1, deadline));
}

/** The command and fixed arguments of one worker process. `workerPath` must be absolute. */
export function workerCommandLine(
  language: TreeSitterLanguage,
  workerPath: string,
  execPath: string = process.execPath,
): { readonly command: string; readonly args: readonly string[] } {
  return {
    command: execPath,
    args: [
      ...LANGUAGE_V8_FLAGS[language],
      WORKER_HEAP_FLAG,
      WORKER_SIZE_FLAG,
      "--permission",
      `--allow-fs-read=${path.dirname(workerPath)}`,
      workerPath,
      "--language",
      language,
    ],
  };
}

/** The runtime that hosts the adapter; injectable for tests. */
export interface HostRuntime {
  readonly execPath: string;
  /** `process.release.name`. */
  readonly releaseName: string;
}

export interface RunTreeSitterWorkerInput {
  readonly language: TreeSitterLanguage;
  /** Absolute path of the worker bundle; its directory is the cwd and the only readable directory. */
  readonly workerPath: string;
  /** The single analyze request (written to stdin as one line). */
  readonly requestPayload: unknown;
  readonly requestTimeoutMs: number;
  readonly responseMaxChars?: number;
  /** Analyzed workspace root(s); the process cwd is always treated the same way. */
  readonly untrustedRoots?: readonly string[];
  /** Test injection; defaults to `node:child_process.spawn`. */
  readonly spawnProcess?: SpawnFunction | undefined;
  /** Test injection; defaults to the running process. */
  readonly runtime?: HostRuntime;
}

/** Starts a fresh worker process for one request and returns its outcome. */
export function runTreeSitterWorker(input: RunTreeSitterWorkerInput): Promise<WorkerRunOutcome> {
  const runtime = input.runtime ?? { execPath: process.execPath, releaseName: process.release.name };
  if (runtime.releaseName !== "node") {
    return Promise.resolve(
      workerUnavailable(
        "worker process was not started: the host runtime is not Node, so the worker cannot be started from its own executable",
      ),
    );
  }
  if (!isFullyQualifiedPath(input.workerPath)) {
    return Promise.resolve(workerUnavailable("worker process was not started: the worker bundle path must be absolute"));
  }
  const { command, args } = workerCommandLine(input.language, input.workerPath, runtime.execPath);
  return executeSidecarAnalyze({
    envAllowlist: WORKER_ENV_ALLOWLIST,
    ...(input.untrustedRoots !== undefined ? { untrustedRoots: input.untrustedRoots } : {}),
    command: { kind: "absolute", path: command, label: "Node executable path" },
    args,
    cwd: path.dirname(input.workerPath),
    requestPayload: input.requestPayload,
    requestTimeoutMs: input.requestTimeoutMs,
    responseMaxChars: input.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    stderrMaxChars: input.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    ...(input.spawnProcess !== undefined ? { spawnProcess: input.spawnProcess } : {}),
  });
}
