import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SqliteGraphRepository, SqliteWikiStore, type WikiPageInput } from "@causoryn/storage-sqlite";

import {
  WikiSearchError,
  WikiSearchStore,
  normalizeWikiSearchScope,
  type WikiSearchFilters,
} from "../src/index.js";

/**
 * WP4 — wiki_search filtreleri (kinds, scope, resolution, pageIds).
 * `language` ve `revision` çağıran katmanda (mcp-server) pageIds /
 * wikiSnapshotId'ye çevrilir; burada pageIds süzmesi ve süzgeç semantiği
 * kanıtlanır. TŞ v2.1 §16A.3 (arama), K-013 #5 (limit/cursor).
 */

const WS = "ws_search_filters";
const BUILT_AT = "2026-12-05T09:05:00.000Z";

let tempRoot: string;
let dbPath: string;
let db: Database.Database;
let search: WikiSearchStore;

function page(id: string, kind: WikiPageInput["kind"], title: string): WikiPageInput {
  return {
    id,
    kind,
    parentId: null,
    title,
    slug: id,
    route: `/wiki/${id}`,
    contentHash: `h-${id}`,
    freshness: "fresh",
    coverage: { status: "complete" },
  };
}

beforeEach(() => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "causoryn-wiki-search-filters-"));
  dbPath = path.join(tempRoot, "wiki.db");
  const graph = new SqliteGraphRepository(dbPath);
  graph.registerWorkspace({ id: WS, rootPath: tempRoot, createdAt: BUILT_AT });
  graph.close();
  const store = new SqliteWikiStore(dbPath);
  const sid = store.beginWikiBuild({
    workspaceId: WS,
    graphSnapshotId: "g1",
    revisionRef: "rev-1",
    templateVersion: "tpl",
    createdAt: BUILT_AT,
  });
  const pages: [WikiPageInput, string][] = [
    [page("p-orders-module", "module", "Orders module"), "src/orders/a.ts"],
    [page("p-orders-api", "api", "POST orders"), "src/orders/routes.ts"],
    [page("p-billing-module", "module", "Billing orders"), "src/billing/b.ts"],
    [page("p-orders-component", "component", "OrderService orders"), "src/orders-legacy/svc.ts"],
  ];
  for (const [input, evidencePath] of pages) {
    store.addWikiPage(sid, input);
    store.addWikiPageSection(sid, {
      id: `s-${input.id}`,
      pageId: input.id,
      sectionKey: "summary",
      generatedMarkdown: `orders ${input.title}`,
      evidenceRefs: [
        { evidenceId: `e-${input.id}`, relativePath: evidencePath, startLine: 1, endLine: 2, sourceHash: "x" },
      ],
      status: "ok",
    });
  }
  // Structural PARENT_OF link must never count for the resolution filter.
  store.addWikiLink(sid, {
    id: "l-parent",
    fromPageId: "p-orders-module",
    toPageId: "p-orders-component",
    kind: "PARENT_OF",
    resolution: "unresolved",
    evidenceRefs: [],
  });
  store.addWikiLink(sid, {
    id: "l-depends",
    fromPageId: "p-orders-module",
    toPageId: "p-billing-module",
    kind: "DEPENDS_ON",
    resolution: "heuristic",
    evidenceRefs: [],
  });
  store.addWikiLink(sid, {
    id: "l-calls",
    fromPageId: "p-orders-api",
    toPageId: "p-orders-component",
    kind: "CALLS",
    resolution: "verified",
    evidenceRefs: [
      { evidenceId: "e-calls", relativePath: "src/orders/routes.ts", startLine: 3, endLine: 4, sourceHash: "x" },
    ],
  });
  store.indexWikiFts(
    sid,
    pages.map(([input]) => ({
      pageId: input.id,
      title: input.title,
      qualifiedSymbol: null,
      apiRoute: null,
      module: null,
      tags: null,
      body: `orders ${input.title}`,
    })),
  );
  store.publishWiki(sid, "wiki-filters-1", "ready", BUILT_AT);
  store.close();
  db = new Database(dbPath, { readonly: true });
  search = new WikiSearchStore(db);
});

