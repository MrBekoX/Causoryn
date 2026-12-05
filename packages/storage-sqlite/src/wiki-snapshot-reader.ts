import { requireNonEmptyField } from "@causoryn/domain/ports";

import {
  WikiStoreError,
  type SqliteWikiStoreAccess,
  type WikiCoverageStatus,
  type WikiFreshness,
  type WikiLink,
  type WikiLinkKind,
  type WikiLinkResolution,
  type WikiLinkRow,
  type WikiPage,
  type WikiPageKind,
  type WikiPageRow,
  type WikiPageSection,
  type WikiPageVersion,
  type WikiSearchHit,
  type WikiSectionRow,
  type WikiSectionStatus,
  type WikiSnapshot,
  type WikiSnapshotRead,
  type WikiSnapshotRow,
  type WikiVersionRow,
} from "./wiki-store-types.js";
import {
  DEFAULT_SEARCH_LIMIT,
  readEvidenceRefsJson,
  runFullTextQuery,
} from "./wiki-store-validation.js";

/** Tam okuma modeli: snapshot + pages + sections + links + versions. */
export function readSnapshotRows(
  access: SqliteWikiStoreAccess,
  row: WikiSnapshotRow,
): WikiSnapshotRead {
  if (row.id === null || (row.status !== "ready" && row.status !== "partial")) {
    throw new WikiStoreError(
      "wiki/corrupt-row",
      `An unpublished wiki snapshot cannot be read: sid=${String(row.sid)} status=${row.status}`,
    );
  }
  const snapshot: WikiSnapshot = {
    id: row.id,
    workspaceId: row.workspace_id,
    graphSnapshotId: row.graph_snapshot_id,
    revisionRef: row.revision_ref,
    status: row.status,
    builtAt: row.built_at ?? "",
    templateVersion: row.template_version,
  };
  const pageRows = access
    .stmt(
      `SELECT page_id, kind, parent_id, title, slug, route, content_hash,
              freshness, coverage_status, coverage_detail
       FROM wiki_pages WHERE wiki_snapshot_sid = ? ORDER BY position`,
    )
    .all(row.sid) as WikiPageRow[];
  const pages: WikiPage[] = pageRows.map((pageRow) => {
    const detail = pageRow.coverage_detail;
    return {
      id: pageRow.page_id,
      wikiSnapshotId: row.id as string,
      kind: pageRow.kind as WikiPageKind,
      parentId: pageRow.parent_id,
      title: pageRow.title,
      slug: pageRow.slug,
      route: pageRow.route,
      contentHash: pageRow.content_hash,
      freshness: pageRow.freshness as WikiFreshness,
      coverage: {
        status: pageRow.coverage_status as WikiCoverageStatus,
        ...(detail === null ? {} : { detail }),
      },
    };
  });
  const sectionRows = access
    .stmt(
      `SELECT section_id, page_id, section_key, generated_markdown,
              evidence_refs_json, status
       FROM wiki_page_sections WHERE wiki_snapshot_sid = ? ORDER BY position`,
    )
    .all(row.sid) as WikiSectionRow[];
  const sections: WikiPageSection[] = sectionRows.map((sectionRow) => ({
    id: sectionRow.section_id,
    pageId: sectionRow.page_id,
    sectionKey: sectionRow.section_key,
    generatedMarkdown: sectionRow.generated_markdown,
    evidenceRefs: readEvidenceRefsJson(
      `wiki_page_sections.evidence_refs_json:${sectionRow.section_id}`,
      sectionRow.evidence_refs_json,
    ),
    status: sectionRow.status as WikiSectionStatus,
  }));
  const linkRows = access
    .stmt(
      `SELECT link_id, from_page_id, to_page_id, kind, resolution,
              evidence_refs_json
       FROM wiki_links WHERE wiki_snapshot_sid = ? ORDER BY position`,
    )
    .all(row.sid) as WikiLinkRow[];
  const links: WikiLink[] = linkRows.map((linkRow) => ({
    id: linkRow.link_id,
    wikiSnapshotId: row.id as string,
    fromPageId: linkRow.from_page_id,
    toPageId: linkRow.to_page_id,
    kind: linkRow.kind as WikiLinkKind,
    resolution: linkRow.resolution as WikiLinkResolution,
    evidenceRefs: readEvidenceRefsJson(
      `wiki_links.evidence_refs_json:${linkRow.link_id}`,
      linkRow.evidence_refs_json,
    ),
  }));
  const versionRows = access
    .stmt(
      `SELECT page_id, revision_ref, content_hash, link_set_hash,
              template_version, coverage_status
       FROM wiki_page_versions WHERE wiki_snapshot_sid = ? ORDER BY position`,
    )
    .all(row.sid) as WikiVersionRow[];
  const versions: WikiPageVersion[] = versionRows.map((versionRow) => ({
    pageId: versionRow.page_id,
    wikiSnapshotId: row.id as string,
    revisionRef: versionRow.revision_ref,
    contentHash: versionRow.content_hash,
    linkSetHash: versionRow.link_set_hash,
    templateVersion: versionRow.template_version,
    coverage: {
      status: versionRow.coverage_status as WikiCoverageStatus,
    },
  }));
  return { snapshot, pages, sections, links, versions };
}

/** Publish edilmiş (ready/partial) WikiSnapshot'ı tam okur. */
export function readWikiSnapshotOp(
  access: SqliteWikiStoreAccess,
  wikiSnapshotId: string,
): WikiSnapshotRead | undefined {
  requireNonEmptyField("wikiSnapshotId", wikiSnapshotId);
  const row = access
    .stmt(
      `SELECT sid, id, workspace_id, graph_snapshot_id, revision_ref, status,
              created_at, built_at, template_version, failure_reason
       FROM wiki_snapshots
       WHERE id = ? AND status IN ('ready','partial') LIMIT 1`,
    )
    .get(wikiSnapshotId) as WikiSnapshotRow | undefined;
  if (row === undefined) return undefined;
  return readSnapshotRows(access, row);
}

