import type Database from "better-sqlite3";

import {
  canonicalJson,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type JsonValue,
  type SnapshotGraph,
} from "@causoryn/domain";
import {
  GraphRepositoryError,
  deriveBuildId,
  finalizeSnapshotGraph,
  requireNonEmptyField,
  requireTimestamp,
  validateEdgeIdentity,
  validateEdgeShape,
  validateEvidence,
  validateNode,
  type PublishableState,
  type SnapshotBuildInfo,
  type SnapshotBuildInput,
} from "@causoryn/domain/ports";

import {
  DEFAULT_SNAPSHOT_RETENTION_KEEP_COUNT,
  MAX_RETAINED_FAILED_BUILDS,
  errorText,
  type PruneSnapshotsOptions,
  type PruneSnapshotsResult,
  type SnapshotRow,
  type SqliteRepositoryAccess,
} from "./sqlite-repository-types.js";
import { buildInfoOf, metaOf } from "./sqlite-snapshot-read.js";

function runWalCheckpoint(db: Database.Database, mode: "PASSIVE" | "TRUNCATE"): void {
  try {
    db.pragma(
      mode === "TRUNCATE" ? "wal_checkpoint(TRUNCATE)" : "wal_checkpoint(PASSIVE)",
    );
  } catch {
    // Best-effort WAL checkpoint: concurrent readers may defer truncation safely.
  }
}

function pruneOldSnapshotsLocked(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  keepCount: number,
): PruneSnapshotsResult {
  const publishedSids = (
    access
      .stmt(
        `SELECT sid FROM snapshots
         WHERE workspace_id = ? AND state IN ('ready','partial')
         ORDER BY revision_sequence DESC, published_at DESC, sid DESC`,
      )
      .all(workspaceId) as Array<{ sid: number }>
  ).map((r) => r.sid);

  const failedSids = (
    access
      .stmt(
        `SELECT sid FROM snapshots
         WHERE workspace_id = ? AND state = 'failed'
         ORDER BY sid DESC`,
      )
      .all(workspaceId) as Array<{ sid: number }>
  ).map((r) => r.sid);

  const sidsToDelete = [
    ...publishedSids.slice(keepCount),
    ...failedSids.slice(MAX_RETAINED_FAILED_BUILDS),
  ];

  let prunedSnapshotSids = 0;
  const deleteSnapStmt = access.stmt(`DELETE FROM snapshots WHERE sid = ?`);
  for (const sid of sidsToDelete) {
    const deleted = deleteSnapStmt.run(sid);
    prunedSnapshotSids += deleted.changes;
    access.publishedCache.delete(sid);
    access.summaryMetaCache.delete(sid);
    access.buildPositions.delete(sid);
  }

  const ftsDeleted = access
    .stmt(
      `DELETE FROM symbol_fts
       WHERE snapshot_sid NOT IN (SELECT sid FROM snapshots)`,
    )
    .run();

  return {
    prunedSnapshotSids,
    prunedFtsRows: ftsDeleted.changes,
  };
}

export function beginBuildOp(
  access: SqliteRepositoryAccess,
  input: SnapshotBuildInput,
): SnapshotBuildInfo {
  access.requireWorkspace(input.workspaceId);
  requireNonEmptyField("build.revision.id", input.revision.id);
  requireTimestamp("build.createdAt", input.createdAt);
  const active = access
    .stmt(
      `SELECT sid FROM snapshots
       WHERE workspace_id = ? AND revision_id = ? AND revision_sequence = ?
         AND state = 'building' LIMIT 1`,
    )
    .get(input.workspaceId, input.revision.id, input.revision.sequence);
  if (active !== undefined) {
    throw new GraphRepositoryError(
      "graph/build-already-active",
      `An active build already exists for the same revision: ${input.workspaceId}#${input.revision.id}@${input.revision.sequence}`,
    );
  }
  const buildId = deriveBuildId(input, access.nextBuildSerial());
  access.runWrite(
    `INSERT INTO snapshots
       (build_id, workspace_id, revision_id, revision_sequence,
        config_hash, analyzer_fingerprint, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'building', ?)`,
    buildId,
    input.workspaceId,
    input.revision.id,
    input.revision.sequence,
    input.configHash,
    input.analyzerFingerprint,
    input.createdAt,
  );
  const row = access.requireBuildingRow(buildId);
  access.buildPositions.set(row.sid, { nodes: 0, edges: 0, evidence: 0 });
  return buildInfoOf(row, 0, 0, 0);
}

export function getBuildOp(
  access: SqliteRepositoryAccess,
  buildId: string,
): SnapshotBuildInfo | undefined {
  requireNonEmptyField("buildId", buildId);
  const row = access
    .stmt(
      `SELECT sid, id, build_id, workspace_id, revision_id, revision_sequence,
              config_hash, analyzer_fingerprint, state, created_at,
              published_at, failure_reason
       FROM snapshots WHERE build_id = ? AND state IN ('building','failed')
       ORDER BY sid DESC LIMIT 1`,
    )
    .get(buildId) as SnapshotRow | undefined;
  if (row === undefined) return undefined;
  return buildInfoOf(
    row,
    access.countRows("nodes", row.sid),
    access.countRows("edges", row.sid),
    access.countRows("evidence", row.sid),
  );
}

