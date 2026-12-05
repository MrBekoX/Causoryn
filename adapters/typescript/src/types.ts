/**
 * @causoryn/adapter-typescript — genel sözleşme tipleri (TŞ v2.1 §7, §7.1, §8).
 *
 * Adapter girdisi bellek-içi kaynak çantasıdır: adapter KULLANICI
 * WORKSPACE'İNE KENDİ YAZMAZ, salt-okunur iş yapar (ADR-008). `rootDir`
 * yalnızca module-resolution çapası ve sanal mutlak yol ad alanıdır;
 * lib/.d.ts ve harici modül çözümlemesi TS Compiler API'nin salt-okunur
 * `ts.sys` erişimi üzerinden yapılır.
 *
 * Çıktı, `packages/domain`'in `createSnapshot` girdi sözleşmesiyle
 * birebir uyumludur (SnapshotNodeInput / SnapshotEdgeInput); adapter hiçbir
 * zaman kendi şemasını icat etmez ve ID üretmez — ID'ler domain
 * katmanında deterministik olarak üretilir (TŞ §8 invariant iii).
 */

import type ts from "typescript";

import type {
  SnapshotEdgeInput,
  SnapshotNodeInput,
} from "@causoryn/domain";

/** Adapter çıktılarında sabit analyzer kimliği (TŞ §8 Evidence.analyzerId). */
export const TS_ADAPTER_ANALYZER_ID = "ts-adapter";

/**
 * Analyzer version; written to Evidence.analyzerVersion and into the `fp4` fingerprint.
 * 0.2.0 (WP9c): `attributes.cyclomatic` on Function/Method/Test nodes.
 */
export const TS_ADAPTER_VERSION = "0.2.0";

/** Adapter'a verilen tek kaynak dosya (bellek-içi, salt-okunur). */
export interface TsAdapterSourceFile {
  /** Workspace-relative POSIX yolu ("src/app.ts"); "..", mutlak yol yasak. */
  readonly relativePath: string;
  readonly content: string;
}

/**
 * Opaque incremental state returned alongside analysis results so callers can
 * reuse unchanged `ts.SourceFile` ASTs across incremental runs via
 * `ts.createProgram(..., oldProgram)` with byte-identical deterministic output.
 */
export interface TypeScriptIncrementalState {
  readonly program: ts.Program;
  readonly sourceHashes: ReadonlyMap<string, string>;
  readonly optionsSignature: string;
}

/** `analyzeTypeScriptProgram` girdisi. */
export interface TypeScriptAdapterInput {
  /** Opaque workspace kimliği; boş/boşluk reddedilir. */
  readonly workspaceId: string;
  /**
   * Module-resolution çapası (mutlak dizin). Adapter bu dizine YAZMAZ;
   * relative import çözümlemesi ve node_modules taraması bu kökten yürür.
   */
  readonly rootDir: string;
  readonly sources: readonly TsAdapterSourceFile[];
  /**
   * İsteğe bağlı `tsconfig.json` / `jsconfig.json` / `tsconfig.*.json` dosyaları
   * (WorkspaceAccessPolicy yetkili, bellek-içi salt-okunur). Verilmezse ve
   * `rootDir` diskte mevcutsa güvenli salt-okunur disk fallback uygulanır.
   */
  readonly configFiles?: readonly TsAdapterSourceFile[];
  /**
   * Optional in-memory workspace `package.json` manifests (strictly read-only,
   * root-confined). When omitted and `rootDir` exists on disk, bounded safe
   * read-only discovery scans workspace `package.json` manifests inside
   * `rootDir` (max depth 4, max 256 manifests, rejecting symlinks).
   */
  readonly packageFiles?: readonly TsAdapterSourceFile[];
  /**
   * Optional previous `ts.Program` to pass as `oldProgram` to `ts.createProgram`
   * for reusing unchanged `ts.SourceFile` ASTs across incremental runs.
   */
  readonly previousProgram?: ts.Program;
  /**
   * Optional opaque incremental state from a previous run (`result.nextIncrementalState`)
   * enabling O(1) hash-verified `ts.SourceFile` reuse across incremental runs.
   */
  readonly incrementalState?: TypeScriptIncrementalState;
}

/** Alias for `TypeScriptAdapterInput` for workspace-level callers. */
export type AnalyzeTypeScriptWorkspaceOptions = TypeScriptAdapterInput;

/**
 * Framework linker kimlikleri (sprint-2 B3). Her kimlik, `extractFrameworkEdges`
 * kapısı üzerinden çalışan bir L3 linker geçişine karşılık gelir.
 */
export type FrameworkLinkerId = "express" | "nextjs";

