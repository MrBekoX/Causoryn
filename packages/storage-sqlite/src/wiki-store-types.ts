import type Database from "better-sqlite3";

/** Wiki depolama sözleşme hatası (GraphRepositoryError deseninde). */
export class WikiStoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WikiStoreError";
  }
}

// ---------------------------------------------------------------------------
// Tipler — alan adları TŞ §16A.7 (s.17) varlık listesine sadıktır; enum
// değer kümeleri K-013 kararlarıyla (docs/wiki-spec.md §8) hizalıdır.
// ---------------------------------------------------------------------------

/** TŞ §16A.7 WikiSnapshot.status — K-013 #1 (ayrı 'error' adı yok). */
export type WikiSnapshotStatus = "building" | "ready" | "partial" | "failed";

/** Publish edilebilir durumlar (TŞ §9 publish kuralı: ready/partial). */
export type WikiPublishStatus = "ready" | "partial";

/** TŞ §16A.1 önerilen sayfa türleri (16 değer). */
export type WikiPageKind =
  | "overview"
  | "architecture"
  | "project"
  | "module"
  | "component"
  | "symbol"
  | "api"
  | "business_flow"
  | "event"
  | "data"
  | "contract"
  | "policy"
  | "test"
  | "timeline"
  | "onboarding"
  | "coverage";

/** K-013 #3. */
export type WikiFreshness = "fresh" | "stale";

/** K-013 #3 (16A.1: no_data kategorisi asla doldurulmaz). */
export type WikiCoverageStatus =
  | "complete"
  | "partial"
  | "unsupported"
  | "no_data";

/** K-013 #3. */
export type WikiSectionStatus = "ok" | "partial" | "no_data";

/** TŞ §16A.2 WikiLink türleri (11 değer). */
export type WikiLinkKind =
  | "PARENT_OF"
  | "DOCUMENTS"
  | "DEPENDS_ON"
  | "CALLS"
  | "IMPLEMENTS"
  | "PRODUCES"
  | "CONSUMES"
  | "TESTED_BY"
  | "FLOWS_TO"
  | "RELATED_CONTRACT"
  | "CHANGED_IN";

/** TŞ §8 Resolution. */
export type WikiLinkResolution = "verified" | "heuristic" | "unresolved";

/** TŞ §8 Evidence/SourceSpan referansı (docs/wiki-spec.md §3.0 gövdesi). */
export interface WikiEvidenceRef {
  evidenceId: string;
  relativePath: string;
  startLine: number;
  endLine: number;
  sourceHash: string;
}

/** TŞ §16A.7 WikiSnapshot — build girdisi (id publish'te atanır). */
export interface WikiSnapshotMetaInput {
  workspaceId: string;
  graphSnapshotId: string;
  revisionRef: string;
  templateVersion: string;
  /** ISO 8601 build başlangıcı. */
  createdAt: string;
}

/** TŞ §16A.7 WikiSnapshot — publish edilmiş okuma modeli. */
export interface WikiSnapshot {
  id: string;
  workspaceId: string;
  graphSnapshotId: string;
  revisionRef: string;
  status: WikiPublishStatus;
  builtAt: string;
  templateVersion: string;
}

/** TŞ §16A.7 WikiPage — snapshot içi yazım (wikiSnapshotId sid'den). */
export interface WikiPageInput {
  id: string;
  kind: WikiPageKind;
  /** Kök sayfalarda null; kompozit FK aynı snapshot'taki parent'ı zorlar. */
  parentId: string | null;
  title: string;
  slug: string;
  route: string;
  contentHash: string;
  freshness: WikiFreshness;
  coverage: { status: WikiCoverageStatus; detail?: string };
}

export type WikiPage = WikiPageInput & { wikiSnapshotId: string };

/** TŞ §16A.7 WikiPageSection. */
export interface WikiPageSectionInput {
  id: string;
  pageId: string;
  sectionKey: string;
  generatedMarkdown: string;
  evidenceRefs: readonly WikiEvidenceRef[];
  status: WikiSectionStatus;
}

export interface WikiPageSection {
  id: string;
  pageId: string;
  sectionKey: string;
  generatedMarkdown: string;
  evidenceRefs: readonly WikiEvidenceRef[];
  status: WikiSectionStatus;
}

/** TŞ §16A.7 WikiLink — K-013 #4: bozuk linkte toPageId null korunur. */
export interface WikiLinkInput {
  id: string;
  fromPageId: string;
  toPageId: string | null;
  kind: WikiLinkKind;
  resolution: WikiLinkResolution;
  /** TŞ §16A.7: her verified link ≥1 Evidence gerektirir. */
  evidenceRefs: readonly WikiEvidenceRef[];
}

export interface WikiLink {
  id: string;
  wikiSnapshotId: string;
  fromPageId: string;
  toPageId: string | null;
  kind: WikiLinkKind;
  resolution: WikiLinkResolution;
  evidenceRefs: readonly WikiEvidenceRef[];
}

