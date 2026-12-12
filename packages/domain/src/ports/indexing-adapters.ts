import type {
  SnapshotEdgeInput,
  SnapshotEvidenceInput,
  SnapshotNodeInput,
} from "../snapshot.js";
import type { ContractIndexingPort } from "./contract-indexing.js";
import type { AdapterDiagnostic } from "./diagnostic.js";

export type { AdapterDiagnostic } from "./diagnostic.js";

/**
 * Pure TypeScript language-adapter ports and DTOs (ADR-014 Ring 0).
 *
 * Ring 1 (`@causoryn/indexing`) depends only on these pure port contracts
 * instead of `@causoryn/adapter-*` or the `typescript` compiler API.
 * Concrete adapters are injected by the Ring 3 composition root.
 */

export type AdapterLanguage =
  | "typescript"
  | "csharp"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "kotlin"
  | "php";

/** Languages analyzed by the shared tree-sitter worker. */
export type TreeSitterLanguage = "java" | "kotlin" | "php";

export interface IndexedAdapterLevels {
  readonly astParse: string;
  readonly symbolResolution: string;
  readonly frameworkLinkers: string;
}

export interface IndexedAdapterInfo {
  readonly language: AdapterLanguage;
  readonly analyzerId: string;
  readonly version: string;
  readonly levels: IndexedAdapterLevels;
  readonly source: string;
}

/** Shared source-file input DTO (`{ path, content }`) for sidecar adapters. */
export interface AdapterSourceFile {
  readonly path: string;
  readonly content: string;
}

/** Shared relative-path source DTO (`{ relativePath, content }`) for TS and Go module files. */
export interface AdapterRelativeSourceFile {
  readonly relativePath: string;
  readonly content: string;
}

/** Capability descriptor reported by sidecar workers (C#, Python, Go, Rust). */
export interface SidecarWorkerCapabilities {
  readonly astParse: boolean;
  readonly symbolResolution: boolean;
  readonly containsEdges: boolean;
  readonly callEdges: boolean;
  readonly importEdges: boolean;
  readonly routeDetection: string;
  readonly frameworkLinkers: boolean;
}

/* ------------------------------------------------------------------ */
/* TypeScript adapter port                                             */
/* ------------------------------------------------------------------ */

export interface TypeScriptAdapterPortCapabilities {
  readonly astParse: true;
  readonly symbolResolution: true;
  readonly containsEdges: true;
  readonly importEdges: true;
  readonly callEdges: true;
  readonly routeDetection: string;
  readonly frameworkLinkers: readonly string[];
}

export interface TypeScriptAdapterPortInput {
  readonly workspaceId: string;
  readonly rootDir: string;
  readonly sources: readonly AdapterRelativeSourceFile[];
  readonly configFiles?: readonly AdapterRelativeSourceFile[];
  readonly packageFiles?: readonly AdapterRelativeSourceFile[];
}

export interface TypeScriptAdapterPortResult {
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly state: "ready" | "partial";
  readonly capabilities: TypeScriptAdapterPortCapabilities;
  readonly coverageRatio: number;
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly AdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
}

export interface TypeScriptAdapterPort {
  readonly analyzerId: string;
  readonly version: string;
  readonly frameworkLinkers: readonly string[];
  analyzeProgram(input: TypeScriptAdapterPortInput): TypeScriptAdapterPortResult;
}

/* ------------------------------------------------------------------ */
/* C# Roslyn adapter port                                              */
/* ------------------------------------------------------------------ */

export interface CSharpAdapterPortOptions {
  readonly workerDllPath?: string;
  readonly dotnetCommand?: string;
  readonly requestTimeoutMs?: number;
  readonly responseMaxChars?: number;
}

/**
 * Prefix of the warnings that say a build/project input of a commit analysis
 * was degraded (history tools): the stable marker the indexing worker uses to
 * pick them out of the run warnings and the history envelope note shows.
 */
export const BUILD_INPUT_NOTE_PREFIX = "build inputs: ";

