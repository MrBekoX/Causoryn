/**
 * Test-only entry of the tree-sitter worker (bundled next to the production worker by the vitest
 * global setup, never shipped). It runs the same `runWorker` code path with the parse-only language
 * supports and with explicit limits taken from `--test-options <json>`, which the production entry
 * never reads. It can also print what the runtime does (`Language.load`, `fetch`) and run the
 * permission probes.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runWorker } from "../../adapters/jvm-php/src/worker/protocol.js";
import { DEFAULT_LIMITS, type WorkerLimits } from "../../adapters/jvm-php/src/worker/limits.js";
import { parseOnlyLanguages } from "./parse-only-language.js";
import type { TestEntryOptions } from "./tree-sitter-worker-process.js";

function takeTestOptions(argv: readonly string[]): { rest: string[]; options: TestEntryOptions } {
  const rest: string[] = [];
  let options: TestEntryOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--test-options") {
      options = JSON.parse(argv[index + 1] ?? "{}") as TestEntryOptions;
      index += 1;
    } else if (value !== undefined) {
      rest.push(value);
    }
  }
  return { rest, options };
}

function errorCode(action: () => unknown): string {
  try {
    action();
    return "ALLOWED";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "ERROR";
  }
}

function probePermissions(workerDir: string): Record<string, string> {
  const outside = path.join(path.dirname(workerDir), "grammars.lock.json");
  // A new, unpredictable name next to the worker bundle (a directory the permission model lets the
  // worker read but not write), created exclusively; never a fixed file in the shared temp directory.
  const writeTarget = path.join(workerDir, `permission-probe-${randomUUID()}.txt`);
  return {
    readOutside: errorCode(() => readFileSync(outside)),
    write: errorCode(() => {
      writeFileSync(writeTarget, "x", { flag: "wx", mode: 0o600 });
      rmSync(writeTarget, { force: true }); // reached only when the permission model is not in force
    }),
    spawn: errorCode(() => spawnSync(process.execPath, ["--version"], { shell: false })),
  };
}

function registryOf(only: readonly string[] | undefined): ReturnType<typeof parseOnlyLanguages> {
  const all = parseOnlyLanguages();
  if (only === undefined) return all;
  return Object.fromEntries(Object.entries(all).filter(([language]) => only.includes(language)));
}

const { rest, options } = takeTestOptions(process.argv.slice(2));
const workerDir = path.dirname(fileURLToPath(import.meta.url));

if (options.observe === true) {
  globalThis.fetch = (() => {
    process.stderr.write("[tree-sitter-worker] test: fetch was called\n");
    throw new Error("network access is not allowed");
  }) as typeof fetch;
}
if (options.probe === true) {
  process.stderr.write(`[tree-sitter-worker] test: probe ${JSON.stringify(probePermissions(workerDir))}\n`);
}

const limits: WorkerLimits = {
  ...DEFAULT_LIMITS,
  ...(options.wasmInitialPages === undefined ? {} : { wasmInitialPages: options.wasmInitialPages }),
  ...(options.wasmMaxPages === undefined ? {} : { wasmMaxPages: options.wasmMaxPages }),
  ...(options.tickBase === undefined ? {} : { tickBase: options.tickBase }),
  ...(options.tickBytesDivisor === undefined ? {} : { tickBytesDivisor: options.tickBytesDivisor }),
  ...(options.maxRequestLineBytes === undefined ? {} : { maxRequestLineBytes: options.maxRequestLineBytes }),
  ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }),
  ...(options.parseTimeBaseMs === undefined ? {} : { parseTimeBaseMs: options.parseTimeBaseMs }),
  ...(options.parseBytesPerMs === undefined ? {} : { parseBytesPerMs: options.parseBytesPerMs }),
};

/** A clock that moves by a fixed step on every read, so the order of the reads decides every time guard. */
function steppedClock(stepMs: number): () => number {
  let now = 0;
  return () => {
    now += stepMs;
    return now;
  };
}

process.exitCode = await runWorker(rest, process.stdin, process.stdout, process.stderr, {
  limits,
  languages: registryOf(options.languages),
  ...(options.clockStepMs === undefined ? {} : { clock: steppedClock(options.clockStepMs) }),
  ...(options.observe === true
    ? {
        hooks: {
          onLanguageLoad: (language: string) => {
            process.stderr.write(`[tree-sitter-worker] test: Language.load ${language}\n`);
          },
        },
      }
    : {}),
});
