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
  IndexingAdaptersPort,
  TreeSitterAdapterPort,
  TreeSitterLanguage,
} from "@causoryn/domain/ports";

import { buildIndexedAdapters } from "../../src/index.js";

/**
 * Test double for the tree-sitter languages: the worker is reported as unavailable, so the
 * pipelines never depend on a real parser run.
 */
function unavailableTreeSitterPort(language: TreeSitterLanguage): TreeSitterAdapterPort {
  const analyzerId = `${language}-worker`;
  return {
    language,
    analyzerId,
    version: "0.1.0",
    defaultRequestTimeoutMs: 30_000,
    defaultResponseMaxChars: 64 * 1024 * 1024,
    async analyzeWorkspace() {
      return {
        analyzerId,
        analyzerVersion: "0.1.0",
        workerAvailable: false,
        state: "partial",
        coverageRatio: 0,
        capabilities: {
          astParse: false,
          symbolResolution: false,
          containsEdges: false,
          callEdges: false,
          importEdges: false,
          routeDetection: "worker-unavailable",
          frameworkLinkers: false,
        },
        unsupportedConstructs: [],
        warnings: [],
        diagnostics: [],
        nodes: [],
        edges: [],
        evidence: [],
      };
    },
  };
}

/**
 * Composes the 5 concrete language adapters (devDependencies of `@causoryn/indexing`)
 * into an `IndexingAdaptersPort` for unit and integration tests.
 */
export function createTestIndexingAdapters(): IndexingAdaptersPort {
  const ports = {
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
  };
  const treeSitterPorts = {
    java: unavailableTreeSitterPort("java"),
    kotlin: unavailableTreeSitterPort("kotlin"),
    php: unavailableTreeSitterPort("php"),
  };
  return {
    indexedAdapters: buildIndexedAdapters({ ...ports, ...treeSitterPorts }),
    ...ports,
    ...treeSitterPorts,
    contracts: contractIndexingPort,
  };
}

export const TEST_INDEXING_ADAPTERS: IndexingAdaptersPort =
  createTestIndexingAdapters();

export const TEST_WORKER_ENTRY_PATH: string = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "test-worker-entry.ts",
);
