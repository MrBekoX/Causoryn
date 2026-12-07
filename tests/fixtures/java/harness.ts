/**
 * Test harness of the Java analyzer: runs the real worker code (request validation, parser runtime,
 * outline extraction, fact assembly) in this process with one shared parser runtime, and offers small
 * queries over the response. The built production bundle is exercised separately through
 * `runProductionWorker`, which starts the worker with the production command line.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRequest } from "../../../adapters/jvm-php/src/worker/analyze.js";
import type { BuiltResponse, EdgeRecord, NodeRecord } from "../../../adapters/jvm-php/src/worker/facts.js";
import type { EmbeddedLock } from "../../../adapters/jvm-php/src/worker/integrity.js";
import { JAVA_SUPPORT } from "../../../adapters/jvm-php/src/worker/java/outline.js";
import { ANALYZER_VERSION, DEFAULT_LIMITS } from "../../../adapters/jvm-php/src/worker/limits.js";
import { ParserRuntime } from "../../../adapters/jvm-php/src/worker/runtime.js";
import { parseRequestLine, validateRequest } from "../../../adapters/jvm-php/src/worker/validate.js";
import { WORKER_DIST_DIR, requestLine, runWorkerProcess, type WorkerRun } from "../../helpers/tree-sitter-worker-process.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FIXTURE_ROOT = path.dirname(fileURLToPath(import.meta.url));

/** A source file of a request. */
export interface JavaFile {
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
  const java = lock.grammars["java"] as LockFile & { file: string };
  return {
    runtime: { "web-tree-sitter.wasm": { sha256: runtime.sha256, bytes: runtime.bytes } },
    grammars: { java: { file: path.basename(java.file), sha256: java.sha256, bytes: java.bytes } },
  };
}

let runtimePromise: Promise<ParserRuntime> | undefined;

function sharedRuntime(): Promise<ParserRuntime> {
  runtimePromise ??= ParserRuntime.start({
    assetsDir: path.join(WORKER_DIST_DIR, "tree-sitter"),
    support: JAVA_SUPPORT,
    limits: DEFAULT_LIMITS,
    log: () => undefined,
    lock: embeddedLock(),
  });
  return runtimePromise;
}

/** Analyzes `files` with the Java support in this process (the same code path as the worker loop). */
export async function analyzeJava(
  files: readonly JavaFile[],
  extra: Record<string, unknown> = {},
  maxResponseBytes: number = DEFAULT_LIMITS.maxResponseBytes,
): Promise<BuiltResponse> {
  const runtime = await sharedRuntime();
  const line = requestLine("t", "java", files, extra);
  const request = validateRequest(parseRequestLine(Buffer.from(line, "utf8")), "java", true);
  return analyzeRequest(request, {
    support: JAVA_SUPPORT,
    runtime,
    limits: DEFAULT_LIMITS,
    analyzerVersion: ANALYZER_VERSION,
    maxResponseBytes,
    log: () => undefined,
  });
}

/** Analyzes one file named `App.java` (or `name`). */
export function analyzeOne(content: string, name = "App.java"): Promise<BuiltResponse> {
  return analyzeJava([{ path: name, content }]);
}

/** Starts the built production worker with the production command line and returns its raw run. */
export function runProductionWorker(
  files: readonly JavaFile[],
  timeoutMs = 120_000,
  options: { readonly v8Flags?: readonly string[]; readonly permission?: boolean } = {},
): Promise<WorkerRun> {
  return runWorkerProcess({
    bundle: "production",
    language: "java",
    input: [requestLine("p", "java", files)],
    timeoutMs,
    ...options,
  });
}

/** Every `.java` file under `tests/fixtures/java/<name>` (POSIX paths relative to that directory), in path order. */
export function loadFixture(name: string): JavaFile[] {
  const root = path.join(FIXTURE_ROOT, name);
  const files: JavaFile[] = [];
  const visit = (directory: string): void => {
    // The kind of each entry comes from the directory listing itself, so no path is checked and then read.
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of entries) {
      const entry = dirent.name;
      const full = path.join(directory, entry);
      if (dirent.isDirectory()) visit(full);
      else if (dirent.isFile() && entry.endsWith(".java")) {
        files.push({ path: path.relative(root, full).split(path.sep).join("/"), content: readFileSync(full, "utf8") });
      }
    }
  };
  visit(root);
  return files;
}

/** Nodes of one kind, as `qualifiedName` strings in response order. */
export function names(response: BuiltResponse, kind: NodeRecord["kind"]): string[] {
  return response.nodes.filter((candidate) => candidate.kind === kind).map((candidate) => candidate.qualifiedName);
}

/** The node of a kind and qualified name. */
export function node(response: BuiltResponse, kind: NodeRecord["kind"], qualifiedName: string): NodeRecord | undefined {
  return response.nodes.find((candidate) => candidate.kind === kind && candidate.qualifiedName === qualifiedName);
}

/** Edges of a kind (optionally from / to a qualified name). */
export function edges(response: BuiltResponse, kind: EdgeRecord["kind"], from?: string, to?: string): EdgeRecord[] {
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

/** Nodes of every kind except `File` and `UnknownExternal`, as `Kind qualifiedName` lines, sorted. */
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

/** The body of a class with `members` (one declaration per line), for the one-construct fixtures. */
export function inClass(members: string, imports = ""): string {
  return `package demo;\n${imports}\nclass App {\n${members}\n}\n`;
}
