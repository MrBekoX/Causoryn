import type { Evidence, GraphEdge, GraphNode, SnapshotGraph } from "@causoryn/domain";
import {
  GraphRepositoryError,
  requireNonEmptyField,
  type BuildContent,
  type PublishableState,
  type SnapshotBuildInfo,
  type SnapshotMetaInput,
  type SnapshotRead,
} from "@causoryn/domain/ports";

import {
  ensureSortedById,
  parseJsonField,
  SNAPSHOT_ID_PATTERN,
  type EdgeRow,
  type EvidenceRow,
  type NodeRow,
  type SnapshotMetaSummary,
  type SnapshotRow,
  type SqliteRepositoryAccess,
} from "./sqlite-repository-types.js";

export function metaOf(
  row: SnapshotRow,
  state: PublishableState | SnapshotRow["state"],
): SnapshotMetaInput {
  return {
    workspaceId: row.workspace_id,
    revision: { id: row.revision_id, sequence: row.revision_sequence },
    configHash: row.config_hash,
    analyzerFingerprint: row.analyzer_fingerprint,
    createdAt: row.created_at,
    state,
  };
}

export function buildInfoOf(
  row: SnapshotRow,
  nodeCount: number,
  edgeCount: number,
  evidenceCount: number,
): SnapshotBuildInfo {
  return {
    buildId: row.build_id,
    workspaceId: row.workspace_id,
    revision: { id: row.revision_id, sequence: row.revision_sequence },
    configHash: row.config_hash,
    analyzerFingerprint: row.analyzer_fingerprint,
    createdAt: row.created_at,
    state: row.state === "failed" ? "failed" : "building",
    nodeCount,
    edgeCount,
    evidenceCount,
    ...(row.failure_reason === null ? {} : { failureReason: row.failure_reason }),
  };
}

export function mapNodeRow(row: NodeRow): GraphNode {
  const spanComplete =
    row.relative_path !== null &&
    row.start_line !== null &&
    row.end_line !== null &&
    row.source_hash !== null;
  const spanAny =
    row.relative_path !== null ||
    row.start_line !== null ||
    row.end_line !== null ||
    row.source_hash !== null;
  if (!spanComplete && spanAny) {
    throw new GraphRepositoryError(
      "storage/corrupt-row",
      `Node location columns are missing: ${row.node_id}`,
    );
  }
  const span =
    row.relative_path === null ||
    row.start_line === null ||
    row.end_line === null ||
    row.source_hash === null
      ? undefined
      : {
          relativePath: row.relative_path,
          startLine: row.start_line,
          endLine: row.end_line,
          sourceHash: row.source_hash,
        };
  return {
    id: row.node_id,
    kind: row.kind as GraphNode["kind"],
    qualifiedName: row.qualified_name,
    ...(row.language === null ? {} : { language: row.language }),
    ...(span === undefined ? {} : { location: span }),
    attributes: parseJsonField(
      `nodes.attributes_json:${row.node_id}`,
      row.attributes_json,
    ) as Record<string, unknown>,
  };
}

export function mapEdgeRow(row: EdgeRow): GraphEdge {
  const parsedEvidenceIds = parseJsonField(
    `edges.evidence_ids_json:${row.edge_id}`,
    row.evidence_ids_json,
  );
  if (!Array.isArray(parsedEvidenceIds)) {
    throw new GraphRepositoryError(
      "storage/corrupt-row",
      `edge.evidence_ids_json is not an array: ${row.edge_id}`,
    );
  }
  let ambiguity: GraphEdge["ambiguity"];
  if (row.ambiguity_json !== null) {
    const parsed = parseJsonField(
      `edges.ambiguity_json:${row.edge_id}`,
      row.ambiguity_json,
    ) as { candidates: string[]; reason: string };
    ambiguity = { candidates: parsed.candidates, reason: parsed.reason };
  }
  return {
    id: row.edge_id,
    from: row.from_id,
    to: row.to_id,
    kind: row.kind as GraphEdge["kind"],
    resolution: row.resolution as GraphEdge["resolution"],
    evidenceIds: parsedEvidenceIds as string[],
    ...(ambiguity === undefined ? {} : { ambiguity }),
  };
}

