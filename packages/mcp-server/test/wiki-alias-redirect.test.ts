import { writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  call,
  dataOf,
  errorOf,
  useWikiHarness,
  warningsOf,
  type WikiPair,
} from "./wiki-surface-harness.js";

/**
 * WP4 fix round 1 — C3: rename aliases must DO something. A pageId that is
 * not part of the snapshot is resolved through the stored rename aliases
 * (`candidateNewPageId`) by wiki_get_page and wiki_get_links; the answer is
 * the target page plus an "alias redirect (confidence …)" warning, and it is
 * always a heuristic candidate, never verified.
 *
 * Evidence: TŞ v2.1 §16A.1 (rename → alias, never a silent mapping).
 */

const harness = useWikiHarness("causoryn-wiki-alias-");

/** Builds a workspace where `alphaHandler` was renamed to `betaHandler`; returns the alias. */
async function renamedWorkspace(): Promise<{
  pair: WikiPair;
  oldPageId: string;
  newPageId: string;
  buildWarnings: string[];
}> {
  const copyRoot = harness.copyFixture("rename-copy");
  const target = path.join(copyRoot, "src", "routes", "rename-me.ts");
  const helper = "function helper(): string {\n  return \"alpha\";\n}\n";
  writeFileSync(target, `${helper}export function alphaHandler(): string {\n  return helper();\n}\n`, "utf8");
  const pair = await harness.connect({ root: copyRoot });
  pair.context.indexService.runIndex(copyRoot);
  await harness.buildWiki(pair, { mode: "full" });
  writeFileSync(target, `${helper}export function betaHandler(): string {\n  return helper();\n}\n`, "utf8");
  pair.context.indexService.runIndex(copyRoot);
  const second = await harness.buildWiki(pair, { mode: "incremental" });

  const store = pair.context.wikiStore;
  expect(store).not.toBeNull();
  const live = new Set((store?.getLatestPublishedWiki("default")?.pages ?? []).map((page) => page.id));
  const alias = (store?.listAliases("default") ?? []).find(
    (entry) => entry.source === "rename" && entry.candidateNewPageId != null && live.has(entry.candidateNewPageId),
  );
  expect(alias, "the rename must have recorded an alias to a live page").toBeDefined();
  return {
    pair,
    oldPageId: (alias as { pageId: string }).pageId,
    newPageId: String((alias as { candidateNewPageId: string | null }).candidateNewPageId),
    buildWarnings: second.warnings as string[],
  };
}

