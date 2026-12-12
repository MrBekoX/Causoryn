import type {
  SnapshotEdgeInput,
  SnapshotEvidenceInput,
  SnapshotNodeInput,
} from "@causoryn/domain";
import type {
  AdapterDiagnostic,
  CSharpAdapterPortResult,
  GoAdapterPortResult,
  IndexingAdaptersPort,
  PythonAdapterPortResult,
  RustAdapterPortResult,
  TreeSitterAdapterPort,
  TreeSitterAdapterPortResult,
} from "@causoryn/domain/ports";

import {
  type GoIndexSettings,
  type JavaIndexSettings,
  type KotlinIndexSettings,
  type PhpIndexSettings,
  type PythonIndexSettings,
  type RoslynAdapterSettings,
  type RustIndexSettings,
  type TreeSitterIndexSettings,
} from "./fingerprint.js";
import { countPathlessDiagnostic, partitionAdapterOutputByFile } from "./file-facts.js";
import { appendAll, toDiagnostic } from "./graph-assembly.js";
import {
  INDEXING_VERSION,
  type AnalyzeCSharpFunction,
  type FileFactRecord,
  type IndexDiagnostic,
  type PreparedRun,
} from "./index-service-types.js";
import {
  csharpBuildInputs,
  goBuildInputs,
  pythonBuildInputs,
  type BuildInputFile,
} from "./build-inputs.js";
import type { InventoryEntry } from "./inventory.js";

export interface AdapterDispatchContext {
  readonly workspaceId: string;
  readonly adapters: IndexingAdaptersPort;
  readonly csharpSettings: RoslynAdapterSettings;
  readonly hasExplicitCsharpTimeout?: boolean;
  readonly pythonSettings: PythonIndexSettings;
  readonly goSettings: GoIndexSettings;
  readonly rustSettings: RustIndexSettings;
  readonly hasExplicitRustWorkerDir: boolean;
  readonly javaSettings: JavaIndexSettings;
  readonly kotlinSettings: KotlinIndexSettings;
  readonly phpSettings: PhpIndexSettings;
  readonly analyzeCSharpFn: AnalyzeCSharpFunction;
  /** Build files of an analyzed commit (history); undefined: the analyzers read the working tree. */
  readonly buildInputs?: readonly BuildInputFile[];
}

/**
 * M2: senkron köprü L0 File node'larının analyzer provenance'ı — dilin
 * kayıtlı sidecar adapter kimliği (enjekte edilen port sabitleri).
 */
export function l0LanguageAnalyzerId(
  language: string,
  adapters: IndexingAdaptersPort,
): string {
  switch (language) {
    case "python":
      return adapters.python.analyzerId;
    case "go":
      return adapters.go.analyzerId;
    case "rust":
      return adapters.rust.analyzerId;
    case "java":
      return adapters.java.analyzerId;
    case "kotlin":
      return adapters.kotlin.analyzerId;
    case "php":
      return adapters.php.analyzerId;
    default:
      return "causoryn-indexing";
  }
}

/** M2: L0 provenance sürümü — dil adapter sürüm sabiti. */
export function l0LanguageAnalyzerVersion(
  language: string,
  adapters: IndexingAdaptersPort,
): string {
  switch (language) {
    case "python":
      return adapters.python.version;
    case "go":
      return adapters.go.version;
    case "rust":
      return adapters.rust.version;
    case "java":
      return adapters.java.version;
    case "kotlin":
      return adapters.kotlin.version;
    case "php":
      return adapters.php.version;
    default:
      return INDEXING_VERSION;
  }
}

export function runCSharpAdapter(
  ctx: AdapterDispatchContext,
  canonicalRoot: string,
  entries: readonly InventoryEntry[],
): Promise<CSharpAdapterPortResult> {
  return ctx.analyzeCSharpFn({
    workspaceId: ctx.workspaceId,
    rootDir: canonicalRoot,
    files: entries.map((entry) => ({
      path: entry.relativePath,
      content: entry.content,
    })),
    ...(ctx.buildInputs === undefined ? {} : { buildInputs: csharpBuildInputs(ctx.buildInputs) }),
    options: {
      dotnetCommand: ctx.csharpSettings.dotnetCommand,
      ...(ctx.hasExplicitCsharpTimeout === false
        ? {}
        : { requestTimeoutMs: ctx.csharpSettings.requestTimeoutMs }),
      workerDllPath: ctx.csharpSettings.workerDllPath,
    },
  });
}

