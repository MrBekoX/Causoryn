import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import { WikiProjectionError } from "./errors.js";
import {
  byString,
  sortedNodesOfKind,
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
    for (const node of sortedNodesOfKind(graph, source.kinds)) {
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
          `Page '${category.title}' section '${section.sectionKey}': contains unresolved edges — partial`,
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
          `Page '${page.title}' section '${section.sectionKey}': contains unresolved edges — partial`,
        );
      }
    }
  }

  return warnings;
}
