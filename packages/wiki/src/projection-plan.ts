import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import { WikiProjectionError } from "./errors.js";
import {
  byString,
  sourceNodes,
  WIKI_CHILD_PAGE_SOURCES,
  wikiChildPageId,
  wikiRootPageIdFor,
  wikiSlugify,
  type WikiChildPagePlanEntry,
} from "./projection-context.js";
import type {
  WikiPage,
  WikiPageKind,
  WikiPageSection,
} from "./schema.js";
import { WIKI_ROOT_CATEGORIES } from "./taxonomy.js";

type ChildSource = (typeof WIKI_CHILD_PAGE_SOURCES)[number];

/** Does `node` count against the source's `maxPages` (all kinds, or only `cappedKinds`)? */
function countsAgainstCap(source: ChildSource, node: GraphNode): boolean {
  return source.cappedKinds === undefined || source.cappedKinds.includes(node.kind);
}

/**
 * Per-node score that decides which nodes survive `maxPages`: the edge degree (incoming plus
 * outgoing) or, for `rankBy: "files"`, the number of File nodes the node contains.
 */
function rankScores(graph: SnapshotGraph, source: ChildSource): Map<string, number> {
  const score = new Map<string, number>();
  if (source.rankBy === "files") {
    const fileIds = new Set(graph.nodes.filter((node) => node.kind === "File").map((node) => node.id));
    for (const edge of graph.edges) {
      if (edge.kind === "CONTAINS" && fileIds.has(edge.to)) {
        score.set(edge.from, (score.get(edge.from) ?? 0) + 1);
      }
    }
    return score;
  }
  for (const edge of graph.edges) {
    score.set(edge.from, (score.get(edge.from) ?? 0) + 1);
    score.set(edge.to, (score.get(edge.to) ?? 0) + 1);
  }
  return score;
}

/**
 * Kaynağın node'ları (qualifiedName sıralı); `maxPages` aşılırsa en yüksek skorlu (varsayılan:
 * kenar derecesi giren+çıkan; modüller için içerdiği dosya sayısı) node'lar seçilir, eşitlikte
 * qualifiedName ve node kimliği — girdi sırasından bağımsız, deterministik. Sınır yalnızca
 * `cappedKinds` içindeki node'ları sayar ve keser (verilmemişse hepsini).
 */
function selectedNodes(graph: SnapshotGraph, source: ChildSource): GraphNode[] {
  const nodes = sourceNodes(graph, source);
  if (source.maxPages === undefined) return nodes;
  const counted = nodes.filter((node) => countsAgainstCap(source, node));
  if (counted.length <= source.maxPages) return nodes;
  const score = rankScores(graph, source);
  const kept = new Set(
    [...counted]
      .sort(
        (a, b) =>
          (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0) ||
          byString(a.qualifiedName, b.qualifiedName) ||
          byString(a.id, b.id),
      )
      .slice(0, source.maxPages)
      .map((node) => node.id),
  );
  return nodes
    .filter((node) => !countsAgainstCap(source, node) || kept.has(node.id))
    .sort((a, b) => byString(a.qualifiedName, b.qualifiedName) || byString(a.id, b.id));
}

/** Üst sınır yüzünden kırpılan sayfa türleri için deterministik uyarılar. */
export function wikiChildPageLimitWarnings(
  graph: SnapshotGraph,
  supportedKinds: ReadonlySet<WikiPageKind>,
): string[] {
  const warnings: string[] = [];
  for (const source of WIKI_CHILD_PAGE_SOURCES) {
    if (source.maxPages === undefined) continue;
    const category = WIKI_ROOT_CATEGORIES.find((entry) => entry.key === source.categoryKey);
    if (category === undefined || !supportedKinds.has(category.kind)) continue;
    const total = sourceNodes(graph, source).filter((node) => countsAgainstCap(source, node)).length;
    if (total > source.maxPages) {
      const kept = source.rankBy === "files" ? "the modules with the most files" : "the nodes with the most edges";
      warnings.push(
        source.cappedKinds === undefined
          ? `Page kind '${source.pageKind}': ${String(total)} matching nodes, ${String(source.maxPages)} pages generated (limit; ${kept} are kept)`
          : `Page kind '${source.pageKind}': ${String(total)} matching contract nodes, ${String(source.maxPages)} contract pages generated (limit; ${kept} are kept)`,
      );
    }
  }
  return warnings;
}

interface PendingChild {
  readonly categoryKey: string;
  readonly categorySlug: string;
  readonly kind: WikiPageKind;
  readonly node: GraphNode;
}

/**
 * Graph → alt sayfa planı (kanonik sıra: kategori sırası, sonra pageId).
 * Slug çakışması çözümü dahil — projectWiki ile W6 incremental motoru
 * AYNI planı kullanır; değişmeyen node'ların slug/route değerleri
 * sürümler arasında korunur.
 */
