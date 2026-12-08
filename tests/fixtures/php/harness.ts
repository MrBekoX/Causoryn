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
import { settingsOf } from "../../../adapters/jvm-php/src/worker/assemble.js";
import { Hierarchy } from "../../../adapters/jvm-php/src/worker/common/hierarchy.js";
import { SymbolIndex } from "../../../adapters/jvm-php/src/worker/common/symbols.js";
import { acceptTests } from "../../../adapters/jvm-php/src/worker/common/tests.js";
import type { DeadlineView } from "../../../adapters/jvm-php/src/worker/deadline.js";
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

/** What a test may change of the analyzer's context: a short work budget, or a deadline that is spent. */
export interface PhpAnalysisOptions {
  readonly workLimit?: number;
  readonly deadline?: DeadlineView;
  /** Replaces the `finish` step of the PHP support (a step that fails). */
  readonly finish?: NonNullable<LanguageSupport["finish"]>;
}

/** The response of an analysis and the outline of each file that was analyzed (the facts as the language support extracted them, before the graph is built). */
export interface PhpAnalysis {
  readonly response: BuiltResponse;
  readonly outlines: readonly OutlineFile[];
}

/**
 * Analyzes `files` with the PHP support in this process (the same code path as the worker loop, `finish` step included: the analyzer calls it once, as production does) and keeps the
 * outlines that the facts were resolved from: the outline of every file after the step placed the routes of the routes files.
 */
async function analyzeFinished(files: readonly PhpFile[], extra: Record<string, unknown>, options: PhpAnalysisOptions = {}): Promise<PhpAnalysis> {
  const runtime = await sharedRuntime();
  const line = requestLine("t", "php", files, extra);
  let outlines: readonly OutlineFile[] = [];
  const finish = options.finish ?? PHP_SUPPORT.finish;
  if (finish === undefined) throw new Error("the PHP support has no finish step");
  const response = analyzeRequest(validateRequest(parseRequestLine(Buffer.from(line, "utf8")), "php", true), {
    support: {
      ...PHP_SUPPORT,
      finish: (given, context) => {
        outlines = finish(given, context);
        return outlines as OutlineFile[];
      },
    },
    runtime,
    limits: DEFAULT_LIMITS,
    analyzerVersion: ANALYZER_VERSION,
    maxResponseBytes: DEFAULT_LIMITS.maxResponseBytes,
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    ...(options.workLimit === undefined ? {} : { workLimit: options.workLimit }),
    log: () => undefined,
  });
  return { response, outlines };
}

/** Analyzes `files` with the PHP support in this process, with the `finish` step of the support applied (see `analyzeFinished`). */
export async function analyzePhp(files: readonly PhpFile[], extra: Record<string, unknown> = {}, options: PhpAnalysisOptions = {}): Promise<BuiltResponse> {
  return (await analyzeFinished(files, extra, options)).response;
}

/** Analyzes `files` like `analyzePhp` and keeps the outlines, so a test can read the classification of each route and test that the worker extracted. */
export async function analyzePhpWithOutlines(files: readonly PhpFile[], extra: Record<string, unknown> = {}, options: PhpAnalysisOptions = {}): Promise<PhpAnalysis> {
  return analyzeFinished(files, extra, options);
}

/**
 * The tests of a request as the resolver accepts them, with the classification each one has (the tests that a class declares and the ones it inherits from a parent or a trait): the
 * outlines are joined by the same code that `assembleFacts` runs first, so the classification a graph edge is capped by is the one seen here. Keyed by `path`, a NUL and the qualified name.
 */
export function acceptedPhpTests(outlines: readonly OutlineFile[]): Map<string, "verified" | "heuristic"> {
  const index = new SymbolIndex(outlines, settingsOf(PHP_SUPPORT));
  const accepted = acceptTests(index, new Hierarchy(index));
  return new Map(accepted.map(({ file, test }) => [`${file.path}\u0000${test.qualifiedName}`, test.classification] as const));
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
