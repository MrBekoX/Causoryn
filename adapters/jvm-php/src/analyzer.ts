/**
 * Host-side analyzer of the Java, Kotlin and PHP adapters. One runner serves the three languages:
 *
 * - A healthy worker's response is validated against the catalog and mapped to the domain snapshot
 *   input contract; the adapter never creates ids or edges of its own.
 * - An unavailable worker (not found, not startable, crashed, timed out, protocol violation,
 *   integrity failure) never crashes the engine: the result falls back to L0/L1 file-level facts
 *   (File nodes with `sourceHash`), `state: "partial"`, `coverageRatio: 0` and an explicit warning
 *   (also written to stderr).
 * - A worker that aborts on a file (wasm memory) is restarted in a fresh process without that file
 *   (see `restart.ts`).
 * - A problem with one input path is a `DomainError` and never reaches the worker.
 * - A file that breaks a per-file rule of the worker (path characters, path length, content size) is
 *   not sent, because the worker would reject the whole request: it keeps its File node and gets
 *   one warning, and the other files are analyzed (see `request-rules.ts`).
 *
 * Determinism: the input is sorted by path, the request id derives from the workspace id, no clock
 * is read, so the same input gives the same result.
 */
import {
  DomainError,
  type AdapterDiagnostic,
  sha256Hex,
  utf8Encode,
  type TreeSitterAdapterPort,
  type SnapshotNodeInput,
  type TreeSitterAdapterPortResult,
  type TreeSitterLanguage,
} from "@causoryn/domain";
import { nodeSpanSources } from "./node-span.js";
import { displayPath, fileRuleViolation } from "./request-rules.js";
import { mapWorkerResponse, plainText, type MapContext } from "./response-mapper.js";
import { runWithRestarts } from "./restart.js";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_MAX_CHARS,
  TREE_SITTER_ADAPTER_IDS,
  TREE_SITTER_ADAPTER_VERSION,
  TREE_SITTER_LANGUAGES,
  WORKER_UNAVAILABLE_CAPABILITIES,
  type AnalyzeTreeSitterWorkspaceInput,
} from "./types.js";
import { locateWorker } from "./worker-locate.js";
import { requestDeadlineMs, resolveRequestTimeoutMs, runTreeSitterWorker, type WorkerRunOutcome } from "./worker-process.js";

interface SourceEntry {
  readonly relativePath: string;
  readonly content: string;
  readonly sourceHash: string;
}

const LANGUAGE_LABEL: Readonly<Record<TreeSitterLanguage, string>> = {
  java: "Java",
  kotlin: "Kotlin",
  php: "PHP",
};

/** Normalizes one source path; the rejections and error codes are those of the other adapters. */
function normalizeRelativePath(raw: string): string {
  const posix = raw.replace(/\\/g, "/");
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    throw new DomainError("adapter/absolute-source-path", `Absolute source paths are not accepted: ${raw}`);
  }
  for (const segment of posix.split("/")) {
    if (segment.length === 0 || segment === ".") {
      throw new DomainError("adapter/invalid-source-path", `Source path contains an empty or invalid segment: ${raw}`);
    }
    if (segment === "..") {
      throw new DomainError("adapter/source-path-escape", `Source path escapes the workspace root: ${raw}`);
    }
  }
  return posix;
}

/** Sorted, duplicate-free entries with the SHA-256 of each file's UTF-8 content. */
function prepareEntries(files: readonly { readonly path: string; readonly content: string }[]): SourceEntry[] {
  const seen = new Set<string>();
  const entries: SourceEntry[] = [];
  for (const file of files) {
    const relativePath = normalizeRelativePath(file.path);
    if (seen.has(relativePath)) {
      throw new DomainError("adapter/duplicate-source-path", `The same source path was given twice: ${relativePath}`);
    }
    seen.add(relativePath);
    entries.push({ relativePath, content: file.content, sourceHash: sha256Hex(utf8Encode(file.content)) });
  }
  return entries.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
}

/** Most "was not sent" lines kept per run; the rest is counted. */
const MAX_NOT_SENT_LINES = 20;

interface SendPlan {
  /** The files the worker accepts. */
  readonly sendable: readonly SourceEntry[];
  /** The files the worker would reject, with their File node input. */
  readonly withheld: readonly SourceEntry[];
  /** Plain-English warnings, bounded. */
  readonly warnings: readonly string[];
}

/** Splits the entries into the files to send and the files the worker's per-file rules would reject. */
function planSend(language: TreeSitterLanguage, entries: readonly SourceEntry[]): SendPlan {
  const label = LANGUAGE_LABEL[language];
  const sendable: SourceEntry[] = [];
  const withheld: SourceEntry[] = [];
  const warnings: string[] = [];
  for (const entry of entries) {
    const violation = fileRuleViolation(entry.relativePath, entry.content);
    if (violation === undefined) {
      sendable.push(entry);
      continue;
    }
    withheld.push(entry);
    if (warnings.length < MAX_NOT_SENT_LINES) {
      warnings.push(`${displayPath(entry.relativePath)} was not sent to the ${label} worker: ${violation}`);
    }
  }
  if (withheld.length > warnings.length) {
    warnings.push(
      `${String(withheld.length - warnings.length)} more files were not sent to the ${label} worker for the same kinds of reasons`,
    );
  }
  return { sendable, withheld, warnings };
}

