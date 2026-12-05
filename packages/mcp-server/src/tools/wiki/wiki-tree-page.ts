import {
  CoverageStatusSchema,
  EvidenceRefSchema,
  FreshnessSchema,
  WikiPageKindSchema,
  WikiPageSectionSchema,
  renderWikiPageWithOverlay,
} from "@causoryn/wiki";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import {
  requireAuthorizedWorkspace,
  type ServiceDeps,
} from "../shared/service-deps.js";
import {
  pageWindow,
  requireLimit,
  requirePublishedWiki,
  requireWikiStore,
  runWiki,
  wikiEnvelopeStatus,
  wikiStaleOf,
  wikiWarnings,
} from "./shared.js";
import {
  aliasRedirectWarning,
  requirePageWithAliasRedirect,
  WikiAliasRedirectSchema,
} from "./wiki-alias-redirect.js";
import {
  loadPageOverlay,
  WikiPageAliasSchema,
  WikiPageNoteSchema,
  type WikiPageOverlay,
} from "./wiki-overlay.js";

export const WikiGetTreeInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
  depth: z.number().int().min(1).max(8).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiTreeNodeSchema = z.strictObject({
  pageId: z.string(),
  kind: WikiPageKindSchema,
  parentId: z.string().nullable(),
  title: z.string(),
  route: z.string(),
  coverage: z.strictObject({ status: CoverageStatusSchema }),
  freshness: FreshnessSchema,
  childCount: z.number().int().nonnegative(),
  depth: z.number().int().positive(),
});

export const WikiGetTreeDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  graphSnapshotId: z.string(),
  stale: z.boolean(),
  nodes: z.array(WikiTreeNodeSchema),
  totalNodes: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});

export function wikiGetTree(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiGetTreeInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const wiki = requirePublishedWiki(deps, workspaceId, input.snapshotId);
  const limit = requireLimit(input.limit);

  const data = runWiki(deps, () => {
    const childCountByParent = new Map<string, number>();
    for (const page of wiki.pages) {
      if (page.parentId === null) continue;
      childCountByParent.set(
        page.parentId,
        (childCountByParent.get(page.parentId) ?? 0) + 1,
      );
    }
    const childrenByParent = new Map<string, string[]>();
    for (const page of wiki.pages) {
      const key = page.parentId ?? "";
      const list = childrenByParent.get(key) ?? [];
      list.push(page.id);
      childrenByParent.set(key, list);
    }
    const pageById = new Map(wiki.pages.map((page) => [page.id, page]));

    let subtreeRoots: string[];
    if (input.parentId === undefined) {
      subtreeRoots = wiki.pages.filter((page) => page.parentId === null).map((page) => page.id);
    } else {
      const root = pageById.get(input.parentId);
      if (root === undefined || root.wikiSnapshotId !== wiki.snapshot.id) {
        throw new CausorynToolError(
          "WIKI_PAGE_NOT_FOUND",
          `parentId not found in this WikiSnapshot: ${input.parentId}`,
        );
      }
      subtreeRoots = [root.id];
    }

    const maxDepth = input.depth ?? Number.MAX_SAFE_INTEGER;
    const ordered: { pageId: string; depth: number }[] = [];
    const visited = new Set<string>();
    const queue: { pageId: string; depth: number }[] = [];
    for (const pageId of subtreeRoots) {
      if (visited.has(pageId)) continue;
      visited.add(pageId);
      queue.push({ pageId, depth: 1 });
    }
    for (let head = 0; head < queue.length; head += 1) {
      const entry = queue[head];
      if (entry === undefined) break;
      if (entry.depth > maxDepth) continue;
      ordered.push(entry);
      if (entry.depth >= maxDepth) continue;
      const children = childrenByParent.get(entry.pageId) ?? [];
      for (const child of [...children].sort()) {
        if (visited.has(child)) continue;
        visited.add(child);
        queue.push({ pageId: child, depth: entry.depth + 1 });
      }
    }

    const nodes = ordered.map((entry) => {
      const page = pageById.get(entry.pageId);
      if (page === undefined) {
        throw new CausorynToolError(
          "INTERNAL_ERROR",
          "wiki tree ordering is inconsistent (page not found)",
        );
      }
      return {
        pageId: page.id,
        kind: page.kind,
        parentId: page.parentId,
        title: page.title,
        route: page.route,
        coverage: { status: page.coverage.status },
        freshness: page.freshness,
        childCount: childCountByParent.get(page.id) ?? 0,
        depth: entry.depth,
      };
    });

    const { window, nextCursor } = pageWindow({ items: nodes, limit, cursor: input.cursor });
    return {
      nodes: window,
      totalNodes: nodes.length,
      nextCursor,
    };
  });

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: wiki.snapshot.id,
    status: wikiEnvelopeStatus(wiki),
    coverage: null,
    warnings: wikiWarnings(deps, wiki),
    nextCursor: data.nextCursor,
    data: {
      wikiSnapshotId: wiki.snapshot.id,
      graphSnapshotId: wiki.snapshot.graphSnapshotId,
      stale: wikiStaleOf(deps, wiki),
      nodes: data.nodes,
      totalNodes: data.totalNodes,
      nextCursor: data.nextCursor,
    },
  });
}

