/**
 * Runs the analysis of a request in this process and returns the steps of the work budget that it took, so a test can pin the share of the budget that real code uses.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRequest } from "../../../adapters/jvm-php/src/worker/analyze.js";
import { MAX_REQUEST_WORK } from "../../../adapters/jvm-php/src/worker/common/work-budget.js";
import type { BuiltResponse } from "../../../adapters/jvm-php/src/worker/facts.js";
import type { EmbeddedLock } from "../../../adapters/jvm-php/src/worker/integrity.js";
import { JAVA_SUPPORT } from "../../../adapters/jvm-php/src/worker/java/outline.js";
import { kotlinSupport } from "../../../adapters/jvm-php/src/worker/kotlin/outline.js";
import { ANALYZER_VERSION, DEFAULT_LIMITS } from "../../../adapters/jvm-php/src/worker/limits.js";
import { PHP_SUPPORT } from "../../../adapters/jvm-php/src/worker/php/outline.js";
import { ParserRuntime } from "../../../adapters/jvm-php/src/worker/runtime.js";
import type { LanguageSupport } from "../../../adapters/jvm-php/src/worker/types.js";
import { parseRequestLine, validateRequest } from "../../../adapters/jvm-php/src/worker/validate.js";
import { WORKER_DIST_DIR, requestLine } from "../../helpers/tree-sitter-worker-process.js";
import type { ShapeFile } from "./budget-shapes.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** The limits of a metered run: the parse time budget is a clock, so a loaded machine could stop a parse before the counted work it measures; only the clock is widened. */
const METER_LIMITS = { ...DEFAULT_LIMITS, parseTimeBaseMs: 600_000 };

/** The share of the budget that the goldens and the real corpora may use. */
export const GOLDEN_SHARE = 0.1;

/** The most steps a request that is no hostile shape may take. */
export const GOLDEN_STEPS = MAX_REQUEST_WORK * GOLDEN_SHARE;

const SUPPORTS: Record<"java" | "kotlin" | "php", LanguageSupport> = { java: JAVA_SUPPORT, kotlin: kotlinSupport, php: PHP_SUPPORT };
const runtimes = new Map<string, Promise<ParserRuntime>>();

function embeddedLock(language: string): EmbeddedLock {
  const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json"), "utf8")) as {
    runtime: { files: Record<string, { sha256: string; bytes: number }> };
    grammars: Record<string, { file: string; sha256: string; bytes: number }>;
  };
  const runtime = lock.runtime.files["web-tree-sitter.wasm"];
  const grammar = lock.grammars[language];
  if (runtime === undefined || grammar === undefined) throw new Error(`the lock has no entry for ${language}`);
  return {
    runtime: { "web-tree-sitter.wasm": { sha256: runtime.sha256, bytes: runtime.bytes } },
    grammars: { [language]: { file: path.basename(grammar.file), sha256: grammar.sha256, bytes: grammar.bytes } },
  };
}

/** Analyzes `files` with the support of `language` in this process; returns the response and the steps of the work budget. */
export async function measureWork(language: "java" | "kotlin" | "php", files: readonly ShapeFile[], workLimit?: number): Promise<{ readonly response: BuiltResponse; readonly steps: number }> {
  const support = SUPPORTS[language];
  let runtime = runtimes.get(language);
  if (runtime === undefined) {
    runtime = ParserRuntime.start({ assetsDir: path.join(WORKER_DIST_DIR, "tree-sitter"), support, limits: METER_LIMITS, log: () => undefined, lock: embeddedLock(language) });
    runtimes.set(language, runtime);
  }
  const request = validateRequest(parseRequestLine(Buffer.from(requestLine("t", language, files), "utf8")), language, true);
  let steps = -1;
  const response = analyzeRequest(request, {
    support,
    runtime: await runtime,
    limits: METER_LIMITS,
    analyzerVersion: ANALYZER_VERSION,
    maxResponseBytes: DEFAULT_LIMITS.maxResponseBytes,
    ...(workLimit === undefined ? {} : { workLimit }),
    onWork: (taken) => {
      steps = taken;
    },
    log: () => undefined,
  });
  return { response, steps };
}
