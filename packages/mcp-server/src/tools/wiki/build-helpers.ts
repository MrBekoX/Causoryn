import { canonicalJson, sha256Hex, utf8Encode } from "@causoryn/domain";
import type {
  SqliteWikiStore,
  WikiFtsDocInput,
  WikiLinkInput,
  WikiPageInput,
  WikiPageSectionInput,
  WikiPageVersionInput,
  WikiSnapshotRead,
} from "@causoryn/storage-sqlite";
import {
  WIKI_TEMPLATE_VERSION,
  type resolveWikiLinks,
  type WikiProjection,
} from "@causoryn/wiki";

import { CausorynToolError } from "../../errors.js";
import type { ServiceDeps } from "../shared/service-deps.js";
import { byString, errorText, runWiki, wikiErrorToToolError } from "./shared.js";

/**
 * Persistence of a wiki projection (WP4): writes pages, sections, links, page
 * versions and the FTS documents of one build into the data root and publishes
 * it. A narrow incremental build copies the section rows of unchanged pages
 * from the previous snapshot instead of rewriting them. Link derivation lives
 * in `link-drafts.ts`.
 */

interface EvidenceRefLike {
  readonly evidenceId: string;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly sourceHash: string;
}

function linkSetHashOf(
  links: readonly {
    readonly id: string;
    readonly kind: string;
    readonly toPageId: string | null;
    readonly resolution: string;
  }[],
): string {
  const payload = [...links]
    .map((link) => ({
      id: link.id,
      kind: link.kind,
      toPageId: link.toPageId,
      resolution: link.resolution,
    }))
    .sort((a, b) => byString(a.id, b.id));
  return sha256Hex(utf8Encode(canonicalJson(payload)));
}

function ftsDocOf(
  page: WikiProjection["pages"][number],
  sections: readonly { readonly generatedMarkdown: string }[],
): WikiFtsDocInput {
  const body = sections
    .map((section) => section.generatedMarkdown)
    .filter((markdown) => markdown.length > 0)
    .join("\n\n");
  return {
    pageId: page.id,
    title: page.title,
    qualifiedSymbol: page.parentId === null ? null : page.title,
    apiRoute: page.kind === "api" ? page.title : null,
    module: page.kind === "module" ? page.title : null,
    tags: null,
    body: body.length > 0 ? body : null,
  };
}

function toWikiPageInput(page: WikiProjection["pages"][number]): WikiPageInput {
  return {
    id: page.id,
    kind: page.kind,
    parentId: page.parentId,
    title: page.title,
    slug: page.slug,
    route: page.route,
    contentHash: page.contentHash,
    freshness: page.freshness,
    coverage:
      page.coverage.detail === undefined
        ? { status: page.coverage.status }
        : { status: page.coverage.status, detail: page.coverage.detail },
  };
}

/**
 * Previously published snapshot to copy unchanged pages from (narrow
 * incremental persist). `preservedPageIds` are the pages the incremental
 * engine proved unchanged; a page is copied only when it is also unchanged in
 * everything its copied rows depend on (see `isUnchangedPage`).
 */
export interface WikiCopyForwardSource {
  readonly read: WikiSnapshotRead;
  readonly preservedPageIds: ReadonlySet<string>;
}

export interface WikiPersistResult {
  readonly published: ReturnType<SqliteWikiStore["publishWiki"]>;
  readonly brokenLinks: number;
  readonly pagesCopiedForward: number;
  readonly linksCopiedForward: number;
}

/**
 * The copied section rows and the FTS document rebuilt from them depend on the
 * content hash AND on the title, kind and parent (the FTS document carries
 * them), so a page is copied only when all four are unchanged.
 */
function isUnchangedPage(
  previous: WikiProjection["pages"][number] | WikiSnapshotRead["pages"][number],
  page: WikiProjection["pages"][number],
): boolean {
  return (
    previous.contentHash === page.contentHash &&
    previous.title === page.title &&
    previous.kind === page.kind &&
    previous.parentId === page.parentId
  );
}

function evidenceRefsKey(refs: readonly EvidenceRefLike[]): string {
  return canonicalJson(
    refs.map((ref) => [ref.evidenceId, ref.relativePath, ref.startLine, ref.endLine, ref.sourceHash]),
  );
}

function sameLinkRow(
  previous: WikiSnapshotRead["links"][number],
  link: {
    readonly toPageId: string | null;
    readonly kind: string;
    readonly resolution: string;
    readonly evidenceRefs: readonly EvidenceRefLike[];
  },
): boolean {
  return (
    previous.toPageId === link.toPageId &&
    previous.kind === link.kind &&
    previous.resolution === link.resolution &&
    evidenceRefsKey(previous.evidenceRefs) === evidenceRefsKey(link.evidenceRefs)
  );
}

function groupByPageId<T extends { readonly pageId: string }>(items: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const list = grouped.get(item.pageId) ?? [];
    list.push(item);
    grouped.set(item.pageId, list);
  }
  return grouped;
}

