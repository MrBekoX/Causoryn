import type {
  Evidence,
  GraphEdge,
  GraphNode,
  RevisionRef,
} from "../graph-types.js";
import type { SnapshotGraph } from "../snapshot.js";

/**
 * GraphRepository sözleşme hatası — TŞ v2.1 §8/§9, ADR-005.
 *
 * Hem bellek içi hem SQLite gerçekleme bu tipi fırlatır; arayüzü tüketen
 * katmanlar (indexing, mcp-server) tek hata tipiyle çalışır.
 */
export class GraphRepositoryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GraphRepositoryError";
  }
}

/**
 * GraphRepository sözleşmesi — TŞ v2.1 §8/§9, ADR-004/005.
 *
 * Depo katmanı saat okumaz: `createdAt`/`publishedAt` çağıran tarafından
 * taşınır (determinizm; domain paketindeki aynı ilkenin devamı).
 */

/** Yayımlanabilir snapshot durumları; `building`/`failed` yayımlanamaz. */
export type PublishableState = "ready" | "partial";

/** Snapshot meta girdisi (publish: ready/partial; okuma: satırdaki durum). */
export interface SnapshotMetaInput {
  readonly workspaceId: string;
  readonly revision: { readonly id: string; readonly sequence: number };
  readonly configHash: string;
  readonly analyzerFingerprint: string;
  readonly createdAt: string;
  readonly state: SnapshotGraph["meta"]["state"];
}

/** Birikmiş içerik; GraphNode/GraphEdge/Evidence domain biçimindedir. */
export interface BuildContent {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly evidence: readonly Evidence[];
}

/** Kayıtlı workspace kaydı (TŞ §9 workspaces tablosu). */
export interface WorkspaceRecord {
  readonly id: string;
  readonly rootPath: string;
  readonly createdAt: string;
  /**
   * CAU-03: true when `rootPath` was recorded in canonical form by the
   * workspace-root binder; such a root is compared as recorded, never
   * re-resolved. Read back only on such records (absent otherwise): any other
   * root is a verbatim spelling (0.3.2, or another writer) that is resolved
   * once and then upgraded with {@link GraphRepository.updateWorkspaceRootPath}.
   */
  readonly rootCanonical?: boolean;
}

/** Dosya envanteri kaydı (TŞ §9 files tablosu). */
export interface FileRecord {
  readonly workspaceId: string;
  readonly relativePath: string;
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly updatedAt: string;
}

/** Snapshot inşası girdisi (TŞ §8 GraphSnapshot meta alanları). */
export interface SnapshotBuildInput {
  readonly workspaceId: string;
  readonly revision: RevisionRef;
  readonly configHash: string;
  readonly analyzerFingerprint: string;
  readonly createdAt: string;
}

/** Aktif/başarısız build bilgisi; publish sonrası build tüketilir. */
export interface SnapshotBuildInfo {
  readonly buildId: string;
  readonly workspaceId: string;
  readonly revision: RevisionRef;
  readonly configHash: string;
  readonly analyzerFingerprint: string;
  readonly createdAt: string;
  readonly state: "building" | "failed";
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly evidenceCount: number;
  readonly failureReason?: string;
}

/** Snapshot okuma sonucu: değişmez graph + staleness bayrağı (TŞ §9). */
export interface SnapshotRead {
  readonly snapshot: SnapshotGraph;
  readonly stale: boolean;
}

/** Lightweight published snapshot metadata summary without hydrating graph rows. */
export interface SnapshotMetaSummary {
  readonly snapshotId: string;
  readonly workspaceId: string;
  readonly state: PublishableState;
  readonly revisionId: string;
  readonly revisionSequence: number;
  readonly configHash: string;
  readonly analyzerFingerprint: string;
  readonly createdAt: string;
  readonly publishedAt: string;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly evidenceCount: number;
  readonly stale: boolean;
}

/** Per-language coverage aggregate computed without hydrating full graph rows. */
export interface WorkspaceLanguageCoverageMeta {
  readonly language: string;
  readonly files: number;
  readonly hasNonFileSymbols: boolean;
  readonly hasSemanticEdges: boolean;
  readonly verifiedEdges: number;
  readonly heuristicEdges: number;
  readonly unresolvedEdges: number;
}

/** Zero-hydration workspace summary aggregate for status and workspace_summary tools. */
export interface WorkspaceSummaryMeta {
  readonly snapshotId: string;
  readonly workspaceId: string;
  readonly state: PublishableState;
  readonly revisionId: string;
  readonly revisionSequence: number;
  readonly stale: boolean;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly evidenceCount: number;
  readonly fileCount: number;
  readonly languages: ReadonlyArray<{ readonly language: string; readonly files: number }>;
  readonly frameworks: readonly string[];
  readonly entrypoints: readonly string[];
  readonly edgesByKind: Readonly<Record<string, number>>;
  readonly resolutions: {
    readonly verified: number;
    readonly heuristic: number;
    readonly unresolved: number;
  };
  readonly languageCoverage: readonly WorkspaceLanguageCoverageMeta[];
  /**
   * Edges with a derived Package/Module endpoint (the structure layer). They are counted in
   * `edgeCount`, `edgesByKind` and `resolutions` (the summary data stays raw) but are not part of
   * the headline coverage figures, so those read the same with and without the layer. Absent in
   * a summary produced before the layer existed: nothing to subtract.
   */
  readonly layerEdges?: {
    readonly total: number;
    readonly unresolved: number;
  };
}