afterEach(() => {
  db.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

function ids(filters: WikiSearchFilters | undefined): string[] {
  const result = search.search({
    workspaceId: WS,
    query: "orders",
    ...(filters === undefined ? {} : { filters }),
  });
  return result.hits.map((hit) => hit.pageId).sort();
}

describe("wiki search filter cost (SEC-8)", () => {
  it("reads the section evidence of a snapshot once, not on every scoped search", () => {
    const prepare = vi.spyOn(db, "prepare");
    const evidenceReads = () => prepare.mock.calls.filter(([sql]) => String(sql).includes("evidence_refs_json")).length;
    // Every search reads the evidence of its result window; three unfiltered searches are the baseline.
    for (let run = 0; run < 3; run += 1) ids(undefined);
    const baseline = evidenceReads();
    prepare.mockClear();
    expect(ids({ scope: "src/orders" })).toEqual(["p-orders-api", "p-orders-module"]);
    expect(ids({ scope: "src/billing" })).toEqual(["p-billing-module"]);
    expect(ids({ scope: "src/orders-legacy" })).toEqual(["p-orders-component"]);
    const scoped = evidenceReads();
    prepare.mockRestore();
    // Same window reads as the baseline plus exactly ONE read of the snapshot's evidence for all three scopes.
    expect(scoped).toBe(baseline + 1);
  });

  it("keeps the cached evidence per snapshot: another snapshot with other evidence paths is not answered from it", () => {
    const writer = new SqliteWikiStore(dbPath);
    const sid = writer.beginWikiBuild({
      workspaceId: WS,
      graphSnapshotId: "g2",
      revisionRef: "rev-2",
      templateVersion: "tpl",
      createdAt: BUILT_AT,
    });
    writer.addWikiPage(sid, page("p-orders-module", "module", "Orders module"));
    writer.addWikiPageSection(sid, {
      id: "s2-p-orders-module",
      pageId: "p-orders-module",
      sectionKey: "summary",
      generatedMarkdown: "orders moved to billing",
      evidenceRefs: [{ evidenceId: "e2", relativePath: "src/billing/moved.ts", startLine: 1, endLine: 2, sourceHash: "x" }],
      status: "ok",
    });
    writer.indexWikiFts(sid, [
      { pageId: "p-orders-module", title: "Orders module", qualifiedSymbol: null, apiRoute: null, module: null, tags: null, body: "orders moved to billing" },
    ]);
    writer.publishWiki(sid, "wiki-filters-2", "ready", BUILT_AT);
    writer.close();

    const inSnapshot = (wikiSnapshotId: string, scope: string) =>
      search
        .search({ workspaceId: WS, query: "orders", wikiSnapshotId, filters: { scope } })
        .hits.map((hit) => hit.pageId)
        .sort();
    expect(inSnapshot("wiki-filters-1", "src/billing")).toEqual(["p-billing-module"]);
    expect(inSnapshot("wiki-filters-2", "src/billing")).toEqual(["p-orders-module"]);
    expect(inSnapshot("wiki-filters-1", "src/billing")).toEqual(["p-billing-module"]);
  });
});

describe("wiki search filters", () => {
  it("returns every match without filters and treats an empty filter object as no filter", () => {
    const all = [
      "p-billing-module",
      "p-orders-api",
      "p-orders-component",
      "p-orders-module",
    ];
    expect(ids(undefined)).toEqual(all);
    expect(ids({})).toEqual(all);
  });

  it("kinds keeps only the listed page kinds and totalMatches counts the filtered set", () => {
    expect(ids({ kinds: ["module"] })).toEqual(["p-billing-module", "p-orders-module"]);
    expect(ids({ kinds: ["api", "component"] })).toEqual(["p-orders-api", "p-orders-component"]);
    const result = search.search({ workspaceId: WS, query: "orders", limit: 1, filters: { kinds: ["module"] } });
    expect(result.totalMatches).toBe(2);
    expect(result.hits).toHaveLength(1);
    expect(result.nextCursor).not.toBeNull();
    const next = search.search({
      workspaceId: WS,
      query: "orders",
      limit: 1,
      filters: { kinds: ["module"] },
      cursor: result.nextCursor ?? "",
    });
    expect(next.hits).toHaveLength(1);
    expect(next.hits[0]?.pageId).not.toBe(result.hits[0]?.pageId);
    expect(next.nextCursor).toBeNull();
  });

  it("scope is a path-segment prefix over section evidence files (src/orders must not match src/orders-legacy)", () => {
    expect(ids({ scope: "src/orders" })).toEqual(["p-orders-api", "p-orders-module"]);
    expect(ids({ scope: "./src/billing/" })).toEqual(["p-billing-module"]);
    expect(ids({ scope: "src/orders-legacy" })).toEqual(["p-orders-component"]);
    expect(ids({ scope: "src/nothing" })).toEqual([]);
  });

  it("resolution matches pages with a non-structural link of that resolution (PARENT_OF is ignored)", () => {
    expect(ids({ resolution: "heuristic" })).toEqual(["p-billing-module", "p-orders-module"]);
    expect(ids({ resolution: "verified" })).toEqual(["p-orders-api", "p-orders-component"]);
    // The only unresolved link is the structural PARENT_OF one.
    expect(ids({ resolution: "unresolved" })).toEqual([]);
  });

  it("pageIds restricts to the caller-resolved set and an empty set matches nothing", () => {
    expect(ids({ pageIds: new Set(["p-orders-api", "p-unknown"]) })).toEqual(["p-orders-api"]);
    expect(ids({ pageIds: new Set() })).toEqual([]);
  });

  it("combines filters conjunctively and is deterministic", () => {
    const filters: WikiSearchFilters = { kinds: ["module", "api"], scope: "src/orders", resolution: "heuristic" };
    expect(ids(filters)).toEqual(["p-orders-module"]);
    const first = search.search({ workspaceId: WS, query: "orders", filters });
    const second = search.search({ workspaceId: WS, query: "orders", filters });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("rejects invalid filter values with wiki/invalid-field", () => {
    for (const filters of [
      { kinds: [] },
      { kinds: ["nonsense"] },
      { scope: "../outside" },
      { scope: "/abs/path" },
      { scope: "C:/Windows" },
      { scope: "a//b" },
      { scope: "" },
      { resolution: "maybe" },
    ] as unknown as WikiSearchFilters[]) {
      try {
        search.search({ workspaceId: WS, query: "orders", filters });
        throw new Error(`expected rejection for ${JSON.stringify(filters)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(WikiSearchError);
        expect((error as WikiSearchError).code).toBe("wiki/invalid-field");
      }
    }
    expect(normalizeWikiSearchScope("src\\orders\\")).toBe("src/orders");
  });
});
