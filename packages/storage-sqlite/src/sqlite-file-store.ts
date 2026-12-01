import {
  GraphRepositoryError,
  requireNonEmptyField,
  requireTimestamp,
  type FileRecord,
  type WorkspaceRecord,
} from "@causoryn/domain/ports";

import type {
  FileFactRecord,
  FileFactRow,
  FileRow,
  SqliteRepositoryAccess,
  WorkspaceRow,
} from "./sqlite-repository-types.js";

function mapFileFactRow(row: FileFactRow): FileFactRecord {
  return {
    workspaceId: row.workspace_id,
    relativePath: row.relative_path,
    contentHash: row.content_hash,
    analyzerFingerprint: row.analyzer_fingerprint,
    language: row.language,
    publicInterfaceHash: row.public_interface_hash,
    nodesJson: row.nodes_json,
    edgesJson: row.edges_json,
    evidenceJson: row.evidence_json,
    importedPathsJson: row.imported_paths_json,
    updatedAt: row.updated_at,
  };
}

export function registerWorkspaceOp(
  access: SqliteRepositoryAccess,
  record: WorkspaceRecord,
): void {
  requireNonEmptyField("workspace.id", record.id);
  requireNonEmptyField("workspace.rootPath", record.rootPath);
  // Denetim bulgusu düzeltmesi: memory gerçeklemesiyle aynı sözleşme —
  // ISO çözümlenemeyen zaman damgası kalıcı depoya yazılamaz.
  requireTimestamp("workspace.createdAt", record.createdAt);
  const exists = access
    .stmt("SELECT 1 AS hit FROM workspaces WHERE id = ? LIMIT 1")
    .get(record.id);
  if (exists !== undefined) {
    throw new GraphRepositoryError(
      "graph/duplicate-workspace",
      `Workspace is already registered: ${record.id}`,
    );
  }
  access.runWrite(
    "INSERT INTO workspaces (id, root_path, created_at, root_canonical) VALUES (?, ?, ?, ?)",
    record.id,
    record.rootPath,
    record.createdAt,
    record.rootCanonical === true ? 1 : 0,
  );
}

/**
 * CAU-03: the persisted workspace row for `workspaceId`, or undefined when
 * absent. `rootCanonical: true` is present only on a row marked canonical.
 */
export function getWorkspaceOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
): WorkspaceRecord | undefined {
  requireNonEmptyField("workspaceId", workspaceId);
  const row = access
    .stmt(
      "SELECT id, root_path, created_at, root_canonical FROM workspaces WHERE id = ? LIMIT 1",
    )
    .get(workspaceId) as (WorkspaceRow & { root_canonical: number }) | undefined;
  if (row === undefined) return undefined;
  return {
    id: row.id,
    rootPath: row.root_path,
    createdAt: row.created_at,
    ...(row.root_canonical === 1 ? { rootCanonical: true } : {}),
  };
}

/**
 * CAU-03: compare-and-set upgrade of a verbatim root (one parameterized
 * UPDATE in an IMMEDIATE transaction): stores `toRootPath` and marks the row
 * canonical. False when the id is unknown, the row no longer holds
 * `fromRootPath` (another connection changed it meanwhile) or the row is
 * already marked canonical (a marked root is never rewritten).
 */
export function updateWorkspaceRootPathOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  fromRootPath: string,
  toRootPath: string,
): boolean {
  requireNonEmptyField("workspaceId", workspaceId);
  requireNonEmptyField("workspace.rootPath", toRootPath);
  return access.runInTransaction(
    () =>
      access.runWrite(
        "UPDATE workspaces SET root_path = ?, root_canonical = 1 WHERE id = ? AND root_path = ? AND root_canonical = 0",
        toRootPath,
        workspaceId,
        fromRootPath,
      ).changes === 1,
  );
}

export function upsertFileOp(access: SqliteRepositoryAccess, record: FileRecord): void {
  access.requireWorkspace(record.workspaceId);
  requireNonEmptyField("file.relativePath", record.relativePath);
  requireNonEmptyField("file.contentHash", record.contentHash);
  // Denetim bulgusu düzeltmesi: memory gerçeklemesiyle aynı sözleşme.
  requireTimestamp("file.updatedAt", record.updatedAt);
  if (
    typeof record.sizeBytes !== "number" ||
    !Number.isInteger(record.sizeBytes) ||
    record.sizeBytes < 0
  ) {
    throw new GraphRepositoryError(
      "graph/invalid-file-size",
      `file.sizeBytes must be a non-negative integer: ${String(record.sizeBytes)}`,
    );
  }
  access.runWrite(
    `INSERT INTO files (workspace_id, relative_path, content_hash, size_bytes, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, relative_path) DO UPDATE SET
       content_hash = excluded.content_hash,
       size_bytes = excluded.size_bytes,
       updated_at = excluded.updated_at`,
    record.workspaceId,
    record.relativePath,
    record.contentHash,
    record.sizeBytes,
    record.updatedAt,
  );
}