export function addNodeOp(
  access: SqliteRepositoryAccess,
  buildId: string,
  node: GraphNode,
): void {
  const row = access.requireBuildingRow(buildId);
  // Ortak sözleşme katmanı: tip kataloğu + JSON güvenliği + ID türetimi
  // (validation.ts — bellek içi gerçeklemeyle aynı kod).
  validateNode(row.workspace_id, node);
  const exists = access
    .stmt("SELECT 1 AS hit FROM nodes WHERE snapshot_sid = ? AND node_id = ? LIMIT 1")
    .get(row.sid, node.id);
  if (exists !== undefined) {
    throw new GraphRepositoryError(
      "graph/duplicate-node",
      `Node id already exists in this build: ${node.id}`,
    );
  }
  const location = node.location;
  const counter = access.getBuildPositionCounter(row.sid);
  const nextPos = counter.nodes + 1;
  access.runWrite(
    `INSERT INTO nodes
       (snapshot_sid, node_id, kind, qualified_name, language, relative_path,
        start_line, end_line, source_hash, attributes_json, position)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.sid,
    node.id,
    node.kind,
    node.qualifiedName,
    node.language ?? null,
    location === undefined ? null : location.relativePath,
    location === undefined ? null : location.startLine,
    location === undefined ? null : location.endLine,
    location === undefined ? null : location.sourceHash,
    canonicalJson(node.attributes as JsonValue),
    nextPos,
  );
  counter.nodes = nextPos;
}

export function addEvidenceOp(
  access: SqliteRepositoryAccess,
  buildId: string,
  evidence: Evidence,
): void {
  const row = access.requireBuildingRow(buildId);
  validateEvidence(row.workspace_id, evidence);
  // Aynı kimlik aynı içerikten türediği için sessiz dedup güvenlidir.
  const exists = access
    .stmt(
      "SELECT 1 AS hit FROM evidence WHERE snapshot_sid = ? AND evidence_id = ? LIMIT 1",
    )
    .get(row.sid, evidence.id);
  if (exists !== undefined) return;
  const span = evidence.span;
  const counter = access.getBuildPositionCounter(row.sid);
  const nextPos = counter.evidence + 1;
  access.runWrite(
    `INSERT INTO evidence
       (snapshot_sid, evidence_id, kind, relative_path, start_line, end_line,
        source_hash, analyzer_id, analyzer_version, rationale, position)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.sid,
    evidence.id,
    evidence.kind,
    span === undefined ? null : span.relativePath,
    span === undefined ? null : span.startLine,
    span === undefined ? null : span.endLine,
    span === undefined ? null : span.sourceHash,
    evidence.analyzerId,
    evidence.analyzerVersion,
    evidence.rationale,
    nextPos,
  );
  counter.evidence = nextPos;
}