/**
 * Aktif framework linker kimlikleri — `capabilities.frameworkLinkers` ile
 * AYNI kaynak (denetim bulgusu 1 düzeltmesi: indexing metadata'sı buradan
 * türetilir; ikinci sabit kopya tutulmaz, sürüklenme olmaz).
 */
export const TS_ADAPTER_FRAMEWORK_LINKERS: readonly FrameworkLinkerId[] = [
  "express",
  "nextjs",
];

/**
 * `analyzeTypeScriptProgramWithFrameworks` çıktısı: TEK analiz koşumuyla
 * ana sonuç + framework linker katkısı (denetim bulgusu 3 düzeltmesi —
 * iki API'yi ayrı ayrı çağıran istemcinin 2x derleme maliyetini önler).
 */
export interface TypeScriptAnalysisRun {
  readonly result: TypeScriptAdapterResult;
  readonly framework: FrameworkEdgesResult;
  /**
   * Non-enumerable incremental state for reusing `ts.Program` / `ts.SourceFile`
   * across incremental runs without affecting `JSON.stringify` determinism.
   */
  readonly nextIncrementalState?: TypeScriptIncrementalState;
}

/** Incremental analysis run with explicit enumerable `nextIncrementalState`. */
export interface TypeScriptIncrementalAnalysisRun {
  readonly result: TypeScriptAdapterResult;
  readonly framework: FrameworkEdgesResult;
  readonly nextIncrementalState: TypeScriptIncrementalState;
}

/**
 * Algılanan framework ve dayanağı. `basis` girdileri deterministiktir:
 * sıralı ve yinelenmez (Express: import specifier + kaynak dosya;
 * Next.js: dosya kuralı + kural dosyası).
 */
export interface FrameworkDetection {
  readonly framework: FrameworkLinkerId;
  readonly basis: readonly string[];
}

/** `extractFrameworkEdges` çıktısı: framework linker'larının katkısı. */
export interface FrameworkEdgesResult {
  readonly detections: readonly FrameworkDetection[];
  /** Linker'ların ürettiği node'lar (şu an yalnızca Endpoint node'ları). */
  readonly nodes: readonly SnapshotNodeInput[];
  /** Linker'ların ürettiği/katkıda bulunduğu kenarlar (ROUTES_TO). */
  readonly edges: readonly SnapshotEdgeInput[];
  /** Bilinmeyen framework kalıpları için tanı notları. */
  readonly diagnostics: readonly TypeScriptAdapterDiagnostic[];
}

/** Adapter yetenek beyanı (TŞ §7: "capabilities"). */
export interface TypeScriptAdapterCapabilities {
  readonly astParse: true;
  readonly symbolResolution: true;
  readonly containsEdges: true;
  readonly importEdges: true;
  readonly callEdges: true;
  /** Route tespiti: `<router>.<verb>("/path", handler)` çağrı kalıbı. */
  readonly routeDetection: "http-verb-call-pattern";
  /** Aktif L3 framework linker'ları (sprint-2 B3: Express + Next.js App Router). */
  readonly frameworkLinkers: readonly FrameworkLinkerId[];
}

/** Tek dosyadan toplanan tanı (parse/semantic). Satır 1 tabanlıdır. */
export interface TypeScriptAdapterDiagnostic {
  readonly relativePath: string;
  readonly code: string;
  readonly message: string;
  /** Bilinmiyorsa 0. */
  readonly line: number;
}

/** `analyzeTypeScriptProgram` çıktısı; `createSnapshot` girdisine hazırdır. */
export interface TypeScriptAdapterResult {
  readonly analyzerId: typeof TS_ADAPTER_ANALYZER_ID;
  readonly analyzerVersion: string;
  /** Tanı yoksa "ready", herhangi bir dosyada sorun varsa "partial". */
  readonly state: "ready" | "partial";
  readonly capabilities: TypeScriptAdapterCapabilities;
  /** verified kenar / toplam kenar (4 ondalık); kenar yoksa 0. */
  readonly coverageRatio: number;
  /** Bu dilimde modellenmeyen dil yapıları (TŞ §7 "unsupportedConstructs"). */
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly TypeScriptAdapterDiagnostic[];
  /** Domain `createSnapshot` girdisiyle birebir uyumlu node kümesi. */
  readonly nodes: readonly SnapshotNodeInput[];
  /** Domain `createSnapshot` girdisiyle birebir uyumlu kenar kümesi. */
  readonly edges: readonly SnapshotEdgeInput[];
  /**
   * Non-enumerable opaque state carrying `ts.Program` + source hashes for
   * incremental `oldProgram` reuse. Non-enumerable so `JSON.stringify(result)`
   * never serializes circular ASTs and remains byte-identical.
   */
  readonly nextIncrementalState?: TypeScriptIncrementalState;
}
