import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { SqliteGraphRepository, SqliteWikiStore, type WikiSnapshotRead } from "@causoryn/storage-sqlite";
import {
  WIKI_TEMPLATE_VERSION,
  resolveWikiLinks,
  type WikiLinkDraft,
  type WikiPageKind,
  type WikiProjection,
} from "@causoryn/wiki";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ServiceDeps } from "../src/tools/shared/service-deps.js";
import { writeAndPublishWikiProjection } from "../src/tools/wiki/build-helpers.js";

/**
 * WP4 fix round 1 — narrow incremental persist (SEC-2, C7).
 *
 * SEC-2: copying an unchanged page used to copy its wiki_fts row with one
 * statement per page; wiki_fts keeps page_id / wiki_snapshot_sid UNINDEXED, so
 * every such statement scanned the FTS rows of ALL retained snapshots (about
 * 56 ms per page at 20 snapshots x 2000 pages: minutes for one build). The
 * persist now rebuilds the FTS documents of copied pages from the previous
 * snapshot's sections in memory and indexes everything in one call.
 * C7: a page is copied only when hash, title, kind and parent are unchanged,
 * and the incremental result equals a full rebuild INCLUDING the FTS rows
 * (content, order).
 *
 * Evidence: TŞ v2.1 §16A.5 (incremental == full rebuild), §16A.3 (search).
 */

const WS = "ws_wiki_persist_narrow";
const BUILT_AT = "2026-12-05T09:00:00.000Z";

let tempRoot = "";
const openStores: SqliteWikiStore[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), "causoryn-wiki-persist-"));
});

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

const deps = { logger: (): void => {}, clock: () => BUILT_AT } as unknown as ServiceDeps;

function openStore(name: string): { store: SqliteWikiStore; dbPath: string } {
  const dbPath = path.join(tempRoot, name);
  const graph = new SqliteGraphRepository(dbPath);
  try {
    graph.registerWorkspace({ id: WS, rootPath: dbPath, createdAt: BUILT_AT });
  } finally {
    graph.close();
  }
  const store = new SqliteWikiStore(dbPath);
  openStores.push(store);
  return { store, dbPath };
}

interface PageOverride {
  readonly title?: string;
  readonly kind?: WikiPageKind;
  readonly hash?: string;
  readonly body?: string;
}

interface ProjectionOptions {
  readonly graphId: string;
  readonly pageCount: number;
  readonly overrides?: ReadonlyMap<number, PageOverride>;
}

/** A valid synthetic projection: one root overview plus `pageCount` children with two sections each. */
function projectionOf(options: ProjectionOptions): WikiProjection {
  const snapshotId = `wiki:${options.graphId}`;
  const pages: WikiProjection["pages"][number][] = [
    {
      id: "page:root",
      wikiSnapshotId: snapshotId,
      kind: "overview",
      parentId: null,
      title: "Overview",
      slug: "overview",
      route: "/wiki/overview",
      contentHash: "hash:root",
      freshness: "fresh",
      coverage: { status: "complete" },
    },
  ];
  const sections: WikiProjection["sections"][number][] = [
    {
      id: "section:page:root:summary",
      pageId: "page:root",
      sectionKey: "summary",
      generatedMarkdown: "Overview of the synthetic workspace",
      evidenceRefs: [],
      status: "ok",
    },
  ];
  for (let index = 1; index <= options.pageCount; index += 1) {
    const override = options.overrides?.get(index);
    const id = `page:${String(index)}`;
    const title = override?.title ?? `Item ${String(index)}`;
    pages.push({
      id,
      wikiSnapshotId: snapshotId,
      kind: override?.kind ?? "symbol",
      parentId: "page:root",
      title,
      slug: `item-${String(index)}`,
      route: `/wiki/architecture/item-${String(index)}`,
      contentHash: override?.hash ?? `hash:${String(index)}`,
      freshness: "fresh",
      coverage: { status: "complete" },
    });
    for (const key of ["summary", "details"] as const) {
      sections.push({
        id: `section:${id}:${key}`,
        pageId: id,
        sectionKey: key,
        generatedMarkdown: `${key} of ${title}: ${override?.body ?? "handles requests and returns a response to the caller"} (${String(index)})`,
        evidenceRefs: [],
        status: "ok",
      });
    }
  }
  return {
    snapshot: {
      id: snapshotId,
      workspaceId: WS,
      graphSnapshotId: options.graphId,
      revisionRef: `rev-${options.graphId}`,
      status: "ready",
      builtAt: BUILT_AT,
      templateVersion: WIKI_TEMPLATE_VERSION,
    },
    pages,
    sections,
    warnings: [],
  };
}

