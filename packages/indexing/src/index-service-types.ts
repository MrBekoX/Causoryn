import type {
  SnapshotEdgeInput,
  SnapshotEvidenceInput,
  SnapshotGraph,
  SnapshotNodeInput,
} from "@causoryn/domain";
import type {
  AnalyzeCSharpWorkspacePortInput,
  CSharpAdapterPortResult,
  GraphRepository,
  IndexingAdaptersPort,
  PublishableState,
  SymbolSearchStore,
} from "@causoryn/domain/ports";
import type { WorkspaceAccessPolicy, WorkspacePolicyConfig } from "@causoryn/workspace";

import type { BuildInputFile } from "./build-inputs.js";
import type { CollectInventoryOptions, InventoryEntry } from "./inventory.js";
import type { ModuleLayerLimits } from "./module-layer.js";

/**
 * Pipeline sürümü; envanter evidence `analyzerVersion` alanına yazılır.
 * Manifest hizası (denetim bulgusu): bu sabit packages/indexing
 * package.json sürümüyle KİLİTLİDİR (test: index-service-csharp.test.ts
 * "INDEXING_VERSION packages/indexing manifest sürümüyle aynıdır") —
 * mcp-server iç workspace bağımlılıklarını exact manifest sürümüne pinlediğinden
 * (packages/mcp-server/package.json) sürüm yükseltmesi manifest-first
 * yapılmalıdır; aksi halde npm çözümlemesi kırılır. Pipeline davranış
 * kimliği, bu sürümden bağımsız olarak analyzerFingerprint fp2 şemasıyla
 * taşınır (fp1→fp2 geçişi snapshot meta'da ayrışır).
 */
export const INDEXING_VERSION = "0.6.0";

/** Envanter/adaptasyon limitleri (TŞ §20 index bölümü). */
export interface IndexLimits {
  readonly maxFiles: number;
}

/**
 * C# adapter ayarları (IndexService düzeyi yapılandırma; MCP araç girdisi
 * değildir). Tanımsız alanlar adapter varsayılanlarına düşer; etkin
 * değerler fingerprint opts hash'ine girer.
 */
export interface CsharpIndexOptions {
  readonly dotnetCommand?: string;
  readonly requestTimeoutMs?: number;
  readonly workerDllPath?: string;
  /**
   * Yalnızca test enjeksiyonu (adapter RoslynAdapterOptions.spawnProcess
   * precedens'iyle aynı kural): analiz fonksiyonu seam'i. Prod yol
   * analyzeCSharpWorkspace'dir; opts fingerprint hash'ine GİRMEZ.
   */
  readonly analyzeCSharp?: AnalyzeCSharpFunction;
}

/** analyzeCSharpWorkspace ile aynı imza (seam tipi). */
export type AnalyzeCSharpFunction = (
  input: AnalyzeCSharpWorkspacePortInput,
) => Promise<CSharpAdapterPortResult>;

/**
 * Python adapter ayarları (IndexService düzeyi yapılandırma; MCP araç
 * girdisi değildir; M2). Tanımsız alanlar adapter varsayılanlarına düşer
 * (env override'ları dahil); etkin değerler fingerprint pyopts hash'ine
 * girer.
 */
export interface PythonIndexOptions {
  readonly pythonCommand?: string;
  readonly requestTimeoutMs?: number;
  readonly workerScriptPath?: string;
}

/**
 * Go adapter ayarları (M2). goWorkerBinaryPath verilirse önceden
 * derlenmiş binary modu ("go run" atlanır); env override'ları
 * (CAUSORYN_GO_WORKER_BIN / CAUSORYN_GO_WORKER_DIR) option verilmediyse
 * uygulanır.
 */
export interface GoIndexOptions {
  readonly goBinaryPath?: string;
  readonly goWorkerBinaryPath?: string;
  readonly workerDir?: string;
  readonly requestTimeoutMs?: number;
}

/** Rust adapter ayarları (M2); workerDir env override (CAUSORYN_RUST_WORKER_DIR) adapter default'u. */
export interface RustIndexOptions {
  readonly workerDir?: string;
  readonly cargoHomeDir?: string;
  readonly requestTimeoutMs?: number;
  readonly cargoBuildTimeoutMs?: number;
}

/**
 * Settings of a tree-sitter worker language (Java, Kotlin, PHP). Undefined fields fall back to the
 * adapter's own resolution (bundled worker and grammar files); the effective values enter the
 * fingerprint options hash.
 */
export interface TreeSitterIndexOptions {
  readonly workerPath?: string;
  readonly assetsDir?: string;
  readonly requestTimeoutMs?: number;
}

