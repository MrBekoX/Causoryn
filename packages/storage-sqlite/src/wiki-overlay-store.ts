import { requireNonEmptyField, requireTimestamp } from "@causoryn/domain/ports";

import {
  WikiStoreError,
  type SqliteWikiStoreAccess,
  type WikiAlias,
  type WikiAliasInput,
  type WikiAliasRetargetInput,
  type WikiAliasRow,
  type WikiAnnotation,
  type WikiAnnotationInput,
  type WikiAnnotationRow,
} from "./wiki-store-types.js";
import {
  annotationFromRow,
  requireNonNegativeInt,
  requireOptionalText,
} from "./wiki-store-validation.js";

/**
 * Overlay anotasyon yazar (TŞ §16A.6). Snapshot'a bağlı DEĞİLDİR;
 * reindex asla üzerine yazmaz. Duplicate id reddedilir (PK).
 */
export function writeAnnotationOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  annotation: WikiAnnotationInput,
): void {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("annotation.id", annotation.id);
  requireNonEmptyField("annotation.stablePageId", annotation.stablePageId);
  requireNonEmptyField("annotation.sectionKey", annotation.sectionKey);
  requireNonEmptyField("annotation.authorKind", annotation.authorKind);
  requireOptionalText("annotation.origin", annotation.origin ?? null);
  if (annotation.verified !== undefined && typeof annotation.verified !== "boolean") {
    throw new WikiStoreError(
      "wiki/invalid-field",
      "annotation.verified must be a boolean",
    );
  }
  requireNonNegativeInt("annotation.annotationVersion", annotation.annotationVersion);
  requireTimestamp("annotation.updatedAt", annotation.updatedAt);
  if (typeof annotation.body !== "string") {
    throw new WikiStoreError("wiki/invalid-field", "annotation.body must be a string");
  }
  const exists = access
    .stmt("SELECT 1 AS hit FROM wiki_annotations WHERE id = ? LIMIT 1")
    .get(annotation.id);
  if (exists !== undefined) {
    throw new WikiStoreError(
      "wiki/duplicate-annotation",
      `Annotation id already exists: ${annotation.id}`,
    );
  }
  try {
    access.runWrite(
      `INSERT INTO wiki_annotations
         (id, workspace_id, stable_page_id, section_key, author_kind,
          origin, verified, body, annotation_version, updated_at, position)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         (SELECT COALESCE(MAX(position), 0) + 1 FROM wiki_annotations))`,
      annotation.id,
      workspaceId,
      annotation.stablePageId,
      annotation.sectionKey,
      annotation.authorKind,
      annotation.origin === undefined ? null : annotation.origin,
      annotation.verified === undefined ? null : annotation.verified ? 1 : 0,
      annotation.body,
      annotation.annotationVersion,
      annotation.updatedAt,
    );
  } catch (error) {
    if (
      error instanceof WikiStoreError &&
      error.code === "storage/driver-error" &&
      error.message.includes("UNIQUE constraint failed")
    ) {
      throw new WikiStoreError(
        "wiki/duplicate-annotation",
        `Annotation id already exists (lost a concurrent write race): ${annotation.id}`,
      );
    }
    throw error;
  }
}

export function listAnnotationsOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
): readonly WikiAnnotation[] {
  access.requireWorkspace(workspaceId);
  const rows = access
    .stmt(
      `SELECT id, stable_page_id, section_key, author_kind, origin,
              verified, body, annotation_version, updated_at
       FROM wiki_annotations WHERE workspace_id = ? ORDER BY position`,
    )
    .all(workspaceId) as WikiAnnotationRow[];
  return rows.map(annotationFromRow);
}

/** Upper bound of one orphan listing (the caller reports the true total). */
export const WIKI_ORPHAN_LISTING_MAX = 500;

/**
 * Annotations whose page is NOT part of the newest published snapshot
 * (orphans), ordered by (page, section, id) and bounded by `limit`; `total`
 * is the unbounded count. `undefined` when the workspace has no published
 * snapshot (orphan status cannot be decided). Two static statements, no
 * snapshot payload is loaded.
 */
export function listOrphanedAnnotationsOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  limit: number,
): { readonly total: number; readonly annotations: readonly WikiAnnotation[] } | undefined {
  access.requireWorkspace(workspaceId);
  if (!Number.isInteger(limit) || limit < 1 || limit > WIKI_ORPHAN_LISTING_MAX) {
    throw new WikiStoreError(
      "wiki/invalid-field",
      `limit must be an integer in 1..${String(WIKI_ORPHAN_LISTING_MAX)}: ${String(limit)}`,
    );
  }
  const head = access
    .stmt(
      `SELECT sid FROM wiki_snapshots
       WHERE workspace_id = ? AND status IN ('ready','partial')
       ORDER BY sid DESC LIMIT 1`,
    )
    .get(workspaceId) as { sid: number } | undefined;
  if (head === undefined) return undefined;
  const total = (
    access
      .stmt(
        `SELECT COUNT(*) AS n FROM wiki_annotations a
         WHERE a.workspace_id = ?
           AND NOT EXISTS (SELECT 1 FROM wiki_pages p
                           WHERE p.wiki_snapshot_sid = ? AND p.page_id = a.stable_page_id)`,
      )
      .get(workspaceId, head.sid) as { n: number }
  ).n;
  const rows = access
    .stmt(
      `SELECT a.id AS id, a.stable_page_id AS stable_page_id,
              a.section_key AS section_key, a.author_kind AS author_kind,
              a.origin AS origin, a.verified AS verified, a.body AS body,
              a.annotation_version AS annotation_version,
              a.updated_at AS updated_at
       FROM wiki_annotations a
       WHERE a.workspace_id = ?
         AND NOT EXISTS (SELECT 1 FROM wiki_pages p
                         WHERE p.wiki_snapshot_sid = ? AND p.page_id = a.stable_page_id)
       ORDER BY a.stable_page_id, a.section_key, a.id
       LIMIT ?`,
    )
    .all(workspaceId, head.sid, limit) as WikiAnnotationRow[];
  return { total, annotations: rows.map(annotationFromRow) };
}

/**
 * Tek anotasyonu workspace kapsamında okur (sprint-4 W7). Satır yoksa veya
 * başka workspace'teyse undefined döner.
 */
export function getAnnotationOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  id: string,
): WikiAnnotation | undefined {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("annotation.id", id);
  const row = access
    .stmt(
      `SELECT id, stable_page_id, section_key, author_kind, origin,
              verified, body, annotation_version, updated_at
       FROM wiki_annotations WHERE workspace_id = ? AND id = ? LIMIT 1`,
    )
    .get(workspaceId, id) as WikiAnnotationRow | undefined;
  return row === undefined ? undefined : annotationFromRow(row);
}

/**
 * Optimistic concurrency CAS güncellemesi (TŞ §16A.6, sprint-4 W7).
 * Sürüm koşulu guarded UPDATE ile TEK ATOMİK ifadede uygulanır.
 */
