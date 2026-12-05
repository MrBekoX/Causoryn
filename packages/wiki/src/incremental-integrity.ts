import { canonicalJson, type SnapshotGraph } from "@causoryn/domain";

import { wikiPageContentHash } from "./content-hash.js";
import { WikiProjectionError } from "./errors.js";
import {
  sortedStrings,
  WikiIncrementalBuildReportSchema,
  type WikiGraphDiff,
  type WikiIncrementalBuildReport,
} from "./incremental-diff.js";
import { wikiRootPageIdFor } from "./projection-context.js";
import { planWikiChildPages } from "./projection-plan.js";
import {
  WikiProjectionSchema,
  type WikiPageKind,
  type WikiPageSection,
  type WikiProjection,
} from "./schema.js";
import { WIKI_ROOT_CATEGORIES, WIKI_TEMPLATE_VERSION } from "./taxonomy.js";

/**
 * GLOBAL kök sayfalar: bölümleri tüm graph'ın agregatlarını taşır
 * (sayım/liste). CONST kök sayfalar: graph'tan bağımsız (yalnızca sabit
 * şablon ya da `extras` girdisi): graph farkıyla seçilmezler; extras verilince
 * çağıran onları `alwaysAffected` olarak ekler (WP4 / B12).
 */
const ROOT_PAGE_DEPENDENCY: Readonly<
  Partial<Record<WikiPageKind, "graph-global" | "constant">>
> = {
  overview: "graph-global",
  architecture: "graph-global",
  project: "graph-global",
  api: "graph-global",
  business_flow: "constant",
  event: "graph-global",
  data: "graph-global",
  contract: "graph-global",
  test: "graph-global",
  timeline: "constant",
  onboarding: "constant",
  coverage: "graph-global",
};

export function groupSectionsByPage(
  sections: readonly WikiPageSection[],
): Map<string, WikiPageSection[]> {
  const byPage = new Map<string, WikiPageSection[]>();
  for (const section of sections) {
    const list = byPage.get(section.pageId) ?? [];
    list.push(section);
    byPage.set(section.pageId, list);
  }
  return byPage;
}

/** Sayfa contentHash ↔ bölüm içerik tutarlılığı (bozuk previous saptama). */
function previousContentIntegrityFailure(previous: WikiProjection): string | null {
  const sectionsByPage = groupSectionsByPage(previous.sections);
  for (const page of previous.pages) {
    const sections = sectionsByPage.get(page.id);
    if (sections === undefined) {
      return `page sections are missing from the previous projection: ${page.id}`;
    }
    if (wikiPageContentHash(sections) !== page.contentHash) {
      return `previous page contentHash does not match its sections (contentHash corrupted or tampered with): ${page.id}`;
    }
  }
  return null;
}

/**
 * Fallback gerekçesi döndürür; null → incremental güvenli. Kontroller:
 * şema, previous↔previousGraph eşleşmesi, workspace, şablon sürümü,
 * desteklenen sayfa türü kümesi ve sayfa contentHash ↔ bölüm içerik tutarlılığı.
 */