/**
 * One diagnostic that names no file when files were withheld. A withheld file keeps its File node,
 * but it was never analyzed: its facts must not be cached as if it had been. A diagnostic without
 * a path keeps the whole language out of the per-file fact cache, so the next incremental run
 * analyzes the language again and reports the gap again.
 *
 * Cost: the language then has no cached facts, and an asynchronous incremental run that finds
 * files of a language without cached facts does not run incrementally at all (it returns
 * undefined and the index service takes the full pipeline). So while a withheld file exists, every
 * asynchronous incremental run falls back to a full run of the whole workspace, other languages
 * included. Renaming or removing the withheld file ends it.
 */
function withheldDiagnostics(language: TreeSitterLanguage, count: number): AdapterDiagnostic[] {
  if (count === 0) return [];
  const label = LANGUAGE_LABEL[language];
  const files = count === 1 ? "1 file was" : `${String(count)} files were`;
  return [
    {
      relativePath: "",
      code: "FILES_NOT_SENT",
      message: `${files} not sent to the ${label} worker (the warnings give the reason); the ${label} facts are partial`,
      line: 0,
    },
  ];
}

function fileNode(language: TreeSitterLanguage, entry: SourceEntry): SnapshotNodeInput {
  return {
    kind: "File",
    qualifiedName: entry.relativePath,
    language,
    relativePath: entry.relativePath,
    attributes: { sourceHash: entry.sourceHash },
  };
}

function totalSourceBytes(entries: readonly SourceEntry[]): number {
  let total = 0;
  for (const entry of entries) total += Buffer.byteLength(entry.content, "utf8");
  return total;
}

function fallbackResult(
  language: TreeSitterLanguage,
  entries: readonly SourceEntry[],
  reason: string,
  stderr: string,
  skipped: readonly string[],
): TreeSitterAdapterPortResult {
  const warnings = [
    plainText(`${reason} — fell back to L0/L1 file-level facts`),
    ...(stderr.trim().length > 0 ? [`worker stderr: ${plainText(stderr.trim().slice(0, 200))}`] : []),
    ...skipped,
  ];
  // The explicit warning also goes to stderr: stdout belongs to the MCP protocol.
  console.error(`[${language}-adapter] ${warnings[0] ?? reason}`);
  return {
    analyzerId: TREE_SITTER_ADAPTER_IDS[language],
    analyzerVersion: TREE_SITTER_ADAPTER_VERSION,
    workerAvailable: false,
    state: "partial",
    coverageRatio: 0,
    capabilities: WORKER_UNAVAILABLE_CAPABILITIES,
    unsupportedConstructs: [],
    warnings,
    diagnostics: [],
    nodes: entries.map((entry) => fileNode(language, entry)),
    edges: [],
    evidence: [],
  };
}

/** The reason line of a fallback for an outcome that did not map. */
function fallbackReason(language: TreeSitterLanguage, outcome: WorkerRunOutcome, skipped: readonly string[]): string {
  const label = LANGUAGE_LABEL[language];
  if (outcome.status !== "ok") return `${label} worker unavailable (${outcome.detail})`;
  return skipped.some((line) => line.startsWith("worker error"))
    ? `${label} worker rejected the request (worker status "error"); details are in the warnings`
    : `${label} worker unavailable (the response violates the protocol)`;
}