export interface AnalyzeCSharpWorkspacePortInput {
  readonly workspaceId: string;
  readonly files: readonly AdapterSourceFile[];
  readonly rootDir?: string;
  readonly referenceDirs?: readonly string[];
  readonly options?: CSharpAdapterPortOptions;
  /**
   * Build files (`*.csproj`, `Directory.Build.props`) of the analyzed commit,
   * workspace-relative. When present the project model is built from them
   * instead of the working tree under `rootDir`, and the working tree's NuGet
   * restore output is used only when it matches them (history commit analysis).
   * Absent: the working tree is read (normal indexing).
   */
  readonly buildInputs?: readonly AdapterRelativeSourceFile[];
}

export interface CSharpAdapterPortResult {
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly workerAvailable: boolean;
  readonly state: "ready" | "partial";
  readonly coverageRatio: number;
  readonly capabilities: SidecarWorkerCapabilities;
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly AdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
}

export interface CSharpAdapterPort {
  readonly analyzerId: string;
  readonly version: string;
  readonly defaultDotnetCommand: string;
  readonly defaultRequestTimeoutMs: number;
  readonly workerDllRelativePath: string;
  analyzeWorkspace(input: AnalyzeCSharpWorkspacePortInput): Promise<CSharpAdapterPortResult>;
}

/* ------------------------------------------------------------------ */
/* Python adapter port                                                 */
/* ------------------------------------------------------------------ */

export interface PythonAdapterPortOptions {
  readonly workerScriptPath?: string;
  readonly pythonCommand?: string;
  readonly requestTimeoutMs?: number;
  readonly responseMaxChars?: number;
}

export interface AnalyzePythonWorkspacePortInput {
  readonly workspaceId: string;
  readonly files: readonly AdapterSourceFile[];
  readonly workspaceRoot?: string;
  /**
   * In-memory Python runner configuration files (`pytest.toml`, `.pytest.toml`,
   * `pytest.ini`, `.pytest.ini`, `pyproject.toml`, `tox.ini`, `setup.cfg`) of
   * an analyzed historical commit. When present (even empty), configuration is
   * read exclusively from this list and never from live disk under
   * `workspaceRoot`. Absent: the working tree is read (normal indexing).
   */
  readonly buildInputs?: readonly AdapterRelativeSourceFile[];
  readonly options?: PythonAdapterPortOptions;
}

export interface PythonAdapterPortResult {
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly workerAvailable: boolean;
  readonly state: "ready" | "partial";
  readonly coverageRatio: number;
  readonly capabilities: SidecarWorkerCapabilities;
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly AdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
}

export interface PythonAdapterPort {
  readonly analyzerId: string;
  readonly version: string;
  readonly defaultPythonCommand: string;
  readonly defaultRequestTimeoutMs: number;
  readonly defaultResponseMaxChars: number;
  readonly workerScriptRelativePath: string;
  analyzeWorkspace(input: AnalyzePythonWorkspacePortInput): Promise<PythonAdapterPortResult>;
}

/* ------------------------------------------------------------------ */
/* Go adapter port                                                     */
/* ------------------------------------------------------------------ */

export interface GoAdapterPortOptions {
  readonly goBinaryPath?: string;
  readonly goWorkerBinaryPath?: string;
  readonly workerDir?: string;
  readonly requestTimeoutMs?: number;
  readonly responseMaxChars?: number;
}

export interface AnalyzeGoWorkspacePortInput {
  readonly workspaceId: string;
  readonly files: readonly AdapterSourceFile[];
  readonly moduleFiles?: readonly AdapterRelativeSourceFile[];
  /**
   * In-memory Go workspace build files (`go.work`) of an analyzed historical
   * commit. When present (even empty), `go.work` discovery reads exclusively
   * from this list and never from live disk under `workspaceRoot`. Absent: the
   * working tree is read (normal indexing).
   */
  readonly buildInputs?: readonly AdapterRelativeSourceFile[];
  readonly workspaceRoot?: string;
  readonly options?: GoAdapterPortOptions;
}