export function runPythonAdapter(
  ctx: AdapterDispatchContext,
  canonicalRoot: string,
  entries: readonly InventoryEntry[],
): Promise<PythonAdapterPortResult> {
  return ctx.adapters.python.analyzeWorkspace({
    workspaceId: ctx.workspaceId,
    workspaceRoot: canonicalRoot,
    files: entries.map((entry) => ({
      path: entry.relativePath,
      content: entry.content,
    })),
    ...(ctx.buildInputs === undefined ? {} : { buildInputs: pythonBuildInputs(ctx.buildInputs) }),
    options: {
      pythonCommand: ctx.pythonSettings.pythonCommand,
      requestTimeoutMs: ctx.pythonSettings.requestTimeoutMs,
      workerScriptPath: ctx.pythonSettings.workerScriptPath,
      responseMaxChars: ctx.pythonSettings.responseMaxChars,
    },
  });
}

export function runGoAdapter(
  ctx: AdapterDispatchContext,
  canonicalRoot: string,
  entries: readonly InventoryEntry[],
  goModEntries: readonly InventoryEntry[],
): Promise<GoAdapterPortResult> {
  return ctx.adapters.go.analyzeWorkspace({
    workspaceId: ctx.workspaceId,
    workspaceRoot: canonicalRoot,
    files: entries.map((entry) => ({
      path: entry.relativePath,
      content: entry.content,
    })),
    ...(goModEntries.length > 0
      ? {
          moduleFiles: goModEntries.map((entry) => ({
            relativePath: entry.relativePath,
            content: entry.content,
          })),
        }
      : {}),
    ...(ctx.buildInputs === undefined ? {} : { buildInputs: goBuildInputs(ctx.buildInputs) }),
    options: {
      goBinaryPath: ctx.goSettings.goBinaryPath,
      ...(ctx.goSettings.goWorkerBinaryPath.length > 0
        ? { goWorkerBinaryPath: ctx.goSettings.goWorkerBinaryPath }
        : {}),
      workerDir: ctx.goSettings.workerDir,
      requestTimeoutMs: ctx.goSettings.requestTimeoutMs,
    },
  });
}

export function runRustAdapter(
  ctx: AdapterDispatchContext,
  canonicalRoot: string,
  entries: readonly InventoryEntry[],
): Promise<RustAdapterPortResult> {
  return ctx.adapters.rust.analyzeWorkspace({
    workspaceId: ctx.workspaceId,
    workspaceRoot: canonicalRoot,
    files: entries.map((entry) => ({
      path: entry.relativePath,
      content: entry.content,
    })),
    options: {
      ...(ctx.hasExplicitRustWorkerDir
        ? { workerDir: ctx.rustSettings.workerDir }
        : {}),
      workerBinaryName: ctx.rustSettings.workerBinaryName,
      ...(ctx.rustSettings.cargoHomeDir.length > 0
        ? { cargoHomeDir: ctx.rustSettings.cargoHomeDir }
        : {}),
      requestTimeoutMs: ctx.rustSettings.requestTimeoutMs,
      responseMaxChars: ctx.rustSettings.responseMaxChars,
      cargoBuildTimeoutMs: ctx.rustSettings.cargoBuildTimeoutMs,
    },
  });
}

