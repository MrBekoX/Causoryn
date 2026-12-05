import Database from "better-sqlite3";

import { requireNonEmptyField } from "@causoryn/domain/ports";

import {
  applySchema,
  createPrivateDatabaseFile,
  hardenSqliteConnection,
  SCHEMA_VERSION,
  validUserVersion,
} from "./schema.js";
import {
  copyForwardWikiLinkOp,
  copyForwardWikiPageSectionsOp,
  findPublishedWikiSnapshotByRevisionOp,
  listPublishedWikiSnapshotsOp,
  listWikiPageVersionsOp,
  pruneWikiSnapshotsOp,
  WIKI_SNAPSHOT_RETENTION_LIMIT,
  type WikiPageVersionEntry,
  type WikiSnapshotSummary,
} from "./wiki-history-store.js";
import {
  deleteAliasOp,
  deleteAnnotationIfVersionOp,
  deleteAnnotationOp,
  getAnnotationOp,
  listAliasesOp,
  listAnnotationsOp,
  listOrphanedAnnotationsOp,
  retargetRenameAliasOp,
  updateAnnotationOp,
  writeAliasOp,
  writeAnnotationOp,
} from "./wiki-overlay-store.js";
import {
  getLatestPublishedWikiOp,
  getLatestPublishedWikiSnapshotIdOp,
  latestPublishedWikiHasPageOp,
  readWikiSnapshotOp,
  searchWikiOp,
} from "./wiki-snapshot-reader.js";
import {
  addWikiLinkOp,
  addWikiPageOp,
  addWikiPageSectionOp,
  addWikiPageVersionOp,
  beginWikiBuildOp,
  failWikiBuildOp,
  indexWikiFtsOp,
  publishWikiOp,
} from "./wiki-snapshot-writer.js";
import {
  WikiStoreError,
  type SqliteWikiStoreAccess,
  type WikiAlias,
  type WikiAliasInput,
  type WikiAliasRetargetInput,
  type WikiAnnotation,
  type WikiAnnotationInput,
  type WikiCoverageStatus,
  type WikiEvidenceRef,
  type WikiFreshness,
  type WikiFtsDocInput,
  type WikiLink,
  type WikiLinkInput,
  type WikiLinkKind,
  type WikiLinkResolution,
  type WikiPage,
  type WikiPageInput,
  type WikiPageKind,
  type WikiPageSection,
  type WikiPageSectionInput,
  type WikiPageVersion,
  type WikiPageVersionInput,
  type WikiPublishStatus,
  type WikiSearchHit,
  type WikiSectionStatus,
  type WikiSnapshot,
  type WikiSnapshotMetaInput,
  type WikiSnapshotRead,
  type WikiSnapshotRow,
  type WikiSnapshotStatus,
  type WorkspaceHitRow,
} from "./wiki-store-types.js";
import { errorText } from "./wiki-store-validation.js";

export { WikiStoreError, WIKI_SNAPSHOT_RETENTION_LIMIT };
export type { WikiPageVersionEntry, WikiSnapshotSummary };
export type {
  WikiAlias,
  WikiAliasInput,
  WikiAnnotation,
  WikiAnnotationInput,
  WikiCoverageStatus,
  WikiEvidenceRef,
  WikiFreshness,
  WikiFtsDocInput,
  WikiLink,
  WikiLinkInput,
  WikiLinkKind,
  WikiLinkResolution,
  WikiPage,
  WikiPageInput,
  WikiPageKind,
  WikiPageSection,
  WikiPageSectionInput,
  WikiPageVersion,
  WikiPageVersionInput,
  WikiPublishStatus,
  WikiSearchHit,
  WikiSectionStatus,
  WikiSnapshot,
  WikiSnapshotMetaInput,
  WikiSnapshotRead,
  WikiSnapshotStatus,
};

/**
 * SqliteWikiStore — Wiki projeksiyonunun kalıcı gerçeklemesi (TŞ v2.1
 * §16A.5/§16A.7; wiki/sprint-4.md W2).
 *
 * - Atomik yayımlama (TŞ §16A.5 madde 5): wiki_pages/sections/links/
 *   versions/FTS satırları `building` durumundaki wiki_snapshots satırına
 *   bağlanarak yazılır; publish TEK SQLite transaction'dır.
 * - Overlay (TŞ §16A.6): wiki_annotations/wiki_aliases snapshot'a
 *   FK'LANMAZ; reindex üzerine yazamaz.
 * - Güvenlik: TÜM girdiler hazırlanmış ifade parametreleriyle bağlanır;
 *   SQL metni yalnızca statik sabitlerden oluşur.
 */
export class SqliteWikiStore {
  private readonly db: Database.Database;
  private readonly owned: boolean;
  private readonly statements = new Map<string, Database.Statement>();
  private readonly access: SqliteWikiStoreAccess;

