/**
 * Contract constants of the Java, Kotlin and PHP adapters.
 *
 * The three adapters share one host-side runner and one tree-sitter worker, but each language keeps
 * its own analyzer id so a grammar update invalidates only the snapshots of that language.
 */
import type {
  AnalyzeTreeSitterWorkspacePortInput,
  SidecarWorkerCapabilities,
  TreeSitterAdapterPortOptions,
  TreeSitterLanguage,
} from "@causoryn/domain";
import type { SidecarSpawnFunction } from "@causoryn/sidecar-ipc";

/** Evidence analyzer id of the Java adapter; the worker reports the same value. */
export const JAVA_WORKER_ADAPTER_ID = "java-worker";

/** Evidence analyzer id of the Kotlin adapter; the worker reports the same value. */
export const KOTLIN_WORKER_ADAPTER_ID = "kotlin-worker";

/** Evidence analyzer id of the PHP adapter; the worker reports the same value. */
export const PHP_WORKER_ADAPTER_ID = "php-worker";

/** Adapter version of all three languages; keep it equal to the worker's analyzer version. */
export const TREE_SITTER_ADAPTER_VERSION = "0.1.0";

/* ------------------------------------------------------------------ */
/* Host-side runner                                                    */
/* ------------------------------------------------------------------ */

/** Languages the shared worker analyzes, in a fixed order. */
export const TREE_SITTER_LANGUAGES: readonly TreeSitterLanguage[] = ["java", "kotlin", "php"];

/** Analyzer id of each language's adapter (the worker reports the same value). */
export const TREE_SITTER_ADAPTER_IDS: Readonly<Record<TreeSitterLanguage, string>> = {
  java: JAVA_WORKER_ADAPTER_ID,
  kotlin: KOTLIN_WORKER_ADAPTER_ID,
  php: PHP_WORKER_ADAPTER_ID,
};

/**
 * Request time of a small analysis: the floor of `requestTimeoutMs`, and the value the indexing
 * service passes when the operator configured nothing. The default means "scale with the request
 * size" (see `resolveRequestTimeoutMs`); any other explicit value is used as given.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Largest response line the host accepts (characters); the worker's own line cap is lower. */
export const DEFAULT_RESPONSE_MAX_CHARS = 64 * 1024 * 1024;

/** How many times a request is re-sent to a fresh process after the worker aborted on a file. */
export const MAX_ABORT_RESTARTS = 3;

/** Heap limit of every worker process. */
export const WORKER_HEAP_FLAG = "--max-old-space-size=1024";

/**
 * V8 flags that go on the command line of each language's process, in front of the fixed
 * arguments. Kotlin's generated lexer makes V8 compile for a long time and use about 580 MiB
 * without `--liftoff-only`; setting the flag from inside the process does not help. A test pins
 * these values against the flags of the registered language supports of the worker.
 */
export const LANGUAGE_V8_FLAGS: Readonly<Record<TreeSitterLanguage, readonly string[]>> = {
  java: [],
  kotlin: ["--liftoff-only"],
  php: [],
};

/**
 * Parent environment variables that reach the worker process. Nothing else is passed (no
 * `NODE_OPTIONS`, no `PATH`, no secrets): the runtime is started by absolute path and the worker
 * starts nothing. `SystemRoot` is the Windows loader's own variable.
 */
export const WORKER_ENV_ALLOWLIST = ["SystemRoot", "TEMP", "TMP"] as const;

export type SpawnFunction = SidecarSpawnFunction;

/** Capability declaration when no worker answered: no symbol-level fact is claimed. */
export const WORKER_UNAVAILABLE_CAPABILITIES: SidecarWorkerCapabilities = {
  astParse: false,
  symbolResolution: false,
  containsEdges: false,
  callEdges: false,
  importEdges: false,
  routeDetection: "worker-unavailable",
  frameworkLinkers: false,
};

/** Options of the adapters: the port options plus a spawn injection for tests. */
export interface TreeSitterAdapterOptions extends TreeSitterAdapterPortOptions {
  /** Test injection; defaults to `node:child_process.spawn`. */
  readonly spawnProcess?: SpawnFunction;
}

/** Input of `analyzeJavaWorkspace`, `analyzeKotlinWorkspace` and `analyzePhpWorkspace`. */
export interface AnalyzeTreeSitterWorkspaceInput extends AnalyzeTreeSitterWorkspacePortInput {
  readonly options?: TreeSitterAdapterOptions;
}