export function updateAnnotationOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  input: {
    readonly id: string;
    readonly expectedAnnotationVersion: number;
    readonly body?: string;
    readonly sectionKey?: string;
    readonly origin?: string | null;
    readonly verified?: boolean | null;
  },
  updatedAt: string,
): WikiAnnotation {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("annotation.id", input.id);
  requireNonNegativeInt(
    "annotation.expectedAnnotationVersion",
    input.expectedAnnotationVersion,
  );
  requireTimestamp("annotation.updatedAt", updatedAt);
  if (input.body !== undefined && typeof input.body !== "string") {
    throw new WikiStoreError("wiki/invalid-field", "annotation.body must be a string");
  }
  if (input.sectionKey !== undefined) {
    requireNonEmptyField("annotation.sectionKey", input.sectionKey);
  }
  if (input.origin !== undefined) {
    requireOptionalText("annotation.origin", input.origin);
  }
  if (
    input.verified !== undefined &&
    input.verified !== null &&
    typeof input.verified !== "boolean"
  ) {
    throw new WikiStoreError(
      "wiki/invalid-field",
      "annotation.verified must be a boolean or null",
    );
  }
  const current = access
    .stmt(
      `SELECT id, stable_page_id, section_key, author_kind, origin,
              verified, body, annotation_version, updated_at
       FROM wiki_annotations WHERE workspace_id = ? AND id = ? LIMIT 1`,
    )
    .get(workspaceId, input.id) as WikiAnnotationRow | undefined;
  if (current === undefined) {
    throw new WikiStoreError(
      "wiki/annotation-not-found",
      `Annotation not found: ${input.id}`,
    );
  }
  const result = access.runWrite(
    `UPDATE wiki_annotations
     SET body = ?, section_key = ?, origin = ?, verified = ?,
         annotation_version = annotation_version + 1, updated_at = ?
     WHERE workspace_id = ? AND id = ? AND annotation_version = ?`,
    input.body ?? current.body,
    input.sectionKey ?? current.section_key,
    input.origin === undefined ? current.origin : input.origin,
    input.verified === undefined
      ? current.verified
      : input.verified === null
        ? null
        : input.verified
          ? 1
          : 0,
    updatedAt,
    workspaceId,
    input.id,
    input.expectedAnnotationVersion,
  );
  if (result.changes !== 1) {
    throw new WikiStoreError(
      "wiki/annotation-conflict",
      `Annotation version conflict (expected ${String(input.expectedAnnotationVersion)}, current ${String(current.annotation_version)}): ${input.id}`,
    );
  }
  const updated = access
    .stmt(
      `SELECT id, stable_page_id, section_key, author_kind, origin,
              verified, body, annotation_version, updated_at
       FROM wiki_annotations WHERE workspace_id = ? AND id = ? LIMIT 1`,
    )
    .get(workspaceId, input.id) as WikiAnnotationRow | undefined;
  if (updated === undefined) {
    throw new WikiStoreError(
      "wiki/annotation-not-found",
      `Could not read the updated annotation: ${input.id}`,
    );
  }
  return annotationFromRow(updated);
}

/** Anotasyonu explicit id ile siler (sprint-4 W7). */
export function deleteAnnotationOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  id: string,
): void {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("annotation.id", id);
  const result = access.runWrite(
    "DELETE FROM wiki_annotations WHERE workspace_id = ? AND id = ?",
    workspaceId,
    id,
  );
  if (result.changes !== 1) {
    throw new WikiStoreError("wiki/annotation-not-found", `Annotation not found: ${id}`);
  }
}

function requireMatchConfidence(confidence: number | null): void {
  if (
    confidence !== null &&
    (typeof confidence !== "number" ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1)
  ) {
    throw new WikiStoreError(
      "wiki/invalid-field",
      `alias.matchConfidence must be within 0..1: ${String(confidence)}`,
    );
  }
}

/** Deterministik alias yazar (PK: workspace + page + alias). */
export function writeAliasOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  alias: WikiAliasInput,
): void {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("alias.pageId", alias.pageId);
  requireNonEmptyField("alias.alias", alias.alias);
  requireNonEmptyField("alias.source", alias.source);
  requireOptionalText("alias.candidateNewPageId", alias.candidateNewPageId ?? null);
  const confidence = alias.matchConfidence ?? null;
  requireMatchConfidence(confidence);
  const exists = access
    .stmt(
      `SELECT 1 AS hit FROM wiki_aliases
       WHERE workspace_id = ? AND page_id = ? AND alias = ? LIMIT 1`,
    )
    .get(workspaceId, alias.pageId, alias.alias);
  if (exists !== undefined) {
    throw new WikiStoreError(
      "wiki/duplicate-alias",
      `Alias already exists: ${alias.pageId}/${alias.alias}`,
    );
  }
  access.runWrite(
    `INSERT INTO wiki_aliases
       (workspace_id, page_id, alias, source, candidate_new_page_id,
        match_confidence, position)
     VALUES (?, ?, ?, ?, ?, ?,
       (SELECT COALESCE(MAX(position), 0) + 1 FROM wiki_aliases))`,
    workspaceId,
    alias.pageId,
    alias.alias,
    alias.source,
    alias.candidateNewPageId === undefined || alias.candidateNewPageId === null
      ? null
      : alias.candidateNewPageId,
    confidence,
  );
}