export function mapEvidenceRow(row: EvidenceRow): Evidence {
  const spanComplete =
    row.relative_path !== null &&
    row.start_line !== null &&
    row.end_line !== null &&
    row.source_hash !== null;
  const spanAny =
    row.relative_path !== null ||
    row.start_line !== null ||
    row.end_line !== null ||
    row.source_hash !== null;
  if (!spanComplete && spanAny) {
    throw new GraphRepositoryError(
      "storage/corrupt-row",
      `Evidence location columns are missing: ${row.evidence_id}`,
    );
  }
  const span =
    row.relative_path === null ||
    row.start_line === null ||
    row.end_line === null ||
    row.source_hash === null
      ? undefined
      : {
          relativePath: row.relative_path,
          startLine: row.start_line,
          endLine: row.end_line,
          sourceHash: row.source_hash,
        };
  return {
    id: row.evidence_id,
    kind: row.kind,
    ...(span === undefined ? {} : { span }),
    analyzerId: row.analyzer_id,
    analyzerVersion: row.analyzer_version,
    rationale: row.rationale,
  };
}

export function readBuildContent(access: SqliteRepositoryAccess, sid: number): BuildContent {
  const nodeRows = access
    .stmt(
      `SELECT node_id, kind, qualified_name, language, relative_path,
              start_line, end_line, source_hash, attributes_json
       FROM nodes WHERE snapshot_sid = ? ORDER BY position`,
    )
    .all(sid) as NodeRow[];
  const nodes = nodeRows.map(mapNodeRow);

  const edgeRows = access
    .stmt(
      `SELECT edge_id, from_id, to_id, kind, resolution,
              evidence_ids_json, ambiguity_json
       FROM edges WHERE snapshot_sid = ? ORDER BY position`,
    )
    .all(sid) as EdgeRow[];
  const edges = edgeRows.map(mapEdgeRow);

  const evidenceRows = access
    .stmt(
      `SELECT evidence_id, kind, relative_path, start_line, end_line,
              source_hash, analyzer_id, analyzer_version, rationale
       FROM evidence WHERE snapshot_sid = ? ORDER BY position`,
    )
    .all(sid) as EvidenceRow[];
  const evidence = evidenceRows.map(mapEvidenceRow);

  return { nodes, edges, evidence };
}

/**
 * Direct trusted hydration for already-published snapshots (Task 2.4b).
 * Full invariant validation (Zod, ID derivation, dangling edges, canonical hashing)
 * is enforced at write/publish time (`add*` + `publish` -> `finalizeSnapshotGraph`);
 * reads hydrate directly in canonical ID order without re-hashing or re-validating
 * 50k+ rows on warm startup.
 */
function hydratePublishedSnapshot(
  access: SqliteRepositoryAccess,
  row: SnapshotRow,
): SnapshotGraph {
  if (row.state !== "ready" && row.state !== "partial") {
    throw new GraphRepositoryError(
      "storage/corrupt-row",
      `An unpublished snapshot cannot be read: ${String(row.id)}`,
    );
  }
  if (row.id === null || !SNAPSHOT_ID_PATTERN.test(row.id)) {
    throw new GraphRepositoryError(
      "storage/corrupt-snapshot",
      `Snapshot id is invalid or corrupt: ${String(row.id)}`,
    );
  }

  const nodeRows = access
    .stmt(
      `SELECT node_id, kind, qualified_name, language, relative_path,
              start_line, end_line, source_hash, attributes_json
       FROM nodes WHERE snapshot_sid = ? ORDER BY node_id ASC`,
    )
    .all(row.sid) as NodeRow[];
  const nodes = ensureSortedById(nodeRows.map(mapNodeRow));

  const edgeRows = access
    .stmt(
      `SELECT edge_id, from_id, to_id, kind, resolution,
              evidence_ids_json, ambiguity_json
       FROM edges WHERE snapshot_sid = ? ORDER BY edge_id ASC`,
    )
    .all(row.sid) as EdgeRow[];
  const edges = ensureSortedById(edgeRows.map(mapEdgeRow));

  const evidenceRows = access
    .stmt(
      `SELECT evidence_id, kind, relative_path, start_line, end_line,
              source_hash, analyzer_id, analyzer_version, rationale
       FROM evidence WHERE snapshot_sid = ? ORDER BY evidence_id ASC`,
    )
    .all(row.sid) as EvidenceRow[];
  const evidence = ensureSortedById(evidenceRows.map(mapEvidenceRow));

  const meta = Object.freeze({
    id: row.id,
    workspaceId: row.workspace_id,
    revision: Object.freeze({
      id: row.revision_id,
      sequence: row.revision_sequence,
    }),
    configHash: row.config_hash,
    analyzerFingerprint: row.analyzer_fingerprint,
    state: row.state,
    createdAt: row.created_at,
  });

  return Object.freeze({
    meta,
    nodes: Object.freeze(nodes),
    edges: Object.freeze(edges),
    evidence: Object.freeze(evidence),
  });
}

