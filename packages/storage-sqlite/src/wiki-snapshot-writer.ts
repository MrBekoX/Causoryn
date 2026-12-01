import type Database from "better-sqlite3";

import { canonicalJson, type JsonValue } from "@causoryn/domain";
import { requireNonEmptyField, requireTimestamp } from "@causoryn/domain/ports";

import { readSnapshotRows } from "./wiki-snapshot-reader.js";
import {
  WikiStoreError,
  type SqliteWikiStoreAccess,
  type WikiFtsDocInput,
  type WikiLinkInput,
  type WikiPageInput,
  type WikiPageSectionInput,
  type WikiPageVersionInput,
  type WikiPublishStatus,
  type WikiSnapshotMetaInput,
  type WikiSnapshotRead,
} from "./wiki-store-types.js";
import {
  COVERAGE_STATUSES,
  FRESHNESS_STATUSES,
  LINK_KINDS,
  LINK_RESOLUTIONS,
  PAGE_KINDS,
  PUBLISH_STATUSES,
  SECTION_STATUSES,
  errorText,
  requireCoverage,
  requireEnum,
  requireEvidenceRefs,
  requireOptionalText,
} from "./wiki-store-validation.js";

/**
 * Yeni wiki build'i başlatır; building satırı okuma yollarında görünmez.
 * Dönen sayısal tanıtıcı (sid) child yazım ve publish çağrılarında
 * kullanılır. Deterministik wiki snapshot kimliği publish anında atanır.
 */
export function beginWikiBuildOp(
  access: SqliteWikiStoreAccess,
  input: WikiSnapshotMetaInput,
): number {
  access.requireWorkspace(input.workspaceId);
  requireNonEmptyField("build.graphSnapshotId", input.graphSnapshotId);
  requireNonEmptyField("build.revisionRef", input.revisionRef);
  requireNonEmptyField("build.templateVersion", input.templateVersion);
  requireTimestamp("build.createdAt", input.createdAt);
  // idx_wiki_snapshots_active_build sözleşmesi: aynı graph snapshot için
  // ikinci aktif build reddedilir.
  const active = access
    .stmt(
      `SELECT 1 AS hit FROM wiki_snapshots
       WHERE workspace_id = ? AND graph_snapshot_id = ? AND status = 'building'
       LIMIT 1`,
    )
    .get(input.workspaceId, input.graphSnapshotId);
  if (active !== undefined) {
    throw new WikiStoreError(
      "wiki/build-already-active",
      `An active wiki build already exists for the same graph snapshot: ${input.workspaceId}/${input.graphSnapshotId}`,
    );
  }
  let result: Database.RunResult;
  try {
    result = access.runWrite(
      `INSERT INTO wiki_snapshots
         (workspace_id, graph_snapshot_id, revision_ref, status,
          created_at, template_version)
       VALUES (?, ?, ?, 'building', ?, ?)`,
      input.workspaceId,
      input.graphSnapshotId,
      input.revisionRef,
      input.createdAt,
      input.templateVersion,
    );
  } catch (error) {
    if (
      error instanceof WikiStoreError &&
      error.message.includes("idx_wiki_snapshots_active_build")
    ) {
      throw new WikiStoreError(
        "wiki/build-already-active",
        `An active wiki build already exists for the same graph snapshot (race): ${input.workspaceId}/${input.graphSnapshotId}`,
      );
    }
    throw error;
  }
  return Number(result.lastInsertRowid);
}

export function addWikiPageOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  page: WikiPageInput,
): void {
  access.requireBuildingWikiRow(wikiSid);
  requireNonEmptyField("page.id", page.id);
  requireEnum("page.kind", page.kind, PAGE_KINDS);
  if (page.parentId !== null) {
    requireNonEmptyField("page.parentId", page.parentId);
  }
  requireNonEmptyField("page.title", page.title);
  requireNonEmptyField("page.slug", page.slug);
  requireNonEmptyField("page.route", page.route);
  requireNonEmptyField("page.contentHash", page.contentHash);
  requireEnum("page.freshness", page.freshness, FRESHNESS_STATUSES);
  requireCoverage("page.coverage", page.coverage);
  const exists = access
    .stmt(
      "SELECT 1 AS hit FROM wiki_pages WHERE wiki_snapshot_sid = ? AND page_id = ? LIMIT 1",
    )
    .get(wikiSid, page.id);
  if (exists !== undefined) {
    throw new WikiStoreError(
      "wiki/duplicate-page",
      `Page id already exists in this wiki build: ${page.id}`,
    );
  }
  const detail = page.coverage.detail;
  access.runWrite(
    `INSERT INTO wiki_pages
       (wiki_snapshot_sid, page_id, kind, parent_id, title, slug, route,
        content_hash, freshness, coverage_status, coverage_detail, position)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
       (SELECT COALESCE(MAX(position), 0) + 1 FROM wiki_pages WHERE wiki_snapshot_sid = ?))`,
    wikiSid,
    page.id,
    page.kind,
    page.parentId,
    page.title,
    page.slug,
    page.route,
    page.contentHash,
    page.freshness,
    page.coverage.status,
    detail === undefined ? null : detail,
    wikiSid,
  );
}

