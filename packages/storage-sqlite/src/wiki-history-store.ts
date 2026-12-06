import { requireNonEmptyField } from "@causoryn/domain/ports";

import { readSnapshotRows } from "./wiki-snapshot-reader.js";
import {
  WikiStoreError,
  type SqliteWikiStoreAccess,
  type WikiCoverageStatus,
  type WikiSnapshotRead,
  type WikiSnapshotRow,
} from "./wiki-store-types.js";

/**
 * Wiki history slice — published-snapshot listing, bounded retention and the
 * narrow incremental copy-forward primitives (WP4 / TŞ v2.1 §16A.4, §16A.5).
 *
 * - No DDL: every operation reads or deletes rows of the existing v6 schema
 *   (`wiki_snapshots` already holds one row per build; child tables cascade).
 * - `wiki_fts` is a virtual table WITHOUT a foreign key, so every delete of
 *   a snapshot removes its FTS rows explicitly (same transaction).
 * - Every statement is static; values are bound as parameters.
 * - Workspace scoping: every read/delete filters by `workspace_id`; the copy
 *   primitives refuse a source snapshot of another workspace (reported as an
 *   unknown snapshot, never as a cross-workspace oracle).
 */

/** Documented retention: newest published snapshots kept per workspace. */
export const WIKI_SNAPSHOT_RETENTION_LIMIT = 20;

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

/** Published snapshot metadata (no page/section payload). */
export interface WikiSnapshotSummary {
  readonly id: string;
  readonly graphSnapshotId: string;
  readonly revisionRef: string;
  readonly status: "ready" | "partial";
  readonly builtAt: string;
  readonly templateVersion: string;
  readonly pageCount: number;
}

/** One page's version row inside a retained published snapshot. */
export interface WikiPageVersionEntry {
  readonly wikiSnapshotId: string;
  readonly builtAt: string;
  readonly revisionRef: string;
  readonly contentHash: string;
  readonly linkSetHash: string;
  readonly templateVersion: string;
  readonly coverage: { readonly status: WikiCoverageStatus };
}

interface SummaryRow {
  id: string;
  graph_snapshot_id: string;
  revision_ref: string;
  status: "ready" | "partial";
  built_at: string | null;
  template_version: string;
  page_count: number;
}

function requireLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new WikiStoreError(
      "wiki/invalid-field",
      `limit must be an integer in 1..${String(MAX_LIST_LIMIT)}: ${String(limit)}`,
    );
  }
  return limit;
}

/** Published (ready/partial) snapshots of a workspace, newest first. */
export function listPublishedWikiSnapshotsOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  limit: number = DEFAULT_LIST_LIMIT,
): readonly WikiSnapshotSummary[] {
  access.requireWorkspace(workspaceId);
  const effective = requireLimit(limit);
  const rows = access
    .stmt(
      `SELECT s.id AS id, s.graph_snapshot_id AS graph_snapshot_id,
              s.revision_ref AS revision_ref, s.status AS status,
              s.built_at AS built_at, s.template_version AS template_version,
              (SELECT COUNT(*) FROM wiki_pages p
                WHERE p.wiki_snapshot_sid = s.sid) AS page_count
       FROM wiki_snapshots s
       WHERE s.workspace_id = ? AND s.status IN ('ready','partial')
       ORDER BY s.sid DESC LIMIT ?`,
    )
    .all(workspaceId, effective) as SummaryRow[];
  return rows.map((row) => ({
    id: row.id,
    graphSnapshotId: row.graph_snapshot_id,
    revisionRef: row.revision_ref,
    status: row.status,
    builtAt: row.built_at ?? "",
    templateVersion: row.template_version,
    pageCount: row.page_count,
  }));
}

/** Newest published snapshot of the workspace built for `revisionRef`. */
export function findPublishedWikiSnapshotByRevisionOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  revisionRef: string,
): WikiSnapshotRead | undefined {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("revisionRef", revisionRef);
  const row = access
    .stmt(
      `SELECT sid, id, workspace_id, graph_snapshot_id, revision_ref, status,
              created_at, built_at, template_version, failure_reason
       FROM wiki_snapshots
       WHERE workspace_id = ? AND revision_ref = ?
         AND status IN ('ready','partial')
       ORDER BY sid DESC LIMIT 1`,
    )
    .get(workspaceId, revisionRef) as WikiSnapshotRow | undefined;
  return row === undefined ? undefined : readSnapshotRows(access, row);
}

