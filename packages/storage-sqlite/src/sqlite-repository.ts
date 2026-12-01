import Database from "better-sqlite3";

import type { Evidence, GraphEdge, GraphNode, SnapshotGraph } from "@causoryn/domain";
import {
  GraphRepositoryError,
  requireNonEmptyField,
  type BuildContent,
  type FileRecord,
  type GraphRepository,
  type PublishableState,
  type SnapshotBuildInfo,
  type SnapshotBuildInput,
  type SnapshotRead,
  type SymbolIndexEntry,
  type SymbolSearchHit,
  type SymbolSearchStore,
  type WorkspaceRecord,
  type WorkspaceSummaryMeta,
} from "@causoryn/domain/ports";

import { PROCESS_LEASE_INSTANCE_ID } from "./build-lease.js";
import {
  applySchema,
  createPrivateDatabaseFile,
  hardenSqliteConnection,
  SCHEMA_VERSION,
  validUserVersion,
} from "./schema.js";
import {
  addEdgeOp,
  addEvidenceOp,
  addNodeOp,
  beginBuildOp,
  failBuildOp,
  getBuildOp,
  pruneOldSnapshotsOp,
  publishBuildOp,
} from "./sqlite-build-mutations.js";
import {
  clearFileFactsOp,
  deleteFileFactOp,
  deleteFileOp,
  getWorkspaceOp,
  listFileFactsOp,
  listFilesOp,
  registerWorkspaceOp,
  updateWorkspaceRootPathOp,
  upsertFileFactOp,
  upsertFileFactsOp,
  upsertFileOp,
} from "./sqlite-file-store.js";
import {
  acquireBuildLeaseOp,
  bindBuildLeaseBuildIdOp,
  getActiveBuildLeaseOp,
  openBuildLeaseHeartbeatConnection,
  recoverOrphanBuildsOp,
  releaseBuildLeaseOp,
  renewBuildLeaseOp,
} from "./sqlite-lease-store.js";
import {
  DEFAULT_SNAPSHOT_RETENTION_KEEP_COUNT,
  MAX_PUBLISHED_CACHE_ENTRIES,
  errorText,
  type AcquireBuildLeaseInput,
  type AcquireBuildLeaseResult,
  type BuildLeaseHeartbeatConnection,
  type BuildLeaseRecord,
  type BuildPositionCounter,
  type CachedPublishedSnapshot,
  type CachedWorkspaceSummaryMeta,
  type FileFactRecord,
  type PruneSnapshotsOptions,
  type PruneSnapshotsResult,
  type RecoverOrphanBuildsOptions,
  type RecoverOrphanBuildsResult,
  type SnapshotMetaSummary,
  type SnapshotRow,
  type SqliteRepositoryAccess,
  type WorkspaceRow,
} from "./sqlite-repository-types.js";
import {
  getLatestPublishedOp,
  getLatestSnapshotMetaOp,
  getSnapshotOp,
  isSnapshotStale,
  readBuildContent as readBuildContentOp,
  reconstructPublished as reconstructPublishedOp,
} from "./sqlite-snapshot-read.js";
import {
  indexSymbolsOp,
  replaceSymbolIndexOp,
  searchSymbolsOp,
} from "./sqlite-symbol-search.js";
import { getLatestWorkspaceSummaryMetaOp } from "./sqlite-workspace-summary.js";

export { defaultIsPidAlive } from "./build-lease.js";
export { ORPHAN_BUILD_FAILURE_REASON } from "./sqlite-repository-types.js";
export type {
  AcquireBuildLeaseInput,
  AcquireBuildLeaseResult,
  BuildLeaseHeartbeatConnection,
  BuildLeaseLivenessOptions,
  BuildLeaseRecord,
  BuildLeaseRenewOutcome,
  FileFactRecord,
  PruneSnapshotsOptions,
  PruneSnapshotsResult,
  RecoverOrphanBuildsOptions,
  RecoverOrphanBuildsResult,
  SnapshotMetaSummary,
} from "./sqlite-repository-types.js";

