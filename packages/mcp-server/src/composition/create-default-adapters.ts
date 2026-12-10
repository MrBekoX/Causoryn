import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CSHARP_ROSLYN_ADAPTER_ID,
  CSHARP_ROSLYN_ADAPTER_VERSION,
  DEFAULT_DOTNET_COMMAND,
  DEFAULT_REQUEST_TIMEOUT_MS as DEFAULT_CSHARP_REQUEST_TIMEOUT_MS,
  WORKER_DLL_RELATIVE_PATH,
  analyzeCSharpWorkspace,
} from "@causoryn/adapter-csharp-roslyn";
import {
  DEFAULT_GO_BINARY_PATH,
  DEFAULT_REQUEST_TIMEOUT_MS as DEFAULT_GO_REQUEST_TIMEOUT_MS,
  GO_ADAPTER_ID,
  GO_ADAPTER_VERSION,
  WORKER_DIR_RELATIVE_PATH as GO_WORKER_DIR_RELATIVE_PATH,
  analyzeGoWorkspace,
} from "@causoryn/adapter-go";
import {
  JAVA_WORKER_ADAPTER_ID,
  KOTLIN_WORKER_ADAPTER_ID,
  PHP_WORKER_ADAPTER_ID,
  TREE_SITTER_ADAPTER_VERSION,
  createTreeSitterAdapters,
} from "@causoryn/adapter-jvm-php";
import {
  DEFAULT_PYTHON_COMMAND,
  DEFAULT_REQUEST_TIMEOUT_MS as DEFAULT_PYTHON_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_MAX_CHARS as DEFAULT_PYTHON_RESPONSE_MAX_CHARS,
  PYTHON_WORKER_ADAPTER_ID,
  PYTHON_WORKER_ADAPTER_VERSION,
  WORKER_SCRIPT_RELATIVE_PATH,
  analyzePythonWorkspace,
} from "@causoryn/adapter-python";
import {
  DEFAULT_CARGO_BUILD_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS as DEFAULT_RUST_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_MAX_CHARS as DEFAULT_RUST_RESPONSE_MAX_CHARS,
  RUST_ADAPTER_ID,
  RUST_ADAPTER_VERSION,
  WORKER_BINARY_NAME,
  analyzeRustWorkspace,
  defaultWorkerDir,
} from "@causoryn/adapter-rust";
import {
  TS_ADAPTER_ANALYZER_ID,
  TS_ADAPTER_FRAMEWORK_LINKERS,
  TS_ADAPTER_VERSION,
  analyzeTypeScriptProgram,
} from "@causoryn/adapter-typescript";
import { contractIndexingPort } from "@causoryn/contracts";
import type {
  IndexedAdapterInfo,
  IndexingAdaptersPort,
} from "@causoryn/domain/ports";
import { validateWorkerEntryPath } from "@causoryn/indexing";

/**
 * Concrete language-adapter composition root for `@causoryn/mcp-server` (ADR-014 Ring 3).
 *
 * This module is the ONLY place in `packages/mcp-server/src/**` (alongside the
 * bundled worker entry wired through it) that binds `@causoryn/adapter-*`
 * implementations to the Ring 0 `IndexingAdaptersPort` contract.
 */

const TS_FRAMEWORK_LINKERS_LABEL =
  TS_ADAPTER_FRAMEWORK_LINKERS.length === 0
    ? "none"
    : TS_ADAPTER_FRAMEWORK_LINKERS.join("+");

/**
 * Capability descriptors for the default language adapter set wired by
 * `createDefaultIndexingAdapters()` (exposed by `get_capabilities` and used
 * for deterministic multi-language coverage ordering).
 */