export function reconstructPublished(
  access: SqliteRepositoryAccess,
  row: SnapshotRow,
): SnapshotGraph {
  if (row.state !== "ready" && row.state !== "partial") {
    throw new GraphRepositoryError(
      "storage/corrupt-row",
      `An unpublished snapshot cannot be read: ${String(row.id)}`,
    );
  }
  const cached = access.publishedCache.get(row.sid);
  if (
    cached !== undefined &&
    row.id !== null &&
    cached.id === row.id &&
    cached.dataVersion === access.currentDataVersion()
  ) {
    return cached.graph;
  }
  const graph = hydratePublishedSnapshot(access, row);
  access.cachePublished(row.sid, graph);
  return graph;
}

export function isSnapshotStale(
  access: SqliteRepositoryAccess,
  row: SnapshotRow,
): boolean {
  const publishedAt = row.published_at ?? "";
  const newerPublished = access
    .stmt(
      `SELECT 1 AS hit FROM snapshots
       WHERE workspace_id = ? AND state IN ('ready','partial') AND sid <> ?
         AND (revision_sequence > ?
              OR (revision_sequence = ? AND published_at > ?)
              OR (revision_sequence = ? AND published_at = ? AND sid > ?))`,
    )
    .get(
      row.workspace_id,
      row.sid,
      row.revision_sequence,
      row.revision_sequence,
      publishedAt,
      row.revision_sequence,
      publishedAt,
      row.sid,
    );
  if (newerPublished !== undefined) return true;
  const stalingBuild = access
    .stmt(
      `SELECT 1 AS hit FROM snapshots
       WHERE workspace_id = ? AND state = 'building' AND revision_sequence >= ?`,
    )
    .get(row.workspace_id, row.revision_sequence);
  return stalingBuild !== undefined;
}

export function getSnapshotOp(
  access: SqliteRepositoryAccess,
  snapshotId: string,
): SnapshotRead | undefined {
  requireNonEmptyField("snapshotId", snapshotId);
  return access.runInReadTransaction(() => {
    const row = access
      .stmt(
        `SELECT sid, id, build_id, workspace_id, revision_id, revision_sequence,
                config_hash, analyzer_fingerprint, state, created_at,
                published_at, failure_reason
         FROM snapshots WHERE id = ? AND state IN ('ready','partial') LIMIT 1`,
      )
      .get(snapshotId) as SnapshotRow | undefined;
    if (row === undefined) return undefined;
    return {
      snapshot: access.reconstructPublished(row),
      stale: access.isStale(row),
    };
  });
}

export function getLatestPublishedOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
): SnapshotRead | undefined {
  requireNonEmptyField("workspaceId", workspaceId);
  return access.runInReadTransaction(() => {
    const row = access
      .stmt(
        `SELECT sid, id, build_id, workspace_id, revision_id, revision_sequence,
                config_hash, analyzer_fingerprint, state, created_at,
                published_at, failure_reason
         FROM snapshots
         WHERE workspace_id = ? AND state IN ('ready','partial')
         ORDER BY revision_sequence DESC, published_at DESC, sid DESC
         LIMIT 1`,
      )
      .get(workspaceId) as SnapshotRow | undefined;
    if (row === undefined) return undefined;
    return {
      snapshot: access.reconstructPublished(row),
      stale: access.isStale(row),
    };
  });
}

/**
 * Lightweight metadata query for the newest published snapshot of `workspaceId`.
 * Reads ONLY the `snapshots` metadata row + `COUNT(*)` over `nodes`/`edges`/`evidence`
 * without hydrating graph rows into memory (Task 2.4b instant warm boot).
 */
export function getLatestSnapshotMetaOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
): SnapshotMetaSummary | undefined {
  requireNonEmptyField("workspaceId", workspaceId);
  return access.runInReadTransaction(() => {
    const row = access
      .stmt(
        `SELECT sid, id, build_id, workspace_id, revision_id, revision_sequence,
                config_hash, analyzer_fingerprint, state, created_at,
                published_at, failure_reason
         FROM snapshots
         WHERE workspace_id = ? AND state IN ('ready','partial')
         ORDER BY revision_sequence DESC, published_at DESC, sid DESC
         LIMIT 1`,
      )
      .get(workspaceId) as SnapshotRow | undefined;
    if (row === undefined || row.id === null) return undefined;
    if (row.state !== "ready" && row.state !== "partial") return undefined;
    return {
      snapshotId: row.id,
      workspaceId: row.workspace_id,
      state: row.state,
      revisionId: row.revision_id,
      revisionSequence: row.revision_sequence,
      configHash: row.config_hash,
      analyzerFingerprint: row.analyzer_fingerprint,
      createdAt: row.created_at,
      publishedAt: row.published_at ?? row.created_at,
      nodeCount: access.countRows("nodes", row.sid),
      edgeCount: access.countRows("edges", row.sid),
      evidenceCount: access.countRows("evidence", row.sid),
      stale: access.isStale(row),
    };
  });
}
