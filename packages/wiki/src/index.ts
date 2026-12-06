/**
 * @causoryn/wiki — WikiProjectionEngine paket girişi.
 *
 * GraphSnapshot → WikiSnapshot deterministik projeksiyonu (TŞ v2.1 §16A;
 * ADR-011/012; docs/wiki-spec.md §3.0–§3.2; K-013). Saf çekirdek: MCP türü
 * import etmez; WikiLink üretimi W3'te (TŞ §16A.2), SQLite şeması W2'de
 * (TŞ §16A.7 wiki_* tabloları) eklenir.
 */

export { AnnotationOverlayError, WikiProjectionError, WikiSearchError } from "./errors.js";

export {
  WIKI_ROOT_CATEGORIES,
  WIKI_ROOT_CATEGORY_BY_KEY,
  WIKI_TEMPLATE_VERSION,
} from "./taxonomy.js";
export type { WikiRootCategory } from "./taxonomy.js";

export {
  CoverageStatusSchema,
  EvidenceRefSchema,
  FreshnessSchema,
  WikiCoverageSchema,
  WikiPageKindSchema,
  WikiPageSchema,
  WikiPageSectionSchema,
  WikiPageSectionStatusSchema,
  WikiProjectionSchema,
  WikiResolutionSchema,
  WikiSnapshotSchema,
  WikiSnapshotStatusSchema,
} from "./schema.js";
export type {
  CoverageStatus,
  EvidenceRef,
  Freshness,
  WikiCoverage,
  WikiPage,
  WikiPageKind,
  WikiPageSection,
  WikiPageSectionStatus,
  WikiProjection,
  WikiSnapshot,
  WikiSnapshotStatus,
} from "./schema.js";

export {
  computeCoverageDelta,
  computeWikiCoverageDeltas,
  CoverageDeltaSchema,
} from "./coverage-delta.js";
export type { CoverageDelta, WikiCoverageDeltaEntry } from "./coverage-delta.js";

// K-013(7) kesinleşmesi (sprint-5 D7): wiki_diff contractChanges saf
// çekirdeği — üretici sözleşme ContractChangeRecord (@causoryn/contracts
// contract-drift.ts); wiki paketi MCP türü import etmez (saf kalır).
export {
  computeWikiContractChanges,
  WIKI_CONTRACT_NODE_KINDS,
  wikiContractSurfaceOf,
} from "./contract-changes.js";
export type { WikiContractNodeSurface } from "./contract-changes.js";

export {
  BrokenLinkDiagnosticSchema,
  WikiLinkDraftSchema,
  WikiLinkKindSchema,
  WikiLinkSchema,
  buildWikiLinkIndex,
  resolveWikiLinks,
} from "./links.js";
export type {
  BrokenLinkDiagnostic,
  WikiAliasEntry,
  WikiLink,
  WikiLinkDraft,
  WikiLinkIndex,
  WikiLinkKind,
  WikiLinkResolution,
  WikiLinkResolutionInput,
  WikiPageTarget,
} from "./links.js";

export {
  wikiPageContentHash,
  wikiPageContentJsonValue,
  wikiProjectionCanonicalJson,
  wikiProjectionContentHash,
} from "./content-hash.js";

export { projectWiki, wikiChildPageId, wikiRootPageIdFor, wikiSlugify } from "./projection.js";
export type { WikiProjectionInput } from "./projection.js";

// WP4 / B12: graph-dışı sınırlı girdi (iş akışı, onboarding, timeline, politika).
export {
  WIKI_EXTRAS_LIMITS,
  WikiProjectionExtrasSchema,
  isEmptyWikiExtras,
  parseWikiProjectionExtras,
  sanitizeWikiExtrasText,
  wikiExtrasDigest,
} from "./extras.js";
export type {
  WikiPolicyRuleExtra,
  WikiProjectionExtras,
  WikiProjectionExtrasInput,
} from "./extras.js";
export { WIKI_COMPONENT_PAGE_LIMIT, WIKI_SYMBOL_PAGE_LIMIT } from "./projection-context.js";