/** Retention GC summary returned by `pruneOldSnapshots`. */
export interface PruneSnapshotsResult {
  readonly prunedSnapshotSids: number;
  readonly prunedFtsRows: number;
}

/**
 * symbol_fts indeks girdisi: sembol adı → node eşlemesi (TŞ §9 FTS5
 * sembol/ad arama; LocAgent tokenlaştırması için opsiyonel relativePath).
 */
export interface SymbolIndexEntry {
  readonly symbol: string;
  readonly nodeId: string;
  /** Optional relative file path indexed alongside the symbol name for path-aware FTS5 search. */
  readonly relativePath?: string;
}

/** Sembol arama isabeti; yalnızca yayımlanmış snapshot'lardan döner. */
export interface SymbolSearchHit {
  readonly symbol: string;
  readonly nodeId: string;
  readonly snapshotId: string;
}

/**
 * Graph deposu sözleşmesi. `packages/storage-sqlite` bu arayüzün SQLite
 * gerçeklemesini verir; bellek içi gerçekleme test ve küçük iş yükleri
 * içindir.
 */
export interface GraphRepository {
  registerWorkspace(record: WorkspaceRecord): void;
  /**
   * CAU-03: the registered record for `workspaceId`, or undefined when the id was
   * never registered. Callers that reopen persisted data compare its `rootPath`
   * with the authorized root before trusting rows recorded under the same id.
   */
  getWorkspace?(workspaceId: string): WorkspaceRecord | undefined;
  /**
   * CAU-03: upgrades a verbatim record to its canonical root: replaces the
   * recorded `rootPath` of `workspaceId` with `toRootPath` and marks it
   * `rootCanonical`, only while the record still holds `fromRootPath` and is
   * not marked yet (compare-and-set, one statement). Returns false when the id
   * is unknown, the record changed in between, or it is already marked (a
   * marked root is never rewritten).
   */
  updateWorkspaceRootPath?(workspaceId: string, fromRootPath: string, toRootPath: string): boolean;
  upsertFile(record: FileRecord): void;
  listFiles(workspaceId: string): readonly FileRecord[];
  /**
   * Silinen kaynak dosyanın files kaydını düşürür (envanter mutabakatı).
   * Dönüş: kayıt vardı ve silindi → true; kayıt yok → false (idempotent).
   */
  deleteFile(workspaceId: string, relativePath: string): boolean;

  beginBuild(input: SnapshotBuildInput): SnapshotBuildInfo;
  getBuild(buildId: string): SnapshotBuildInfo | undefined;
  addNode(buildId: string, node: GraphNode): void;
  addEdge(buildId: string, edge: GraphEdge): void;
  addEvidence(buildId: string, evidence: Evidence): void;
  publish(
    buildId: string,
    state: PublishableState,
    publishedAt: string,
  ): SnapshotGraph;
  failBuild(buildId: string, reason: string): void;

  /** Yalnızca yayımlanmış (ready/partial) snapshot ID ile sorgulanır. */
  getSnapshot(snapshotId: string): SnapshotRead | undefined;
  /** Varsayılan sorgu yolu: en son kullanılabilir snapshot (TŞ §9). */
  getLatestPublished(workspaceId: string): SnapshotRead | undefined;
  /** Lightweight metadata summary of the latest published snapshot without hydrating rows. */
  getLatestSnapshotMeta?(workspaceId: string): SnapshotMetaSummary | undefined;
  /** Zero-hydration workspace summary metadata for status and workspace_summary without hydrating full graph rows. */
  getLatestWorkspaceSummaryMeta?(workspaceId: string): WorkspaceSummaryMeta | undefined;
  /** Retention GC: retains the newest `keepCount` (default 2) published snapshots and cleans up old/orphaned data. */
  pruneOldSnapshots?(
    workspaceId: string,
    keepCount?: number,
  ): PruneSnapshotsResult;
  /**
   * Opsiyonel toplu yazma işlemi sarmalayıcısı (SQLite transaction): binlerce
   * node/edge/evidence/file yazımını tek atomik commit'te yürütür.
   */
  runInTransaction?<T>(fn: () => T): T;
}

/**
 * Sembol arama yeteneği: yalnızca SQLite gerçeklemesi (FTS5) sunar;
 * bellek içi gerçekleme bu arayüzü uygulamaz.
 */
export interface SymbolSearchStore {
  /**
   * `snapshotId` yayımlanmış snapshot ID'si ya da aktif build kimliği
   * olabilir; arama yalnızca yayımlanmış satırları döndürür.
   */
  indexSymbols(snapshotId: string, entries: readonly SymbolIndexEntry[]): void;
  /** Replaces all indexed FTS entries for `snapshotId` atomically. */
  replaceSymbolIndex?(
    snapshotId: string,
    entries: readonly SymbolIndexEntry[],
  ): void;
  searchSymbols(
    query: string,
    limit?: number,
    snapshotId?: string,
  ): readonly SymbolSearchHit[];
}