function resolutionOf(projection: WikiProjection) {
  const drafts: WikiLinkDraft[] = projection.pages
    .filter((page) => page.parentId !== null)
    .map((page) => ({
      id: `link:root>${page.id}`,
      fromPageId: "page:root",
      toRef: page.id,
      kind: "PARENT_OF" as const,
      resolution: "heuristic" as const,
      evidenceRefs: [],
    }));
  return resolveWikiLinks(drafts, { wikiSnapshotId: projection.snapshot.id, pages: projection.pages });
}

function persist(
  store: SqliteWikiStore,
  projection: WikiProjection,
  copyForward?: { read: WikiSnapshotRead; preservedPageIds: ReadonlySet<string> },
) {
  return writeAndPublishWikiProjection({
    deps,
    wikiStore: store,
    workspaceId: WS,
    projection,
    resolution: resolutionOf(projection),
    builtAt: BUILT_AT,
    ...(copyForward === undefined ? {} : { copyForward }),
  });
}

function readOrFail(store: SqliteWikiStore, wikiSnapshotId: string): WikiSnapshotRead {
  const read = store.readWikiSnapshot(wikiSnapshotId);
  expect(read, wikiSnapshotId).toBeDefined();
  return read as WikiSnapshotRead;
}

interface FtsRow {
  readonly title: string;
  readonly qualified_symbol: string | null;
  readonly api_route: string | null;
  readonly module: string | null;
  readonly tags: string | null;
  readonly body: string | null;
  readonly page_id: string;
}

/** FTS rows of one published snapshot in insertion (rowid) order, the order a search tie-break sees. */
function ftsRowsOf(dbPath: string, wikiSnapshotId: string): FtsRow[] {
  const raw = new Database(dbPath, { readonly: true });
  try {
    return raw
      .prepare(
        `SELECT f.title, f.qualified_symbol, f.api_route, f.module, f.tags, f.body, f.page_id
           FROM wiki_fts f JOIN wiki_snapshots s ON s.sid = f.wiki_snapshot_sid
          WHERE s.id = ? ORDER BY f.rowid`,
      )
      .all(wikiSnapshotId) as FtsRow[];
  } finally {
    raw.close();
  }
}

describe("narrow incremental persist equals a full rebuild, FTS rows included (C7)", { timeout: 60_000 }, () => {
  it("copies unchanged pages, rewrites a page whose title or kind changed under an unchanged hash, and matches a full rebuild row for row", () => {
    const first = openStore("narrow.sqlite");
    const a = projectionOf({ graphId: "g1", pageCount: 6 });
    persist(first.store, a);

    // Page 3: same content hash but a new title; page 4: same hash, same title, new kind; page 5: really changed.
    const overrides = new Map<number, PageOverride>([
      [3, { title: "Renamed Item Three" }],
      [4, { kind: "module" }],
      [5, { hash: "hash:5:changed", body: "now talks to the billing gateway" }],
    ]);
    const b = projectionOf({ graphId: "g2", pageCount: 6, overrides });
    const preserved = new Set(b.pages.map((page) => page.id));
    const narrow = persist(first.store, b, { read: readOrFail(first.store, a.snapshot.id), preservedPageIds: preserved });
    // root + pages 1, 2, 6 are copied; 3 (title), 4 (kind) and 5 (hash) are written fresh.
    expect(narrow.pagesCopiedForward).toBe(4);

    const twin = openStore("full.sqlite");
    persist(twin.store, b);

    const incremental = readOrFail(first.store, b.snapshot.id);
    const full = readOrFail(twin.store, b.snapshot.id);
    const comparable = (read: WikiSnapshotRead) => ({
      pages: read.pages.map((page) => [page.id, page.kind, page.parentId, page.title, page.contentHash]),
      sections: read.sections.map((section) => [section.id, section.pageId, section.sectionKey, section.generatedMarkdown]),
      links: read.links.map((link) => [link.id, link.fromPageId, link.toPageId, link.kind]),
    });
    expect(comparable(incremental)).toEqual(comparable(full));

    const incrementalFts = ftsRowsOf(first.dbPath, b.snapshot.id);
    const fullFts = ftsRowsOf(twin.dbPath, b.snapshot.id);
    expect(incrementalFts).toHaveLength(7);
    expect(incrementalFts).toEqual(fullFts);
    expect(incrementalFts.find((row) => row.page_id === "page:3")?.title).toBe("Renamed Item Three");
    expect(incrementalFts.find((row) => row.page_id === "page:4")?.module).toBe("Item 4");
  });
});

