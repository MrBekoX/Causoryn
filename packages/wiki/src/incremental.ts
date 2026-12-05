import { z } from "zod";

import { WikiProjectionError } from "./errors.js";
import {
  buildWikiPolicyPageSections,
  planWikiPolicyPages,
  WIKI_EXTRAS_ROOT_KINDS,
  wikiRootNoDataDetail,
} from "./extras-sections.js";
import {
  diffWikiGraphs,
  sortedStrings,
  WikiGraphDiffSchema,
  WikiIncrementalBuildReportSchema,
  type WikiGraphDiff,
  type WikiIncrementalBuild,
  type WikiIncrementalBuildReport,
  type WikiIncrementalInput,
} from "./incremental-diff.js";
import {
  groupSectionsByPage,
  previousIntegrityFailure,
  requireValidReport,
  selectAffectedPageIds,
} from "./incremental-integrity.js";
import { deepFreeze } from "./projection-context.js";
import {
  buildWikiNodePageSections,
  buildWikiRootCategorySections,
  deriveWikiSnapshotId,
  materializeWikiPage,
  planWikiChildPages,
  projectWiki,
  resolveWikiExtras,
  wikiBuildContext,
  wikiProjectionWarnings,
  wikiRootPageIdFor,
  wikiUnsupportedRootSections,
} from "./projection.js";
import { wikiChildPageLimitWarnings } from "./projection-plan.js";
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
 * Incremental invalidation — TŞ v2.1 §16A.5 "Canlı güncelleme /
 * dependency-aware invalidation" (madde 4-6) ve §16A.10 İnkremental kabul
 * satırı ("Sadece bir servis değişince etkilenen sayfalar yenilenir,
 * bağımsız sayfa contentHash'i korunur"); wiki/sprint-4.md W6.
 */

export {
  diffWikiGraphs,
  WikiGraphDiffSchema,
  WikiIncrementalBuildReportSchema,
};
export type {
  WikiGraphDiff,
  WikiIncrementalBuild,
  WikiIncrementalBuildReport,
  WikiIncrementalInput,
};

const BuiltAtSchema = z.iso.datetime();
const SupportedKindsSchema = z.array(WikiPageKindSchema);

export function projectWikiIncremental(
  input: WikiIncrementalInput,
): WikiIncrementalBuild {
  // 1) Girdi savunma katmanı.
  const builtAtParse = BuiltAtSchema.safeParse(input.builtAt);
  if (!builtAtParse.success) {
    throw new WikiProjectionError(
      "wiki/invalid-input",
      "builtAt must be an ISO 8601 UTC datetime",
    );
  }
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

  // 2) Yalnızca ready/partial hedef snapshot projeksiyona girer (TŞ §9).
  const nextState = input.nextGraph.meta.state;
  if (nextState !== "ready" && nextState !== "partial") {
    throw new WikiProjectionError(
      "wiki/snapshot-not-projectable",
      `Only a ready/partial GraphSnapshot can be projected into a WikiSnapshot; received state: ${nextState}`,
    );
  }

  // 3) Deterministik graph farkı (her iki graph şema doğrulamasından geçer).
  const diff = diffWikiGraphs(input.previousGraph, input.nextGraph);

  // 4) Fallback gerekçesi + graceful full-rebuild (§16A.5 son paragraf).
  const workspaceId = input.nextGraph.meta.workspaceId;
  const integrityFailure = previousIntegrityFailure(
    input.previous,
    input.previousGraph,
    input.nextGraph,
    supportedKinds,
  );
  const fallbackReason =
    integrityFailure ??
    (diff.configChanged || diff.analyzerChanged
      ? `parser configuration or analyzer fingerprint changed (configHash/analyzerFingerprint); a full rebuild with a reconciliation scan is required (configChanged=${String(diff.configChanged)}, analyzerChanged=${String(diff.analyzerChanged)})`
      : null);
  if (fallbackReason !== null) {
    return fullRebuildFallback(input, diff, fallbackReason);
  }

  const previous = input.previous;
  const { extras, digest: extrasDigest } = resolveWikiExtras(input.extras);
  // Önceki projeksiyon extras'lıydı (kimliği extras'sız türetimden farklı)
  // ama şimdi extras verilmedi: taşınacak extras sayfaları bayat kalırdı.
  if (
    extras === undefined &&
    previous.snapshot.id !== deriveWikiSnapshotId(input.previousGraph.meta.id)
  ) {
    return fullRebuildFallback(
      input,
      diff,
      "previous projection was built with extras (workflow/onboarding/timeline/policy input) but none were provided now; a full rebuild keeps the pages consistent",
    );
  }
  const ctx = wikiBuildContext(input.nextGraph);
  const wikiSnapshotId = deriveWikiSnapshotId(input.nextGraph.meta.id, extrasDigest);
  const revisionRef = input.revisionRef ?? input.nextGraph.meta.revision.id;
  if (revisionRef.trim().length === 0) {
    throw new WikiProjectionError(
      "wiki/invalid-input",
      "revisionRef must not be empty",
    );
  }

  // 5) Deterministik sayfa seçimi (bölüm → sayfa eşlemesi).
  const policyPlan = supportedKinds.has("contract")
    ? planWikiPolicyPages(workspaceId, extras)
    : [];
  const alwaysAffected = new Set<string>(policyPlan.map((entry) => entry.pageId));
  if (extras !== undefined) {
    for (const category of WIKI_ROOT_CATEGORIES) {
      if (supportedKinds.has(category.kind) && WIKI_EXTRAS_ROOT_KINDS.includes(category.kind)) {
        alwaysAffected.add(wikiRootPageIdFor(workspaceId, category.key, category.kind));
      }
    }
  }
  const affected = selectAffectedPageIds(
    input.previousGraph,
    input.nextGraph,
    diff,
    supportedKinds,
    alwaysAffected,
  );

  // 6) Sayfa inşası: seçilenler yeniden üretilir; hash koruması no-op'u belirler.
  const previousPageById = new Map(previous.pages.map((page) => [page.id, page]));
  const previousSectionsByPage = groupSectionsByPage(previous.sections);
  const pages: WikiPage[] = [];
  const sections: WikiPageSection[] = [];
  const regenerated: string[] = [];
  const preserved: string[] = [];

  const pushMaterialized = (
    materialized: { page: WikiPage; sections: readonly WikiPageSection[] },
    previousContentHash: string | undefined,
  ): void => {
    pages.push(materialized.page);
    sections.push(...materialized.sections);
    if (
      previousContentHash === undefined ||
      previousContentHash !== materialized.page.contentHash
    ) {
      regenerated.push(materialized.page.id);
    } else {
      preserved.push(materialized.page.id);
    }
  };

  const pushPreserved = (
    pageId: string,
    identity?: Pick<WikiPage, "parentId" | "title" | "slug" | "route">,
  ): boolean => {
    const previousPage = previousPageById.get(pageId);
    if (previousPage === undefined) return false;
    pages.push({ ...previousPage, wikiSnapshotId, ...identity });
    sections.push(...(previousSectionsByPage.get(pageId) ?? []));
    preserved.push(pageId);
    return true;
  };

  // Kök sayfalar: taksonomi sırasıyla.
  for (const category of WIKI_ROOT_CATEGORIES) {
    const pageId = wikiRootPageIdFor(workspaceId, category.key, category.kind);
    if (!affected.has(pageId)) {
      const carried = pushPreserved(pageId);
      if (!carried) {
        return fullRebuildFallback(
          input,
          diff,
          `root page to preserve is missing from the previous projection: ${pageId}`,
        );
      }
      continue;
    }
    const supported = supportedKinds.has(category.kind);
    const drafts = supported
      ? buildWikiRootCategorySections(ctx, category.kind, extras)
      : wikiUnsupportedRootSections(category.kind);
    const structuralDetail = supported
      ? wikiRootNoDataDetail(ctx, category.kind, extras)
      : undefined;
    pushMaterialized(
      materializeWikiPage({
        pageId,
        wikiSnapshotId,
        kind: category.kind,
        parentId: null,
        title: category.title,
        slug: category.slug,
        route: `/wiki/${category.slug}`,
        sections: drafts,
        ...(supported
          ? {}
          : {
              coverageOverride: "unsupported" as CoverageStatus,
              coverageDetail: `page kind '${category.kind}' is not supported by this adapter set`,
            }),
        ...(structuralDetail === undefined ? {} : { coverageDetail: structuralDetail }),
      }),
      previousPageById.get(pageId)?.contentHash,
    );
  }

  // Alt sayfalar: paylaşılan planlayıcının kanonik sırasıyla.
  for (const entry of planWikiChildPages(input.nextGraph, supportedKinds)) {
    if (!affected.has(entry.pageId)) {
      const carried = pushPreserved(entry.pageId, {
        parentId: entry.parentId,
        title: entry.node.qualifiedName,
        slug: entry.slug,
        route: entry.route,
      });
      if (!carried) {
        return fullRebuildFallback(
          input,
          diff,
          `child page to preserve is missing from the previous projection: ${entry.pageId}`,
        );
      }
      continue;
    }
    const drafts = buildWikiNodePageSections(ctx, entry.kind, entry.node);
    pushMaterialized(
      materializeWikiPage({
        pageId: entry.pageId,
        wikiSnapshotId,
        kind: entry.kind,
        parentId: entry.parentId,
        title: entry.node.qualifiedName,
        slug: entry.slug,
        route: entry.route,
        sections: drafts,
      }),
      previousPageById.get(entry.pageId)?.contentHash,
    );
  }

  // Politika sayfaları: her zaman yeniden hesaplanır (full build ile aynı sıra).
  for (const entry of policyPlan) {
    pushMaterialized(
      materializeWikiPage({
        pageId: entry.pageId,
        wikiSnapshotId,
        kind: "policy",
        parentId: entry.parentId,
        title: entry.rule.id,
        slug: entry.slug,
        route: entry.route,
        sections: buildWikiPolicyPageSections(entry.rule, extras?.policies?.sourcePath ?? ""),
      }),
      previousPageById.get(entry.pageId)?.contentHash,
    );
  }

  // 7) Snapshot üst verisi + uyarılar (full build ile AYNI üretici).
  const snapshot: WikiSnapshot = {
    id: wikiSnapshotId,
    workspaceId,
    graphSnapshotId: input.nextGraph.meta.id,
    revisionRef,
    status: nextState,
    builtAt: input.builtAt,
    templateVersion: WIKI_TEMPLATE_VERSION,
  };
  const projection: WikiProjection = {
    snapshot,
    pages,
    sections,
    warnings: wikiProjectionWarnings(
      pages,
      sections,
      supportedKinds,
      workspaceId,
      wikiChildPageLimitWarnings(input.nextGraph, supportedKinds),
    ),
  };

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

  return deepFreeze({
    projection,
    report: requireValidReport({
      mode: "incremental" as const,
      reason:
        affected.size === 0
          ? "no graph changes; no pages selected (no-op incremental)"
          : `selected ${String(affected.size)} page(s) via the section → page mapping; regenerated ${String(regenerated.length)} under contentHash protection`,
      diff,
      affectedPageIds: sortedStrings(affected),
      regeneratedPageIds: sortedStrings(regenerated),
      preservedPageIds: sortedStrings(preserved),
      warnings: [...projection.warnings],
    }),
  });
}

/**
 * Graceful tam yeniden build: çıktı projectWiki ile birebir (aynı girdi
 * alanları taşınır); uyarı açık — sessiz kısmi sonuç yoktur (§16A.10).
 */
function fullRebuildFallback(
  input: WikiIncrementalInput,
  diff: WikiGraphDiff,
  reason: string,
): WikiIncrementalBuild {
  const projection = projectWiki(input.nextGraph, {
    builtAt: input.builtAt,
    ...(input.revisionRef === undefined ? {} : { revisionRef: input.revisionRef }),
    ...(input.supportedPageKinds === undefined
      ? {}
      : { supportedPageKinds: input.supportedPageKinds }),
    ...(input.extras === undefined ? {} : { extras: input.extras }),
  });
  const previousHashByPageId = new Map(
    input.previous.pages.map((page) => [page.id, page.contentHash]),
  );
  const regenerated: string[] = [];
  const preserved: string[] = [];
  for (const page of projection.pages) {
    const previousHash = previousHashByPageId.get(page.id);
    if (previousHash === undefined || previousHash !== page.contentHash) {
      regenerated.push(page.id);
    } else {
      preserved.push(page.id);
    }
  }
  const warnings = [
    `incremental build not possible → fell back to a full rebuild (full-rebuild): ${reason}`,
    ...projection.warnings,
  ];
  return deepFreeze({
    projection,
    report: requireValidReport({
      mode: "full-rebuild" as const,
      reason,
      diff,
      affectedPageIds: [],
      regeneratedPageIds: sortedStrings(regenerated),
      preservedPageIds: sortedStrings(preserved),
      warnings,
    }),
  });
}