export function previousIntegrityFailure(
  previous: WikiProjection,
  previousGraph: SnapshotGraph,
  nextGraph: SnapshotGraph,
  nextSupportedKinds: ReadonlySet<WikiPageKind>,
): string | null {
  const previousParse = WikiProjectionSchema.safeParse(previous);
  if (!previousParse.success) {
    return "previous projection failed schema validation; its content cannot be trusted";
  }
  if (previous.snapshot.graphSnapshotId !== previousGraph.meta.id) {
    return `previous projection was not derived from previousGraph (graphSnapshotId mismatch: ${previous.snapshot.graphSnapshotId} != ${previousGraph.meta.id})`;
  }
  if (previous.snapshot.workspaceId !== nextGraph.meta.workspaceId) {
    return `workspace changed (${previous.snapshot.workspaceId} → ${nextGraph.meta.workspaceId}); carrying pages across workspaces would produce fabricated ids`;
  }
  if (previous.snapshot.templateVersion !== WIKI_TEMPLATE_VERSION) {
    return `generation template version changed (templateVersion ${previous.snapshot.templateVersion} != ${WIKI_TEMPLATE_VERSION}); every page hash changes by definition`;
  }

  const contentFailure = previousContentIntegrityFailure(previous);
  if (contentFailure !== null) return contentFailure;

  const previousRootByPageId = new Map(
    previous.pages
      .filter((page) => page.parentId === null)
      .map((page) => [page.id, page]),
  );
  const previouslyUnsupported: WikiPageKind[] = [];
  const currentlyUnsupported: WikiPageKind[] = [];
  for (const category of WIKI_ROOT_CATEGORIES) {
    const rootPage = previousRootByPageId.get(
      wikiRootPageIdFor(nextGraph.meta.workspaceId, category.key, category.kind),
    );
    if (rootPage !== undefined && rootPage.coverage.status === "unsupported") {
      previouslyUnsupported.push(category.kind);
    }
    if (!nextSupportedKinds.has(category.kind)) {
      currentlyUnsupported.push(category.kind);
    }
  }
  if (
    canonicalJson(sortedStrings(previouslyUnsupported)) !==
    canonicalJson(sortedStrings(currentlyUnsupported))
  ) {
    return `supported page kind set changed (supportedPageKinds); previous unsupported=${canonicalJson(sortedStrings(previouslyUnsupported))} new=${canonicalJson(sortedStrings(currentlyUnsupported))}`;
  }
  return null;
}

/** Deterministik sayfa seçimi (bölüm → sayfa eşlemesi). */
export function selectAffectedPageIds(
  previousGraph: SnapshotGraph,
  nextGraph: SnapshotGraph,
  diff: WikiGraphDiff,
  supportedKinds: ReadonlySet<WikiPageKind>,
  alwaysAffected: ReadonlySet<string> = new Set(),
): Set<string> {
  const workspaceId = nextGraph.meta.workspaceId;
  const contentChanged =
    diff.changedNodeIds.length + diff.addedNodeIds.length + diff.removedNodeIds.length >
      0 ||
    diff.changedEdgeIds.length + diff.addedEdgeIds.length + diff.removedEdgeIds.length >
      0 ||
    diff.addedEvidenceIds.length + diff.removedEvidenceIds.length > 0;

  const affected = new Set<string>(alwaysAffected);
  if (!contentChanged) return affected;

  for (const category of WIKI_ROOT_CATEGORIES) {
    if (
      supportedKinds.has(category.kind) &&
      ROOT_PAGE_DEPENDENCY[category.kind] === "graph-global"
    ) {
      affected.add(
        wikiRootPageIdFor(workspaceId, category.key, category.kind),
      );
    }
  }
  const touchedNodes = new Set<string>([
    ...diff.changedNodeIds,
    ...diff.addedNodeIds,
    ...diff.removedNodeIds,
  ]);
  const edgeEndpoints = new Map<string, { from: string; to: string }>();
  for (const graph of [previousGraph, nextGraph]) {
    for (const edge of graph.edges) {
      edgeEndpoints.set(edge.id, { from: edge.from, to: edge.to });
    }
  }
  for (const edgeId of [
    ...diff.changedEdgeIds,
    ...diff.addedEdgeIds,
    ...diff.removedEdgeIds,
  ]) {
    const endpoints = edgeEndpoints.get(edgeId);
    if (endpoints === undefined) continue;
    touchedNodes.add(endpoints.from);
    touchedNodes.add(endpoints.to);
  }
  for (const entry of planWikiChildPages(nextGraph, supportedKinds)) {
    if (touchedNodes.has(entry.node.id)) {
      affected.add(entry.pageId);
    }
  }
  return affected;
}

/**
 * Rapor gövdesi savunma katmanı (denetim bulgusu 7): şemadan geçmeyen
 * rapor asla döndürülmez — motor çıktısı kendi sözleşmesini doğrular.
 */
export function requireValidReport(
  report: WikiIncrementalBuildReport,
): WikiIncrementalBuildReport {
  const parsed = WikiIncrementalBuildReportSchema.safeParse(report);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new WikiProjectionError(
      "wiki/report-invariant-violation",
      `WikiIncrementalBuildReport invariant violation: ${detail}`,
    );
  }
  return report;
}
