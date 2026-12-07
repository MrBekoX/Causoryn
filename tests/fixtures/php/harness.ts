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
import type { BuiltResponse, EdgeRecord, NodeRecord } from "../../../adapters/jvm-php/src/worker/facts.js";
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

/** Analyzes `files` with the PHP support in this process (the same code path as the worker loop). */
export async function analyzePhp(files: readonly PhpFile[], extra: Record<string, unknown> = {}): Promise<BuiltResponse> {
  const runtime = await sharedRuntime();
  const line = requestLine("t", "php", files, extra);
  const request = validateRequest(parseRequestLine(Buffer.from(line, "utf8")), "php", true);
  return analyzeRequest(request, {
    support: PHP_SUPPORT,
    runtime,
    limits: DEFAULT_LIMITS,
    analyzerVersion: ANALYZER_VERSION,
    maxResponseBytes: DEFAULT_LIMITS.maxResponseBytes,
    log: () => undefined,
  });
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