/** Shared body of the Java, Kotlin and PHP runs: one tree-sitter worker port, one effective setting set. */
function runTreeSitterAdapter(
  port: TreeSitterAdapterPort,
  settings: TreeSitterIndexSettings,
  workspaceId: string,
  canonicalRoot: string,
  entries: readonly InventoryEntry[],
): Promise<TreeSitterAdapterPortResult> {
  return port.analyzeWorkspace({
    workspaceId,
    workspaceRoot: canonicalRoot,
    files: entries.map((entry) => ({
      path: entry.relativePath,
      content: entry.content,
    })),
    options: {
      ...(settings.workerPath.length > 0 ? { workerPath: settings.workerPath } : {}),
      ...(settings.assetsDir.length > 0 ? { assetsDir: settings.assetsDir } : {}),
      requestTimeoutMs: settings.requestTimeoutMs,
      responseMaxChars: settings.responseMaxChars,
    },
  });
}

export function runJavaAdapter(
  ctx: AdapterDispatchContext,
  canonicalRoot: string,
  entries: readonly InventoryEntry[],
): Promise<TreeSitterAdapterPortResult> {
  return runTreeSitterAdapter(ctx.adapters.java, ctx.javaSettings, ctx.workspaceId, canonicalRoot, entries);
}

export function runKotlinAdapter(
  ctx: AdapterDispatchContext,
  canonicalRoot: string,
  entries: readonly InventoryEntry[],
): Promise<TreeSitterAdapterPortResult> {
  return runTreeSitterAdapter(ctx.adapters.kotlin, ctx.kotlinSettings, ctx.workspaceId, canonicalRoot, entries);
}

export function runPhpAdapter(
  ctx: AdapterDispatchContext,
  canonicalRoot: string,
  entries: readonly InventoryEntry[],
): Promise<TreeSitterAdapterPortResult> {
  return runTreeSitterAdapter(ctx.adapters.php, ctx.phpSettings, ctx.workspaceId, canonicalRoot, entries);
}

export function collectSidecarDiagnostics(
  language: string,
  result: {
    readonly diagnostics: readonly AdapterDiagnostic[];
    readonly warnings: readonly string[];
  },
  warnings: string[],
  diagnostics: IndexDiagnostic[],
  pathlessByLanguage: Map<string, number>,
): void {
  for (const diagnostic of result.diagnostics) {
    diagnostics.push(toDiagnostic(diagnostic));
    countPathlessDiagnostic(pathlessByLanguage, language, diagnostic);
    warnings.push(
      `diagnostic: ${diagnostic.relativePath}:${String(diagnostic.line)} ${diagnostic.code} ${diagnostic.message}`,
    );
  }
  appendAll(warnings, result.warnings);
}

export interface SidecarLanguageSpec {
  readonly lang: "csharp" | "python" | "go" | "rust" | "java" | "kotlin" | "php";
  readonly entries: readonly InventoryEntry[];
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly runAdapter: (subset: readonly InventoryEntry[]) => Promise<{
    readonly workerAvailable: boolean;
    readonly state: "ready" | "partial";
    readonly nodes: readonly SnapshotNodeInput[];
    readonly edges: readonly SnapshotEdgeInput[];
    readonly evidence: readonly SnapshotEvidenceInput[];
    readonly diagnostics: readonly AdapterDiagnostic[];
    readonly warnings: readonly string[];
  }>;
}