/**
 * Re-points an existing build-recorded (source "rename") alias at a newer
 * candidate (a page id that vanished again). One UPDATE, so the redirect is
 * never absent in between. A manual alias, another workspace's row or an
 * unknown row is never touched (wiki/alias-not-found).
 */
export function retargetRenameAliasOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  input: WikiAliasRetargetInput,
): void {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("alias.pageId", input.pageId);
  requireNonEmptyField("alias.alias", input.alias);
  requireNonEmptyField("alias.candidateNewPageId", input.candidateNewPageId);
  requireMatchConfidence(input.matchConfidence);
  const result = access.runWrite(
    `UPDATE wiki_aliases SET candidate_new_page_id = ?, match_confidence = ?
     WHERE workspace_id = ? AND page_id = ? AND alias = ? AND source = 'rename'`,
    input.candidateNewPageId,
    input.matchConfidence,
    workspaceId,
    input.pageId,
    input.alias,
  );
  if (result.changes !== 1) {
    throw new WikiStoreError(
      "wiki/alias-not-found",
      `Rename alias not found: ${input.pageId}/${input.alias}`,
    );
  }
}

export function listAliasesOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
): readonly WikiAlias[] {
  access.requireWorkspace(workspaceId);
  const rows = access
    .stmt(
      `SELECT page_id, alias, source, candidate_new_page_id, match_confidence
       FROM wiki_aliases WHERE workspace_id = ? ORDER BY position`,
    )
    .all(workspaceId) as WikiAliasRow[];
  return rows.map((row) => ({
    pageId: row.page_id,
    alias: row.alias,
    source: row.source,
    ...(row.candidate_new_page_id === null
      ? {}
      : { candidateNewPageId: row.candidate_new_page_id }),
    ...(row.match_confidence === null
      ? {}
      : { matchConfidence: row.match_confidence }),
  }));
}

/**
 * CAS delete (WP4): removes the annotation only when its `annotation_version`
 * still equals the caller's expectation, in ONE guarded statement. A missing
 * row (or a row of another workspace) is `wiki/annotation-not-found`; a stale
 * version is `wiki/annotation-conflict` and leaves the row untouched.
 */
export function deleteAnnotationIfVersionOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  id: string,
  expectedAnnotationVersion: number,
): void {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("annotation.id", id);
  requireNonNegativeInt("annotation.expectedAnnotationVersion", expectedAnnotationVersion);
  const result = access.runWrite(
    `DELETE FROM wiki_annotations
     WHERE workspace_id = ? AND id = ? AND annotation_version = ?`,
    workspaceId,
    id,
    expectedAnnotationVersion,
  );
  if (result.changes === 1) return;
  const current = access
    .stmt(
      "SELECT annotation_version FROM wiki_annotations WHERE workspace_id = ? AND id = ? LIMIT 1",
    )
    .get(workspaceId, id) as { annotation_version: number } | undefined;
  if (current === undefined) {
    throw new WikiStoreError("wiki/annotation-not-found", `Annotation not found: ${id}`);
  }
  throw new WikiStoreError(
    "wiki/annotation-conflict",
    `Annotation version conflict (expected ${String(expectedAnnotationVersion)}, current ${String(current.annotation_version)}): ${id}`,
  );
}

/** Deletes exactly one alias row (workspace + page + alias). */
export function deleteAliasOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  pageId: string,
  alias: string,
): void {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("alias.pageId", pageId);
  requireNonEmptyField("alias.alias", alias);
  const result = access.runWrite(
    "DELETE FROM wiki_aliases WHERE workspace_id = ? AND page_id = ? AND alias = ?",
    workspaceId,
    pageId,
    alias,
  );
  if (result.changes !== 1) {
    throw new WikiStoreError(
      "wiki/alias-not-found",
      `Alias not found: ${pageId}/${alias}`,
    );
  }
}