export interface GoAdapterPortResult {
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly workerAvailable: boolean;
  readonly state: "ready" | "partial";
  readonly coverageRatio: number;
  readonly capabilities: SidecarWorkerCapabilities;
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly AdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
}

export interface GoAdapterPort {
  readonly analyzerId: string;
  readonly version: string;
  readonly defaultGoBinaryPath: string;
  readonly defaultRequestTimeoutMs: number;
  readonly workerDirRelativePath: string;
  analyzeWorkspace(input: AnalyzeGoWorkspacePortInput): Promise<GoAdapterPortResult>;
}

/* ------------------------------------------------------------------ */
/* Rust adapter port                                                   */
/* ------------------------------------------------------------------ */

export interface RustAdapterPortOptions {
  readonly workerDir?: string;
  readonly workerBinaryName?: string;
  readonly cargoHomeDir?: string;
  readonly requestTimeoutMs?: number;
  readonly responseMaxChars?: number;
  readonly cargoBuildTimeoutMs?: number;
}

export interface AnalyzeRustWorkspacePortInput {
  readonly workspaceId: string;
  readonly files: readonly AdapterSourceFile[];
  readonly workspaceRoot?: string;
  readonly options?: RustAdapterPortOptions;
}

export interface RustAdapterPortResult {
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly workerAvailable: boolean;
  readonly state: "ready" | "partial";
  readonly coverageRatio: number;
  readonly capabilities: SidecarWorkerCapabilities;
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly AdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
}

export interface RustAdapterPort {
  readonly analyzerId: string;
  readonly version: string;
  readonly workerBinaryName: string;
  readonly defaultRequestTimeoutMs: number;
  readonly defaultResponseMaxChars: number;
  readonly defaultCargoBuildTimeoutMs: number;
  defaultWorkerDir(): string;
  analyzeWorkspace(input: AnalyzeRustWorkspacePortInput): Promise<RustAdapterPortResult>;
}

/* ------------------------------------------------------------------ */
/* Tree-sitter adapter port (Java, Kotlin, PHP)                        */
/* ------------------------------------------------------------------ */

export interface TreeSitterAdapterPortOptions {
  readonly workerPath?: string;
  readonly assetsDir?: string;
  readonly requestTimeoutMs?: number;
  readonly responseMaxChars?: number;
}

export interface AnalyzeTreeSitterWorkspacePortInput {
  readonly workspaceId: string;
  readonly files: readonly AdapterSourceFile[];
  readonly workspaceRoot?: string;
  readonly options?: TreeSitterAdapterPortOptions;
}

export interface TreeSitterAdapterPortResult {
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly workerAvailable: boolean;
  readonly state: "ready" | "partial";
  readonly coverageRatio: number;
  readonly capabilities: SidecarWorkerCapabilities;
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly AdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
}

export interface TreeSitterAdapterPort {
  readonly language: TreeSitterLanguage;
  readonly analyzerId: string;
  readonly version: string;
  readonly defaultRequestTimeoutMs: number;
  readonly defaultResponseMaxChars: number;
  analyzeWorkspace(input: AnalyzeTreeSitterWorkspacePortInput): Promise<TreeSitterAdapterPortResult>;
}

/* ------------------------------------------------------------------ */
/* Aggregate indexing adapters port                                    */
/* ------------------------------------------------------------------ */

/** Combined language-adapter dependency port injected into `IndexService`. */
export interface IndexingAdaptersPort {
  readonly indexedAdapters: readonly IndexedAdapterInfo[];
  readonly typescript: TypeScriptAdapterPort;
  readonly csharp: CSharpAdapterPort;
  readonly python: PythonAdapterPort;
  readonly go: GoAdapterPort;
  readonly rust: RustAdapterPort;
  readonly java: TreeSitterAdapterPort;
  readonly kotlin: TreeSitterAdapterPort;
  readonly php: TreeSitterAdapterPort;
  /** Index-time contract discovery (WP7b): contract nodes and PRODUCES/CONSUMES edges. */
  readonly contracts: ContractIndexingPort;
}