export const DEFAULT_INDEXED_ADAPTERS: readonly IndexedAdapterInfo[] = Object.freeze([
  Object.freeze<IndexedAdapterInfo>({
    language: "typescript",
    analyzerId: TS_ADAPTER_ANALYZER_ID,
    version: TS_ADAPTER_VERSION,
    levels: Object.freeze({
      astParse: "L1",
      symbolResolution: "L2",
      frameworkLinkers: TS_FRAMEWORK_LINKERS_LABEL,
    }),
    source: "adapters/typescript",
  }),
  Object.freeze<IndexedAdapterInfo>({
    language: "csharp",
    analyzerId: CSHARP_ROSLYN_ADAPTER_ID,
    version: CSHARP_ROSLYN_ADAPTER_VERSION,
    levels: Object.freeze({
      astParse: "L1",
      symbolResolution: "L2",
      frameworkLinkers: "aspnet-core-route-attributes (L3)",
    }),
    source: "adapters/csharp-roslyn",
  }),
  Object.freeze<IndexedAdapterInfo>({
    language: "python",
    analyzerId: PYTHON_WORKER_ADAPTER_ID,
    version: PYTHON_WORKER_ADAPTER_VERSION,
    levels: Object.freeze({
      astParse: "L1",
      symbolResolution: "L2",
      frameworkLinkers: "decorator-route-pattern (L3)",
    }),
    source: "adapters/python",
  }),
  Object.freeze<IndexedAdapterInfo>({
    language: "go",
    analyzerId: GO_ADAPTER_ID,
    version: GO_ADAPTER_VERSION,
    levels: Object.freeze({
      astParse: "L1",
      symbolResolution: "heuristic-only (no semantic L2)",
      frameworkLinkers: "http-router-registration (L3)",
    }),
    source: "adapters/go",
  }),
  Object.freeze<IndexedAdapterInfo>({
    language: "rust",
    analyzerId: RUST_ADAPTER_ID,
    version: RUST_ADAPTER_VERSION,
    levels: Object.freeze({
      astParse: "L1",
      symbolResolution: "heuristic-heavy",
      frameworkLinkers: "attribute-macro-route (L3)",
    }),
    source: "adapters/rust",
  }),
  Object.freeze<IndexedAdapterInfo>({
    language: "java",
    analyzerId: JAVA_WORKER_ADAPTER_ID,
    version: TREE_SITTER_ADAPTER_VERSION,
    levels: Object.freeze({
      astParse: "L1",
      symbolResolution: "L2",
      frameworkLinkers: "spring-jaxrs-route-annotations (L3)",
    }),
    source: "adapters/jvm-php",
  }),
  Object.freeze<IndexedAdapterInfo>({
    language: "kotlin",
    analyzerId: KOTLIN_WORKER_ADAPTER_ID,
    version: TREE_SITTER_ADAPTER_VERSION,
    levels: Object.freeze({
      astParse: "L1",
      symbolResolution: "L2",
      frameworkLinkers: "spring-route-annotations (L3)",
    }),
    source: "adapters/jvm-php",
  }),
  Object.freeze<IndexedAdapterInfo>({
    language: "php",
    analyzerId: PHP_WORKER_ADAPTER_ID,
    version: TREE_SITTER_ADAPTER_VERSION,
    levels: Object.freeze({
      astParse: "L1",
      symbolResolution: "L2",
      frameworkLinkers: "laravel-symfony-route-pattern (L3)",
    }),
    source: "adapters/jvm-php",
  }),
]);

