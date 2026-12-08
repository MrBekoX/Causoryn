/**
 * Test harness of the PHP analyzer: runs the real worker code (request validation, parser runtime,
 * outline extraction, fact assembly) in this process with one shared parser runtime, and offers
 * small queries over the response. The built production bundle is exercised separately through
 * `runProductionWorker`, which starts the worker with the production command line.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRequest } from "../../../adapters/jvm-php/src/worker/analyze.js";
import { markUnreadable } from "../../../adapters/jvm-php/src/worker/common/unreadable.js";
import { scanLedger } from "../../../adapters/jvm-php/src/worker/extras.js";
import type { BuiltResponse, EdgeRecord, NodeRecord } from "../../../adapters/jvm-php/src/worker/facts.js";
import type { LanguageSupport, OutlineFile } from "../../../adapters/jvm-php/src/worker/types.js";
import type { EmbeddedLock } from "../../../adapters/jvm-php/src/worker/integrity.js";
import { ANALYZER_VERSION, DEFAULT_LIMITS } from "../../../adapters/jvm-php/src/worker/limits.js";
import { ParserRuntime } from "../../../adapters/jvm-php/src/worker/runtime.js";
import { parseRequestLine, validateRequest } from "../../../adapters/jvm-php/src/worker/validate.js";
import { PHP_SUPPORT } from "../../../adapters/jvm-php/src/worker/php/outline.js";
import { WORKER_DIST_DIR, requestLine, runWorkerProcess, type WorkerRun } from "../../helpers/tree-sitter-worker-process.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FIXTURE_ROOT = path.dirname(fileURLToPath(import.meta.url));

/** A source file of a request. */
export interface PhpFile {
  readonly path: string;
  readonly content: string;
}

interface LockFile {
  readonly sha256: string;
  readonly bytes: number;
  readonly file?: string;
}

function embeddedLock(): EmbeddedLock {
  const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json"), "utf8")) as {
    runtime: { files: Record<string, LockFile> };
    grammars: Record<string, LockFile & { file: string }>;
  };
  const runtime = lock.runtime.files["web-tree-sitter.wasm"] as LockFile;
  const php = lock.grammars["php"] as LockFile & { file: string };
  return {
    runtime: { "web-tree-sitter.wasm": { sha256: runtime.sha256, bytes: runtime.bytes } },
    grammars: { php: { file: path.basename(php.file), sha256: php.sha256, bytes: php.bytes } },
  };
}

let runtimePromise: Promise<ParserRuntime> | undefined;

function sharedRuntime(): Promise<ParserRuntime> {
  runtimePromise ??= ParserRuntime.start({
    assetsDir: path.join(WORKER_DIST_DIR, "tree-sitter"),
    support: PHP_SUPPORT,
    limits: DEFAULT_LIMITS,
    log: () => undefined,
    lock: embeddedLock(),
  });
  return runtimePromise;
}

/** The response of an analysis and the outline of each file that was analyzed (the facts as the language support extracted them, before the graph is built). */
export interface PhpAnalysis {
  readonly response: BuiltResponse;
  readonly outlines: readonly OutlineFile[];
}

/**
 * Analyzes `files` with the PHP support in this process (the same code path as the worker loop) and keeps the outline of every file. The analyzer calls the optional `finish` step of a
 * language support after all outlines exist and before the facts are resolved; this harness does the same, so a test sees the routes as the analyzer gives them once it runs that step:
 * the files are read once to get their outlines, `finish` places the routes of the routes files, and the request is analyzed again with those outlines.
 */
async function analyzeFinished(files: readonly PhpFile[], extra: Record<string, unknown>): Promise<PhpAnalysis> {
  const runtime = await sharedRuntime();
  const line = requestLine("t", "php", files, extra);
  const run = (support: LanguageSupport): BuiltResponse =>
    analyzeRequest(validateRequest(parseRequestLine(Buffer.from(line, "utf8")), "php", true), {
      support,
      runtime,
      limits: DEFAULT_LIMITS,
      analyzerVersion: ANALYZER_VERSION,
      maxResponseBytes: DEFAULT_LIMITS.maxResponseBytes,
      log: () => undefined,
    });
  const outlines: OutlineFile[] = [];
  const first = run({
    ...PHP_SUPPORT,
    outline: (root, file, limits) => {
      const unreadBefore = scanLedger.unreadScans;
      const outline = PHP_SUPPORT.outline(root, file, limits);
      // The analyzer marks a file with a part that was not read before it keeps the outline.
      const unread = scanLedger.unreadScans !== unreadBefore || limits.outcome.depthExceeded || limits.outcome.workExceeded;
      outlines.push(unread ? markUnreadable(outline) : outline);
      return outline;
    },
  });
  const finished = PHP_SUPPORT.finish(outlines);
  if (finished === outlines) return { response: first, outlines };
  const byPath = new Map(finished.map((outline) => [outline.path, outline] as const));
  const response = run({ ...PHP_SUPPORT, outline: (root, file, limits) => byPath.get(file.path) ?? PHP_SUPPORT.outline(root, file, limits) });
  return { response, outlines: finished };
}