export function writeAndPublishWikiProjection(options: {
  readonly deps: ServiceDeps;
  readonly wikiStore: SqliteWikiStore;
  readonly workspaceId: string;
  readonly projection: WikiProjection;
  readonly resolution: ReturnType<typeof resolveWikiLinks>;
  readonly builtAt: string;
  readonly copyForward?: WikiCopyForwardSource;
}): WikiPersistResult {
  const { deps, wikiStore, workspaceId, projection, resolution, builtAt, copyForward } = options;
  const sid = runWiki(deps, () =>
    wikiStore.beginWikiBuild({
      workspaceId,
      graphSnapshotId: projection.snapshot.graphSnapshotId,
      revisionRef: projection.snapshot.revisionRef,
      templateVersion: WIKI_TEMPLATE_VERSION,
      createdAt: builtAt,
    }),
  );

  try {
    for (const page of projection.pages) {
      wikiStore.addWikiPage(sid, toWikiPageInput(page));
    }

    const sectionsByPage = groupByPageId(projection.sections);
    const previousPages = new Map(copyForward?.read.pages.map((page) => [page.id, page]));
    const previousSections = groupByPageId(copyForward?.read.sections ?? []);
    const copiedPages = new Set<string>();
    // One FTS document per page, in canonical page order (the order of a full rebuild). The documents of
    // copied pages are rebuilt from their previous sections in memory: copying the rows would scan every
    // retained snapshot's wiki_fts rows once per page (SEC-2).
    const ftsDocs: WikiFtsDocInput[] = [];
    for (const page of projection.pages) {
      const previousPage = previousPages.get(page.id);
      if (
        copyForward !== undefined &&
        previousPage !== undefined &&
        isUnchangedPage(previousPage, page) &&
        copyForward.preservedPageIds.has(page.id)
      ) {
        wikiStore.copyForwardWikiPageSections(sid, copyForward.read.snapshot.id, page.id);
        copiedPages.add(page.id);
        ftsDocs.push(ftsDocOf(page, previousSections.get(page.id) ?? []));
        continue;
      }
      const sections = sectionsByPage.get(page.id) ?? [];
      for (const section of sections) {
        const sectionInput: WikiPageSectionInput = {
          id: section.id,
          pageId: section.pageId,
          sectionKey: section.sectionKey,
          generatedMarkdown: section.generatedMarkdown,
          evidenceRefs: section.evidenceRefs.map((ref) => ({ ...ref })),
          status: section.status,
        };
        wikiStore.addWikiPageSection(sid, sectionInput);
      }
      ftsDocs.push(ftsDocOf(page, sections));
    }

    const previousLinks = new Map(copyForward?.read.links.map((link) => [link.id, link]));
    let linksCopiedForward = 0;
    for (const link of resolution.links) {
      const previousLink = previousLinks.get(link.id);
      if (
        copyForward !== undefined &&
        previousLink !== undefined &&
        copiedPages.has(link.fromPageId) &&
        sameLinkRow(previousLink, link) &&
        wikiStore.copyForwardWikiLink(sid, copyForward.read.snapshot.id, link.id)
      ) {
        linksCopiedForward += 1;
        continue;
      }
      const linkInput: WikiLinkInput = {
        id: link.id,
        fromPageId: link.fromPageId,
        toPageId: link.toPageId,
        kind: link.kind,
        resolution: link.resolution,
        evidenceRefs: link.evidenceRefs.map((ref) => ({ ...ref })),
      };
      wikiStore.addWikiLink(sid, linkInput);
    }

    const linksByPage = new Map<
      string,
      { id: string; kind: string; toPageId: string | null; resolution: string }[]
    >();
    for (const link of resolution.links) {
      const list = linksByPage.get(link.fromPageId) ?? [];
      list.push(link);
      linksByPage.set(link.fromPageId, list);
    }
    for (const page of projection.pages) {
      const pageLinks = linksByPage.get(page.id) ?? [];
      const versionInput: WikiPageVersionInput = {
        pageId: page.id,
        revisionRef: projection.snapshot.revisionRef,
        contentHash: page.contentHash,
        linkSetHash: linkSetHashOf(pageLinks),
        templateVersion: WIKI_TEMPLATE_VERSION,
        coverage: { status: page.coverage.status },
      };
      wikiStore.addWikiPageVersion(sid, versionInput);
    }
    wikiStore.indexWikiFts(sid, ftsDocs);

    const publishStatus = projection.snapshot.status;
    if (publishStatus !== "ready" && publishStatus !== "partial") {
      throw new CausorynToolError(
        "INDEX_NOT_READY",
        `wiki projection cannot be published in state ${publishStatus} (only ready or partial projections are published)`,
      );
    }
    const published = runWiki(deps, () =>
      wikiStore.publishWiki(sid, projection.snapshot.id, publishStatus, deps.clock()),
    );
    return {
      published,
      brokenLinks: resolution.brokenLinkDiagnostics.length,
      pagesCopiedForward: copiedPages.size,
      linksCopiedForward,
    };
  } catch (error) {
    try {
      wikiStore.failWikiBuild(sid, errorText(error));
    } catch (failError) {
      deps.logger(`wiki_build: failWikiBuild failed: ${errorText(failError)}`);
    }
    if (error instanceof CausorynToolError) throw error;
    throw wikiErrorToToolError(error, deps);
  }
}