/** Constructs the default Ring 0 `IndexingAdaptersPort` backed by the 8 concrete adapters. */
export function createDefaultIndexingAdapters(): IndexingAdaptersPort {
  const treeSitter = createTreeSitterAdapters();
  return {
    indexedAdapters: DEFAULT_INDEXED_ADAPTERS,
    typescript: {
      analyzerId: TS_ADAPTER_ANALYZER_ID,
      version: TS_ADAPTER_VERSION,
      frameworkLinkers: TS_ADAPTER_FRAMEWORK_LINKERS,
      analyzeProgram: analyzeTypeScriptProgram,
    },
    csharp: {
      analyzerId: CSHARP_ROSLYN_ADAPTER_ID,
      version: CSHARP_ROSLYN_ADAPTER_VERSION,
      defaultDotnetCommand: DEFAULT_DOTNET_COMMAND,
      defaultRequestTimeoutMs: DEFAULT_CSHARP_REQUEST_TIMEOUT_MS,
      workerDllRelativePath: WORKER_DLL_RELATIVE_PATH,
      analyzeWorkspace: analyzeCSharpWorkspace,
    },
    python: {
      analyzerId: PYTHON_WORKER_ADAPTER_ID,
      version: PYTHON_WORKER_ADAPTER_VERSION,
      defaultPythonCommand: DEFAULT_PYTHON_COMMAND,
      defaultRequestTimeoutMs: DEFAULT_PYTHON_REQUEST_TIMEOUT_MS,
      defaultResponseMaxChars: DEFAULT_PYTHON_RESPONSE_MAX_CHARS,
      workerScriptRelativePath: WORKER_SCRIPT_RELATIVE_PATH,
      analyzeWorkspace: analyzePythonWorkspace,
    },
    go: {
      analyzerId: GO_ADAPTER_ID,
      version: GO_ADAPTER_VERSION,
      defaultGoBinaryPath: DEFAULT_GO_BINARY_PATH,
      defaultRequestTimeoutMs: DEFAULT_GO_REQUEST_TIMEOUT_MS,
      workerDirRelativePath: GO_WORKER_DIR_RELATIVE_PATH,
      analyzeWorkspace: analyzeGoWorkspace,
    },
    rust: {
      analyzerId: RUST_ADAPTER_ID,
      version: RUST_ADAPTER_VERSION,
      workerBinaryName: WORKER_BINARY_NAME,
      defaultRequestTimeoutMs: DEFAULT_RUST_REQUEST_TIMEOUT_MS,
      defaultResponseMaxChars: DEFAULT_RUST_RESPONSE_MAX_CHARS,
      defaultCargoBuildTimeoutMs: DEFAULT_CARGO_BUILD_TIMEOUT_MS,
      defaultWorkerDir,
      analyzeWorkspace: analyzeRustWorkspace,
    },
    java: treeSitter.java,
    kotlin: treeSitter.kotlin,
    php: treeSitter.php,
    // Index-time contract discovery (WP7b): spec files become contract nodes and edges.
    contracts: contractIndexingPort,
  };
}

/**
 * Resolves the trusted default `worker_threads` entrypoint for `mcp-server`:
 * - bundled `.mjs` runtime: sibling `index-worker.mjs` (or `index-worker-entry.js`)
 * - compiled `.js` output: `dist/index-worker-entry.js` (or `dist/index-worker.mjs`)
 * - dev / Vitest `.ts` source: `src/index-worker-entry.ts`
 *
 * Every candidate is validated fail-closed via `validateWorkerEntryPath` with
 * strict parent-directory containment (rejects symlinks, non-regular files,
 * NUL bytes, and UNC/device paths).
 */
export function resolveDefaultWorkerEntryPath(
  importMetaUrl: string = import.meta.url,
): string | undefined {
  let selfPath: string;
  try {
    selfPath = fileURLToPath(importMetaUrl);
  } catch {
    return undefined;
  }
  const selfDir = path.dirname(selfPath);
  const searchDirs =
    path.basename(selfDir) === "composition"
      ? [selfDir, path.dirname(selfDir)]
      : [selfDir];
  const candidateNames = selfPath.endsWith(".ts")
    ? ["index-worker-entry.ts"]
    : selfPath.endsWith(".mjs")
      ? ["index-worker.mjs", "index-worker-entry.js"]
      : ["index-worker-entry.js", "index-worker.mjs"];
  for (const dir of searchDirs) {
    for (const name of candidateNames) {
      const validated = validateWorkerEntryPath(path.join(dir, name), dir);
      if (validated !== undefined) {
        return validated;
      }
    }
  }
  return undefined;
}
