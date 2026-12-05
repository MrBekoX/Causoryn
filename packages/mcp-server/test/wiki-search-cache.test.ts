import { writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { call, dataOf, useWikiHarness } from "./wiki-surface-harness.js";

/**
 * WP4 fix round 1 — SEC-8: the `language` filter used to load the whole backing
 * graph snapshot (every node, edge and evidence row) and rebuild the
 * path-to-language map on EVERY wiki_search call. The page-id set is now kept
 * per (WikiSnapshot id, language): the graph snapshot is read once.
 *
 * Evidence: TŞ v2.1 §16A.3 (search filters), §10.1 (bounded work per call).
 */

const harness = useWikiHarness("causoryn-wiki-search-cache-");

describe("wiki_search language filter cost (SEC-8)", { timeout: 120_000 }, () => {
  it("reads the backing graph snapshot once per snapshot and language, and answers every call the same", async () => {
    const pair = await harness.connect();
    await harness.buildWiki(pair, { mode: "full" });

    const getSnapshot = vi.spyOn(pair.context.repository, "getSnapshot");
    const first = dataOf(await call(pair, "causoryn_wiki_search", { query: "orders", language: "typescript", limit: 200 }));
    const readsAfterFirst = getSnapshot.mock.calls.length;
    expect(readsAfterFirst, "the first call must load the graph to derive the language").toBeGreaterThan(0);

    const second = dataOf(await call(pair, "causoryn_wiki_search", { query: "orders", language: "typescript", limit: 200 }));
    const third = dataOf(await call(pair, "causoryn_wiki_search", { query: "service", language: "typescript", limit: 200 }));
    expect(getSnapshot.mock.calls.length).toBe(readsAfterFirst);
    expect(second.hits).toEqual(first.hits);
    expect((first.hits as unknown[]).length).toBeGreaterThan(0);
    expect(Array.isArray(third.hits)).toBe(true);

    // Another language is a different key: it derives its own set (and does not reuse typescript's).
    const python = dataOf(await call(pair, "causoryn_wiki_search", { query: "orders", language: "python", limit: 200 }));
    expect(python.hits).toEqual([]);
    getSnapshot.mockRestore();
  });

  it("derives the set again for a rebuilt snapshot instead of reusing the previous snapshot's cached set", async () => {
    const copyRoot = harness.copyFixture("language-cache-copy");
    const pair = await harness.connect({ root: copyRoot });
    const firstBuild = await harness.buildWiki(pair, { mode: "full" });
    const getSnapshot = vi.spyOn(pair.context.repository, "getSnapshot");
    dataOf(await call(pair, "causoryn_wiki_search", { query: "orders", language: "typescript", limit: 200 }));
    const readsForFirstSnapshot = getSnapshot.mock.calls.length;

    writeFileSync(
      path.join(copyRoot, "src", "routes", "shipments.ts"),
      'export function createShipmentsRoute(): string {\n  return "shipments";\n}\n',
      "utf8",
    );
    pair.context.indexService.runIndex(copyRoot);
    const secondBuild = await harness.buildWiki(pair, { mode: "incremental" });
    expect(secondBuild.wikiSnapshotId).not.toBe(firstBuild.wikiSnapshotId);
    dataOf(await call(pair, "causoryn_wiki_search", { query: "orders", language: "typescript", limit: 200 }));
    expect(getSnapshot.mock.calls.length).toBeGreaterThan(readsForFirstSnapshot);
    getSnapshot.mockRestore();
  });
});
