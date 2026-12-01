import {
  GraphRepositoryError,
  buildSafeFts5OrQuery,
  buildSymbolFtsDocument,
  requireNonEmptyField,
  type SymbolIndexEntry,
  type SymbolSearchHit,
} from "@causoryn/domain/ports";

import {
  DEFAULT_SEARCH_LIMIT,
  errorText,
  type SqliteRepositoryAccess,
} from "./sqlite-repository-types.js";

function requireSnapshotSid(access: SqliteRepositoryAccess, snapshotId: string): number {
  requireNonEmptyField("snapshotId", snapshotId);
  const row = access
    .stmt(
      `SELECT sid FROM snapshots WHERE id = ? OR build_id = ?
       ORDER BY sid DESC LIMIT 1`,
    )
    .get(snapshotId, snapshotId) as { sid: number } | undefined;
  if (row === undefined) {
    throw new GraphRepositoryError(
      "graph/unknown-snapshot",
      `Snapshot or build id not found: ${snapshotId}`,
    );
  }
  return row.sid;
}

function validateSymbolEntries(entries: readonly SymbolIndexEntry[]): void {
  for (const entry of entries) {
    requireNonEmptyField("entry.symbol", entry.symbol);
    requireNonEmptyField("entry.nodeId", entry.nodeId);
  }
}

export function indexSymbolsOp(
  access: SqliteRepositoryAccess,
  snapshotId: string,
  entries: readonly SymbolIndexEntry[],
): void {
  const sid = requireSnapshotSid(access, snapshotId);
  validateSymbolEntries(entries);
  const insertTx = access.db.transaction(
    (targetSid: number, items: readonly SymbolIndexEntry[]): void => {
      const insertStmt = access.stmt(
        "INSERT INTO symbol_fts (symbol, search_text, node_id, snapshot_sid) VALUES (?, ?, ?, ?)",
      );
      for (const entry of items) {
        const searchText = buildSymbolFtsDocument(entry.symbol, entry.relativePath);
        insertStmt.run(entry.symbol, searchText, entry.nodeId, targetSid);
      }
    },
  );
  try {
    insertTx(sid, entries);
  } catch (error) {
    throw new GraphRepositoryError(
      "storage/driver-error",
      `SQLite write error: ${errorText(error)}`,
    );
  }
}

/** Replaces all FTS5 rows for `snapshotId` atomically using LocAgent tokenization. */
export function replaceSymbolIndexOp(
  access: SqliteRepositoryAccess,
  snapshotId: string,
  entries: readonly SymbolIndexEntry[],
): void {
  const sid = requireSnapshotSid(access, snapshotId);
  validateSymbolEntries(entries);
  const replaceTx = access.db.transaction(
    (targetSid: number, items: readonly SymbolIndexEntry[]): void => {
      access.stmt("DELETE FROM symbol_fts WHERE snapshot_sid = ?").run(targetSid);
      const insertStmt = access.stmt(
        "INSERT INTO symbol_fts (symbol, search_text, node_id, snapshot_sid) VALUES (?, ?, ?, ?)",
      );
      for (const entry of items) {
        const searchText = buildSymbolFtsDocument(entry.symbol, entry.relativePath);
        insertStmt.run(entry.symbol, searchText, entry.nodeId, targetSid);
      }
    },
  );
  try {
    replaceTx(sid, entries);
  } catch (error) {
    throw new GraphRepositoryError(
      "storage/driver-error",
      `SQLite write error: ${errorText(error)}`,
    );
  }
}

export function searchSymbolsOp(
  access: SqliteRepositoryAccess,
  query: string,
  limit?: number,
  snapshotId?: string,
): readonly SymbolSearchHit[] {
  const trimmed = requireNonEmptyField("query", query);
  const effectiveLimit = limit ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isInteger(effectiveLimit) || effectiveLimit < 1) {
    throw new GraphRepositoryError(
      "graph/invalid-limit",
      `limit must be a positive integer: ${String(effectiveLimit)}`,
    );
  }
  if (snapshotId !== undefined) {
    requireNonEmptyField("snapshotId", snapshotId);
  }
  // Strip embedded NUL bytes before tokenization (SQLite C FTS5 parser safety).
  const sanitized = trimmed.replaceAll("\0", " ").trim();
  if (sanitized.length === 0) {
    return [];
  }
  // LocAgent safe FTS5 OR query: strictly double-quoted alphanumeric tokens,
  // zero raw FTS5 operators, zero wildcard `*` injection (CVE-2026-119373).
  const ftsQuery = buildSafeFts5OrQuery(sanitized);
  if (ftsQuery === null) {
    return [];
  }
  let rows: Array<{
    symbol: string;
    node_id: string;
    snapshot_id: string | null;
  }>;
  try {
    rows =
      snapshotId !== undefined
        ? (access
            .stmt(
              `WITH raw AS MATERIALIZED (
                 SELECT symbol_fts.symbol AS symbol,
                        symbol_fts.node_id AS node_id,
                        snapshots.id AS snapshot_id,
                        bm25(symbol_fts, 2.0, 1.0, 0.0, 0.0) AS rank_score
                 FROM symbol_fts
                 JOIN snapshots ON snapshots.sid = symbol_fts.snapshot_sid
                 WHERE symbol_fts MATCH ? AND snapshots.id = ? AND snapshots.state IN ('ready','partial')
               )
               SELECT raw.symbol AS symbol,
                      raw.node_id AS node_id,
                      raw.snapshot_id AS snapshot_id
               FROM raw
               GROUP BY raw.symbol, raw.node_id, raw.snapshot_id
               ORDER BY MIN(raw.rank_score) ASC, raw.node_id ASC, raw.symbol ASC
               LIMIT ?`,
            )
            .all(ftsQuery, snapshotId, effectiveLimit) as Array<{
            symbol: string;
            node_id: string;
            snapshot_id: string | null;
          }>)
        : (access
            .stmt(
              `WITH raw AS MATERIALIZED (
                 SELECT symbol_fts.symbol AS symbol,
                        symbol_fts.node_id AS node_id,
                        snapshots.sid AS sid,
                        bm25(symbol_fts, 2.0, 1.0, 0.0, 0.0) AS rank_score
                 FROM symbol_fts
                 JOIN snapshots ON snapshots.sid = symbol_fts.snapshot_sid
                 WHERE symbol_fts MATCH ? AND snapshots.state IN ('ready','partial')
               ),
               matched AS (
                 SELECT raw.symbol AS symbol,
                        raw.node_id AS node_id,
                        MAX(raw.sid) AS latest_sid,
                        MIN(raw.rank_score) AS rank_score
                 FROM raw
                 GROUP BY raw.symbol, raw.node_id
               )
               SELECT matched.symbol AS symbol,
                      matched.node_id AS node_id,
                      snapshots.id AS snapshot_id
               FROM matched
               JOIN snapshots ON snapshots.sid = matched.latest_sid
               ORDER BY matched.rank_score ASC, matched.node_id ASC, matched.symbol ASC
               LIMIT ?`,
            )
            .all(ftsQuery, effectiveLimit) as Array<{
            symbol: string;
            node_id: string;
            snapshot_id: string | null;
          }>);
  } catch (error) {
    throw new GraphRepositoryError(
      "storage/driver-error",
      `SQLite FTS search error: ${errorText(error)}`,
    );
  }
  return rows.map((row) => ({
    symbol: row.symbol,
    nodeId: row.node_id,
    snapshotId: row.snapshot_id ?? "",
  }));
}