export function planWikiChildPages(
  graph: SnapshotGraph,
  supportedKinds: ReadonlySet<WikiPageKind>,
): readonly WikiChildPagePlanEntry[] {
  const pendingChildren: PendingChild[] = [];
  for (const source of WIKI_CHILD_PAGE_SOURCES) {
    const category = WIKI_ROOT_CATEGORIES.find((entry) => entry.key === source.categoryKey);
    if (category === undefined) {
      throw new WikiProjectionError(
        "wiki/internal",
        `Taxonomy category not found: ${source.categoryKey}`,
      );
    }
    if (!supportedKinds.has(category.kind)) {
      continue;
    }
    for (const node of selectedNodes(graph, source)) {
      pendingChildren.push({
        categoryKey: category.key,
        categorySlug: category.slug,
        kind: source.pageKind,
        node,
      });
    }
  }

  // Slug çakışması çözümü: aynı route segmentine düşen alt sayfalara
  // node kimliğinden türetilen sonek eklenir (deterministik).
  const slugGroups = new Map<string, PendingChild[]>();
  for (const child of pendingChildren) {
    const slug = wikiSlugify(child.node.qualifiedName);
    const group = slugGroups.get(`${child.categoryKey}/${slug}`) ?? [];
    group.push(child);
    slugGroups.set(`${child.categoryKey}/${slug}`, group);
  }
  const slugByChild = new Map<PendingChild, string>();
  for (const group of slugGroups.values()) {
    if (group.length === 1) {
      const only = group[0]!;
      slugByChild.set(only, wikiSlugify(only.node.qualifiedName));
      continue;
    }
    for (const child of group) {
      slugByChild.set(child, `${wikiSlugify(child.node.qualifiedName)}-${child.node.id.slice(5, 13)}`);
    }
  }

  // Alt sayfalar kanonik sırada: kategori sırası, sonra pageId.
  return [...pendingChildren]
    .map((child) => ({
      child,
      pageId: wikiChildPageId(graph.meta.workspaceId, child.kind, child.node.id),
    }))
    .sort((a, b) => {
      const categoryOrder = (key: string): number =>
        WIKI_ROOT_CATEGORIES.findIndex((category) => category.key === key);
      const orderDiff =
        categoryOrder(a.child.categoryKey) - categoryOrder(b.child.categoryKey);
      return orderDiff !== 0 ? orderDiff : byString(a.pageId, b.pageId);
    })
    .map(({ child, pageId }) => {
      const parentCategory = WIKI_ROOT_CATEGORIES.find(
        (category) => category.key === child.categoryKey,
      );
      if (parentCategory === undefined) {
        throw new WikiProjectionError(
          "wiki/internal",
          `Root category not found: ${child.categoryKey}`,
        );
      }
      const slug = slugByChild.get(child) ?? wikiSlugify(child.node.qualifiedName);
      return {
        categoryKey: child.categoryKey,
        categorySlug: child.categorySlug,
        kind: child.kind,
        node: child.node,
        pageId,
        parentId: wikiRootPageIdFor(
          graph.meta.workspaceId,
          parentCategory.key,
          parentCategory.kind,
        ),
        slug,
        route: `/wiki/${child.categorySlug}/${slug}`,
      };
    });
}

/**
 * Projeksiyon uyarılarının TEK üreticisi: desteklenmeyen kategori uyarıları
 * (taksonomi sırasıyla, sayfa başına unsupported önce) + partial bölüm
 * uyarıları (kökler taksonomi sırasıyla, alt sayfalar kategori+pageId
 * sırasıyla). projectWiki ve W6 incremental motoru aynı diziyi üretir.
 */
export function wikiProjectionWarnings(
  pages: readonly WikiPage[],
  sections: readonly WikiPageSection[],
  supportedKinds: ReadonlySet<WikiPageKind>,
  workspaceId: string,
  extraWarnings: readonly string[] = [],
): string[] {
  const warnings: string[] = [];
  const sectionsByPage = new Map<string, WikiPageSection[]>();
  for (const section of sections) {
    const list = sectionsByPage.get(section.pageId) ?? [];
    list.push(section);
    sectionsByPage.set(section.pageId, list);
  }

  for (const category of WIKI_ROOT_CATEGORIES) {
    const pageId = wikiRootPageIdFor(workspaceId, category.key, category.kind);
    if (!supportedKinds.has(category.kind)) {
      warnings.push(
        `Category '${category.title}' (${category.kind}): page kind is not supported by this adapter set — unsupported`,
      );
    }
    for (const section of sectionsByPage.get(pageId) ?? []) {
      if (section.status === "partial") {
        warnings.push(
          `Page '${category.title}' section '${section.sectionKey}': contains unresolved or unanalyzed data — partial`,
        );
      }
    }
  }

  const rootCategoryIndexByPageId = new Map<string, number>(
    WIKI_ROOT_CATEGORIES.map((category, index) => [
      wikiRootPageIdFor(workspaceId, category.key, category.kind),
      index,
    ]),
  );
  const children = pages
    .filter((page) => page.parentId !== null)
    .sort((a, b) => {
      const orderA = rootCategoryIndexByPageId.get(a.parentId ?? "") ?? Number.MAX_SAFE_INTEGER;
      const orderB = rootCategoryIndexByPageId.get(b.parentId ?? "") ?? Number.MAX_SAFE_INTEGER;
      return orderA !== orderB ? orderA - orderB : byString(a.id, b.id);
    });
  for (const page of children) {
    for (const section of sectionsByPage.get(page.id) ?? []) {
      if (section.status === "partial") {
        warnings.push(
          `Page '${page.title}' section '${section.sectionKey}': contains unresolved or unanalyzed data — partial`,
        );
      }
    }
  }

  warnings.push(...extraWarnings);
  return warnings;
}