  constructor(source: string | Database.Database) {
    if (typeof source === "string") {
      requireNonEmptyField("dbPath", source);
      // A new database file is created owner-only (0o600) before SQLite opens it.
      createPrivateDatabaseFile(source);
      this.db = new Database(source);
      this.owned = true;
    } else {
      this.db = source;
      this.owned = false;
    }
    try {
      hardenSqliteConnection(this.db);
      this.db.pragma("busy_timeout = 5000");
      const rawVersion = this.db.pragma("user_version", { simple: true });
      const version = validUserVersion(rawVersion);
      if (version === undefined) {
        throw new WikiStoreError(
          "wiki/schema-corrupt",
          `Unexpected SQLite user_version: ${String(rawVersion)}; refusing to open it`,
        );
      }
      if (version > SCHEMA_VERSION) {
        // Forward guard BEFORE any pragma that could write the file.
        throw new WikiStoreError(
          "wiki/schema-too-new",
          `Database schema v${String(version)} is newer than this Causoryn build supports (v${String(SCHEMA_VERSION)}); refusing to open it`,
        );
      }
      // No explicit page_size: 4096 is SQLite's default and not a security
      // control (see schema.ts header for the corrected CVE notes).
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("foreign_keys = ON");
      this.db.pragma("synchronous = NORMAL");
      applySchema(this.db);
    } catch (error) {
      if (this.owned) this.db.close();
      throw error;
    }

    this.access = {
      db: this.db,
      stmt: (sql) => this.stmt(sql),
      runWrite: (sql, ...params) => this.runWrite(sql, ...params),
      requireWorkspace: (workspaceId) => this.requireWorkspace(workspaceId),
      requireWikiRow: (wikiSid) => this.requireWikiRow(wikiSid),
      requireBuildingWikiRow: (wikiSid) => this.requireBuildingWikiRow(wikiSid),
    };
  }

  close(): void {
    if (this.owned) this.db.close();
  }

  beginWikiBuild(input: WikiSnapshotMetaInput): number {
    return beginWikiBuildOp(this.access, input);
  }

  addWikiPage(wikiSid: number, page: WikiPageInput): void {
    addWikiPageOp(this.access, wikiSid, page);
  }

  addWikiPageSection(wikiSid: number, section: WikiPageSectionInput): void {
    addWikiPageSectionOp(this.access, wikiSid, section);
  }

  addWikiLink(wikiSid: number, link: WikiLinkInput): void {
    addWikiLinkOp(this.access, wikiSid, link);
  }

  addWikiPageVersion(wikiSid: number, version: WikiPageVersionInput): void {
    addWikiPageVersionOp(this.access, wikiSid, version);
  }

  indexWikiFts(wikiSid: number, docs: readonly WikiFtsDocInput[]): void {
    indexWikiFtsOp(this.access, wikiSid, docs);
  }

  publishWiki(
    wikiSid: number,
    wikiSnapshotId: string,
    status: WikiPublishStatus,
    builtAt: string,
  ): WikiSnapshotRead {
    return publishWikiOp(this.access, wikiSid, wikiSnapshotId, status, builtAt);
  }

  failWikiBuild(wikiSid: number, reason: string): void {
    failWikiBuildOp(this.access, wikiSid, reason);
  }

  readWikiSnapshot(wikiSnapshotId: string): WikiSnapshotRead | undefined {
    return readWikiSnapshotOp(this.access, wikiSnapshotId);
  }

  getLatestPublishedWiki(workspaceId: string): WikiSnapshotRead | undefined {
    return getLatestPublishedWikiOp(this.access, workspaceId);
  }

  /** Newest published snapshot id without loading its payload. */
  getLatestPublishedWikiSnapshotId(workspaceId: string): string | undefined {
    return getLatestPublishedWikiSnapshotIdOp(this.access, workspaceId);
  }

  /** Whether the newest published snapshot contains `pageId` (one key lookup). */
  latestPublishedWikiHasPage(workspaceId: string, pageId: string): boolean {
    return latestPublishedWikiHasPageOp(this.access, workspaceId, pageId);
  }

  /**
   * Notes whose page is absent from the newest published snapshot, ordered by
   * (page, section, id), at most `limit` of them plus the true total;
   * `undefined` without a published snapshot.
   */
  listOrphanedAnnotations(
    workspaceId: string,
    limit: number,
  ): { readonly total: number; readonly annotations: readonly WikiAnnotation[] } | undefined {
    return listOrphanedAnnotationsOp(this.access, workspaceId, limit);
  }

  searchWiki(
    query: string,
    options?: { limit?: number; workspaceId?: string },
  ): readonly WikiSearchHit[] {
    return searchWikiOp(this.access, query, options);
  }

  writeAnnotation(workspaceId: string, annotation: WikiAnnotationInput): void {
    writeAnnotationOp(this.access, workspaceId, annotation);
  }

  listAnnotations(workspaceId: string): readonly WikiAnnotation[] {
    return listAnnotationsOp(this.access, workspaceId);
  }

