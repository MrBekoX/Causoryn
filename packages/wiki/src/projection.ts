import {
  SnapshotSchema,
  type SnapshotGraph,
} from "@causoryn/domain";
import { z } from "zod";

import { WikiProjectionError } from "./errors.js";
import {
  buildWikiPolicyPageSections,
  planWikiPolicyPages,
  wikiRootNoDataDetail,
} from "./extras-sections.js";
import {
  isEmptyWikiExtras,
  parseWikiProjectionExtras,
  wikiExtrasDigest,
  type WikiProjectionExtras,
  type WikiProjectionExtrasInput,
} from "./extras.js";
import {
  deepFreeze,
  deriveWikiSnapshotId,
  materializeWikiPage,
  requireNonEmpty,
  WIKI_CHILD_PAGE_SOURCES,
  WIKI_ROOT_CATEGORY_TEMPLATES,
  wikiBuildContext,
  wikiChildPageId,
  wikiRootPageIdFor,
  wikiSlugify,
  wikiStructuralNoDataDetail,
  wikiUnsupportedRootSections,
  type WikiBuildContext,
  type WikiChildPagePlanEntry,
  type WikiPageDraft,
  type WikiSectionDraft,
} from "./projection-context.js";
import {
  planWikiChildPages,
  wikiChildPageLimitWarnings,
  wikiProjectionWarnings,
} from "./projection-plan.js";
import {
  buildWikiNodePageSections,
  buildWikiRootCategorySections,
} from "./projection-sections.js";
import {
  WikiPageKindSchema,
  WikiProjectionSchema,
  type CoverageStatus,
  type WikiPage,
  type WikiPageKind,
  type WikiPageSection,
  type WikiProjection,
  type WikiSnapshot,
} from "./schema.js";
import { WIKI_ROOT_CATEGORIES, WIKI_TEMPLATE_VERSION } from "./taxonomy.js";

/**
 * WikiProjectionEngine — GraphSnapshot → WikiSnapshot deterministik
 * projeksiyonu (TŞ v2.1 §16A.1 sayfa taksonomisi, §16A.5 canlı güncelleme
 * akışı, §16A.7 veri modeli; ADR-011 Graph Projection, ADR-012
 * Generated/Overlay Separation; docs/wiki-spec.md §3.0–§3.2; K-013).
 */

export {
  buildWikiNodePageSections,
  buildWikiRootCategorySections,
  deriveWikiSnapshotId,
  materializeWikiPage,
  planWikiChildPages,
  WIKI_CHILD_PAGE_SOURCES,
  WIKI_ROOT_CATEGORY_TEMPLATES,
  wikiBuildContext,
  wikiChildPageId,
  wikiProjectionWarnings,
  wikiRootPageIdFor,
  wikiSlugify,
  wikiStructuralNoDataDetail,
  wikiUnsupportedRootSections,
};
export type {
  WikiBuildContext,
  WikiChildPagePlanEntry,
  WikiPageDraft,
  WikiSectionDraft,
};

/** projectWiki girdisi. `builtAt` zorunludur: motor saat okumaz. */
export interface WikiProjectionInput {
  /** ISO 8601 UTC zaman etiketi; kimliğe katılmaz. */
  readonly builtAt: string;
  /**
   * Kalıcı revision kimliği (commit SHA veya dirty working-tree descriptor,
   * TŞ §16A.4). Verilmezse graph meta revision.id taşınır.
   */
  readonly revisionRef?: string;
  /**
   * Adapter destek kümesi: üretilebilecek sayfa türleri (§16A.1 unsupported
   * kuralı). Verilmezse tüm türler destekli sayılır; dışarıda kalan türdeki
   * kategoriler `unsupported` olur + uyarı üretilir, alt sayfaları üretilmez.
   */
  readonly supportedPageKinds?: readonly WikiPageKind[];
  /**
   * Graph-dışı sınırlı girdi: iş akışı / onboarding / timeline / politika
   * (WP4 / B12). Verilmezse bu sayfalar eskisi gibi dürüst `no_data` kalır.
   */
  readonly extras?: WikiProjectionExtrasInput;
}

/**
 * Giriş extras'ını normalize eder; boş extras "yok" sayılır (kimlik ve
 * içerik extras'sız çağrıyla birebir aynı kalır).
 */
export function resolveWikiExtras(
  input: WikiProjectionExtrasInput | undefined,
): { readonly extras: WikiProjectionExtras | undefined; readonly digest: string | undefined } {
  if (input === undefined) return { extras: undefined, digest: undefined };
  const extras = parseWikiProjectionExtras(input);
  return isEmptyWikiExtras(extras)
    ? { extras: undefined, digest: undefined }
    : { extras, digest: wikiExtrasDigest(extras) };
}

const BuiltAtSchema = z.iso.datetime();
const SupportedKindsSchema = z.array(WikiPageKindSchema);

/**
 * GraphSnapshot → WikiSnapshot deterministik projeksiyon. Ayrıntılı sözleşme
 * kuralları modül başlığında belgelenmiştir (TŞ §16A.1/§16A.5/§16A.7, K-013).
 */