describe("wiki alias redirect (C3)", { timeout: 180_000 }, () => {
  it("wiki_get_page resolves a renamed page id to its successor with a heuristic redirect warning", async () => {
    const { pair, oldPageId, newPageId } = await renamedWorkspace();
    const result = await call(pair, "causoryn_wiki_get_page", { pageId: oldPageId });
    const data = dataOf(result);
    expect((data.page as { pageId: string }).pageId).toBe(newPageId);
    expect(data.aliasRedirect).toMatchObject({
      requestedPageId: oldPageId,
      resolvedPageId: newPageId,
      source: "rename",
    });
    const confidence = (data.aliasRedirect as { matchConfidence: number }).matchConfidence;
    expect(confidence).toBeGreaterThan(0);
    expect(confidence).toBeLessThan(1);
    const warning = warningsOf(result).find((message) => message.startsWith("alias redirect (confidence"));
    expect(warning, "an alias redirect warning").toBeDefined();
    expect(warning).toContain(oldPageId);
    expect(warning).toContain(newPageId);
    expect(warning).toContain("not verified");
  });

  it("the build warning says exactly what the recorded aliases do", async () => {
    const { buildWarnings } = await renamedWorkspace();
    const warning = buildWarnings.find((message) => message.includes("alias redirect candidates"));
    expect(warning, "build warning about recorded rename aliases").toBeDefined();
    expect(warning).toContain("causoryn_wiki_get_page");
    expect(warning).toContain("causoryn_wiki_get_links");
    expect(warning).toContain("not verified");
    expect(warning).not.toContain("links that use them resolve");
  });

  it("wiki_get_links resolves it the same way and reports the resolved page id", async () => {
    const { pair, oldPageId, newPageId } = await renamedWorkspace();
    const result = await call(pair, "causoryn_wiki_get_links", { pageId: oldPageId });
    const data = dataOf(result);
    expect(data.pageId).toBe(newPageId);
    expect(data.aliasRedirect).toMatchObject({ requestedPageId: oldPageId, resolvedPageId: newPageId });
    expect(warningsOf(result).some((message) => message.startsWith("alias redirect (confidence"))).toBe(true);
  });

  it("never redirects a page that exists, an unknown id, a manual alias, or a candidate that is gone", async () => {
    const { pair, newPageId } = await renamedWorkspace();
    const direct = await call(pair, "causoryn_wiki_get_page", { pageId: newPageId });
    expect(dataOf(direct).aliasRedirect).toBeUndefined();
    expect(warningsOf(direct).some((message) => message.startsWith("alias redirect"))).toBe(false);

    expect(errorOf(await call(pair, "causoryn_wiki_get_page", { pageId: "page:never-existed" })).code).toBe(
      "WIKI_PAGE_NOT_FOUND",
    );

    const store = pair.context.wikiStore;
    store?.writeAlias("default", { pageId: "page:manual-only", alias: "manual-name", source: "manual" });
    expect(errorOf(await call(pair, "causoryn_wiki_get_page", { pageId: "page:manual-only" })).code).toBe(
      "WIKI_PAGE_NOT_FOUND",
    );

    store?.writeAlias("default", {
      pageId: "page:stale-rename",
      alias: "stale",
      source: "rename",
      candidateNewPageId: "page:also-gone",
      matchConfidence: 0.9,
    });
    expect(errorOf(await call(pair, "causoryn_wiki_get_links", { pageId: "page:stale-rename" })).code).toBe(
      "WIKI_PAGE_NOT_FOUND",
    );
  });

  it("picks the most confident candidate deterministically when several aliases exist", async () => {
    const { pair, newPageId } = await renamedWorkspace();
    const store = pair.context.wikiStore;
    store?.writeAlias("default", {
      pageId: "page:ambiguous-old",
      alias: "ambiguous-a",
      source: "rename",
      candidateNewPageId: newPageId,
      matchConfidence: 0.6,
    });
    const overview = dataOf(await call(pair, "causoryn_wiki_get_tree", { limit: 5 })).nodes as { pageId: string }[];
    const other = overview[0]?.pageId as string;
    store?.writeAlias("default", {
      pageId: "page:ambiguous-old",
      alias: "ambiguous-b",
      source: "rename",
      candidateNewPageId: other,
      matchConfidence: 0.8,
    });
    const first = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId: "page:ambiguous-old" }));
    expect((first.page as { pageId: string }).pageId).toBe(other);
    expect((first.aliasRedirect as { matchConfidence: number }).matchConfidence).toBe(0.8);
  });

  it("remove_alias refuses a build-recorded rename alias, so a host cannot silently drop a redirect (round 2, item 1)", async () => {
    const { pair, oldPageId, newPageId } = await renamedWorkspace();
    const store = pair.context.wikiStore;
    const rename = (store?.listAliases("default") ?? []).find(
      (entry) => entry.pageId === oldPageId && entry.source === "rename",
    );
    expect(rename).toBeDefined();

    const refused = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_alias",
        userApproved: true,
        pageId: oldPageId,
        alias: (rename as { alias: string }).alias,
      }),
    );
    expect(refused.code).toBe("INVALID_ARGUMENT");
    expect(refused.message).toContain("rename");
    expect(refused.message).toContain("add_alias");

    const stillThere = (store?.listAliases("default") ?? []).find(
      (entry) => entry.pageId === oldPageId && entry.alias === (rename as { alias: string }).alias,
    );
    expect(stillThere).toMatchObject({ source: "rename", candidateNewPageId: newPageId });
    const redirected = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId: oldPageId }));
    expect(redirected.aliasRedirect).toMatchObject({ requestedPageId: oldPageId, resolvedPageId: newPageId });

    // A manual alias the host added itself stays removable.
    const manual = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_alias",
        userApproved: true,
        pageId: newPageId,
        alias: "my-own-name",
      }),
    );
    expect(manual.changed).toBe(true);
    const removed = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_alias",
        userApproved: true,
        pageId: newPageId,
        alias: "my-own-name",
      }),
    );
    expect(removed.removedAlias).toEqual({ pageId: newPageId, alias: "my-own-name" });
  });

  it("a page id that vanishes again follows its LATEST successor, not the first recorded one (round 2, item 3)", async () => {
    const copyRoot = harness.copyFixture("rename-twice-copy");
    const target = path.join(copyRoot, "src", "routes", "rename-me.ts");
    const helper = "function helper(): string {\n  return \"alpha\";\n}\n";
    const writeHandler = (name: string): void => {
      writeFileSync(target, `${helper}export function ${name}(): string {\n  return helper();\n}\n`, "utf8");
    };
    writeHandler("alphaHandler");
    const pair = await harness.connect({ root: copyRoot });
    pair.context.indexService.runIndex(copyRoot);
    await harness.buildWiki(pair, { mode: "full" });
    const rebuildAs = async (name: string): Promise<void> => {
      writeHandler(name);
      pair.context.indexService.runIndex(copyRoot);
      await harness.buildWiki(pair, { mode: "incremental" });
    };
    const store = pair.context.wikiStore;
    expect(store).not.toBeNull();
    const livePageIds = (): Set<string> =>
      new Set((store?.getLatestPublishedWiki("default")?.pages ?? []).map((page) => page.id));

    await rebuildAs("betaHandler"); // alpha -> beta
    const first = (store?.listAliases("default") ?? []).find(
      (entry) => entry.source === "rename" && entry.candidateNewPageId != null && livePageIds().has(entry.candidateNewPageId),
    );
    expect(first, "the first rename must be recorded").toBeDefined();
    const alphaPageId = (first as { pageId: string }).pageId;

    await rebuildAs("alphaHandler"); // beta -> alpha: the old page id is back
    expect(livePageIds().has(alphaPageId), "the first page id is live again").toBe(true);
    await rebuildAs("gammaHandler"); // alpha vanishes AGAIN, now with a different successor
    expect(livePageIds().has(alphaPageId), "the first page id vanished again").toBe(false);

    const hits = dataOf(await call(pair, "causoryn_wiki_search", { query: "gammaHandler", limit: 50 }))
      .hits as { pageId: string; kind: string }[];
    const gammaPageId = (hits.find((hit) => hit.kind === "symbol") as { pageId: string }).pageId;
    expect(gammaPageId).not.toBe(alphaPageId);

    const rows = (store?.listAliases("default") ?? []).filter(
      (entry) => entry.pageId === alphaPageId && entry.source === "rename",
    );
    expect(rows.map((row) => row.candidateNewPageId)).toEqual([gammaPageId]);
    const redirected = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId: alphaPageId }));
    expect(redirected.aliasRedirect).toMatchObject({ requestedPageId: alphaPageId, resolvedPageId: gammaPageId });
    expect((redirected.page as { pageId: string }).pageId).toBe(gammaPageId);
  });
});