/** TŞ §16A.7 WikiPageVersion (+ wiki-spec §3.4 templateVersion/coverage). */
export interface WikiPageVersionInput {
  pageId: string;
  revisionRef: string;
  contentHash: string;
  linkSetHash: string;
  templateVersion: string;
  coverage: { status: WikiCoverageStatus };
}

export interface WikiPageVersion {
  pageId: string;
  wikiSnapshotId: string;
  revisionRef: string;
  contentHash: string;
  linkSetHash: string;
  templateVersion: string;
  coverage: { status: WikiCoverageStatus };
}

/** TŞ §16A.6/§16A.7 WikiAnnotation — overlay; origin/verified
 * opsiyonel taşınır (değer kümeleri K-013'te kilitlenmedi). */
export interface WikiAnnotationInput {
  id: string;
  stablePageId: string;
  sectionKey: string;
  authorKind: string;
  origin?: string;
  verified?: boolean;
  body: string;
  annotationVersion: number;
  updatedAt: string;
}

export interface WikiAnnotation {
  id: string;
  stablePageId: string;
  sectionKey: string;
  authorKind: string;
  origin?: string;
  verified?: boolean;
  body: string;
  annotationVersion: number;
  updatedAt: string;
}

/** wiki_aliases — pageId + alias + source deterministik (sprint-4 W2);
 * candidateNewPageId/matchConfidence TŞ §16A.7 WikiPageAlias alanları. */
export interface WikiAliasInput {
  pageId: string;
  alias: string;
  source: string;
  candidateNewPageId?: string | null;
  matchConfidence?: number | null;
}

/** A build-recorded rename alias pointed at a newer candidate (retargetRenameAlias). */
export interface WikiAliasRetargetInput {
  pageId: string;
  alias: string;
  candidateNewPageId: string;
  matchConfidence: number;
}

export interface WikiAlias {
  pageId: string;
  alias: string;
  source: string;
  candidateNewPageId?: string | null;
  matchConfidence?: number | null;
}

/** wiki_fts dokümanı — TŞ §16A.7 WikiSearchIndex alanları (W4 tüketir). */
export interface WikiFtsDocInput {
  pageId: string;
  title: string;
  qualifiedSymbol?: string | null;
  apiRoute?: string | null;
  module?: string | null;
  tags?: string | null;
  body?: string | null;
}

/** Publish edilmiş WikiSnapshot'ın tam okuma modeli (round-trip birimi). */
export interface WikiSnapshotRead {
  snapshot: WikiSnapshot;
  pages: readonly WikiPage[];
  sections: readonly WikiPageSection[];
  links: readonly WikiLink[];
  versions: readonly WikiPageVersion[];
}

/** wiki_search temel hit modeli — sıralama/pagination W4'te genişler. */
export interface WikiSearchHit {
  pageId: string;
  wikiSnapshotId: string;
  title: string;
}

// ---------------------------------------------------------------------------
// Satır tipleri ve iç erişim sözleşmesi
// ---------------------------------------------------------------------------

export interface WikiSnapshotRow {
  sid: number;
  id: string | null;
  workspace_id: string;
  graph_snapshot_id: string;
  revision_ref: string;
  status: WikiSnapshotStatus;
  created_at: string;
  built_at: string | null;
  template_version: string;
  failure_reason: string | null;
}

export interface WikiPageRow {
  page_id: string;
  kind: string;
  parent_id: string | null;
  title: string;
  slug: string;
  route: string;
  content_hash: string;
  freshness: string;
  coverage_status: string;
  coverage_detail: string | null;
}

export interface WikiSectionRow {
  section_id: string;
  page_id: string;
  section_key: string;
  generated_markdown: string;
  evidence_refs_json: string;
  status: string;
}

export interface WikiLinkRow {
  link_id: string;
  from_page_id: string;
  to_page_id: string | null;
  kind: string;
  resolution: string;
  evidence_refs_json: string;
}

export interface WikiVersionRow {
  page_id: string;
  revision_ref: string;
  content_hash: string;
  link_set_hash: string;
  template_version: string;
  coverage_status: string;
}

export interface WikiAnnotationRow {
  id: string;
  stable_page_id: string;
  section_key: string;
  author_kind: string;
  origin: string | null;
  verified: number | null;
  body: string;
  annotation_version: number;
  updated_at: string;
}

export interface WikiAliasRow {
  page_id: string;
  alias: string;
  source: string;
  candidate_new_page_id: string | null;
  match_confidence: number | null;
}

export interface WorkspaceHitRow {
  id: string;
}

export interface SqliteWikiStoreAccess {
  readonly db: Database.Database;
  stmt(sql: string): Database.Statement;
  runWrite(sql: string, ...params: unknown[]): Database.RunResult;
  requireWorkspace(workspaceId: string): WorkspaceHitRow;
  requireWikiRow(wikiSid: number): WikiSnapshotRow;
  requireBuildingWikiRow(wikiSid: number): WikiSnapshotRow;
}