export function projectWiki(
  graph: SnapshotGraph,
  input: WikiProjectionInput,
): WikiProjection {
  // 1) Girdi savunma katmanı: graph domain şemasından geçmeli.
  const graphParse = SnapshotSchema.safeParse(graph);
  if (!graphParse.success) {
    const detail = graphParse.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new WikiProjectionError(
      "wiki/invalid-graph",
      `GraphSnapshot schema validation failed: ${detail}`,
    );
  }
  const builtAtParse = BuiltAtSchema.safeParse(input.builtAt);
  if (!builtAtParse.success) {
    throw new WikiProjectionError(
      "wiki/invalid-input",
      "builtAt must be an ISO 8601 UTC datetime",
    );
  }
  const revisionRef = input.revisionRef ?? graph.meta.revision.id;
  requireNonEmpty("revisionRef", revisionRef);

  const supportedKinds: ReadonlySet<WikiPageKind> = new Set(
    input.supportedPageKinds === undefined
      ? WikiPageKindSchema.options
      : (() => {
          const kindsParse = SupportedKindsSchema.safeParse(input.supportedPageKinds);
          if (!kindsParse.success) {
            throw new WikiProjectionError(
              "wiki/invalid-input",
              "supportedPageKinds must contain only valid WikiPageKind values",
            );
          }
          return kindsParse.data;
        })(),
  );

  // 2) Yalnızca ready/partial kaynak snapshot projeksiyona girer (TŞ §9).
  const sourceState = graph.meta.state;
  if (sourceState !== "ready" && sourceState !== "partial") {
    throw new WikiProjectionError(
      "wiki/snapshot-not-projectable",
      `Only a ready/partial GraphSnapshot can be projected into a WikiSnapshot; received state: ${sourceState}`,
    );
  }

  // 3) İndeksler: node/edge/kanıt haritaları.
  const ctx: WikiBuildContext = wikiBuildContext(graph);
  const { extras, digest: extrasDigest } = resolveWikiExtras(input.extras);
  const wikiSnapshotId = deriveWikiSnapshotId(graph.meta.id, extrasDigest);

  const pages: WikiPage[] = [];
  const sections: WikiPageSection[] = [];

  // 4) Kök kategori sayfaları: taksonomi sırasıyla (§16A.1 ağacı).
  for (const category of WIKI_ROOT_CATEGORIES) {
    const pageId = wikiRootPageIdFor(
      graph.meta.workspaceId,
      category.key,
      category.kind,
    );

    const drafts: WikiSectionDraft[] =
      supportedKinds.has(category.kind)
        ? buildWikiRootCategorySections(ctx, category.kind, extras)
        : wikiUnsupportedRootSections(category.kind);

    const structuralDetail = supportedKinds.has(category.kind)
      ? wikiRootNoDataDetail(ctx, category.kind, extras)
      : undefined;

    const materialized = materializeWikiPage({
      pageId,
      wikiSnapshotId,
      kind: category.kind,
      parentId: null,
      title: category.title,
      slug: category.slug,
      route: `/wiki/${category.slug}`,
      sections: drafts,
      ...(supportedKinds.has(category.kind)
        ? {}
        : {
            coverageOverride: "unsupported" as CoverageStatus,
            coverageDetail: `page kind '${category.kind}' is not supported by this adapter set`,
          }),
      ...(structuralDetail === undefined ? {} : { coverageDetail: structuralDetail }),
    });
    pages.push(materialized.page);
    sections.push(...materialized.sections);
  }

  // 5) Alt sayfalar: kategori kaynaklarından node eşlemesi + slug çakışması çözümü.
  const childPlan = planWikiChildPages(graph, supportedKinds);

  for (const entry of childPlan) {
    const drafts = buildWikiNodePageSections(ctx, entry.kind, entry.node);
    const materialized = materializeWikiPage({
      pageId: entry.pageId,
      wikiSnapshotId,
      kind: entry.kind,
      parentId: entry.parentId,
      title: entry.node.qualifiedName,
      slug: entry.slug,
      route: entry.route,
      sections: drafts,
    });
    pages.push(materialized.page);
    sections.push(...materialized.sections);
  }

  // 5b) Politika sayfaları: yalnızca extras.policies'ten (kural kimliği sıralı).
  if (supportedKinds.has("contract")) {
    for (const entry of planWikiPolicyPages(graph.meta.workspaceId, extras)) {
      const materialized = materializeWikiPage({
        pageId: entry.pageId,
        wikiSnapshotId,
        kind: "policy",
        parentId: entry.parentId,
        title: entry.rule.id,
        slug: entry.slug,
        route: entry.route,
        sections: buildWikiPolicyPageSections(
          entry.rule,
          extras?.policies?.sourcePath ?? "",
        ),
      });
      pages.push(materialized.page);
      sections.push(...materialized.sections);
    }
  }

  // 6) Uyarılar: tek noktadan üretilir.
  const warnings = wikiProjectionWarnings(
    pages,
    sections,
    supportedKinds,
    graph.meta.workspaceId,
    wikiChildPageLimitWarnings(graph, supportedKinds),
  );

  // 7) Snapshot üst verisi.
  const snapshot: WikiSnapshot = {
    id: wikiSnapshotId,
    workspaceId: graph.meta.workspaceId,
    graphSnapshotId: graph.meta.id,
    revisionRef,
    status: sourceState,
    builtAt: input.builtAt,
    templateVersion: WIKI_TEMPLATE_VERSION,
  };

  const projection: WikiProjection = {
    snapshot,
    pages,
    sections,
    warnings,
  };

  // 8) Savunma katmanı: bütün projeksiyon şemadan geçmeli.
  const projectionParse = WikiProjectionSchema.safeParse(projection);
  if (!projectionParse.success) {
    const detail = projectionParse.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new WikiProjectionError(
      "wiki/projection-invariant-violation",
      `WikiProjection invariant violation: ${detail}`,
    );
  }

  return deepFreeze(projection);
}