  getAnnotation(workspaceId: string, id: string): WikiAnnotation | undefined {
    return getAnnotationOp(this.access, workspaceId, id);
  }

  updateAnnotation(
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
    return updateAnnotationOp(this.access, workspaceId, input, updatedAt);
  }

  deleteAnnotation(workspaceId: string, id: string): void {
    deleteAnnotationOp(this.access, workspaceId, id);
  }

  /** CAS delete: removes the annotation only at `expectedAnnotationVersion`. */
  deleteAnnotationIfVersion(
    workspaceId: string,
    id: string,
    expectedAnnotationVersion: number,
  ): void {
    deleteAnnotationIfVersionOp(this.access, workspaceId, id, expectedAnnotationVersion);
  }

  writeAlias(workspaceId: string, alias: WikiAliasInput): void {
    writeAliasOp(this.access, workspaceId, alias);
  }

  deleteAlias(workspaceId: string, pageId: string, alias: string): void {
    deleteAliasOp(this.access, workspaceId, pageId, alias);
  }

  /** Re-points a build-recorded (source "rename") alias at a newer candidate; manual aliases are never touched. */
  retargetRenameAlias(workspaceId: string, input: WikiAliasRetargetInput): void {
    retargetRenameAliasOp(this.access, workspaceId, input);
  }

  /** Published snapshots of the workspace, newest first (metadata only). */
  listPublishedWikiSnapshots(
    workspaceId: string,
    limit?: number,
  ): readonly WikiSnapshotSummary[] {
    return limit === undefined
      ? listPublishedWikiSnapshotsOp(this.access, workspaceId)
      : listPublishedWikiSnapshotsOp(this.access, workspaceId, limit);
  }

  findPublishedWikiSnapshotByRevision(
    workspaceId: string,
    revisionRef: string,
  ): WikiSnapshotRead | undefined {
    return findPublishedWikiSnapshotByRevisionOp(this.access, workspaceId, revisionRef);
  }

  listWikiPageVersions(
    workspaceId: string,
    pageId: string,
    limit?: number,
  ): readonly WikiPageVersionEntry[] {
    return limit === undefined
      ? listWikiPageVersionsOp(this.access, workspaceId, pageId)
      : listWikiPageVersionsOp(this.access, workspaceId, pageId, limit);
  }

  /** Bounded retention: keeps the newest `keepPublished`; returns pruned ids. */
  pruneWikiSnapshots(workspaceId: string, keepPublished: number): readonly string[] {
    return pruneWikiSnapshotsOp(this.access, workspaceId, keepPublished);
  }

  /** Copies one unchanged page's section rows (no FTS row, no links); returns the row count. */
  copyForwardWikiPageSections(
    wikiSid: number,
    previousWikiSnapshotId: string,
    pageId: string,
  ): number {
    return copyForwardWikiPageSectionsOp(this.access, wikiSid, previousWikiSnapshotId, pageId);
  }

  copyForwardWikiLink(
    wikiSid: number,
    previousWikiSnapshotId: string,
    linkId: string,
  ): boolean {
    return copyForwardWikiLinkOp(this.access, wikiSid, previousWikiSnapshotId, linkId);
  }

  listAliases(workspaceId: string): readonly WikiAlias[] {
    return listAliasesOp(this.access, workspaceId);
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
      throw new WikiStoreError(
        "storage/driver-error",
        `SQLite write error: ${errorText(error)}`,
      );
    }
  }

  private requireWorkspace(workspaceId: string): WorkspaceHitRow {
    requireNonEmptyField("workspaceId", workspaceId);
    const row = this.stmt("SELECT id FROM workspaces WHERE id = ? LIMIT 1").get(
      workspaceId,
    ) as WorkspaceHitRow | undefined;
    if (row === undefined) {
      throw new WikiStoreError(
        "wiki/unknown-workspace",
        `Bilinmeyen workspace: ${workspaceId}`,
      );
    }
    return row;
  }

  private requireWikiRow(wikiSid: number): WikiSnapshotRow {
    const row = this.stmt(
      `SELECT sid, id, workspace_id, graph_snapshot_id, revision_ref, status,
              created_at, built_at, template_version, failure_reason
       FROM wiki_snapshots WHERE sid = ? LIMIT 1`,
    ).get(wikiSid) as WikiSnapshotRow | undefined;
    if (row === undefined) {
      throw new WikiStoreError(
        "wiki/unknown-snapshot",
        `Wiki snapshot row not found: ${String(wikiSid)}`,
      );
    }
    return row;
  }

  private requireBuildingWikiRow(wikiSid: number): WikiSnapshotRow {
    const row = this.requireWikiRow(wikiSid);
    if (row.status !== "building") {
      throw new WikiStoreError(
        "wiki/build-not-active",
        `No active wiki build (status: ${row.status}): ${String(wikiSid)}`,
      );
    }
    return row;
  }
}