/** Analyzes `files` with the PHP support in this process, with the `finish` step of the support applied (see `analyzeFinished`). */
export async function analyzePhp(files: readonly PhpFile[], extra: Record<string, unknown> = {}): Promise<BuiltResponse> {
  return (await analyzeFinished(files, extra)).response;
}

/** Analyzes `files` like `analyzePhp` and keeps the outlines, so a test can read the classification of each route and test that the worker extracted. */
export async function analyzePhpWithOutlines(files: readonly PhpFile[]): Promise<PhpAnalysis> {
  return analyzeFinished(files, {});
}

/** Analyzes one file named `file.php` (or `name`). */
export function analyzeOne(content: string, name = "file.php"): Promise<BuiltResponse> {
  return analyzePhp([{ path: name, content }]);
}

/** Starts the built production worker with the production command line and returns its raw run. */
export function runProductionWorker(files: readonly PhpFile[], timeoutMs = 120_000): Promise<WorkerRun> {
  return runWorkerProcess({
    bundle: "production",
    language: "php",
    input: [requestLine("p", "php", files)],
    timeoutMs,
  });
}

/**
 * The bootstrap of a stock Laravel application: it loads `routes/web.php` and gives it no prefix. A routes file is read together with the code that loads it, so a request that holds
 * routes files and no loader reads `routes/web.php` as the stock loader would, but not for sure; a test of the routes of a file adds this file to its request.
 */
export const STOCK_LOADER: PhpFile = {
  path: "bootstrap/app.php",
  content: "<?php\n\nuse Illuminate\\Foundation\\Application;\n\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withRouting(web: __DIR__.'/../routes/web.php')\n    ->create();\n",
};

/** Every file under `tests/fixtures/php/<name>` (POSIX paths relative to that directory), in path order. */
export function loadFixture(name: string): PhpFile[] {
  const root = path.join(FIXTURE_ROOT, name);
  const files: PhpFile[] = [];
  const visit = (directory: string): void => {
    // The kind of each entry comes from the directory listing itself, so no path is checked and then read.
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of entries) {
      const entry = dirent.name;
      const full = path.join(directory, entry);
      if (dirent.isDirectory()) visit(full);
      else if (dirent.isFile() && entry.endsWith(".php")) {
        files.push({ path: path.relative(root, full).split(path.sep).join("/"), content: readFileSync(full, "utf8") });
      }
    }
  };
  visit(root);
  return files;
}

/** Nodes of one kind, as `qualifiedName` strings in response order. */
export function names(response: BuiltResponse, kind: NodeRecord["kind"]): string[] {
  return response.nodes.filter((node) => node.kind === kind).map((node) => node.qualifiedName);
}

/** The node of a kind and qualified name. */
export function node(response: BuiltResponse, kind: NodeRecord["kind"], qualifiedName: string): NodeRecord | undefined {
  return response.nodes.find((candidate) => candidate.kind === kind && candidate.qualifiedName === qualifiedName);
}

/** Edges of a kind (optionally from / to a qualified name). */
export function edges(
  response: BuiltResponse,
  kind: EdgeRecord["kind"],
  from?: string,
  to?: string,
): EdgeRecord[] {
  return response.edges.filter(
    (edge) =>
      edge.kind === kind &&
      (from === undefined || edge.from.qualifiedName === from) &&
      (to === undefined || edge.to.qualifiedName === to),
  );
}

/** `from -> to resolution` lines of a kind, sorted: a compact view for exact assertions. */
export function edgeLines(response: BuiltResponse, kind: EdgeRecord["kind"]): string[] {
  return edges(response, kind)
    .map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`)
    .sort();
}

/** Nodes of every kind except `File`, as `Kind qualifiedName` lines, sorted. */
export function nodeLines(response: BuiltResponse): string[] {
  return response.nodes
    .filter((candidate) => candidate.kind !== "File" && candidate.kind !== "UnknownExternal")
    .map((candidate) => `${candidate.kind} ${candidate.qualifiedName}`)
    .sort();
}

/** The cyclomatic value of a node, or `undefined` when it carries none. */
export function cyclomatic(response: BuiltResponse, kind: NodeRecord["kind"], qualifiedName: string): number | undefined {
  const value = node(response, kind, qualifiedName)?.attributes["cyclomatic"];
  return typeof value === "number" ? value : undefined;
}
