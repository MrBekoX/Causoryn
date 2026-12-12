import {
  BrokenLinkDiagnosticSchema,
  buildWikiLinkIndex,
  WikiLinkKindSchema,
  WikiLinkSchema,
  WikiPageKindSchema,
  WikiSearchHitSchema,
  WikiSearchResultSchema,
  type WikiSearchFilters,
  type WikiSearchHit,
  type WikiSearchStore,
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
import { resolveWikiSearchSelection } from "./wiki-search-scope.js";

export const WikiSearchInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  query: z.string(),
  snapshotId: z.string().min(1).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
  kinds: z.array(WikiPageKindSchema).optional(),
  scope: z.string().min(1).optional(),
  language: z.string().min(1).optional(),
  revision: z.string().min(1).optional(),
  resolution: z.enum(["verified", "heuristic", "unresolved"]).optional(),
});

export const MAX_WIKI_SEARCH_HIT_EVIDENCE_IDS = 8;

export type BoundedWikiSearchHit = WikiSearchHit & {
  readonly evidenceIdsOmitted?: number;
};

export function capWikiSearchHitEvidence(
  hit: WikiSearchHit,
  maxEvidenceIds: number = MAX_WIKI_SEARCH_HIT_EVIDENCE_IDS,
): BoundedWikiSearchHit {
  if (hit.evidenceIds.length <= maxEvidenceIds) {
    return hit;
  }
  return {
    ...hit,
    evidenceIds: hit.evidenceIds.slice(0, maxEvidenceIds),
    evidenceIdsOmitted: hit.evidenceIds.length - maxEvidenceIds,
  };
}

const BoundedWikiSearchHitSchema = WikiSearchHitSchema.extend({
  evidenceIdsOmitted: z.number().int().positive().optional(),
});

export const WikiSearchDataSchema = WikiSearchResultSchema.extend({
  hits: z.array(BoundedWikiSearchHitSchema),
  stale: z.boolean(),
});

export function wikiSearch(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiSearchInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);

  if (deps.wikiSearch === null) {
    throw new CausorynToolError(
      "INDEX_NOT_READY",
      "no wiki data root is configured (config wiki.dataDbPath is not set); wiki search is unavailable until a WikiSnapshot is built and published",
    );
  }
  const wikiSearchStore: WikiSearchStore = deps.wikiSearch;

  const selection = resolveWikiSearchSelection(deps, workspaceId, input);
  const wiki = selection.wiki;
  const limit = requireLimit(input.limit);

  const filters: WikiSearchFilters = {
    ...(input.kinds === undefined ? {} : { kinds: input.kinds }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
    ...(selection.languagePageIds === undefined ? {} : { pageIds: selection.languagePageIds }),
  };

  const result = runWiki(
    deps,
    () =>
      wikiSearchStore.search({
        workspaceId,
        query: input.query,
        limit,
        wikiSnapshotId: wiki.snapshot.id,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(Object.keys(filters).length === 0 ? {} : { filters }),
      }),
    { snapshotIdGiven: selection.snapshotIdGiven },
  );

  const boundedHits = result.hits.map((hit) => capWikiSearchHitEvidence(hit));

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: result.wikiSnapshotId,
    status: wikiEnvelopeStatus(wiki),
    coverage: null,
    warnings: wikiWarnings(deps, wiki),
    nextCursor: result.nextCursor,
    data: {
      ...result,
      hits: boundedHits,
      stale: wikiStaleOf(deps, wiki),
    },
  });
}

export const WikiGetLinksInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1),
  direction: z.enum(["incoming", "outgoing", "both"]).default("both"),
  linkKinds: z.array(WikiLinkKindSchema).optional(),
  snapshotId: z.string().min(1).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiGetLinksDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  graphSnapshotId: z.string(),
  stale: z.boolean(),
  /** Present when the requested pageId was resolved through a rename alias (heuristic). */
  aliasRedirect: WikiAliasRedirectSchema.optional(),
  pageId: z.string(),
  direction: z.enum(["incoming", "outgoing", "both"]),
  outgoing: z.array(WikiLinkSchema),
  incoming: z.array(WikiLinkSchema),
  brokenLinkDiagnostics: z.array(BrokenLinkDiagnosticSchema),
  totalMatching: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});

export function wikiGetLinks(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiGetLinksInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const wiki = requirePublishedWiki(deps, workspaceId, input.snapshotId);
  const limit = requireLimit(input.limit);

  const { page, redirect } = requirePageWithAliasRedirect(deps, workspaceId, wiki, input.pageId);

  const data = runWiki(deps, () => {
    const index = buildWikiLinkIndex(
      wiki.links
        .filter((link) => link.wikiSnapshotId === wiki.snapshot.id)
        .map((link) => ({
          id: link.id,
          wikiSnapshotId: link.wikiSnapshotId,
          fromPageId: link.fromPageId,
          toPageId: link.toPageId,
          kind: link.kind,
          resolution: link.resolution,
          evidenceRefs: link.evidenceRefs.map((ref) => ({ ...ref })),
        })),
    );
    const matchesKind = (link: { kind: string }): boolean =>
      input.linkKinds === undefined || input.linkKinds.includes(link.kind as never);

    const outgoing = index.forwardLinks(page.id).filter(matchesKind);
    const incoming = index.backlinks(page.id).filter(matchesKind);
    const broken = index
      .brokenLinkDiagnostics()
      .filter((diagnostic) => diagnostic.fromPageId === page.id && matchesKind(diagnostic));

    const sideSelected = (side: "outgoing" | "incoming"): boolean =>
      input.direction === "both" || input.direction === side;
    const combined: { side: "outgoing" | "incoming"; link: (typeof outgoing)[number] }[] = [
      ...(sideSelected("outgoing")
        ? outgoing.map((link) => ({ side: "outgoing" as const, link }))
        : []),
      ...(sideSelected("incoming")
        ? incoming.map((link) => ({ side: "incoming" as const, link }))
        : []),
    ];
    const { window, nextCursor } = pageWindow({
      items: combined,
      limit,
      cursor: input.cursor,
    });
    return {
      outgoing: window.filter((entry) => entry.side === "outgoing").map((entry) => entry.link),
      incoming: window.filter((entry) => entry.side === "incoming").map((entry) => entry.link),
      broken,
      totalMatching: combined.length,
      nextCursor,
    };
  });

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
    nextCursor: data.nextCursor,
    data: {
      wikiSnapshotId: wiki.snapshot.id,
      graphSnapshotId: wiki.snapshot.graphSnapshotId,
      stale: wikiStaleOf(deps, wiki),
      ...(redirect === undefined ? {} : { aliasRedirect: redirect }),
      pageId: page.id,
      direction: input.direction,
      outgoing: data.outgoing,
      incoming: data.incoming,
      brokenLinkDiagnostics: data.broken,
      totalMatching: data.totalMatching,
      nextCursor: data.nextCursor,
    },
  });
}