interface VersionJoinRow {
  snapshot_id: string;
  built_at: string | null;
  revision_ref: string;
  content_hash: string;
  link_set_hash: string;
  template_version: string;
  coverage_status: WikiCoverageStatus;
}

/** A page's version rows across retained published snapshots, newest first. */
export function listWikiPageVersionsOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  pageId: string,
  limit: number = DEFAULT_LIST_LIMIT,
): readonly WikiPageVersionEntry[] {
  access.requireWorkspace(workspaceId);
  requireNonEmptyField("pageId", pageId);
  const effective = requireLimit(limit);
  const rows = access
    .stmt(
      `SELECT s.id AS snapshot_id, s.built_at AS built_at,
              v.revision_ref AS revision_ref, v.content_hash AS content_hash,
              v.link_set_hash AS link_set_hash,
              v.template_version AS template_version,
              v.coverage_status AS coverage_status
       FROM wiki_page_versions v
       JOIN wiki_snapshots s ON s.sid = v.wiki_snapshot_sid
       WHERE s.workspace_id = ? AND v.page_id = ?
         AND s.status IN ('ready','partial')
       ORDER BY s.sid DESC LIMIT ?`,
    )
    .all(workspaceId, pageId, effective) as VersionJoinRow[];
  return rows.map((row) => ({
    wikiSnapshotId: row.snapshot_id,
    builtAt: row.built_at ?? "",
    revisionRef: row.revision_ref,
    contentHash: row.content_hash,
    linkSetHash: row.link_set_hash,
    templateVersion: row.template_version,
    coverage: { status: row.coverage_status },
  }));
}

/**
 * Bounded retention: keeps the newest `keepPublished` published snapshots of
 * the workspace and deletes older published ones plus failed build rows older
 * than the newest published snapshot. `building` rows (active builds) and
 * other workspaces are never touched. Returns the ids of the pruned PUBLISHED
 * snapshots, newest first. One transaction; FTS rows are deleted explicitly.
 */
export function pruneWikiSnapshotsOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  keepPublished: number,
): readonly string[] {
  access.requireWorkspace(workspaceId);
  if (!Number.isInteger(keepPublished) || keepPublished < 1) {
    throw new WikiStoreError(
      "wiki/invalid-field",
      `keepPublished must be an integer >= 1: ${String(keepPublished)}`,
    );
  }
  const pruneTx = access.db.transaction((): string[] => {
    const stale = access
      .stmt(
        `SELECT sid, id FROM wiki_snapshots
         WHERE workspace_id = ? AND status IN ('ready','partial')
         ORDER BY sid DESC LIMIT -1 OFFSET ?`,
      )
      .all(workspaceId, keepPublished) as { sid: number; id: string }[];
    const newest = access
      .stmt(
        `SELECT sid FROM wiki_snapshots
         WHERE workspace_id = ? AND status IN ('ready','partial')
         ORDER BY sid DESC LIMIT 1`,
      )
      .get(workspaceId) as { sid: number } | undefined;
    const failed =
      newest === undefined
        ? []
        : (access
            .stmt(
              `SELECT sid FROM wiki_snapshots
               WHERE workspace_id = ? AND status = 'failed' AND sid < ?`,
            )
            .all(workspaceId, newest.sid) as { sid: number }[]);
    for (const { sid } of [...stale, ...failed]) {
      access.runWrite("DELETE FROM wiki_fts WHERE wiki_snapshot_sid = ?", sid);
      access.runWrite("DELETE FROM wiki_snapshots WHERE sid = ?", sid);
    }
    return stale.map((entry) => entry.id);
  });
  try {
    return pruneTx();
  } catch (error) {
    if (error instanceof WikiStoreError) throw error;
    throw new WikiStoreError(
      "storage/driver-error",
      `Wiki snapshot prune failed; the store was not changed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function requireCopySource(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  previousWikiSnapshotId: string,
): number {
  const target = access.requireBuildingWikiRow(wikiSid);
  requireNonEmptyField("previousWikiSnapshotId", previousWikiSnapshotId);
  const source = access
    .stmt(
      `SELECT sid FROM wiki_snapshots
       WHERE id = ? AND workspace_id = ? AND status IN ('ready','partial')
       LIMIT 1`,
    )
    .get(previousWikiSnapshotId, target.workspace_id) as { sid: number } | undefined;
  if (source === undefined) {
    throw new WikiStoreError(
      "wiki/unknown-snapshot",
      `No published wiki snapshot in this workspace to copy from: ${previousWikiSnapshotId}`,
    );
  }
  return source.sid;
}

function requireNewPage(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  pageId: string,
): void {
  requireNonEmptyField("pageId", pageId);
  const hit = access
    .stmt(
      "SELECT 1 AS hit FROM wiki_pages WHERE wiki_snapshot_sid = ? AND page_id = ? LIMIT 1",
    )
    .get(wikiSid, pageId);
  if (hit === undefined) {
    throw new WikiStoreError(
      "wiki/unknown-page",
      `Page must be added to the active build before its rows are copied: ${pageId}`,
    );
  }
}

/**
 * Narrow incremental persist: copies one unchanged page's section rows from a
 * published snapshot of the same workspace into the active build with
 * `INSERT .. SELECT` (no JSON re-parse, no per-row validation) and returns how
 * many rows were copied. Appends at the end of the table's position order, so
 * a caller that walks pages in canonical order reproduces a full rebuild's read
 * order exactly. The page row itself must already be added (it carries the new
 * identity); links are copied one by one (`copyForwardWikiLinkOp`),
 * `wiki_page_versions` is always written by the caller, and FTS rows are NOT
 * copied: `wiki_fts` keeps `page_id` / `wiki_snapshot_sid` UNINDEXED, so a
 * per-page FTS copy would scan the FTS rows of every retained snapshot. The
 * caller rebuilds the documents of copied pages from their sections and
 * indexes everything in one `indexWikiFts` call.
 */
export function copyForwardWikiPageSectionsOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  previousWikiSnapshotId: string,
  pageId: string,
): number {
  const sourceSid = requireCopySource(access, wikiSid, previousWikiSnapshotId);
  requireNewPage(access, wikiSid, pageId);
  return access.runWrite(
    `INSERT INTO wiki_page_sections
       (wiki_snapshot_sid, section_id, page_id, section_key,
        generated_markdown, evidence_refs_json, status, position)
     SELECT ?, section_id, page_id, section_key, generated_markdown,
            evidence_refs_json, status,
            (SELECT COALESCE(MAX(position), 0) FROM wiki_page_sections
              WHERE wiki_snapshot_sid = ?)
              + ROW_NUMBER() OVER (ORDER BY position)
     FROM wiki_page_sections
     WHERE wiki_snapshot_sid = ? AND page_id = ?
     ORDER BY position`,
    wikiSid,
    wikiSid,
    sourceSid,
    pageId,
  ).changes;
}

/**
 * Copies ONE link row (by link id) from a published snapshot of the same
 * workspace into the active build; returns false when the previous snapshot
 * has no such link or its target page is not part of the active build.
 * Used to keep the canonical global link order of a full rebuild.
 */
export function copyForwardWikiLinkOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  previousWikiSnapshotId: string,
  linkId: string,
): boolean {
  const sourceSid = requireCopySource(access, wikiSid, previousWikiSnapshotId);
  requireNonEmptyField("linkId", linkId);
  const result = access.runWrite(
    `INSERT INTO wiki_links
       (wiki_snapshot_sid, link_id, from_page_id, to_page_id, kind,
        resolution, evidence_refs_json, position)
     SELECT ?, l.link_id, l.from_page_id, l.to_page_id, l.kind,
            l.resolution, l.evidence_refs_json,
            (SELECT COALESCE(MAX(position), 0) + 1 FROM wiki_links
              WHERE wiki_snapshot_sid = ?)
     FROM wiki_links l
     WHERE l.wiki_snapshot_sid = ? AND l.link_id = ?
       AND EXISTS (SELECT 1 FROM wiki_pages p
                   WHERE p.wiki_snapshot_sid = ? AND p.page_id = l.from_page_id)
       AND (l.to_page_id IS NULL OR EXISTS (
             SELECT 1 FROM wiki_pages p
             WHERE p.wiki_snapshot_sid = ? AND p.page_id = l.to_page_id))`,
    wikiSid,
    wikiSid,
    sourceSid,
    linkId,
    wikiSid,
    wikiSid,
  );
  return result.changes === 1;
}