export function addWikiPageSectionOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  section: WikiPageSectionInput,
): void {
  access.requireBuildingWikiRow(wikiSid);
  requireNonEmptyField("section.id", section.id);
  requireNonEmptyField("section.pageId", section.pageId);
  requireNonEmptyField("section.sectionKey", section.sectionKey);
  if (typeof section.generatedMarkdown !== "string") {
    throw new WikiStoreError(
      "wiki/invalid-field",
      "section.generatedMarkdown must be a string",
    );
  }
  requireEnum("section.status", section.status, SECTION_STATUSES);
  const refs = requireEvidenceRefs("section.evidenceRefs", section.evidenceRefs);
  const exists = access
    .stmt(
      "SELECT 1 AS hit FROM wiki_page_sections WHERE wiki_snapshot_sid = ? AND section_id = ? LIMIT 1",
    )
    .get(wikiSid, section.id);
  if (exists !== undefined) {
    throw new WikiStoreError(
      "wiki/duplicate-section",
      `Section id already exists in this wiki build: ${section.id}`,
    );
  }
  access.runWrite(
    `INSERT INTO wiki_page_sections
       (wiki_snapshot_sid, section_id, page_id, section_key,
        generated_markdown, evidence_refs_json, status, position)
     VALUES (?, ?, ?, ?, ?, ?, ?,
       (SELECT COALESCE(MAX(position), 0) + 1 FROM wiki_page_sections WHERE wiki_snapshot_sid = ?))`,
    wikiSid,
    section.id,
    section.pageId,
    section.sectionKey,
    section.generatedMarkdown,
    canonicalJson(refs as unknown as JsonValue),
    section.status,
    wikiSid,
  );
}

export function addWikiLinkOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  link: WikiLinkInput,
): void {
  access.requireBuildingWikiRow(wikiSid);
  requireNonEmptyField("link.id", link.id);
  requireNonEmptyField("link.fromPageId", link.fromPageId);
  // K-013 #4: bozuk link toPageId=null ile korunur.
  requireOptionalText("link.toPageId", link.toPageId);
  requireEnum("link.kind", link.kind, LINK_KINDS);
  requireEnum("link.resolution", link.resolution, LINK_RESOLUTIONS);
  const refs = requireEvidenceRefs("link.evidenceRefs", link.evidenceRefs);
  if (link.resolution === "verified" && refs.length === 0) {
    throw new WikiStoreError(
      "wiki/verified-link-evidence-required",
      `A verified wiki link requires at least one evidence reference: ${link.id}`,
    );
  }
  const exists = access
    .stmt(
      "SELECT 1 AS hit FROM wiki_links WHERE wiki_snapshot_sid = ? AND link_id = ? LIMIT 1",
    )
    .get(wikiSid, link.id);
  if (exists !== undefined) {
    throw new WikiStoreError(
      "wiki/duplicate-link",
      `Link id already exists in this wiki build: ${link.id}`,
    );
  }
  access.runWrite(
    `INSERT INTO wiki_links
       (wiki_snapshot_sid, link_id, from_page_id, to_page_id, kind,
        resolution, evidence_refs_json, position)
     VALUES (?, ?, ?, ?, ?, ?, ?,
       (SELECT COALESCE(MAX(position), 0) + 1 FROM wiki_links WHERE wiki_snapshot_sid = ?))`,
    wikiSid,
    link.id,
    link.fromPageId,
    link.toPageId,
    link.kind,
    link.resolution,
    canonicalJson(refs as unknown as JsonValue),
    wikiSid,
  );
}