export type JavaIndexOptions = TreeSitterIndexOptions;
export type KotlinIndexOptions = TreeSitterIndexOptions;
export type PhpIndexOptions = TreeSitterIndexOptions;

export interface IndexServiceOptions {
  readonly workspaceId: string;
  readonly policy: WorkspaceAccessPolicy;
  readonly repository: GraphRepository;
  /** Injected language adapter ports (ADR-014 Ring 0 `IndexingAdaptersPort`). */
  readonly adapters: IndexingAdaptersPort;
  /** ISO-8601 üretir; domain saat okumaz. */
  readonly clock: () => string;
  readonly limits: IndexLimits;
  /** C# (roslyn worker) adapter ayarları; tanımsızsa defaults. */
  readonly csharp?: CsharpIndexOptions;
  /** Python (stdlib ast sidecar) adapter ayarları; tanımsızsa defaults (M2). */
  readonly python?: PythonIndexOptions;
  /** Go (go/parser sidecar) adapter ayarları; tanımsızsa defaults (M2). */
  readonly go?: GoIndexOptions;
  /** Rust (syn sidecar) adapter ayarları; tanımsızsa defaults (M2). */
  readonly rust?: RustIndexOptions;
  /** Java (tree-sitter worker) adapter ayarları; tanımsızsa defaults. */
  readonly java?: JavaIndexOptions;
  /** Kotlin (tree-sitter worker) adapter ayarları; tanımsızsa defaults. */
  readonly kotlin?: KotlinIndexOptions;
  /** PHP (tree-sitter worker) adapter ayarları; tanımsızsa defaults. */
  readonly php?: PhpIndexOptions;
  /**
   * Internal: overrides the bounds of the derived Package/Module layer (defaults:
   * `DEFAULT_MODULE_LAYER_LIMITS`). Not a tool input and not part of the analyzer fingerprint; it
   * exists so a test can reach the truncation path of every pipeline with a tiny workspace.
   */
  readonly moduleLayerLimits?: Partial<ModuleLayerLimits>;
  /**
   * Internal: `false` builds the run without the derived Package/Module layer (default `true`).
   * Only the history analysis of a commit sets it: its content set never carries the layer, so
   * the layer's own limits (blank directory names, the module cap) must not change that run's
   * state or warnings. Not a tool input and not part of the analyzer fingerprint.
   */
  readonly moduleLayer?: boolean;
  /**
   * K-021: Aynı SQLite veri kökünü paylaşan çoklu süreç yarışlarında
   * (graph/build-already-active ve graph/publish-failed) kaybeden build'i
   * failBuild ile temizleyip yayımlanmış mevcut snapshot'a zarifçe düşer.
   * Varsayılan false.
   */
  readonly tolerateConcurrentPublishRace?: boolean;
  /**
   * Optional diagnostic host/client label stored in `build_leases.host_label`
   * (e.g., "claude-code", "codex", "antigravity"). Does not affect snapshot IDs.
   */
  readonly hostLabel?: string;
  /** Build lease TTL in milliseconds (default: 120_000). */
  readonly leaseTtlMs?: number;
  /** Heartbeat renewal interval in milliseconds (default: 10_000). */
  readonly leaseHeartbeatIntervalMs?: number;
  /** Optional PID liveness predicate for lease recovery (test seam). */
  readonly isPidAlive?: (pid: number) => boolean;
  /**
   * Per-process lease owner instance id. Defaults to the repository's
   * `leaseOwnerInstance` (or a per-module random id). Worker threads receive
   * the main thread's id so the whole process shares one instance id.
   */
  readonly processInstanceId?: string;
  /**
   * Maximum time an async run waits for a live peer that holds the workspace
   * build lease before giving up with outcome `peer_busy` (default 15 minutes;
   * env `CAUSORYN_PEER_WAIT_TIMEOUT_MS`). `0` disables waiting.
   */
  readonly peerWaitTimeoutMs?: number;
  /** Initial poll interval while waiting for a peer (default 100 ms, doubles up to 2 s). */
  readonly peerPollIntervalMs?: number;
  /**
   * Hard heartbeat staleness ceiling after which any lease is considered dead
   * (PID-reuse guard; default 10 minutes; env `CAUSORYN_LEASE_STALE_CEILING_MS`).
   */
  readonly leaseStaleCeilingMs?: number;
  /** Notified when this service acquires/releases a build lease (worker -> main thread bridge). */
  readonly onLeaseEvent?: (event: BuildLeaseEvent) => void;
  /**
   * Replaces the on-disk inventory walk of the async pipeline (e.g. the files
   * of a git commit read from its objects). Root authorization, partitioning
   * and the analyzers stay the same. Entries must use the inventory contract:
   * root-relative POSIX paths, `sizeBytes` and `contentHash` of the UTF-8
   * re-encoded `content`, and only paths the workspace policy allows. The
   * service sorts them, rejects duplicate paths and enforces `limits.maxFiles`.
   * Only the async runs use it: `runIndex`/`runIncrementalIndex` refuse a
   * service with an injected source, and `getWorkerConfig()` returns undefined.
   */
  readonly inventorySource?: InventorySource;
  /**
   * Build/project files of the analyzed commit (see `BuildInputFile`). When
   * present (an empty list counts) the C# adapter builds its project model
   * from them and the TypeScript adapter reads workspace manifests from them,
   * instead of either reading the working tree under the root. Requires
   * `inventorySource` (a commit analysis); absent: normal indexing.
   */
  readonly buildInputs?: readonly BuildInputFile[];
  /**
   * Cancellation check of the job this service runs (an index job worker: its
   * job manager's shared cancel flag). It is read synchronously right before
   * file facts are persisted and inside the write transaction that publishes,
   * so a job cancelled before that point fails its build and never writes or
   * publishes them, even when it is inside a synchronous segment that cannot
   * read the cancel request (security finding F33).
   */
  readonly isCancelled?: () => boolean;
  /** Test seam for inventory directory listing (never enters configHash or fingerprint). */
  readonly inventoryReadDirSync?: CollectInventoryOptions["readDirSync"];
}

