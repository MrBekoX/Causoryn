import type Database from "better-sqlite3";

import type { JsonValue, SnapshotGraph } from "@causoryn/domain";
import {
  GraphRepositoryError,
  type BuildContent,
  type PublishableState,
  type WorkspaceSummaryMeta,
} from "@causoryn/domain/ports";

export const ORPHAN_BUILD_FAILURE_REASON = "orphan-build-recovered";

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_PUBLISHED_CACHE_ENTRIES = 1;
export const DEFAULT_SNAPSHOT_RETENTION_KEEP_COUNT = 2;
export const MAX_RETAINED_FAILED_BUILDS = 2;
export const SNAPSHOT_ID_PATTERN = /^snapshot:[0-9a-f]{64}$/;

export interface SnapshotRow {
  sid: number;
  id: string | null;
  build_id: string;
  workspace_id: string;
  revision_id: string;
  revision_sequence: number;
  config_hash: string;
  analyzer_fingerprint: string;
  state: "building" | "ready" | "partial" | "failed";
  created_at: string;
  published_at: string | null;
  failure_reason: string | null;
}

export interface NodeRow {
  node_id: string;
  kind: string;
  qualified_name: string;
  language: string | null;
  relative_path: string | null;
  start_line: number | null;
  end_line: number | null;
  source_hash: string | null;
  attributes_json: string;
}

export interface EdgeRow {
  edge_id: string;
  from_id: string;
  to_id: string;
  kind: string;
  resolution: string;
  evidence_ids_json: string;
  ambiguity_json: string | null;
}

export interface EvidenceRow {
  evidence_id: string;
  kind: string;
  relative_path: string | null;
  start_line: number | null;
  end_line: number | null;
  source_hash: string | null;
  analyzer_id: string;
  analyzer_version: string;
  rationale: string;
}

export interface FileRow {
  workspace_id: string;
  relative_path: string;
  content_hash: string;
  size_bytes: number;
  updated_at: string;
}

export interface WorkspaceRow {
  id: string;
  root_path: string;
  created_at: string;
}

export interface BuildLeaseRow {
  workspace_id: string;
  build_id: string;
  lease_id: string;
  owner_pid: number;
  host_label: string | null;
  hostname: string | null;
  owner_instance: string | null;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
}

export interface FileFactRow {
  workspace_id: string;
  relative_path: string;
  content_hash: string;
  analyzer_fingerprint: string;
  language: string;
  public_interface_hash: string;
  nodes_json: string;
  edges_json: string;
  evidence_json: string;
  imported_paths_json: string;
  updated_at: string;
}

/** Active single-writer build lease metadata stored in `build_leases`. */
export interface BuildLeaseRecord {
  readonly workspaceId: string;
  readonly buildId: string;
  readonly leaseId: string;
  readonly ownerPid: number;
  readonly hostLabel: string | null;
  /** `os.hostname()` of the lease owner (NULL for rows written before schema v5). */
  readonly hostname: string | null;
  /** Per-process owner instance id (NULL for rows written before schema v5). */
  readonly ownerInstance: string | null;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly expiresAt: string;
}

/**
 * Liveness options shared by `acquireBuildLease` and `recoverOrphanBuilds`.
 * `hostname` / `processInstanceId` identify the CALLER; when the caller
 * acquires, they are also recorded as the new owner's identity.
 */
export interface BuildLeaseLivenessOptions {
  /** Caller hostname (default `os.hostname()`). */
  readonly hostname?: string;
  /** Caller per-process instance id (default: this module's process instance id). */
  readonly processInstanceId?: string;
  /** Optional PID liveness predicate (defaults to `defaultIsPidAlive`). */
  readonly isPidAlive?: (pid: number) => boolean;
  /** Same-process registry probe (see `evaluateBuildLeaseLiveness`). */
  readonly isLocalLeaseActive?: (leaseId: string) => boolean | undefined;
  /** Hard heartbeat staleness ceiling in ms (default 10 minutes). */
  readonly staleCeilingMs?: number;
}