export function addWikiPageVersionOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  version: WikiPageVersionInput,
): void {
  access.requireBuildingWikiRow(wikiSid);
  requireNonEmptyField("version.pageId", version.pageId);
  requireNonEmptyField("version.revisionRef", version.revisionRef);
  requireNonEmptyField("version.contentHash", version.contentHash);
  requireNonEmptyField("version.linkSetHash", version.linkSetHash);
  requireNonEmptyField("version.templateVersion", version.templateVersion);
  requireEnum("version.coverage.status", version.coverage?.status, COVERAGE_STATUSES);
  const exists = access
    .stmt(
      "SELECT 1 AS hit FROM wiki_page_versions WHERE wiki_snapshot_sid = ? AND page_id = ? LIMIT 1",
    )
    .get(wikiSid, version.pageId);
  if (exists !== undefined) {
    throw new WikiStoreError(
      "wiki/duplicate-version",
      `A version for this page already exists in this wiki build: ${version.pageId}`,
    );
  }
  access.runWrite(
    `INSERT INTO wiki_page_versions
       (wiki_snapshot_sid, page_id, revision_ref, content_hash,
        link_set_hash, template_version, coverage_status, position)
     VALUES (?, ?, ?, ?, ?, ?, ?,
       (SELECT COALESCE(MAX(position), 0) + 1 FROM wiki_page_versions WHERE wiki_snapshot_sid = ?))`,
    wikiSid,
    version.pageId,
    version.revisionRef,
    version.contentHash,
    version.linkSetHash,
    version.templateVersion,
    version.coverage.status,
    wikiSid,
  );
}

/**
 * FTS5 dokümanlarını yalnızca AKTİF (building) wiki build'e yazar
 * (wiki_fts FK'sızdır). Publish edilmiş bir snapshot'a sonradan yazım
 * REDDEDİLİR. Tüm liste ilk INSERT'ten önce tamamen doğrulanır.
 */
export function indexWikiFtsOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  docs: readonly WikiFtsDocInput[],
): void {
  access.requireBuildingWikiRow(wikiSid);
  for (const doc of docs) {
    requireNonEmptyField("doc.pageId", doc.pageId);
    requireNonEmptyField("doc.title", doc.title);
  }
  for (const doc of docs) {
    requireOptionalText("doc.qualifiedSymbol", doc.qualifiedSymbol);
    requireOptionalText("doc.apiRoute", doc.apiRoute);
    requireOptionalText("doc.module", doc.module);
    requireOptionalText("doc.tags", doc.tags);
    requireOptionalText("doc.body", doc.body);
  }
  for (const doc of docs) {
    access.runWrite(
      `INSERT INTO wiki_fts
         (title, qualified_symbol, api_route, module, tags, body,
          page_id, wiki_snapshot_sid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      doc.title,
      doc.qualifiedSymbol ?? null,
      doc.apiRoute ?? null,
      doc.module ?? null,
      doc.tags ?? null,
      doc.body ?? null,
      doc.pageId,
      wikiSid,
    );
  }
}

/**
 * Atomik yayımlama (TŞ §16A.5 madde 5): tek transaction içinde building
 * satırına deterministik id + status + built_at yazılır.
 */
export function publishWikiOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  wikiSnapshotId: string,
  status: WikiPublishStatus,
  builtAt: string,
): WikiSnapshotRead {
  requireNonEmptyField("wikiSnapshotId", wikiSnapshotId);
  requireEnum("status", status, PUBLISH_STATUSES);
  requireTimestamp("builtAt", builtAt);
  const publishTx = access.db.transaction((): WikiSnapshotRead => {
    access.requireBuildingWikiRow(wikiSid);
    const result = access
      .stmt(
        `UPDATE wiki_snapshots SET id = ?, status = ?, built_at = ?
         WHERE sid = ? AND status = 'building'`,
      )
      .run(wikiSnapshotId, status, builtAt, wikiSid);
    if (result.changes !== 1) {
      throw new WikiStoreError(
        "wiki/build-not-active",
        `No active wiki build: ${String(wikiSid)}`,
      );
    }
    const published = access.requireWikiRow(wikiSid);
    return readSnapshotRows(access, published);
  });
  try {
    return publishTx();
  } catch (error) {
    if (error instanceof WikiStoreError) throw error;
    throw new WikiStoreError(
      "wiki/publish-failed",
      `Wiki publish failed; the store was not changed: ${errorText(error)}`,
    );
  }
}

/** Build başarısız olarak kapatılır (K-013 #1: 'failed' durumu). */
export function failWikiBuildOp(
  access: SqliteWikiStoreAccess,
  wikiSid: number,
  reason: string,
): void {
  requireNonEmptyField("reason", reason);
  const result = access.runWrite(
    `UPDATE wiki_snapshots SET status = 'failed', failure_reason = ?
     WHERE sid = ? AND status = 'building'`,
    reason,
    wikiSid,
  );
  if (result.changes === 0) {
    throw new WikiStoreError(
      "wiki/build-not-active",
      `No active wiki build: ${String(wikiSid)}`,
    );
  }
}