/** Injected inventory (see `IndexServiceOptions.inventorySource`). */
export type InventorySource = (
  canonicalRoot: string,
  maxFiles: number,
) => Promise<readonly InventoryEntry[]>;

/** Build lease lifecycle notification emitted by `IndexService`. */
export interface BuildLeaseEvent {
  readonly type: "acquired" | "released";
  readonly leaseId: string;
}

/**
 * Honest outcome of one indexing run:
 * - `published`: a new snapshot was published by this run.
 * - `unchanged`: no index-relevant change; the current snapshot was kept.
 * - `reused_peer`: a concurrent build published the snapshot this run reuses
 *   (either it won the publish race, or this run waited for it and the
 *   inventory matched, so nothing was re-analyzed).
 * - `peer_busy`: a live peer still holds the build lease; this run did not
 *   build anything and the previously published snapshot is still served.
 */
export type IndexRunOutcome = "published" | "unchanged" | "reused_peer" | "peer_busy";

/** Explicit peer status when another live process currently holds the build lease. */
export type IndexPeerStatus = "waiting_for_peer";

/** Single-writer workspace build lease metadata (structural match for SqliteGraphRepository). */
export interface BuildLeaseInfo {
  readonly workspaceId: string;
  readonly buildId: string;
  readonly leaseId: string;
  readonly ownerPid: number;
  readonly hostLabel: string | null;
  /** `os.hostname()` of the owner (schema v5; absent/NULL for older rows). */
  readonly hostname?: string | null;
  /** Per-process owner instance id (schema v5; absent/NULL for older rows). */
  readonly ownerInstance?: string | null;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly expiresAt: string;
}

/** Liveness inputs forwarded to the repository's lease rule (see storage-sqlite build-lease.ts). */
export interface BuildLeaseLivenessOptions {
  readonly processInstanceId?: string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly isLocalLeaseActive?: (leaseId: string) => boolean | undefined;
  readonly staleCeilingMs?: number;
}

/** Non-blocking dedicated heartbeat connection (structural match for SqliteGraphRepository). */
export interface BuildLeaseHeartbeatConnection {
  renew(
    workspaceId: string,
    leaseId: string,
    nowIso: string,
    ttlMs: number,
  ): "renewed" | "lost" | "busy";
  release(workspaceId: string, leaseId: string): void;
  close(): void;
}