export function addEdgeOp(
  access: SqliteRepositoryAccess,
  buildId: string,
  edge: GraphEdge,
): void {
  const row = access.requireBuildingRow(buildId);
  validateEdgeShape(edge);
  for (const endpoint of [edge.from, edge.to]) {
    const exists = access
      .stmt("SELECT 1 AS hit FROM nodes WHERE snapshot_sid = ? AND node_id = ? LIMIT 1")
      .get(row.sid, endpoint);
    if (exists === undefined) {
      const missing = endpoint === edge.from ? "from" : "to";
      throw new GraphRepositoryError(
        "graph/dangling-edge",
        `Edge endpoint points to an unknown node (${missing}): ${endpoint}`,
      );
    }
  }
  validateEdgeIdentity(row.workspace_id, edge);
  const exists = access
    .stmt("SELECT 1 AS hit FROM edges WHERE snapshot_sid = ? AND edge_id = ? LIMIT 1")
    .get(row.sid, edge.id);
  if (exists !== undefined) {
    throw new GraphRepositoryError(
      "graph/duplicate-edge",
      `Edge id already exists in this build: ${edge.id}`,
    );
  }
  const ambiguityJson =
    edge.ambiguity === undefined
      ? null
      : canonicalJson({
          candidates: [...edge.ambiguity.candidates],
          reason: edge.ambiguity.reason,
        });
  const evidenceIdsJson = canonicalJson([...edge.evidenceIds]);
  const counter = access.getBuildPositionCounter(row.sid);
  const nextPos = counter.edges + 1;
  access.runWrite(
    `INSERT INTO edges
       (snapshot_sid, edge_id, from_id, to_id, kind, resolution,
        evidence_ids_json, ambiguity_json, position)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.sid,
    edge.id,
    edge.from,
    edge.to,
    edge.kind,
    edge.resolution,
    evidenceIdsJson,
    ambiguityJson,
    nextPos,
  );
  counter.edges = nextPos;
}

export function publishBuildOp(
  access: SqliteRepositoryAccess,
  buildId: string,
  state: PublishableState,
  publishedAt: string,
): SnapshotGraph {
  requireNonEmptyField("buildId", buildId);
  requireTimestamp("publishedAt", publishedAt);
  let prunedDuringPublish = false;
  const publishTx = access.db.transaction((): SnapshotGraph => {
    const row = access.requireBuildingRow(buildId);
    const content = access.readBuildContent(row.sid);
    // İnvariant denetimi (dangling/unknown-evidence-ref dahil) +
    // deterministik ID + derin dondurma; hata durumunda transaction
    // geri alınır, depo değişmez.
    const graph = finalizeSnapshotGraph(metaOf(row, state), content);
    const result = access
      .stmt(
        `UPDATE snapshots SET id = ?, state = ?, published_at = ?
         WHERE sid = ? AND state = 'building'`,
      )
      .run(graph.meta.id, state, publishedAt, row.sid);
    if (result.changes !== 1) {
      throw new GraphRepositoryError(
        "graph/build-not-active",
        `No active build: ${buildId}`,
      );
    }
    access
      .stmt(`DELETE FROM build_leases WHERE workspace_id = ? AND build_id = ?`)
      .run(row.workspace_id, buildId);
    access.buildPositions.delete(row.sid);
    const pruned = pruneOldSnapshotsLocked(
      access,
      row.workspace_id,
      DEFAULT_SNAPSHOT_RETENTION_KEEP_COUNT,
    );
    prunedDuringPublish =
      pruned.prunedSnapshotSids > 0 || pruned.prunedFtsRows > 0;
    access.cachePublished(row.sid, graph);
    return graph;
  });
  let publishedGraph: SnapshotGraph;
  try {
    // IMMEDIATE: publish reads the whole build before its UPDATE; holding
    // the write lock from BEGIN prevents a concurrent commit (lease
    // heartbeat, peer) from invalidating that read snapshot.
    publishedGraph = publishTx.immediate();
  } catch (error) {
    if (error instanceof GraphRepositoryError) throw error;
    // SQLite hatası (ör. aynı deterministik kimliğe çakışan UNIQUE
    // kısıtı): transaction zaten geri alındı; yarım durum yoktur.
    throw new GraphRepositoryError(
      "graph/publish-failed",
      `Publish failed; the store was not changed: ${errorText(error)}`,
    );
  }
  if (prunedDuringPublish && !access.db.inTransaction) {
    runWalCheckpoint(access.db, "PASSIVE");
  }
  return publishedGraph;
}

export function failBuildOp(
  access: SqliteRepositoryAccess,
  buildId: string,
  reason: string,
): void {
  requireNonEmptyField("buildId", buildId);
  requireNonEmptyField("reason", reason);
  const runFail = (): void => {
    const existing = access
      .stmt(
        `SELECT sid, workspace_id FROM snapshots WHERE build_id = ? AND state = 'building' LIMIT 1`,
      )
      .get(buildId) as { sid: number; workspace_id: string } | undefined;
    const result = access.runWrite(
      `UPDATE snapshots SET state = 'failed', failure_reason = ?
       WHERE build_id = ? AND state = 'building'`,
      reason,
      buildId,
    );
    if (result.changes === 0) {
      throw new GraphRepositoryError(
        "graph/build-not-active",
        `No active build: ${buildId}`,
      );
    }
    if (existing !== undefined) {
      access.runWrite(
        `DELETE FROM build_leases WHERE workspace_id = ? AND build_id = ?`,
        existing.workspace_id,
        buildId,
      );
      access.buildPositions.delete(existing.sid);
    }
  };
  access.withImmediateTransaction(runFail);
}

/**
 * Retention GC (Task 2.4b): retains only the newest `keepCount` (default 2)
 * published snapshots + last 2 failed builds for `workspaceId`, deletes orphaned
 * `symbol_fts` rows, and runs a safe WAL checkpoint outside the transaction.
 */
export function pruneOldSnapshotsOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  keepCount = DEFAULT_SNAPSHOT_RETENTION_KEEP_COUNT,
  options: PruneSnapshotsOptions = {},
): PruneSnapshotsResult {
  requireNonEmptyField("workspaceId", workspaceId);
  if (!Number.isInteger(keepCount) || keepCount < 1) {
    throw new GraphRepositoryError(
      "graph/invalid-limit",
      `keepCount must be a positive integer: ${String(keepCount)}`,
    );
  }
  const result = access.withImmediateTransaction(() =>
    pruneOldSnapshotsLocked(access, workspaceId, keepCount),
  );
  if (
    !access.db.inTransaction &&
    (result.prunedSnapshotSids > 0 || result.prunedFtsRows > 0)
  ) {
    runWalCheckpoint(access.db, options.checkpointMode ?? "PASSIVE");
  }
  return result;
}