function setBoundedCacheEntry<V>(cache: Map<number, V>, key: number, value: V): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_PUBLISHED_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

/**
 * SQLite GraphRepository — GraphRepository sözleşmesinin kalıcı
 * gerçeklemesi (TŞ v2.1 §9, ADR-005/008; sprint-1 görev 5).
 *
 * - Atomik yayımlama (TŞ §9): build satırları `building` durumunda ayrı
 *   işlem/kayıt olarak hazırlanır; publish tek SQLite transaction'dır —
 *   finalize (invariant denetimi; dangling/unknown-evidence-ref dahil) ve
 *   snapshots satırına deterministik kimlik/state UPDATE'i.
 * - Güvenlik: TÜM girdiler hazırlanmış ifade parametreleriyle bağlanır;
 *   SQL metni yalnızca statik sabitlerden oluşur.
 */
export class SqliteGraphRepository implements GraphRepository, SymbolSearchStore {
  readonly dbPath: string;
  private readonly db: Database.Database;
  private readonly statements = new Map<string, Database.Statement>();
  private readonly buildPositions = new Map<number, BuildPositionCounter>();
  private readonly publishedCache = new Map<number, CachedPublishedSnapshot>();
  private readonly summaryMetaCache = new Map<number, CachedWorkspaceSummaryMeta>();
  private readonly access: SqliteRepositoryAccess;
  private buildSerial = 0;

  constructor(dbPath: string) {
    requireNonEmptyField("dbPath", dbPath);
    this.dbPath = dbPath;
    // A new database file is created owner-only (0o600) before SQLite opens it.
    createPrivateDatabaseFile(dbPath);
    this.db = new Database(dbPath);
    try {
      hardenSqliteConnection(this.db);
      this.db.pragma("busy_timeout = 5000");
      // Version checks run before any pragma that could write the file.
      const rawVersion = this.db.pragma("user_version", { simple: true });
      const version = validUserVersion(rawVersion);
      if (version === undefined) {
        throw new GraphRepositoryError(
          "storage/schema-corrupt",
          `Unexpected SQLite user_version: ${String(rawVersion)}; refusing to open ${dbPath}`,
        );
      }
      if (version > SCHEMA_VERSION) {
        // Forward guard: never write a database stamped by a newer schema.
        throw new GraphRepositoryError(
          "storage/schema-too-new",
          `Database schema v${String(version)} is newer than this Causoryn build supports (v${String(SCHEMA_VERSION)}); refusing to open ${dbPath}`,
        );
      }
      // No explicit page_size: 4096 is SQLite's default and is not a security
      // control (see schema.ts header for the corrected CVE notes).
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("foreign_keys = ON");
      this.db.pragma("synchronous = NORMAL");
      this.db.pragma("temp_store = MEMORY");
      this.db.pragma("cache_size = -16000");
      applySchema(this.db);
      const maxSid = this.db
        .prepare("SELECT COALESCE(MAX(sid), 0) AS max_sid FROM snapshots")
        .get() as { max_sid: number };
      this.buildSerial = maxSid.max_sid;
    } catch (error) {
      this.db.close();
      throw error;
    }

    this.access = {
      db: this.db,
      dbPath: this.dbPath,
      buildPositions: this.buildPositions,
      publishedCache: this.publishedCache,
      summaryMetaCache: this.summaryMetaCache,
      nextBuildSerial: () => {
        this.buildSerial += 1;
        return this.buildSerial;
      },
      stmt: (sql) => this.stmt(sql),
      runWrite: (sql, ...params) => this.runWrite(sql, ...params),
      runInTransaction: (fn) => this.runInTransaction(fn),
      runInReadTransaction: (fn) => this.runInReadTransaction(fn),
      withImmediateTransaction: (fn) => this.withImmediateTransaction(fn),
      currentDataVersion: () => this.currentDataVersion(),
      cachePublished: (sid, graph) => this.cachePublished(sid, graph),
      cacheSummaryMeta: (sid, meta) => this.cacheSummaryMeta(sid, meta),
      getBuildPositionCounter: (sid) => this.getBuildPositionCounter(sid),
      requireWorkspace: (workspaceId) => this.requireWorkspace(workspaceId),
      requireBuildingRow: (buildId) => this.requireBuildingRow(buildId),
      countRows: (table, sid) => this.countRows(table, sid),
      readBuildContent: (sid) => this.readBuildContent(sid),
      reconstructPublished: (row) => this.reconstructPublished(row),
      isStale: (row) => this.isStale(row),
    };
  }

