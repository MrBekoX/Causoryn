import type { WikiPage, WikiSnapshotRead } from "@causoryn/storage-sqlite";
import { z } from "zod";

import { CausorynToolError } from "../../errors.js";
import type { ServiceDeps } from "../shared/service-deps.js";
import { requireWikiStore, runWiki } from "./shared.js";

/**
 * Rename alias redirect for `wiki_get_page` / `wiki_get_links` (WP4, C3).
 *
 * A build that finds a page id that vanished while exactly one new page of the
 * same kind appeared with the same evidence files records a `wiki_aliases`
 * row (source "rename", `candidateNewPageId`, `matchConfidence` < 1; TŞ
 * §16A.1). Without a reader those rows would be write-only. When a caller asks
 * for a page id that is NOT part of the requested snapshot, the stored rename
 * aliases are consulted: the most confident candidate that exists in the
 * snapshot is returned together with a redirect warning. It is a heuristic
 * candidate, never a verified mapping, and a page that exists is never
 * redirected. Single hop, deterministic (confidence desc, then candidate id,
 * then alias text).
 */

export const WikiAliasRedirectSchema = z.strictObject({
  requestedPageId: z.string(),
  resolvedPageId: z.string(),
  matchConfidence: z.number().min(0).max(1),
  source: z.string(),
});
export type WikiAliasRedirect = z.infer<typeof WikiAliasRedirectSchema>;

export interface ResolvedWikiPage {
  readonly page: WikiPage;
  readonly redirect?: WikiAliasRedirect;
}

export function aliasRedirectWarning(redirect: WikiAliasRedirect): string {
  return `alias redirect (confidence ${redirect.matchConfidence.toFixed(2)}): page ${redirect.requestedPageId} is not in this WikiSnapshot; a recorded ${redirect.source} alias points to ${redirect.resolvedPageId}, which is shown instead (heuristic rename candidate, not verified)`;
}

function findAliasRedirect(
  deps: ServiceDeps,
  workspaceId: string,
  wiki: WikiSnapshotRead,
  requestedPageId: string,
): WikiAliasRedirect | undefined {
  const live = new Set(wiki.pages.map((page) => page.id));
  const candidates = requireWikiStore(deps)
    .listAliases(workspaceId)
    .filter(
      (alias) =>
        alias.pageId === requestedPageId &&
        alias.candidateNewPageId !== undefined &&
        alias.candidateNewPageId !== null &&
        live.has(alias.candidateNewPageId),
    )
    .map((alias) => ({
      alias: alias.alias,
      source: alias.source,
      resolvedPageId: String(alias.candidateNewPageId),
      matchConfidence: alias.matchConfidence ?? 0,
    }))
    .sort(
      (a, b) =>
        b.matchConfidence - a.matchConfidence ||
        (a.resolvedPageId < b.resolvedPageId ? -1 : a.resolvedPageId > b.resolvedPageId ? 1 : 0) ||
        (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0),
    );
  const best = candidates[0];
  return best === undefined
    ? undefined
    : {
        requestedPageId,
        resolvedPageId: best.resolvedPageId,
        matchConfidence: best.matchConfidence,
        source: best.source,
      };
}

/**
 * The page `requestedPageId` names in `wiki`, or — only when it is absent —
 * the page a recorded rename alias redirects it to. Throws
 * WIKI_PAGE_NOT_FOUND when neither exists.
 */
export function requirePageWithAliasRedirect(
  deps: ServiceDeps,
  workspaceId: string,
  wiki: WikiSnapshotRead,
  requestedPageId: string,
): ResolvedWikiPage {
  const direct = wiki.pages.find(
    (entry) => entry.id === requestedPageId && entry.wikiSnapshotId === wiki.snapshot.id,
  );
  if (direct !== undefined) return { page: direct };
  const redirect = runWiki(deps, () => findAliasRedirect(deps, workspaceId, wiki, requestedPageId));
  const target =
    redirect === undefined
      ? undefined
      : wiki.pages.find(
          (entry) => entry.id === redirect.resolvedPageId && entry.wikiSnapshotId === wiki.snapshot.id,
        );
  if (redirect === undefined || target === undefined) {
    throw new CausorynToolError(
      "WIKI_PAGE_NOT_FOUND",
      `wiki page not found in this WikiSnapshot: ${requestedPageId}; use pageId values from wiki_get_tree output`,
    );
  }
  return { page: target, redirect };
}
