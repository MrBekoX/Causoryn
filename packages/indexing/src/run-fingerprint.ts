import type {
  CSharpAdapterPortResult,
  GoAdapterPortResult,
  PythonAdapterPortResult,
  RustAdapterPortResult,
  TreeSitterAdapterPortResult,
} from "@causoryn/domain/ports";

import type { AdapterDispatchContext } from "./adapter-dispatch.js";
import {
  buildAnalyzerFingerprint,
  extractRoslynRefPackContext,
  isFingerprintCurrent,
  type RoslynDiscoveryStatus,
  type RoslynRefPackContext,
  type WorkerRunStatus,
} from "./fingerprint.js";
import type { PreparedRun } from "./index-service-types.js";

/**
 * The analyzer fingerprint of a run: the synchronous bridge (no worker started, every sidecar and
 * tree-sitter language `sync-run-degraded`) and the asynchronous pipeline (the real worker states).
 */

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
    java:
      prepared.javaEntries.length > 0
        ? {
            analyzerId: ctx.adapters.java.analyzerId,
            version: ctx.adapters.java.version,
            status: "sync-run-degraded",
            settings: ctx.javaSettings,
          }
        : null,
    kotlin:
      prepared.kotlinEntries.length > 0
        ? {
            analyzerId: ctx.adapters.kotlin.analyzerId,
            version: ctx.adapters.kotlin.version,
            status: "sync-run-degraded",
            settings: ctx.kotlinSettings,
          }
        : null,
    php:
      prepared.phpEntries.length > 0
        ? {
            analyzerId: ctx.adapters.php.analyzerId,
            version: ctx.adapters.php.version,
            status: "sync-run-degraded",
            settings: ctx.phpSettings,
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
    readonly javaResult: TreeSitterAdapterPortResult | undefined;
    readonly kotlinResult: TreeSitterAdapterPortResult | undefined;
    readonly phpResult: TreeSitterAdapterPortResult | undefined;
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
  const javaStatus: WorkerRunStatus =
    results.javaResult === undefined
      ? "ready"
      : results.javaResult.workerAvailable
        ? "ready"
        : "worker-unavailable";
  const kotlinStatus: WorkerRunStatus =
    results.kotlinResult === undefined
      ? "ready"
      : results.kotlinResult.workerAvailable
        ? "ready"
        : "worker-unavailable";
  const phpStatus: WorkerRunStatus =
    results.phpResult === undefined
      ? "ready"
      : results.phpResult.workerAvailable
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
    java:
      prepared.javaEntries.length > 0
        ? {
            analyzerId: ctx.adapters.java.analyzerId,
            version: ctx.adapters.java.version,
            status: javaStatus,
            settings: ctx.javaSettings,
          }
        : null,
    kotlin:
      prepared.kotlinEntries.length > 0
        ? {
            analyzerId: ctx.adapters.kotlin.analyzerId,
            version: ctx.adapters.kotlin.version,
            status: kotlinStatus,
            settings: ctx.kotlinSettings,
          }
        : null,
    php:
      prepared.phpEntries.length > 0
        ? {
            analyzerId: ctx.adapters.php.analyzerId,
            version: ctx.adapters.php.version,
            status: phpStatus,
            settings: ctx.phpSettings,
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