// WP4: rename → wiki_aliases adayları (TŞ §16A.1; saf, deterministik).
export {
  WIKI_RENAME_CONFIDENCE,
  WIKI_RENAME_LIMIT,
  detectWikiRenames,
} from "./rename-detection.js";
export type { WikiRenameCandidate, WikiRenameView } from "./rename-detection.js";

// Overlay (TŞ §16A.6): generated katmandan ayrı not/alias kompozisyonu.
export {
  AnnotationAuthorKindSchema,
  AnnotationOriginSchema,
  AnnotationOverlayEngine,
  WikiAnnotationSchema,
  buildAnnotationOverlay,
  markAnnotationOrphans,
  renderAnnotationBlock,
  renderWikiPageWithOverlay,
} from "./overlay.js";
export type {
  AnnotationAuthorKind,
  AnnotationOrigin,
  WikiAnnotation,
  WikiAnnotationDraft,
  WikiAnnotationOverlayReport,
  WikiAnnotationView,
  WikiPageAnnotationOverlay,
} from "./overlay.js";

// W6 incremental invalidation (TŞ §16A.5; wiki/sprint-4.md W6) — motor +
// deterministik graph diff + Zod rapor şemaları (denetim bulgusu 2/7:
// paket girişinden tüketilebilirlik).
export {
  WikiGraphDiffSchema,
  WikiIncrementalBuildReportSchema,
  diffWikiGraphs,
  projectWikiIncremental,
} from "./incremental.js";
export type {
  WikiGraphDiff,
  WikiIncrementalBuild,
  WikiIncrementalBuildReport,
  WikiIncrementalInput,
} from "./incremental.js";
export { deriveWikiSnapshotId, resolveWikiExtras } from "./projection.js";

export {
  WIKI_EXPORT_HTML_CSP,
  WIKI_EXPORT_INDEX_HTML_NAME,
  WIKI_EXPORT_INDEX_MD_NAME,
  WIKI_EXPORT_MARKDOWN_DIR_NAME,
  buildWikiExportFileSet,
  exportWikiOffline,
  serializeWikiHtml,
  serializeWikiIndexMarkdown,
  serializeWikiPageMarkdown,
} from "./export.js";
export type {
  WikiExportFile,
  WikiExportWrittenFile,
  WikiOfflineExportInput,
  WikiOfflineExportResult,
} from "./export.js";

export {
  normalizeWikiSearchQuery,
  escapeFtsPhrase,
  buildWikiMatchExpression,
} from "./search-query.js";

export {
  encodeWikiSearchCursor,
  decodeWikiSearchCursor,
} from "./search-cursor.js";

export {
  rankWikiSearchCandidates,
} from "./search-ranking.js";
export type {
  WikiSearchCandidate,
  WikiSearchRanking,
  WikiSearchRankingOptions,
} from "./search-ranking.js";

export {
  WIKI_SEARCH_MATCHED_FIELDS,
  WikiSearchHitSchema,
  WikiSearchMatchedFieldSchema,
  WikiSearchResultSchema,
  WikiSearchSkippedRankLegSchema,
} from "./search-schema.js";
export type {
  WikiSearchHit,
  WikiSearchMatchedField,
  WikiSearchResult,
  WikiSearchSkippedRankLeg,
} from "./search-schema.js";

export {
  DEFAULT_WIKI_SEARCH_LIMIT,
  MAX_WIKI_SEARCH_LIMIT,
  WikiSearchStore,
} from "./search-store.js";
export type {
  WikiSearchDatabase,
  WikiSearchInput,
  WikiSearchStatement,
} from "./search-store.js";
export {
  MAX_WIKI_SEARCH_SCOPE_LENGTH,
  normalizeWikiSearchScope,
  validateWikiSearchFilters,
} from "./search-filters.js";
export type { WikiSearchFilters } from "./search-filters.js";