/** Optional build-lease & orphan-recovery capability implemented by persistent repositories. */
export interface BuildLeaseStore {
  acquireBuildLease(
    input: {
      readonly workspaceId: string;
      readonly buildId: string;
      readonly leaseId: string;
      readonly ownerPid: number;
      readonly hostLabel?: string;
      readonly nowIso: string;
      readonly ttlMs: number;
    } & BuildLeaseLivenessOptions,
  ):
    | { readonly acquired: true; readonly lease?: BuildLeaseInfo }
    | { readonly acquired: false; readonly holder: BuildLeaseInfo };
  renewBuildLease(
    workspaceId: string,
    leaseId: string,
    nowIso: string,
    ttlMs: number,
  ): boolean;
  releaseBuildLease(workspaceId: string, leaseId: string): void;
  getActiveBuildLease(workspaceId: string): BuildLeaseInfo | undefined;
  recoverOrphanBuilds(
    workspaceId: string,
    options?: { readonly nowIso?: string } & BuildLeaseLivenessOptions,
  ): { readonly recoveredBuildIds: readonly string[]; readonly clearedLease: boolean };
  bindBuildLeaseBuildId?(
    workspaceId: string,
    leaseId: string,
    buildId: string,
  ): boolean;
  withImmediateTransaction?<T>(fn: () => T): T;
  /** Opens a dedicated, short-busy-timeout connection for main-thread lease renewal. */
  openBuildLeaseHeartbeat?(options?: {
    readonly busyTimeoutMs?: number;
  }): BuildLeaseHeartbeatConnection;
  /** Default lease owner instance id of this repository's process (thread). */
  readonly leaseOwnerInstance?: string;
}

/** Per-file cached analysis fact stored in `file_facts` (structural match for SqliteGraphRepository). */
export interface FileFactRecord {
  readonly workspaceId: string;
  readonly relativePath: string;
  readonly contentHash: string;
  readonly analyzerFingerprint: string;
  readonly language: string;
  readonly publicInterfaceHash: string;
  readonly nodesJson: string;
  readonly edgesJson: string;
  readonly evidenceJson: string;
  readonly importedPathsJson: string;
  readonly updatedAt: string;
}

/** Optional per-file incremental fact store implemented by SQLite and InMemory repositories. */
export interface FileFactStore {
  upsertFileFact(record: FileFactRecord): void;
  upsertFileFacts(records: readonly FileFactRecord[]): void;
  listFileFacts(
    workspaceId: string,
    analyzerFingerprint?: string,
  ): readonly FileFactRecord[];
  deleteFileFact(workspaceId: string, relativePath: string): boolean;
  clearFileFacts(workspaceId: string): number;
}

/** Structured indexing lifecycle phase reported via progress callbacks / worker messages. */
export type IndexProgressPhase =
  | "queued"
  | "inventory"
  | "waiting_for_peer"
  | "analyzing"
  | "building"
  | "publishing"
  | "done"
  | "reused"
  | "failed";

/** Structured progress event emitted during async / worker-thread indexing. */
export interface IndexProgressEvent {
  readonly phase: IndexProgressPhase;
  readonly completed: number;
  readonly total: number;
  readonly message: string;
}

export type IndexProgressCallback = (event: IndexProgressEvent) => void;

export interface IndexRunOptions {
  readonly onProgress?: IndexProgressCallback;
}

/** Serializable IndexService configuration forwarded to `worker_threads` worker entrypoint. */
export interface IndexWorkerServiceConfig {
  readonly dbPath?: string;
  readonly workspaceId: string;
  readonly policyConfig: WorkspacePolicyConfig;
  readonly limits: IndexLimits;
  readonly csharp?: {
    readonly dotnetCommand?: string;
    readonly requestTimeoutMs?: number;
    readonly workerDllPath?: string;
  };
  readonly python?: PythonIndexOptions;
  readonly go?: GoIndexOptions;
  readonly rust?: RustIndexOptions;
  readonly java?: JavaIndexOptions;
  readonly kotlin?: KotlinIndexOptions;
  readonly php?: PhpIndexOptions;
  readonly tolerateConcurrentPublishRace: boolean;
  readonly hostLabel?: string;
  readonly leaseTtlMs: number;
  readonly leaseHeartbeatIntervalMs: number;
  /** Main-thread process instance id shared with the worker thread. */
  readonly processInstanceId?: string;
  readonly peerWaitTimeoutMs?: number;
  readonly leaseStaleCeilingMs?: number;
}

/** Adapter tanı kaydının uygulama düzeyi karşılığı (parser detayı sızmaz). */
export interface IndexDiagnostic {
  readonly relativePath: string;
  readonly code: string;
  readonly message: string;
  readonly line: number;
}