export interface AcquireBuildLeaseInput extends BuildLeaseLivenessOptions {
  readonly workspaceId: string;
  readonly buildId: string;
  readonly leaseId: string;
  readonly ownerPid: number;
  readonly hostLabel?: string;
  readonly nowIso: string;
  readonly ttlMs: number;
}

/** Result of a heartbeat renewal on a dedicated heartbeat connection. */
export type BuildLeaseRenewOutcome = "renewed" | "lost" | "busy";

/**
 * Dedicated, short-busy-timeout SQLite connection used to renew a build lease
 * from a thread that must never block (the MCP main thread renews leases held
 * by its indexing worker thread).
 */
export interface BuildLeaseHeartbeatConnection {
  renew(
    workspaceId: string,
    leaseId: string,
    nowIso: string,
    ttlMs: number,
  ): BuildLeaseRenewOutcome;
  release(workspaceId: string, leaseId: string): void;
  close(): void;
}

export type AcquireBuildLeaseResult =
  | { readonly acquired: true; readonly lease: BuildLeaseRecord }
  | { readonly acquired: false; readonly holder: BuildLeaseRecord };

export interface RecoverOrphanBuildsOptions extends BuildLeaseLivenessOptions {
  readonly nowIso?: string;
}

export interface RecoverOrphanBuildsResult {
  readonly recoveredBuildIds: readonly string[];
  readonly clearedLease: boolean;
}

/** Per-file cached analysis fact stored in `file_facts` (schema v4, Task 2.6). */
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

/** Lightweight published snapshot metadata summary (no node/edge/evidence hydration). */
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

/** Retention GC result returned by `pruneOldSnapshots`. */
export interface PruneSnapshotsResult {
  readonly prunedSnapshotSids: number;
  readonly prunedFtsRows: number;
}

export interface PruneSnapshotsOptions {
  readonly checkpointMode?: "PASSIVE" | "TRUNCATE";
}

export interface BuildPositionCounter {
  nodes: number;
  edges: number;
  evidence: number;
}

export interface CachedPublishedSnapshot {
  readonly id: string;
  readonly dataVersion: number;
  readonly graph: SnapshotGraph;
}

export interface CachedWorkspaceSummaryMeta {
  readonly id: string;
  readonly dataVersion: number;
  readonly meta: Omit<WorkspaceSummaryMeta, "stale">;
}

/** Internal SQLite connection and cache contract shared by repository helpers. */
export interface SqliteRepositoryAccess {
  readonly db: Database.Database;
  readonly dbPath: string;
  readonly buildPositions: Map<number, BuildPositionCounter>;
  readonly publishedCache: Map<number, CachedPublishedSnapshot>;
  readonly summaryMetaCache: Map<number, CachedWorkspaceSummaryMeta>;
  nextBuildSerial(): number;
  stmt(sql: string): Database.Statement;
  runWrite(sql: string, ...params: unknown[]): Database.RunResult;
  runInTransaction<T>(fn: () => T): T;
  runInReadTransaction<T>(fn: () => T): T;
  withImmediateTransaction<T>(fn: () => T): T;
  currentDataVersion(): number;
  cachePublished(sid: number, graph: SnapshotGraph): void;
  cacheSummaryMeta(sid: number, meta: Omit<WorkspaceSummaryMeta, "stale">): void;
  getBuildPositionCounter(sid: number): BuildPositionCounter;
  requireWorkspace(workspaceId: string): WorkspaceRow;
  requireBuildingRow(buildId: string): SnapshotRow;
  countRows(table: "nodes" | "edges" | "evidence", sid: number): number;
  readBuildContent(sid: number): BuildContent;
  reconstructPublished(row: SnapshotRow): SnapshotGraph;
  isStale(row: SnapshotRow): boolean;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseJsonField(field: string, text: string): JsonValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new GraphRepositoryError(
      "storage/corrupt-row",
      `Could not parse JSON column (${field}): ${errorText(error)}`,
    );
  }
  return parsed as JsonValue;
}

export function ensureSortedById<T extends { readonly id: string }>(items: T[]): T[] {
  for (let i = 1; i < items.length; i += 1) {
    if ((items[i - 1] as T).id > (items[i] as T).id) {
      items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      break;
    }
  }
  return items;
}