/** Workspace'in en güncel publish edilmiş WikiSnapshot'ı (sid sırası). */
export function getLatestPublishedWikiOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
): WikiSnapshotRead | undefined {
  requireNonEmptyField("workspaceId", workspaceId);
  const row = access
    .stmt(
      `SELECT sid, id, workspace_id, graph_snapshot_id, revision_ref, status,
              created_at, built_at, template_version, failure_reason
       FROM wiki_snapshots
       WHERE workspace_id = ? AND status IN ('ready','partial')
       ORDER BY sid DESC LIMIT 1`,
    )
    .get(workspaceId) as WikiSnapshotRow | undefined;
  if (row === undefined) return undefined;
  return readSnapshotRows(access, row);
}

/**
 * Id of the newest published snapshot of the workspace, read without loading
 * its pages, sections or links (cheap head lookup for write paths that only
 * need the identity).
 */
export function getLatestPublishedWikiSnapshotIdOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
): string | undefined {
  requireNonEmptyField("workspaceId", workspaceId);
  const row = access
    .stmt(
      `SELECT id FROM wiki_snapshots
       WHERE workspace_id = ? AND status IN ('ready','partial')
       ORDER BY sid DESC LIMIT 1`,
    )
    .get(workspaceId) as { id: string } | undefined;
  return row?.id;
}

/**
 * Whether `pageId` exists in the NEWEST published snapshot of the workspace
 * (one primary-key lookup; false when the workspace has no published
 * snapshot).
 */
export function latestPublishedWikiHasPageOp(
  access: SqliteWikiStoreAccess,
  workspaceId: string,
  pageId: string,
): boolean {
  requireNonEmptyField("workspaceId", workspaceId);
  requireNonEmptyField("pageId", pageId);
  const row = access
    .stmt(
      `SELECT 1 AS hit FROM wiki_pages p
       WHERE p.page_id = ?
         AND p.wiki_snapshot_sid = (
           SELECT sid FROM wiki_snapshots
           WHERE workspace_id = ? AND status IN ('ready','partial')
           ORDER BY sid DESC LIMIT 1)
       LIMIT 1`,
    )
    .get(pageId, workspaceId);
  return row !== undefined;
}

/**
 * Temel FTS5 arama (W2 kanıt düzeyi): sorgu phrase sözdizimiyle
 * sarmalanır ve PARAMETRE olarak bağlanır; yalnızca publish edilmiş
 * wiki snapshot'ların satırları eşleşir.
 */
export function searchWikiOp(
  access: SqliteWikiStoreAccess,
  query: string,
  options?: { limit?: number; workspaceId?: string },
): readonly WikiSearchHit[] {
  const trimmed = requireNonEmptyField("query", query);
  const effectiveLimit = options?.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isInteger(effectiveLimit) || effectiveLimit < 1) {
    throw new WikiStoreError(
      "wiki/invalid-limit",
      `limit must be a positive integer: ${String(effectiveLimit)}`,
    );
  }
  // NUL and other control characters count as whitespace: FTS5 parses the
  // MATCH expression as a C string, so an embedded NUL would cut the phrase.
  let sanitized = "";
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    sanitized += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : ch;
  }
  sanitized = sanitized.trim().replace(/\s+/gu, " ");
  if (sanitized.length === 0) {
    throw new WikiStoreError("wiki/invalid-field", "query must contain searchable text");
  }
  const phrase = `"${sanitized.replaceAll('"', '""')}"`;
  // İki STATİK sorgu metni (workspace filtresi opsiyonel); SQL metnine
  // hiçbir girdi katılmaz, değerler parametreyle bağlanır.
  const workspaceId =
    options?.workspaceId === undefined
      ? undefined
      : requireNonEmptyField("workspaceId", options.workspaceId);
  const statement =
    workspaceId === undefined
      ? access.stmt(
          `SELECT wiki_fts.page_id AS page_id,
                  wiki_snapshots.id AS wiki_snapshot_id,
                  wiki_fts.title AS title
           FROM wiki_fts JOIN wiki_snapshots ON wiki_snapshots.sid = wiki_fts.wiki_snapshot_sid
           WHERE wiki_fts MATCH ? AND wiki_snapshots.status IN ('ready','partial')
           ORDER BY wiki_fts.title, wiki_fts.page_id
           LIMIT ?`,
        )
      : access.stmt(
          `SELECT wiki_fts.page_id AS page_id,
                  wiki_snapshots.id AS wiki_snapshot_id,
                  wiki_fts.title AS title
           FROM wiki_fts JOIN wiki_snapshots ON wiki_snapshots.sid = wiki_fts.wiki_snapshot_sid
           WHERE wiki_fts MATCH ?
             AND wiki_snapshots.status IN ('ready','partial')
             AND wiki_snapshots.workspace_id = ?
           ORDER BY wiki_fts.title, wiki_fts.page_id
           LIMIT ?`,
        );
  const rows = runFullTextQuery(() =>
    workspaceId === undefined
      ? statement.all(phrase, effectiveLimit)
      : statement.all(phrase, workspaceId, effectiveLimit),
  ) as Array<{
    page_id: string;
    wiki_snapshot_id: string | null;
    title: string;
  }>;
  return rows.map((row) => ({
    pageId: row.page_id,
    wikiSnapshotId: row.wiki_snapshot_id ?? "",
    title: row.title,
  }));
}