/** Tek indeksleme koşusunun sonucu. */
export interface IndexRunResult {
  readonly snapshotId: string;
  readonly snapshot: SnapshotGraph;
  readonly stale: boolean;
  /** Envanterdeki toplam dosya sayısı (uzantıdan bağımsız). */
  readonly fileCount: number;
  /** Adapter'a verilen TS/TSX dosya sayısı. */
  readonly tsFileCount: number;
  /** Adapter'a verilen .cs dosya sayısı (B9). */
  readonly csFileCount: number;
  readonly state: PublishableState;
  readonly warnings: readonly string[];
  readonly diagnostics: readonly IndexDiagnostic[];
  /**
   * true: yeni snapshot yayımlandı. false: incremental no-op — değişiklik
   * dil analizleri için anlamlı değildi; graph korunup mevcut snapshot
   * yeniden kullanıldı (yalnızca files tablosu tazelendi).
   */
  readonly published: boolean;
  /** Explicit run outcome; `published` is true only for outcome `published`. */
  readonly outcome: IndexRunOutcome;
  /** Number of source files re-analyzed during this indexing run (Task 2.6). */
  readonly reanalyzedFiles?: number;
  /** Number of unchanged source files reused from `file_facts` cache (Task 2.6). */
  readonly cachedFiles?: number;
  /** True when early cutoff skipped reverse dependents because public interfaces stayed identical. */
  readonly earlyCutoffApplied?: boolean;
  /** Set when a live peer holds the workspace build lease and this run deferred honestly. */
  readonly peerStatus?: IndexPeerStatus;
  /** True when this run deferred because a live peer is actively building. */
  readonly waitingForPeer?: boolean;
  /** True when an existing published snapshot was reused without publishing a new build. */
  readonly reused?: boolean;
  /** Holder lease metadata when `peerStatus === "waiting_for_peer"`. */
  readonly peerLease?: BuildLeaseInfo;
}

/** Main-thread heartbeat for a lease held by an indexing worker thread. */
export interface ExternalLeaseHeartbeat {
  /** Stops renewing; `release: true` also deletes the lease row (worker exit/crash/close). */
  stop(options: { readonly release: boolean }): void;
}

/** Adapter çıktısının pipeline graph inşasına verilen ortak biçimi. */
export interface AdapterOutput {
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly state: "ready" | "partial";
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  /** Üst düzey kanıt listesi (yalnızca roslyn worker taşır — PROTOCOL.md v1). */
  readonly evidence: readonly SnapshotEvidenceInput[];
}

/** prepareRun çıktısı (pipeline girdisi; sekiz dil kümesi + TS/JS/package.json yapılandırmaları). */
export interface PreparedRun {
  readonly canonicalRoot: string;
  readonly entries: InventoryEntry[];
  readonly tsEntries: InventoryEntry[];
  readonly tsConfigEntries: InventoryEntry[];
  readonly packageJsonEntries: InventoryEntry[];
  readonly csEntries: InventoryEntry[];
  readonly pyEntries: InventoryEntry[];
  readonly goEntries: InventoryEntry[];
  readonly goModEntries: InventoryEntry[];
  readonly rsEntries: InventoryEntry[];
  readonly javaEntries: InventoryEntry[];
  readonly kotlinEntries: InventoryEntry[];
  readonly phpEntries: InventoryEntry[];
  /** Sanitized warnings emitted during workspace inventory walking (e.g. skipped EPERM/EACCES dirs). */
  readonly inventoryWarnings: readonly string[];
}

export interface ActiveBuildLeaseHandle {
  readonly leaseId: string;
  /** Renews the lease now (phase boundaries); never throws. */
  readonly renewNow: () => void;
  readonly stop: () => void;
  readonly release: () => void;
}

export type LeaseClaim =
  | { readonly kind: "claimed"; readonly lease: ActiveBuildLeaseHandle | null }
  | { readonly kind: "result"; readonly result: IndexRunResult };

export interface PublishedSnapshotMeta {
  readonly snapshotId: string;
  readonly configHash: string;
  readonly analyzerFingerprint: string;
  readonly state: PublishableState;
}

export function isSymbolSearchStore(
  repository: GraphRepository,
): repository is GraphRepository & SymbolSearchStore {
  return (
    "indexSymbols" in repository &&
    typeof (repository as { indexSymbols?: unknown }).indexSymbols === "function"
  );
}

export function isBuildLeaseStore(
  repository: GraphRepository,
): repository is GraphRepository & BuildLeaseStore {
  const candidate = repository as Partial<BuildLeaseStore>;
  return (
    typeof candidate.acquireBuildLease === "function" &&
    typeof candidate.renewBuildLease === "function" &&
    typeof candidate.releaseBuildLease === "function" &&
    typeof candidate.getActiveBuildLease === "function" &&
    typeof candidate.recoverOrphanBuilds === "function"
  );
}

export function isFileFactStore(
  repository: GraphRepository,
): repository is GraphRepository & FileFactStore {
  const candidate = repository as Partial<FileFactStore>;
  return (
    typeof candidate.upsertFileFact === "function" &&
    typeof candidate.upsertFileFacts === "function" &&
    typeof candidate.listFileFacts === "function" &&
    typeof candidate.deleteFileFact === "function" &&
    typeof candidate.clearFileFacts === "function"
  );
}