export function buildAsyncSidecarSpecs(
  ctx: AdapterDispatchContext,
  prepared: PreparedRun,
): readonly SidecarLanguageSpec[] {
  return [
    {
      lang: "csharp",
      entries: prepared.csEntries,
      analyzerId: ctx.adapters.csharp.analyzerId,
      analyzerVersion: ctx.adapters.csharp.version,
      runAdapter: (subset) => runCSharpAdapter(ctx, prepared.canonicalRoot, subset),
    },
    {
      lang: "python",
      entries: prepared.pyEntries,
      analyzerId: ctx.adapters.python.analyzerId,
      analyzerVersion: ctx.adapters.python.version,
      runAdapter: (subset) => runPythonAdapter(ctx, prepared.canonicalRoot, subset),
    },
    {
      lang: "go",
      entries: prepared.goEntries,
      analyzerId: ctx.adapters.go.analyzerId,
      analyzerVersion: ctx.adapters.go.version,
      runAdapter: (subset) =>
        runGoAdapter(ctx, prepared.canonicalRoot, subset, prepared.goModEntries),
    },
    {
      lang: "rust",
      entries: prepared.rsEntries,
      analyzerId: ctx.adapters.rust.analyzerId,
      analyzerVersion: ctx.adapters.rust.version,
      runAdapter: (subset) => runRustAdapter(ctx, prepared.canonicalRoot, subset),
    },
    {
      lang: "java",
      entries: prepared.javaEntries,
      analyzerId: ctx.adapters.java.analyzerId,
      analyzerVersion: ctx.adapters.java.version,
      runAdapter: (subset) => runJavaAdapter(ctx, prepared.canonicalRoot, subset),
    },
    {
      lang: "kotlin",
      entries: prepared.kotlinEntries,
      analyzerId: ctx.adapters.kotlin.analyzerId,
      analyzerVersion: ctx.adapters.kotlin.version,
      runAdapter: (subset) => runKotlinAdapter(ctx, prepared.canonicalRoot, subset),
    },
    {
      lang: "php",
      entries: prepared.phpEntries,
      analyzerId: ctx.adapters.php.analyzerId,
      analyzerVersion: ctx.adapters.php.version,
      runAdapter: (subset) => runPhpAdapter(ctx, prepared.canonicalRoot, subset),
    },
  ];
}

export function buildFullRunFileFactMaps(input: {
  readonly workspaceId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly prepared: PreparedRun;
  readonly tsNodes: readonly SnapshotNodeInput[];
  readonly tsEdges: readonly SnapshotEdgeInput[];
  readonly csharpResult: CSharpAdapterPortResult | undefined;
  readonly pythonResult: PythonAdapterPortResult | undefined;
  readonly goResult: GoAdapterPortResult | undefined;
  readonly rustResult: RustAdapterPortResult | undefined;
  readonly javaResult: TreeSitterAdapterPortResult | undefined;
  readonly kotlinResult: TreeSitterAdapterPortResult | undefined;
  readonly phpResult: TreeSitterAdapterPortResult | undefined;
}): Array<ReadonlyMap<string, FileFactRecord>> {
  const factMaps: Array<ReadonlyMap<string, FileFactRecord>> = [];
  if (input.prepared.tsEntries.length > 0) {
    factMaps.push(
      partitionAdapterOutputByFile({
        workspaceId: input.workspaceId,
        analyzerFingerprint: input.fingerprint,
        language: "typescript",
        updatedAt: input.createdAt,
        targetEntries: input.prepared.tsEntries,
        nodes: input.tsNodes,
        edges: input.tsEdges,
        evidence: [],
      }),
    );
  }
  const sidecarOutputs: ReadonlyArray<{
    readonly language: string;
    readonly entries: readonly InventoryEntry[];
    readonly result:
      | {
          readonly workerAvailable: boolean;
          readonly nodes: readonly SnapshotNodeInput[];
          readonly edges: readonly SnapshotEdgeInput[];
          readonly evidence: readonly SnapshotEvidenceInput[];
        }
      | undefined;
  }> = [
    { language: "csharp", entries: input.prepared.csEntries, result: input.csharpResult },
    { language: "python", entries: input.prepared.pyEntries, result: input.pythonResult },
    { language: "go", entries: input.prepared.goEntries, result: input.goResult },
    { language: "rust", entries: input.prepared.rsEntries, result: input.rustResult },
    { language: "java", entries: input.prepared.javaEntries, result: input.javaResult },
    { language: "kotlin", entries: input.prepared.kotlinEntries, result: input.kotlinResult },
    { language: "php", entries: input.prepared.phpEntries, result: input.phpResult },
  ];
  for (const item of sidecarOutputs) {
    if (item.result !== undefined && item.result.workerAvailable) {
      factMaps.push(
        partitionAdapterOutputByFile({
          workspaceId: input.workspaceId,
          analyzerFingerprint: input.fingerprint,
          language: item.language,
          updatedAt: input.createdAt,
          targetEntries: item.entries,
          nodes: item.result.nodes,
          edges: item.result.edges,
          evidence: item.result.evidence,
        }),
      );
    }
  }
  return factMaps;
}