/** Analyzes one language's files with the shared tree-sitter worker. */
export async function analyzeTreeSitterWorkspace(
  language: TreeSitterLanguage,
  input: AnalyzeTreeSitterWorkspaceInput,
): Promise<TreeSitterAdapterPortResult> {
  if (input.workspaceId.trim().length === 0) {
    throw new DomainError("adapter/empty-workspace-id", "workspaceId must not be empty");
  }
  const allEntries = prepareEntries(input.files);
  const plan = planSend(language, allEntries);
  const entries = plan.sendable;
  const options = input.options ?? {};
  const requestId = `analyze:${input.workspaceId}`;

  if (entries.length === 0 && plan.withheld.length > 0) {
    return {
      analyzerId: TREE_SITTER_ADAPTER_IDS[language],
      analyzerVersion: TREE_SITTER_ADAPTER_VERSION,
      workerAvailable: true,
      state: "partial",
      coverageRatio: 0,
      capabilities: WORKER_UNAVAILABLE_CAPABILITIES,
      unsupportedConstructs: [],
      warnings: [
        plainText(`no ${LANGUAGE_LABEL[language]} file could be sent to the worker — fell back to L0/L1 file-level facts`),
        ...plan.warnings,
      ],
      diagnostics: withheldDiagnostics(language, plan.withheld.length),
      nodes: allEntries.map((entry) => fileNode(language, entry)),
      edges: [],
      evidence: [],
    };
  }
  const located = locateWorker({ workerPath: options.workerPath, assetsDir: options.assetsDir });
  if ("detail" in located) {
    return fallbackResult(language, allEntries, `${LANGUAGE_LABEL[language]} worker unavailable (${located.detail})`, "", plan.warnings);
  }

  const timeoutMs = resolveRequestTimeoutMs(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, totalSourceBytes(entries));
  const runOnce = (skipPaths: readonly string[]): Promise<WorkerRunOutcome> =>
    runTreeSitterWorker({
      language,
      workerPath: located.workerPath,
      requestPayload: {
        id: requestId,
        type: "analyze",
        protocolVersion: "1",
        language,
        files: entries.map((entry) => ({ path: entry.relativePath, content: entry.content })),
        ...(skipPaths.length > 0 ? { skipPaths } : {}),
        // The worker cannot see the withheld files; it caps every resolution that rests on the
        // absence of a closer candidate when the request is incomplete.
        ...(plan.withheld.length > 0 ? { incomplete: true } : {}),
        deadlineMs: requestDeadlineMs(timeoutMs),
      },
      requestTimeoutMs: timeoutMs,
      responseMaxChars: options.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
      ...(input.workspaceRoot !== undefined ? { untrustedRoots: [input.workspaceRoot] } : {}),
      spawnProcess: options.spawnProcess,
    });

  const restarted = await runWithRestarts({ requestPaths: entries.map((entry) => entry.relativePath), runOnce });
  const outcome = restarted.outcome;
  const skipped: string[] = [];
  if (outcome.status === "ok") {
    const context: MapContext = {
      expectedId: requestId,
      language,
      analyzerId: TREE_SITTER_ADAPTER_IDS[language],
      analyzerVersion: TREE_SITTER_ADAPTER_VERSION,
      paths: new Set(entries.map((entry) => entry.relativePath)),
      spanSources: nodeSpanSources(entries),
    };
    const mapped = mapWorkerResponse(outcome.response, context, skipped);
    if (mapped !== null) {
      return {
        analyzerId: TREE_SITTER_ADAPTER_IDS[language],
        analyzerVersion: TREE_SITTER_ADAPTER_VERSION,
        workerAvailable: true,
        state: plan.withheld.length > 0 ? "partial" : mapped.state,
        coverageRatio: mapped.coverageRatio,
        capabilities: mapped.capabilities,
        unsupportedConstructs: mapped.unsupportedConstructs,
        warnings: [...mapped.workerWarnings, ...restarted.notes, ...skipped, ...plan.warnings],
        diagnostics: [...mapped.diagnostics, ...withheldDiagnostics(language, plan.withheld.length)],
        nodes: [...mapped.nodes, ...plan.withheld.map((entry) => fileNode(language, entry))],
        edges: mapped.edges,
        evidence: mapped.evidence,
      };
    }
  }
  return fallbackResult(language, allEntries, fallbackReason(language, outcome, skipped), outcome.stderr, [
    ...restarted.notes,
    ...skipped,
    ...plan.warnings,
  ]);
}

export function analyzeJavaWorkspace(input: AnalyzeTreeSitterWorkspaceInput): Promise<TreeSitterAdapterPortResult> {
  return analyzeTreeSitterWorkspace("java", input);
}

export function analyzeKotlinWorkspace(input: AnalyzeTreeSitterWorkspaceInput): Promise<TreeSitterAdapterPortResult> {
  return analyzeTreeSitterWorkspace("kotlin", input);
}

export function analyzePhpWorkspace(input: AnalyzeTreeSitterWorkspaceInput): Promise<TreeSitterAdapterPortResult> {
  return analyzeTreeSitterWorkspace("php", input);
}

/**
 * The three composition-root ports, one per language, all backed by the same runner. Hand the
 * result to `IndexingAdaptersPort` (`java`, `kotlin`, `php`).
 */
export function createTreeSitterAdapters(): Readonly<Record<TreeSitterLanguage, TreeSitterAdapterPort>> {
  const port = (language: TreeSitterLanguage): TreeSitterAdapterPort => ({
    language,
    analyzerId: TREE_SITTER_ADAPTER_IDS[language],
    version: TREE_SITTER_ADAPTER_VERSION,
    defaultRequestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    defaultResponseMaxChars: DEFAULT_RESPONSE_MAX_CHARS,
    analyzeWorkspace: (input) => analyzeTreeSitterWorkspace(language, input),
  });
  return Object.fromEntries(TREE_SITTER_LANGUAGES.map((language) => [language, port(language)])) as Record<
    TreeSitterLanguage,
    TreeSitterAdapterPort
  >;
}
