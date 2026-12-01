import {
  BrokenLinkDiagnosticSchema,
  buildWikiLinkIndex,
  WikiLinkKindSchema,
  WikiLinkSchema,
  WikiPageKindSchema,
  WikiSearchResultSchema,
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

export const WikiSearchDataSchema = WikiSearchResultSchema.extend({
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

  if (input.kinds !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "the kinds (pageKind) filter is not supported by this tool yet; filter the results by kind on the client side",
    );
  }
  if (input.scope !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `a scoped search is not supported by this tool (${input.scope})`,
    );
  }
  if (input.language !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `the language filter is not supported by this tool yet (${input.language})`,
    );
  }
  if (input.revision !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `the revision filter is not supported by this tool yet (${input.revision}); use snapshotId to select a wiki snapshot`,
    );
  }
  if (input.resolution !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `the resolution filter is not supported by this tool yet (${input.resolution})`,
    );
  }

  const wiki = requirePublishedWiki(deps, workspaceId, input.snapshotId);
  const limit = requireLimit(input.limit);

  const result = runWiki(
    deps,
    () =>
      wikiSearchStore.search({
        workspaceId,
        query: input.query,
        limit,
        ...(input.snapshotId === undefined ? {} : { wikiSnapshotId: input.snapshotId }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      }),
    { snapshotIdGiven: input.snapshotId !== undefined },
  );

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

  const page = wiki.pages.find(
    (entry) => entry.id === input.pageId && entry.wikiSnapshotId === wiki.snapshot.id,
  );
  if (page === undefined) {
    throw new CausorynToolError(
      "WIKI_PAGE_NOT_FOUND",
      `wiki page not found in this WikiSnapshot: ${input.pageId}; use pageId values from wiki_get_tree output`,
    );
  }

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
    warnings: wikiWarnings(deps, wiki),
    nextCursor: data.nextCursor,
    data: {
      wikiSnapshotId: wiki.snapshot.id,
      graphSnapshotId: wiki.snapshot.graphSnapshotId,
      stale: wikiStaleOf(deps, wiki),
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