export function listFilesOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
): readonly FileRecord[] {
  access.requireWorkspace(workspaceId);
  const rows = access
    .stmt(
      `SELECT workspace_id, relative_path, content_hash, size_bytes, updated_at
       FROM files WHERE workspace_id = ? ORDER BY relative_path`,
    )
    .all(workspaceId) as FileRow[];
  return rows.map((row) => ({
    workspaceId: row.workspace_id,
    relativePath: row.relative_path,
    contentHash: row.content_hash,
    sizeBytes: row.size_bytes,
    updatedAt: row.updated_at,
  }));
}

/**
 * Güvenlik bulgusu 3: silinen dosyanın files kaydını düşürür. SQL
 * parametreli hazırlanmış ifadedir (kural: dış girdi asla SQL'e
 * birleştirilmez); dönüş kayıt düşürüldü mü bilgisi taşır.
 */
export function deleteFileOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  relativePath: string,
): boolean {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("file.relativePath", relativePath);
  const result = access.runWrite(
    `DELETE FROM files WHERE workspace_id = ? AND relative_path = ?`,
    workspaceId,
    relativePath,
  );
  return result.changes > 0;
}

/* ---------------------------------------------------------------- */
/* Per-file incremental analysis facts (schema v4, Task 2.6)        */
/* ---------------------------------------------------------------- */

export function upsertFileFactOp(
  access: SqliteRepositoryAccess,
  record: FileFactRecord,
): void {
  access.requireWorkspace(record.workspaceId);
  requireNonEmptyField("fileFact.relativePath", record.relativePath);
  requireNonEmptyField("fileFact.contentHash", record.contentHash);
  requireNonEmptyField("fileFact.analyzerFingerprint", record.analyzerFingerprint);
  requireNonEmptyField("fileFact.language", record.language);
  requireNonEmptyField("fileFact.publicInterfaceHash", record.publicInterfaceHash);
  requireTimestamp("fileFact.updatedAt", record.updatedAt);
  access.runWrite(
    `INSERT INTO file_facts (
       workspace_id, relative_path, content_hash, analyzer_fingerprint,
       language, public_interface_hash, nodes_json, edges_json,
       evidence_json, imported_paths_json, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, relative_path) DO UPDATE SET
       content_hash = excluded.content_hash,
       analyzer_fingerprint = excluded.analyzer_fingerprint,
       language = excluded.language,
       public_interface_hash = excluded.public_interface_hash,
       nodes_json = excluded.nodes_json,
       edges_json = excluded.edges_json,
       evidence_json = excluded.evidence_json,
       imported_paths_json = excluded.imported_paths_json,
       updated_at = excluded.updated_at`,
    record.workspaceId,
    record.relativePath,
    record.contentHash,
    record.analyzerFingerprint,
    record.language,
    record.publicInterfaceHash,
    record.nodesJson,
    record.edgesJson,
    record.evidenceJson,
    record.importedPathsJson,
    record.updatedAt,
  );
}

export function upsertFileFactsOp(
  access: SqliteRepositoryAccess,
  records: readonly FileFactRecord[],
): void {
  if (records.length === 0) return;
  access.runInTransaction(() => {
    for (const record of records) {
      upsertFileFactOp(access, record);
    }
  });
}

export function listFileFactsOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  analyzerFingerprint?: string,
): readonly FileFactRecord[] {
  access.requireWorkspace(workspaceId);
  const rows =
    analyzerFingerprint !== undefined
      ? (access
          .stmt(
            `SELECT workspace_id, relative_path, content_hash, analyzer_fingerprint,
                    language, public_interface_hash, nodes_json, edges_json,
                    evidence_json, imported_paths_json, updated_at
             FROM file_facts
             WHERE workspace_id = ? AND analyzer_fingerprint = ?
             ORDER BY relative_path ASC`,
          )
          .all(workspaceId, analyzerFingerprint) as FileFactRow[])
      : (access
          .stmt(
            `SELECT workspace_id, relative_path, content_hash, analyzer_fingerprint,
                    language, public_interface_hash, nodes_json, edges_json,
                    evidence_json, imported_paths_json, updated_at
             FROM file_facts
             WHERE workspace_id = ?
             ORDER BY relative_path ASC`,
          )
          .all(workspaceId) as FileFactRow[]);
  return rows.map(mapFileFactRow);
}

export function deleteFileFactOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  relativePath: string,
): boolean {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("fileFact.relativePath", relativePath);
  const result = access.runWrite(
    `DELETE FROM file_facts WHERE workspace_id = ? AND relative_path = ?`,
    workspaceId,
    relativePath,
  );
  return result.changes > 0;
}

export function clearFileFactsOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
): number {
  access.requireWorkspace(workspaceId);
  const result = access.runWrite(
    `DELETE FROM file_facts WHERE workspace_id = ?`,
    workspaceId,
  );
  return result.changes;
}