  close(): void {
    this.buildPositions.clear();
    this.publishedCache.clear();
    this.summaryMetaCache.clear();
    this.db.close();
  }

  /** Default lease owner instance id recorded by this repository's process (thread). */
  get leaseOwnerInstance(): string {
    return PROCESS_LEASE_INSTANCE_ID;
  }

  openBuildLeaseHeartbeat(
    options: { readonly busyTimeoutMs?: number } = {},
  ): BuildLeaseHeartbeatConnection {
    return openBuildLeaseHeartbeatConnection(this.dbPath, options);
  }

  runInTransaction<T>(fn: () => T): T {
    if (this.db.inTransaction) {
      return fn();
    }
    const tx = this.db.transaction(fn);
    try {
      // BEGIN IMMEDIATE: take the write lock up front. A deferred transaction
      // that reads first and writes later fails with SQLITE_BUSY_SNAPSHOT
      // ("database is locked", no busy wait) whenever another connection --
      // e.g. the main-thread lease heartbeat -- commits in between.
      return tx.immediate();
    } catch (error) {
      // Rollback sonrasında bellek-içi pozisyon önbelleği sıfırlanır.
      this.buildPositions.clear();
      throw error;
    }
  }

  /** Runs `fn` inside a `BEGIN IMMEDIATE` SQLite transaction (reentrant if already in transaction). */
  withImmediateTransaction<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : this.db.transaction(fn).immediate();
  }

  registerWorkspace(record: WorkspaceRecord): void {
    registerWorkspaceOp(this.access, record);
  }

  getWorkspace(workspaceId: string): WorkspaceRecord | undefined {
    return getWorkspaceOp(this.access, workspaceId);
  }

  updateWorkspaceRootPath(
    workspaceId: string,
    fromRootPath: string,
    toRootPath: string,
  ): boolean {
    return updateWorkspaceRootPathOp(this.access, workspaceId, fromRootPath, toRootPath);
  }

  upsertFile(record: FileRecord): void {
    upsertFileOp(this.access, record);
  }

  listFiles(workspaceId: string): readonly FileRecord[] {
    return listFilesOp(this.access, workspaceId);
  }

  deleteFile(workspaceId: string, relativePath: string): boolean {
    return deleteFileOp(this.access, workspaceId, relativePath);
  }

  beginBuild(input: SnapshotBuildInput): SnapshotBuildInfo {
    return beginBuildOp(this.access, input);
  }

  getBuild(buildId: string): SnapshotBuildInfo | undefined {
    return getBuildOp(this.access, buildId);
  }

  addNode(buildId: string, node: GraphNode): void {
    addNodeOp(this.access, buildId, node);
  }

  addEvidence(buildId: string, evidence: Evidence): void {
    addEvidenceOp(this.access, buildId, evidence);
  }

  addEdge(buildId: string, edge: GraphEdge): void {
    addEdgeOp(this.access, buildId, edge);
  }

  publish(
    buildId: string,
    state: PublishableState,
    publishedAt: string,
  ): SnapshotGraph {
    return publishBuildOp(this.access, buildId, state, publishedAt);
  }

  failBuild(buildId: string, reason: string): void {
    failBuildOp(this.access, buildId, reason);
  }

  acquireBuildLease(input: AcquireBuildLeaseInput): AcquireBuildLeaseResult {
    return acquireBuildLeaseOp(this.access, input);
  }

  bindBuildLeaseBuildId(
    workspaceId: string,
    leaseId: string,
    buildId: string,
  ): boolean {
    return bindBuildLeaseBuildIdOp(this.access, workspaceId, leaseId, buildId);
  }

  renewBuildLease(
    workspaceId: string,
    leaseId: string,
    nowIso: string,
    ttlMs: number,
  ): boolean {
    return renewBuildLeaseOp(this.access, workspaceId, leaseId, nowIso, ttlMs);
  }

  releaseBuildLease(workspaceId: string, leaseId: string): void {
    releaseBuildLeaseOp(this.access, workspaceId, leaseId);
  }

  getActiveBuildLease(workspaceId: string): BuildLeaseRecord | undefined {
    return getActiveBuildLeaseOp(this.access, workspaceId);
  }

  recoverOrphanBuilds(
    workspaceId: string,
    options: RecoverOrphanBuildsOptions = {},
  ): RecoverOrphanBuildsResult {
    return recoverOrphanBuildsOp(this.access, workspaceId, options);
  }

  getSnapshot(snapshotId: string): SnapshotRead | undefined {
    return getSnapshotOp(this.access, snapshotId);
  }

  getLatestPublished(workspaceId: string): SnapshotRead | undefined {
    return getLatestPublishedOp(this.access, workspaceId);
  }

  getLatestSnapshotMeta(workspaceId: string): SnapshotMetaSummary | undefined {
    return getLatestSnapshotMetaOp(this.access, workspaceId);
  }

  getLatestWorkspaceSummaryMeta(
    workspaceId: string,
  ): WorkspaceSummaryMeta | undefined {
    return getLatestWorkspaceSummaryMetaOp(this.access, workspaceId);
  }

  pruneOldSnapshots(
    workspaceId: string,
    keepCount = DEFAULT_SNAPSHOT_RETENTION_KEEP_COUNT,
    options: PruneSnapshotsOptions = {},
  ): PruneSnapshotsResult {
    return pruneOldSnapshotsOp(this.access, workspaceId, keepCount, options);
  }

  upsertFileFact(record: FileFactRecord): void {
    upsertFileFactOp(this.access, record);
  }

  upsertFileFacts(records: readonly FileFactRecord[]): void {
    upsertFileFactsOp(this.access, records);
  }

  listFileFacts(
    workspaceId: string,
    analyzerFingerprint?: string,
  ): readonly FileFactRecord[] {
    return listFileFactsOp(this.access, workspaceId, analyzerFingerprint);
  }

  deleteFileFact(workspaceId: string, relativePath: string): boolean {
    return deleteFileFactOp(this.access, workspaceId, relativePath);
  }

  clearFileFacts(workspaceId: string): number {
    return clearFileFactsOp(this.access, workspaceId);
  }

  indexSymbols(snapshotId: string, entries: readonly SymbolIndexEntry[]): void {
    indexSymbolsOp(this.access, snapshotId, entries);
  }

  replaceSymbolIndex(
    snapshotId: string,
    entries: readonly SymbolIndexEntry[],
  ): void {
    replaceSymbolIndexOp(this.access, snapshotId, entries);
  }

  searchSymbols(
    query: string,
    limit?: number,
    snapshotId?: string,
  ): readonly SymbolSearchHit[] {
    return searchSymbolsOp(this.access, query, limit, snapshotId);
  }

  private currentDataVersion(): number {
    const version = this.db.pragma("data_version", { simple: true });
    return typeof version === "number" ? version : -1;
  }

  private cachePublished(sid: number, graph: SnapshotGraph): void {
    setBoundedCacheEntry(this.publishedCache, sid, {
      id: graph.meta.id,
      dataVersion: this.currentDataVersion(),
      graph,
    });
  }

  private cacheSummaryMeta(
    sid: number,
    meta: Omit<WorkspaceSummaryMeta, "stale">,
  ): void {
    setBoundedCacheEntry(this.summaryMetaCache, sid, {
      id: meta.snapshotId,
      dataVersion: this.currentDataVersion(),
      meta,
    });
  }

  private runInReadTransaction<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : this.db.transaction(fn)();
  }

  private getBuildPositionCounter(sid: number): BuildPositionCounter {
    let counter = this.buildPositions.get(sid);
    if (counter === undefined) {
      const maxNodes = (
        this.stmt(
          "SELECT COALESCE(MAX(position), 0) AS max_pos FROM nodes WHERE snapshot_sid = ?",
        ).get(sid) as { max_pos: number }
      ).max_pos;
      const maxEdges = (
        this.stmt(
          "SELECT COALESCE(MAX(position), 0) AS max_pos FROM edges WHERE snapshot_sid = ?",
        ).get(sid) as { max_pos: number }
      ).max_pos;
      const maxEvidence = (
        this.stmt(
          "SELECT COALESCE(MAX(position), 0) AS max_pos FROM evidence WHERE snapshot_sid = ?",
        ).get(sid) as { max_pos: number }
      ).max_pos;
      counter = { nodes: maxNodes, edges: maxEdges, evidence: maxEvidence };
      this.buildPositions.set(sid, counter);
    }
    return counter;
  }

  private stmt(sql: string): Database.Statement {
    let statement = this.statements.get(sql);
    if (statement === undefined) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private runWrite(sql: string, ...params: unknown[]): Database.RunResult {
    try {
      return this.stmt(sql).run(...params);
    } catch (error) {
      throw new GraphRepositoryError(
        "storage/driver-error",
        `SQLite write error: ${errorText(error)}`,
      );
    }
  }

  private requireWorkspace(workspaceId: string): WorkspaceRow {
    const row = this.stmt(
      "SELECT id, root_path, created_at FROM workspaces WHERE id = ? LIMIT 1",
    ).get(workspaceId) as WorkspaceRow | undefined;
    if (row === undefined) {
      throw new GraphRepositoryError(
        "graph/unknown-workspace",
        `Bilinmeyen workspace: ${workspaceId}`,
      );
    }
    return row;
  }

  private requireBuildingRow(buildId: string): SnapshotRow {
    requireNonEmptyField("buildId", buildId);
    const row = this.stmt(
      `SELECT sid, id, build_id, workspace_id, revision_id, revision_sequence,
              config_hash, analyzer_fingerprint, state, created_at,
              published_at, failure_reason
       FROM snapshots WHERE build_id = ? AND state = 'building'
       ORDER BY sid DESC LIMIT 1`,
    ).get(buildId) as SnapshotRow | undefined;
    if (row === undefined) {
      throw new GraphRepositoryError(
        "graph/build-not-active",
        `No active build: ${buildId}`,
      );
    }
    return row;
  }

  private countRows(table: "nodes" | "edges" | "evidence", sid: number): number {
    // `table` yalnızca çağıran sabitlerinden gelir (dış girdi değildir);
    // her tablo için ayrı STATİK sorgu metni — SQL'e interpolasyon yok.
    if (table === "nodes") {
      const row = this.stmt(
        "SELECT COUNT(*) AS count FROM nodes WHERE snapshot_sid = ?",
      ).get(sid) as { count: number };
      return row.count;
    }
    if (table === "edges") {
      const row = this.stmt(
        "SELECT COUNT(*) AS count FROM edges WHERE snapshot_sid = ?",
      ).get(sid) as { count: number };
      return row.count;
    }
    const row = this.stmt(
      "SELECT COUNT(*) AS count FROM evidence WHERE snapshot_sid = ?",
    ).get(sid) as { count: number };
    return row.count;
  }

  private readBuildContent(sid: number): BuildContent {
    return readBuildContentOp(this.access, sid);
  }

  private reconstructPublished(row: SnapshotRow): SnapshotGraph {
    return reconstructPublishedOp(this.access, row);
  }

  private isStale(row: SnapshotRow): boolean {
    return isSnapshotStale(this.access, row);
  }
}
