/**
 * Test helper: starts the built tree-sitter worker (or the test-only entry that wraps the same code
 * with explicit limits) with the production command line and exchanges NDJSON lines with it.
 *
 * The bundles are produced by the vitest global setup (tests/helpers/build-tree-sitter-worker.ts)
 * into native/tree-sitter-worker/dist; the assets directory `tree-sitter/` sits next to them.
 */
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

/** Directory of the built bundles (the worker directory the process may read). */
export const WORKER_DIST_DIR = realpathSync.native(
  path.join(REPO_ROOT, "native", "tree-sitter-worker", "dist"),
);

/** Which bundle to start. */
export type WorkerBundle = "production" | "test";

const BUNDLE_FILES: Record<WorkerBundle, string> = {
  production: "worker.mjs",
  test: "test-worker.mjs",
};

/** Limits and switches the test-only entry understands (it reads them from `--test-options`). */
export interface TestEntryOptions {
  readonly wasmInitialPages?: number;
  readonly wasmMaxPages?: number;
  readonly tickBase?: number;
  readonly tickBytesDivisor?: number;
  readonly maxRequestLineBytes?: number;
  readonly maxResponseBytes?: number;
  /** Parse time budget of a file: `parseTimeBaseMs + bytes / parseBytesPerMs` milliseconds. */
  readonly parseTimeBaseMs?: number;
  readonly parseBytesPerMs?: number;
  /** Replaces the clock with one that advances by this many milliseconds on every read (a deterministic wall clock). */
  readonly clockStepMs?: number;
  /** Print `Language.load` and `fetch` observations to stderr. */
  readonly observe?: boolean;
  /** Run the permission probes (read outside, write, spawn) before serving requests. */
  readonly probe?: boolean;
  /** Languages the parse-only registry holds; the others have no entry. Default: all of them. */
  readonly languages?: readonly string[];
}

export interface WorkerRunOptions {
  readonly bundle: WorkerBundle;
  readonly language: string;
  /** Raw stdin chunks; each chunk is written as is (the caller adds newlines). */
  readonly input: readonly (string | Uint8Array)[];
  readonly testOptions?: TestEntryOptions;
  /** Directory that holds the bundle and `tree-sitter/`; defaults to the built dist directory. */
  readonly distDir?: string;
  /** V8 flags put in front of the fixed arguments. */
  readonly v8Flags?: readonly string[];
  /** Grant read access to the worker directory only (the production command line). Default true. */
  readonly permission?: boolean;
  readonly timeoutMs?: number;
}

export interface WorkerRun {
  /** Every stdout line, in order. */
  readonly stdoutLines: readonly string[];
  /** Every stdout line parsed as JSON. */
  readonly responses: readonly Record<string, unknown>[];
  readonly stderr: string;
  readonly exitCode: number | null;
  /** Milliseconds between the start of stdin writing and each response line. */
  readonly responseTimesMs: readonly number[];
}

/** The production command line for a language process (see the process model of the protocol). */
export function workerArgs(options: WorkerRunOptions): string[] {
  const dir = options.distDir ?? WORKER_DIST_DIR;
  const bundlePath = path.join(dir, BUNDLE_FILES[options.bundle]);
  // The heap limit and the size flag are on every production command line (WORKER_HEAP_FLAG, WORKER_SIZE_FLAG).
  const args: string[] = [...(options.v8Flags ?? []), "--max-old-space-size=1024", "--optimize-for-size"];
  if (options.permission !== false) {
    args.push("--permission", `--allow-fs-read=${dir}`);
  }
  args.push(bundlePath, "--language", options.language);
  if (options.testOptions !== undefined) {
    args.push("--test-options", JSON.stringify(options.testOptions));
  }
  return args;
}

/** Starts one worker process, writes `input`, closes stdin and waits for the exit. */
export function runWorkerProcess(options: WorkerRunOptions): Promise<WorkerRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, workerArgs(options), {
      shell: false,
      windowsHide: true,
      cwd: options.distDir ?? WORKER_DIST_DIR,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const started = process.hrtime.bigint();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const responseTimesMs: number[] = [];
    let pending = "";
    // A multi-byte character can be split between two chunks of a pipe.
    const stdoutDecoder = new StringDecoder("utf8");
    const lines: string[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("worker process timed out"));
    }, options.timeoutMs ?? 120_000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      pending += stdoutDecoder.write(chunk);
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        lines.push(pending.slice(0, newline));
        responseTimesMs.push(Number(process.hrtime.bigint() - started) / 1e6);
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdoutLines: lines,
        responses: lines.map((line) => JSON.parse(line) as Record<string, unknown>),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code,
        responseTimesMs,
      });
    });
    child.stdin.on("error", () => {
      // The worker may exit before reading everything (a failed start); the exit code reports it.
    });
    for (const chunk of options.input) child.stdin.write(chunk);
    child.stdin.end();
  });
}

/** A protocol v1 analyze request line (with the trailing newline). */
export function requestLine(
  id: string | number,
  language: string,
  files: readonly { path: string; content: string }[],
  extra: Record<string, unknown> = {},
): string {
  return `${JSON.stringify({ id, type: "analyze", protocolVersion: "1", language, files, ...extra })}\n`;
}
