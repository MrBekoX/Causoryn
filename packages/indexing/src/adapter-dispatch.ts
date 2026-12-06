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
} from "@causoryn/domain/ports";

import {
  buildAnalyzerFingerprint,
  extractRoslynRefPackContext,
  isFingerprintCurrent,
  type GoIndexSettings,
  type PythonIndexSettings,
  type RoslynAdapterSettings,
  type RoslynDiscoveryStatus,
  type RoslynRefPackContext,
  type RustIndexSettings,
  type WorkerRunStatus,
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
import { csharpBuildInputs, type BuildInputFile } from "./build-inputs.js";
import type { InventoryEntry } from "./inventory.js";

export interface AdapterDispatchContext {
  readonly workspaceId: string;
  readonly adapters: IndexingAdaptersPort;
  readonly csharpSettings: RoslynAdapterSettings;
  readonly pythonSettings: PythonIndexSettings;
  readonly goSettings: GoIndexSettings;
  readonly rustSettings: RustIndexSettings;
  readonly hasExplicitRustWorkerDir: boolean;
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
      requestTimeoutMs: ctx.csharpSettings.requestTimeoutMs,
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
  readonly lang: "csharp" | "python" | "go" | "rust";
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
  ];
}

export function buildSyncRunFingerprint(
  ctx: AdapterDispatchContext,
  prepared: PreparedRun,
): string {
  return buildAnalyzerFingerprint({
    typescript:
      prepared.tsEntries.length > 0
        ? {
            analyzerId: ctx.adapters.typescript.analyzerId,
            version: ctx.adapters.typescript.version,
          }
        : null,
    csharp:
      prepared.csEntries.length > 0
        ? {
            analyzerId: ctx.adapters.csharp.analyzerId,
            version: ctx.adapters.csharp.version,
            discovery: "sync-run-degraded",
            refPacks: null,
            settings: ctx.csharpSettings,
          }
        : null,
    python:
      prepared.pyEntries.length > 0
        ? {
            analyzerId: ctx.adapters.python.analyzerId,
            version: ctx.adapters.python.version,
            status: "sync-run-degraded",
            settings: ctx.pythonSettings,
          }
        : null,
    go:
      prepared.goEntries.length > 0
        ? {
            analyzerId: ctx.adapters.go.analyzerId,
            version: ctx.adapters.go.version,
            status: "sync-run-degraded",
            settings: ctx.goSettings,
          }
        : null,
    rust:
      prepared.rsEntries.length > 0
        ? {
            analyzerId: ctx.adapters.rust.analyzerId,
            version: ctx.adapters.rust.version,
            status: "sync-run-degraded",
            settings: ctx.rustSettings,
          }
        : null,
  });
}

export function buildAsyncRunFingerprint(
  ctx: AdapterDispatchContext,
  prepared: PreparedRun,
  results: {
    readonly csharpResult: CSharpAdapterPortResult | undefined;
    readonly pythonResult: PythonAdapterPortResult | undefined;
    readonly goResult: GoAdapterPortResult | undefined;
    readonly rustResult: RustAdapterPortResult | undefined;
  },
): string {
  // fp2 ref-pack keşfi: worker healthy koştuysa yanıt warnings'inden
  // türetilir; healthy yanıtta keşif bilgisi yoksa nötr "discovery-unknown"
  // etiketi kullanılır — worker'un VARLIĞI ile keşfin BİLİNMESİ aynı
  // şey değildir (denetim bulgusu).
  let discovery: RoslynDiscoveryStatus;
  let refPacks: RoslynRefPackContext | null;
  if (results.csharpResult === undefined || !results.csharpResult.workerAvailable) {
    discovery = "worker-unavailable";
    refPacks = null;
  } else {
    refPacks = extractRoslynRefPackContext(results.csharpResult.warnings);
    discovery = refPacks === null ? "discovery-unknown" : "performed";
  }

  // M2: sidecar worker durumları — koşuma katılan her dilin GERÇEK
  // worker durumu fingerprint'e yazılır (fp1 dersi: worker'ın koşup
  // koşamadığı graph'ı değiştirir; fp bunu dürüstçe taşımalıdır).
  const pythonStatus: WorkerRunStatus =
    results.pythonResult === undefined
      ? "ready"
      : results.pythonResult.workerAvailable
        ? "ready"
        : "worker-unavailable";
  const goStatus: WorkerRunStatus =
    results.goResult === undefined
      ? "ready"
      : results.goResult.workerAvailable
        ? "ready"
        : "worker-unavailable";
  const rustStatus: WorkerRunStatus =
    results.rustResult === undefined
      ? "ready"
      : results.rustResult.workerAvailable
        ? "ready"
        : "worker-unavailable";

  return buildAnalyzerFingerprint({
    typescript:
      prepared.tsEntries.length > 0
        ? {
            analyzerId: ctx.adapters.typescript.analyzerId,
            version: ctx.adapters.typescript.version,
          }
        : null,
    csharp:
      prepared.csEntries.length > 0
        ? {
            analyzerId: ctx.adapters.csharp.analyzerId,
            version: ctx.adapters.csharp.version,
            discovery,
            refPacks,
            settings: ctx.csharpSettings,
          }
        : null,
    python:
      prepared.pyEntries.length > 0
        ? {
            analyzerId: ctx.adapters.python.analyzerId,
            version: ctx.adapters.python.version,
            status: pythonStatus,
            settings: ctx.pythonSettings,
          }
        : null,
    go:
      prepared.goEntries.length > 0
        ? {
            analyzerId: ctx.adapters.go.analyzerId,
            version: ctx.adapters.go.version,
            status: goStatus,
            settings: ctx.goSettings,
          }
        : null,
    rust:
      prepared.rsEntries.length > 0
        ? {
            analyzerId: ctx.adapters.rust.analyzerId,
            version: ctx.adapters.rust.version,
            status: rustStatus,
            settings: ctx.rustSettings,
          }
        : null,
  });
}

/**
 * True when a previously published `analyzerFingerprint` was written by the analyzer build and
 * settings this service would use for `prepared` (see `isFingerprintCurrent`). The no-change
 * and incremental paths reuse a snapshot or its `file_facts` only when this holds; otherwise
 * the whole workspace is analysed again by the full pipeline.
 */
export function isPreviousFingerprintCurrent(
  ctx: AdapterDispatchContext,
  prepared: PreparedRun,
  previousFingerprint: string,
): boolean {
  return isFingerprintCurrent(previousFingerprint, buildSyncRunFingerprint(ctx, prepared));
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