export const WikiGetPageInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1),
  snapshotId: z.string().min(1).optional(),
  sections: z.array(z.string().min(1)).optional(),
  /** Attach the overlay (notes + aliases); default true. */
  includeNotes: z.boolean().optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiGetPageDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  graphSnapshotId: z.string(),
  stale: z.boolean(),
  /** Present when the requested pageId was resolved through a rename alias (heuristic). */
  aliasRedirect: WikiAliasRedirectSchema.optional(),
  page: z.strictObject({
    pageId: z.string(),
    kind: WikiPageKindSchema,
    parentId: z.string().nullable(),
    title: z.string(),
    slug: z.string(),
    route: z.string(),
    contentHash: z.string(),
    freshness: FreshnessSchema,
    coverage: z.strictObject({
      status: CoverageStatusSchema,
      detail: z.string().optional(),
    }),
  }),
  sourceRefs: z.array(EvidenceRefSchema),
  sections: z.array(WikiPageSectionSchema),
  sectionsTotal: z.number().int().nonnegative(),
  /** Notes attached to this page (overlay layer; never part of the generated content). */
  annotations: z.array(WikiPageNoteSchema),
  /** Aliases naming this page or redirecting to it after a rename. */
  aliases: z.array(WikiPageAliasSchema),
  /** Escaped overlay blocks (AI proposals are labelled); empty without notes. */
  overlayMarkdown: z.string(),
  /**
   * Generated markdown of the returned sections composed with the overlay
   * through renderWikiPageWithOverlay; the overlay is appended on the last
   * window only so concatenating windows yields it exactly once.
   */
  renderedMarkdown: z.string(),
  nextCursor: z.string().nullable(),
});

export function wikiGetPage(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiGetPageInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const wiki = requirePublishedWiki(deps, workspaceId, input.snapshotId);
  const limit = requireLimit(input.limit);

  const { page, redirect } = requirePageWithAliasRedirect(deps, workspaceId, wiki, input.pageId);

  const pageSections = wiki.sections.filter((section) => section.pageId === page.id);
  const filteredSections =
    input.sections === undefined
      ? pageSections
      : pageSections.filter((section) => input.sections?.includes(section.sectionKey) === true);

  const sourceRefs = new Map<
    string,
    {
      evidenceId: string;
      relativePath: string;
      startLine: number;
      endLine: number;
      sourceHash: string;
    }
  >();
  for (const section of pageSections) {
    for (const ref of section.evidenceRefs) {
      if (!sourceRefs.has(ref.evidenceId)) {
        sourceRefs.set(ref.evidenceId, { ...ref });
      }
    }
  }
  const orderedSourceRefs = [...sourceRefs.values()].sort((a, b) =>
    a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0,
  );

  const { window, nextCursor } = pageWindow({
    items: filteredSections,
    limit,
    cursor: input.cursor,
  });

  const overlay: WikiPageOverlay =
    input.includeNotes === false || deps.wikiStore === null
      ? { annotations: [], overlayMarkdown: "", aliases: [] }
      : runWiki(deps, () =>
          loadPageOverlay(requireWikiStore(deps), workspaceId, wiki, page.id),
        );
  const generatedMarkdown = window.map((section) => section.generatedMarkdown).join("\n\n");
  const renderedMarkdown = renderWikiPageWithOverlay(
    generatedMarkdown,
    nextCursor === null ? overlay.overlayMarkdown : "",
  );

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: wiki.snapshot.id,
    status: wikiEnvelopeStatus(wiki),
    coverage: null,
    warnings: [
      ...wikiWarnings(deps, wiki),
      ...(redirect === undefined ? [] : [aliasRedirectWarning(redirect)]),
    ],
    nextCursor,
    data: {
      wikiSnapshotId: wiki.snapshot.id,
      graphSnapshotId: wiki.snapshot.graphSnapshotId,
      stale: wikiStaleOf(deps, wiki),
      ...(redirect === undefined ? {} : { aliasRedirect: redirect }),
      page: {
        pageId: page.id,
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
      },
      sourceRefs: orderedSourceRefs,
      sections: window.map((section) => ({
        id: section.id,
        pageId: section.pageId,
        sectionKey: section.sectionKey,
        generatedMarkdown: section.generatedMarkdown,
        evidenceRefs: section.evidenceRefs.map((ref) => ({ ...ref })),
        status: section.status,
      })),
      sectionsTotal: filteredSections.length,
      annotations: [...overlay.annotations],
      aliases: [...overlay.aliases],
      overlayMarkdown: overlay.overlayMarkdown,
      renderedMarkdown,
      nextCursor,
    },
  });
}