describe("narrow persist cost with a full data root (SEC-2)", { timeout: 300_000 }, () => {
  const RETAINED = 20;
  const PAGES = 2000;
  const CHANGED = 20;
  /** Generous: the fixed path takes a few seconds; the old per-page FTS scan took minutes. */
  const BUDGET_MS = 30_000;

  /** Copies snapshot `sourceSid` into `count` further published snapshots with raw INSERT..SELECT (fast seeding). */
  function seedRetainedSnapshots(dbPath: string, sourceId: string, count: number): void {
    const raw = new Database(dbPath);
    try {
      const source = raw.prepare("SELECT sid FROM wiki_snapshots WHERE id = ?").get(sourceId) as { sid: number };
      const insertSnapshot = raw.prepare(
        `INSERT INTO wiki_snapshots (id, workspace_id, graph_snapshot_id, revision_ref, status, created_at, built_at, template_version)
         SELECT ?, workspace_id, ?, ?, status, created_at, built_at, template_version FROM wiki_snapshots WHERE sid = ?`,
      );
      const copyPages = raw.prepare(
        `INSERT INTO wiki_pages (wiki_snapshot_sid, page_id, kind, parent_id, title, slug, route, content_hash, freshness, coverage_status, coverage_detail, position)
         SELECT ?, page_id, kind, parent_id, title, slug, route, content_hash, freshness, coverage_status, coverage_detail, position
           FROM wiki_pages WHERE wiki_snapshot_sid = ?`,
      );
      const copySections = raw.prepare(
        `INSERT INTO wiki_page_sections (wiki_snapshot_sid, section_id, page_id, section_key, generated_markdown, evidence_refs_json, status, position)
         SELECT ?, section_id, page_id, section_key, generated_markdown, evidence_refs_json, status, position
           FROM wiki_page_sections WHERE wiki_snapshot_sid = ?`,
      );
      const copyFts = raw.prepare(
        `INSERT INTO wiki_fts (title, qualified_symbol, api_route, module, tags, body, page_id, wiki_snapshot_sid)
         SELECT title, qualified_symbol, api_route, module, tags, body, page_id, ?
           FROM wiki_fts WHERE wiki_snapshot_sid = ?`,
      );
      raw.transaction(() => {
        for (let index = 2; index <= count + 1; index += 1) {
          const key = `seed${String(index)}`;
          const inserted = insertSnapshot.run(`wiki:${key}`, key, `rev-${key}`, source.sid);
          const sid = Number(inserted.lastInsertRowid);
          copyPages.run(sid, source.sid);
          copySections.run(sid, source.sid);
          copyFts.run(sid, source.sid);
        }
      })();
    } finally {
      raw.close();
    }
  }

  it("persists 2000 pages (1980 copied) next to 19 retained snapshots in seconds, and the result is still the full rebuild", () => {
    const mine = openStore("perf.sqlite");
    const base = projectionOf({ graphId: "g1", pageCount: PAGES });
    persist(mine.store, base);
    seedRetainedSnapshots(mine.dbPath, base.snapshot.id, RETAINED - 1);

    const overrides = new Map<number, PageOverride>();
    for (let index = 1; index <= CHANGED; index += 1) {
      overrides.set(index * 50, { hash: `hash:${String(index * 50)}:changed`, body: "was rewritten in this build" });
    }
    const next = projectionOf({ graphId: "gnext", pageCount: PAGES, overrides });
    const preserved = new Set(next.pages.map((page) => page.id));
    const previous = readOrFail(mine.store, base.snapshot.id);

    const started = performance.now();
    const result = persist(mine.store, next, { read: previous, preservedPageIds: preserved });
    const elapsed = performance.now() - started;

    expect(result.pagesCopiedForward).toBe(PAGES + 1 - CHANGED);
    expect(elapsed, `narrow persist took ${String(Math.round(elapsed))} ms (budget ${String(BUDGET_MS)} ms)`).toBeLessThan(BUDGET_MS);

    const twin = openStore("perf-full.sqlite");
    persist(twin.store, next);
    expect(ftsRowsOf(mine.dbPath, next.snapshot.id)).toEqual(ftsRowsOf(twin.dbPath, next.snapshot.id));
  });
});
