import {
  canonicalJson,
  sha256Hex,
  utf8Encode,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";

import { wikiPageContentHash } from "./content-hash.js";
import { WikiProjectionError } from "./errors.js";
import type {
  CoverageStatus,
  EvidenceRef,
  WikiPage,
  WikiPageKind,
  WikiPageSection,
  WikiPageSectionStatus,
} from "./schema.js";
import { WIKI_TEMPLATE_VERSION } from "./taxonomy.js";

/** §16A.10 "açık no_data" kategorileri: W1 projeksiyonunda veri kaynağı yok. */
const STRUCTURAL_NO_DATA_DETAIL: Partial<Record<WikiPageKind, string>> = {
  business_flow:
    "end-to-end execution flow data is not carried in the GraphSnapshot",
  timeline: "git history data is not carried in the GraphSnapshot (provided by wiki_diff)",
  onboarding: "the onboarding learning path is produced by a separate engine",
};

/**
 * WP7b: no_data reasons of the three categories fed by the contract index. They are used only
 * when the page really has no data; the generic text covers every other category.
 */
const CONTRACT_INDEX_NO_DATA_DETAIL: Partial<Record<WikiPageKind, string>> = {
  event:
    "no event contract or event/topic node in this snapshot (no AsyncAPI spec produced an event contract)",
  data: "no SQL schema or table node in this snapshot (no SQL spec produced a schema contract)",
  contract:
    "no contract node in this snapshot (no OpenAPI, AsyncAPI, SQL, JSON Schema, Protobuf or GraphQL spec produced a contract)",
};

export const CONTRACT_NODE_KINDS: readonly string[] = [
  "ApiContract",
  "EventContract",
  "SchemaContract",
  "ContractVersion",
];

/**
 * Alt sayfa kaynakları: kategori anahtarı → node türleri → sayfa türü
 * (projectWiki ile W6 incremental motorunun bölüm → sayfa eşlemesinin
 * TEK kaynağı; TŞ §16A.5 madde 4).
 */
/** component/symbol sayfaları için sabit üst sınır (WP4 / B12; kenar derecesine göre seçilir). */
export const WIKI_COMPONENT_PAGE_LIMIT = 300;
export const WIKI_SYMBOL_PAGE_LIMIT = 300;
/** event/data/contract sayfaları için sabit üst sınır (WP7b; indeksli sözleşmeler). */
export const WIKI_CONTRACT_PAGE_LIMIT = 300;
/** Module pages (the derived Package/Module layer); the modules with the most files are kept. */
export const WIKI_MODULE_PAGE_LIMIT = 500;

/** Veri sayfası olan sözleşme: yalnızca SQL şemaları (tablo); diğer şemalar contract sayfasında kalır. */
export function isSqlSchemaContract(node: GraphNode): boolean {
  return node.kind === "SchemaContract" && node.attributes["sourceKind"] === "sql";
}

export const WIKI_CHILD_PAGE_SOURCES: readonly {
  readonly categoryKey: string;
  readonly kinds: readonly string[];
  readonly pageKind: WikiPageKind;
  /** Verilirse en fazla bu kadar sayfa üretilir (derece sıralı, deterministik). */
  readonly maxPages?: number;
  /**
   * Verilirse `maxPages` yalnızca bu kind'lara uygulanır; diğer kind'lar sınırsız kalır
   * (WP7b: Event/Topic/Queue ve Table sayfaları önceki davranışını korur, yalnızca indeksli
   * sözleşme node'ları sınırlanır). Verilmezse sınır `kinds`'ın tamamına uygulanır.
   */
  readonly cappedKinds?: readonly string[];
  /** Verilirse yalnızca bu koşulu sağlayan node'lar sayfa alır (kind eşleşmesine ek). */
  readonly accepts?: (node: GraphNode) => boolean;
  /**
   * Which nodes survive `maxPages`: `degree` (default) keeps the most connected ones, `files`
   * the ones that contain the most File nodes (modules). Ties break by name, then id.
   */
  readonly rankBy?: "degree" | "files";
}[] = [
  {
    categoryKey: "projects-modules",
    kinds: ["Module"],
    pageKind: "module",
    maxPages: WIKI_MODULE_PAGE_LIMIT,
    rankBy: "files",
  },
  {
    categoryKey: "projects-modules",
    kinds: ["Class", "Interface", "Type"],
    pageKind: "component",
    maxPages: WIKI_COMPONENT_PAGE_LIMIT,
  },
  {
    categoryKey: "architecture",
    kinds: ["Function", "Method", "Handler"],
    pageKind: "symbol",
    maxPages: WIKI_SYMBOL_PAGE_LIMIT,
  },
  { categoryKey: "apis-entry-points", kinds: ["Endpoint"], pageKind: "api" },
  {
    categoryKey: "events-integrations",
    kinds: ["Event", "Topic", "Queue", "EventContract"],
    pageKind: "event",
    maxPages: WIKI_CONTRACT_PAGE_LIMIT,
    cappedKinds: ["EventContract"],
  },
  {
    categoryKey: "data-schemas",
    kinds: ["Table", "SchemaContract"],
    pageKind: "data",
    maxPages: WIKI_CONTRACT_PAGE_LIMIT,
    cappedKinds: ["SchemaContract"],
    accepts: (node) => node.kind !== "SchemaContract" || isSqlSchemaContract(node),
  },
  {
    categoryKey: "contracts-policies",
    kinds: CONTRACT_NODE_KINDS,
    pageKind: "contract",
    maxPages: WIKI_CONTRACT_PAGE_LIMIT,
  },
];

/**
 * Desteklenmeyen kök kategoriler için sabit boş bölüm şablonları:
 * desteklenmeyen türde içerik ÜRETİLMEZ, yalnızca iskelet listelenir.
 */
export const WIKI_ROOT_CATEGORY_TEMPLATES: ReadonlyMap<WikiPageKind, readonly string[]> =
  new Map([
    ["overview", ["summary", "languages"]],
    ["architecture", ["layers"]],
    ["project", ["modules"]],
    ["api", ["endpoints"]],
    ["business_flow", ["flows"]],
    ["event", ["events"]],
    ["data", ["schemas"]],
    ["contract", ["contracts"]],
    ["test", ["tests", "coverage-gaps"]],
    ["timeline", ["commits"]],
    ["onboarding", ["path"]],
    ["coverage", ["unresolved"]],
  ]);

export interface WikiSectionDraft {
  readonly sectionKey: string;
  readonly markdown: string;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly status: WikiPageSectionStatus;
}

/**
 * Bölüm şablonlarının paylaşılan build bağlamı — projectWiki ile W6
 * incremental motorunun AYNI indeksler üzerinde çalışmasını garanti eder
 * (TŞ §16A.5 madde 4: yalnızca ilişkili pageId'ler güncellenir).
 */
export interface WikiBuildContext {
  readonly graph: SnapshotGraph;
  readonly nodesById: ReadonlyMap<string, GraphNode>;
  readonly evidenceById: ReadonlyMap<string, Evidence>;
  readonly outEdges: ReadonlyMap<string, readonly GraphEdge[]>;
  readonly inEdges: ReadonlyMap<string, readonly GraphEdge[]>;
}

/** materializeWikiPage çıktısı: sayfa + bölüm satırları (kanonik). */
export interface WikiPageDraft {
  readonly page: WikiPage;
  readonly sections: readonly WikiPageSection[];
}

/** planWikiChildPages çıktısı: alt sayfanın tam kimlik planı. */
export interface WikiChildPagePlanEntry {
  readonly categoryKey: string;
  readonly categorySlug: string;
  readonly kind: WikiPageKind;
  readonly node: GraphNode;
  readonly pageId: string;
  readonly parentId: string;
  readonly slug: string;
  readonly route: string;
}

/** SnapshotGraph → indekslenmiş build bağlamı (deterministik). */
export function wikiBuildContext(graph: SnapshotGraph): WikiBuildContext {
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  const evidenceById = new Map(graph.evidence.map((item) => [item.id, item]));
  const outEdges = new Map<string, GraphEdge[]>();
  const inEdges = new Map<string, GraphEdge[]>();
  for (const edge of graph.edges) {
    const fromList = outEdges.get(edge.from) ?? [];
    fromList.push(edge);
    outEdges.set(edge.from, fromList);
    const toList = inEdges.get(edge.to) ?? [];
    toList.push(edge);
    inEdges.set(edge.to, toList);
  }
  return { graph, nodesById, evidenceById, outEdges, inEdges };
}

export function requireNonEmpty(field: string, value: string): void {
  if (value.trim().length === 0) {
    throw new WikiProjectionError(
      "wiki/invalid-input",
      `Required field must not be empty: ${field}`,
    );
  }
}

export function byString(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/** Route/slug güvenli normalize: [a-z0-9-] dışı her karakter "-" olur. */
export function wikiSlugify(raw: string): string {
  const dashed = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed.charCodeAt(start) === 45) start += 1;
  while (end > start && dashed.charCodeAt(end - 1) === 45) end -= 1;
  const slug = dashed.slice(start, end);
  return slug.length > 0 ? slug : "page";
}

function deterministicId(prefix: "page" | "section", parts: readonly unknown[]): string {
  return `${prefix}:${sha256Hex(utf8Encode(canonicalJson(parts as never)))}`;
}

/**
 * §16A.1 pageId türetimi — kök kategori sayfası. Slug/başlık değişse bile
 * kimlik korunur; W6 incremental motoru AYNI türetimi kullanır.
 */
export function wikiRootPageIdFor(
  workspaceId: string,
  categoryKey: string,
  categoryKind: WikiPageKind,
): string {
  return deterministicId("page", [workspaceId, "root", categoryKey, categoryKind]);
}

/** §16A.1 pageId türetimi — node tabanlı alt sayfa. */
export function wikiChildPageId(
  workspaceId: string,
  pageKind: WikiPageKind,
  nodeId: string,
): string {
  return deterministicId("page", [workspaceId, "node", pageKind, nodeId]);
}

/**
 * WikiSnapshot kimliği: kaynak graphSnapshotId + şablon sürümünden
 * deterministik türetim (TŞ §16A.4 iki düzey sürüm; K-013).
 */
export function deriveWikiSnapshotId(
  graphSnapshotId: string,
  extrasDigest?: string,
): string {
  // Extras (iş akışı/onboarding/timeline/policy girdisi) yoksa kimlik eski
  // türetimle birebir aynıdır; varsa özet kimliğe karışır ki aynı graph'ın
  // farklı extras'lı projeksiyonları farklı WikiSnapshot olsun (K-013).
  const parts =
    extrasDigest === undefined
      ? [graphSnapshotId, WIKI_TEMPLATE_VERSION]
      : [graphSnapshotId, WIKI_TEMPLATE_VERSION, extrasDigest];
  return `wiki:${sha256Hex(utf8Encode(canonicalJson(parts)))}`;
}

export function resolutionLabel(resolution: string): string {
  return `[${resolution}]`;
}

export function nodeDisplayName(ctx: WikiBuildContext, nodeId: string): string {
  return ctx.nodesById.get(nodeId)?.qualifiedName ?? nodeId;
}

/** Kanıt kimliklerinden span'lı kanıt referansları (kanonik: evidenceId sıralı). */
export function evidenceRefsForIds(
  ctx: WikiBuildContext,
  evidenceIds: Iterable<string>,
): EvidenceRef[] {
  const refs = new Map<string, EvidenceRef>();
  for (const evidenceId of evidenceIds) {
    const evidence = ctx.evidenceById.get(evidenceId);
    if (evidence?.span === undefined) continue;
    if (!refs.has(evidence.id)) {
      refs.set(evidence.id, {
        evidenceId: evidence.id,
        relativePath: evidence.span.relativePath,
        startLine: evidence.span.startLine,
        endLine: evidence.span.endLine,
        sourceHash: evidence.span.sourceHash,
      });
    }
  }
  return [...refs.values()].sort((a, b) => byString(a.evidenceId, b.evidenceId));
}

/** Kenar kümesinden span'lı kanıt referansları (kanonik: evidenceId sıralı). */
export function evidenceRefsForEdges(
  ctx: WikiBuildContext,
  edges: readonly GraphEdge[],
): EvidenceRef[] {
  return evidenceRefsForIds(
    ctx,
    edges.flatMap((edge) => edge.evidenceIds),
  );
}

/**
 * Kenar tabanlı bölüm durumu: en az bir çözülemeyen kenar → `partial`
 * (§16A.10 Belirsizlik: doğrulanmış link taklidi yapılmaz); aksi halde ok.
 */
export function statusForEdges(edges: readonly GraphEdge[]): WikiPageSectionStatus {
  return edges.some((edge) => edge.resolution === "unresolved")
    ? "partial"
    : "ok";
}

export function draft(
  sectionKey: string,
  status: WikiPageSectionStatus,
  markdown: string,
  evidenceRefs: readonly EvidenceRef[] = [],
): WikiSectionDraft {
  return { sectionKey, status, markdown, evidenceRefs };
}

/** no_data bölümün tek gerçek yüzü: boş içerik, boş kanıt (§16A.1). */
export function emptyDraft(sectionKey: string): WikiSectionDraft {
  return draft(sectionKey, "no_data", "", []);
}

export function sortedNodesOfKind(
  graph: SnapshotGraph,
  kinds: readonly string[],
): GraphNode[] {
  const kindSet = new Set(kinds);
  return graph.nodes
    .filter((node) => kindSet.has(node.kind))
    .sort((a, b) => byString(a.qualifiedName, b.qualifiedName));
}

/** Bir alt sayfa kaynağının node'ları (kind + varsa `accepts` süzgeci; qualifiedName sıralı). */
export function sourceNodes(
  graph: SnapshotGraph,
  source: (typeof WIKI_CHILD_PAGE_SOURCES)[number],
): GraphNode[] {
  const nodes = sortedNodesOfKind(graph, source.kinds);
  return source.accepts === undefined ? nodes : nodes.filter(source.accepts);
}

export function edgesOfKind(
  ctx: WikiBuildContext,
  kinds: readonly string[],
): GraphEdge[] {
  const kindSet = new Set(kinds);
  return ctx.graph.edges
    .filter((edge) => kindSet.has(edge.kind))
    .sort((a, b) => byString(a.id, b.id));
}

export function edgesFrom(ctx: WikiBuildContext, nodeId: string, kinds?: readonly string[]): GraphEdge[] {
  const list = ctx.outEdges.get(nodeId) ?? [];
  return kinds === undefined
    ? [...list].sort((a, b) => byString(a.id, b.id))
    : list
        .filter((edge) => kinds.includes(edge.kind))
        .sort((a, b) => byString(a.id, b.id));
}

export function edgesTo(ctx: WikiBuildContext, nodeId: string, kinds?: readonly string[]): GraphEdge[] {
  const list = ctx.inEdges.get(nodeId) ?? [];
  return kinds === undefined
    ? [...list].sort((a, b) => byString(a.id, b.id))
    : list
        .filter((edge) => kinds.includes(edge.kind))
        .sort((a, b) => byString(a.id, b.id));
}

/**
 * Desteklenmeyen kök kategori için sabit boş bölüm şablonları:
 * desteklenmeyen türde içerik ÜRETİLMEZ, yalnızca iskelet listelenir.
 */
export function wikiUnsupportedRootSections(
  categoryKind: WikiPageKind,
): WikiSectionDraft[] {
  const template = WIKI_ROOT_CATEGORY_TEMPLATES.get(categoryKind);
  if (template === undefined) {
    throw new WikiProjectionError(
      "wiki/internal",
      `No unsupported-root-category template for kind: ${categoryKind}`,
    );
  }
  return template.map(emptyDraft);
}

/** Yapısal no_data kategorisi için dürüst degrade detayı (varsa). */
export function wikiStructuralNoDataDetail(
  categoryKind: WikiPageKind,
): string | undefined {
  return STRUCTURAL_NO_DATA_DETAIL[categoryKind];
}

function sectionStatusSummary(
  sections: readonly WikiSectionDraft[],
): CoverageStatus {
  const statuses = sections.map((section) => section.status);
  if (statuses.every((status) => status === "no_data")) return "no_data";
  if (statuses.every((status) => status === "ok")) return "complete";
  return "partial";
}

/**
 * Bölüm taslaklarını kanonik WikiPage + WikiPageSection satırlarına
 * çevirir (section id = sha256([pageId, sectionKey]); contentHash bölüm
 * içeriklerinden; projectWiki ve W6 incremental motoru AYNI
 * materializasyonu paylaşır).
 */
export function materializeWikiPage(draftInput: {
  pageId: string;
  wikiSnapshotId: string;
  kind: WikiPageKind;
  parentId: string | null;
  title: string;
  slug: string;
  route: string;
  sections: readonly WikiSectionDraft[];
  coverageOverride?: CoverageStatus;
  coverageDetail?: string;
}): WikiPageDraft {
  const sections: WikiPageSection[] = draftInput.sections.map((section) => ({
    id: deterministicId("section", [draftInput.pageId, section.sectionKey]),
    pageId: draftInput.pageId,
    sectionKey: section.sectionKey,
    generatedMarkdown: section.markdown,
    evidenceRefs: [...section.evidenceRefs],
    status: section.status,
  }));
  const summaryStatus = sectionStatusSummary(draftInput.sections);
  const coverageStatus = draftInput.coverageOverride ?? summaryStatus;
  const detail =
    draftInput.coverageDetail ??
    (coverageStatus === "no_data"
      ? ((draftInput.parentId === null ? CONTRACT_INDEX_NO_DATA_DETAIL[draftInput.kind] : undefined) ??
        "no graph data for this category (no_data is not filled in)")
      : undefined);
  const page: WikiPage = {
    id: draftInput.pageId,
    wikiSnapshotId: draftInput.wikiSnapshotId,
    kind: draftInput.kind,
    parentId: draftInput.parentId,
    title: draftInput.title,
    slug: draftInput.slug,
    route: draftInput.route,
    contentHash: wikiPageContentHash(sections),
    freshness: "fresh",
    coverage: {
      status: coverageStatus,
      ...(detail === undefined ? {} : { detail }),
    },
  };
  return { page, sections };
}
