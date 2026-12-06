/**
 * WP4 wiki surface — storage slice: published-snapshot listing, bounded
 * retention (prune), per-page version history, CAS annotation delete, alias
 * delete and the narrow incremental copy-forward primitive.
 *
 * No DDL changes: SCHEMA_VERSION stays 6, so the migration proof is "an
 * existing v6 database opens and keeps its rows" (see the last describe).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { SqliteGraphRepository } from "../src/sqlite-repository.js";
import { SqliteWikiStore, WikiStoreError } from "../src/wiki-store.js";

const WS = "ws_wiki_surface";
const WS_OTHER = "ws_wiki_surface_other";
const CREATED_AT = "2026-12-05T09:00:00.000Z";

const openStores: SqliteWikiStore[] = [];

/** Opens a store and tracks it so a failing test still releases the file handle (Windows EPERM). */
function open(dbPath: string): SqliteWikiStore {
  const store = new SqliteWikiStore(dbPath);
  openStores.push(store);
  return store;
}

function withTempDb(action: (dbPath: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "wiki-surface-store-"));
  try {
    action(path.join(dir, "wiki.db"));
  } finally {
    for (const store of openStores.splice(0)) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function registerWorkspaces(dbPath: string): void {
  const graph = new SqliteGraphRepository(dbPath);
  try {
    for (const id of [WS, WS_OTHER]) {
      graph.registerWorkspace({ id, rootPath: dbPath, createdAt: CREATED_AT });
    }
  } finally {
    graph.close();
  }
}

interface PublishOptions {
  readonly workspaceId?: string;
  readonly graphId: string;
  readonly revisionRef?: string;
  readonly builtAt: string;
  readonly pages?: readonly { id: string; title: string; hash: string }[];
}

/** Publishes a small snapshot: root + N child pages, 1 section/page, a PARENT_OF link each, FTS row each. */
function publish(store: SqliteWikiStore, options: PublishOptions): number {
  const workspaceId = options.workspaceId ?? WS;
  const pages = options.pages ?? [
    { id: "page:a", title: "Alpha", hash: "ha" },
    { id: "page:b", title: "Beta", hash: "hb" },
  ];
  const sid = store.beginWikiBuild({
    workspaceId,
    graphSnapshotId: options.graphId,
    revisionRef: options.revisionRef ?? `rev-${options.graphId}`,
    templateVersion: "tpl-test",
    createdAt: options.builtAt,
  });
  store.addWikiPage(sid, {
    id: "page:root",
    kind: "overview",
    parentId: null,
    title: "Overview",
    slug: "overview",
    route: "/wiki/overview",
    contentHash: "hroot",
    freshness: "fresh",
    coverage: { status: "complete" },
  });
  for (const page of pages) {
    store.addWikiPage(sid, {
      id: page.id,
      kind: "module",
      parentId: "page:root",
      title: page.title,
      slug: page.title.toLowerCase(),
      route: `/wiki/projects-modules/${page.title.toLowerCase()}`,
      contentHash: page.hash,
      freshness: "fresh",
      coverage: { status: "complete" },
    });
  }
  for (const page of [{ id: "page:root", title: "Overview", hash: "hroot" }, ...pages]) {
    store.addWikiPageSection(sid, {
      id: `sec:${page.id}`,
      pageId: page.id,
      sectionKey: "summary",
      generatedMarkdown: `body of ${page.title}`,
      evidenceRefs: [],
      status: "ok",
    });
  }
  for (const page of pages) {
    store.addWikiLink(sid, {
      id: `link:root>${page.id}`,
      fromPageId: "page:root",
      toPageId: page.id,
      kind: "PARENT_OF",
      resolution: "heuristic",
      evidenceRefs: [],
    });
  }
  for (const page of [{ id: "page:root", title: "Overview", hash: "hroot" }, ...pages]) {
    store.addWikiPageVersion(sid, {
      pageId: page.id,
      revisionRef: options.revisionRef ?? `rev-${options.graphId}`,
      contentHash: page.hash,
      linkSetHash: `ls-${page.id}`,
      templateVersion: "tpl-test",
      coverage: { status: "complete" },
    });
  }
  store.indexWikiFts(
    sid,
    [{ id: "page:root", title: "Overview" }, ...pages].map((page) => ({
      pageId: page.id,
      title: page.title,
      qualifiedSymbol: null,
      apiRoute: null,
      module: null,
      tags: null,
      body: `body of ${page.title}`,
    })),
  );
  store.publishWiki(sid, `wiki-${options.graphId}`, "ready", options.builtAt);
  return sid;
}

function ftsCount(dbPath: string, wikiSnapshotSid?: number): number {
  const raw = new Database(dbPath);
  try {
    const row =
      wikiSnapshotSid === undefined
        ? raw.prepare("SELECT count(*) AS n FROM wiki_fts").get()
        : raw
            .prepare("SELECT count(*) AS n FROM wiki_fts WHERE wiki_snapshot_sid = ?")
            .get(wikiSnapshotSid);
    return (row as { n: number }).n;
  } finally {
    raw.close();
  }
}

describe("SqliteWikiStore — published snapshot listing", () => {
  it("lists published snapshots newest first with page counts, scoped to the workspace", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      publish(store, { graphId: "g2", builtAt: "2026-12-05T11:00:00.000Z" });
      publish(store, {
        workspaceId: WS_OTHER,
        graphId: "g3",
        builtAt: "2026-12-05T12:00:00.000Z",
      });
      // A failed build must never be listed.
      const failedSid = store.beginWikiBuild({
        workspaceId: WS,
        graphSnapshotId: "g-failed",
        revisionRef: "rev-failed",
        templateVersion: "tpl-test",
        createdAt: "2026-12-05T12:30:00.000Z",
      });
      store.failWikiBuild(failedSid, "boom");

      const list = store.listPublishedWikiSnapshots(WS);
      expect(list.map((entry) => entry.id)).toEqual(["wiki-g2", "wiki-g1"]);
      expect(list[0]).toMatchObject({
        id: "wiki-g2",
        graphSnapshotId: "g2",
        revisionRef: "rev-g2",
        status: "ready",
        builtAt: "2026-12-05T11:00:00.000Z",
        templateVersion: "tpl-test",
        pageCount: 3,
      });
      expect(store.listPublishedWikiSnapshots(WS, 1).map((entry) => entry.id)).toEqual([
        "wiki-g2",
      ]);
      store.close();
    });
  });

  it("rejects a non-positive or oversized limit", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      expect(() => store.listPublishedWikiSnapshots(WS, 0)).toThrow(WikiStoreError);
      expect(() => store.listPublishedWikiSnapshots(WS, 201)).toThrow(WikiStoreError);
      store.close();
    });
  });

  it("finds the newest published snapshot by revisionRef, scoped to the workspace", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      publish(store, { graphId: "g1", revisionRef: "commit-a", builtAt: "2026-12-05T10:00:00.000Z" });
      publish(store, { graphId: "g2", revisionRef: "commit-a", builtAt: "2026-12-05T11:00:00.000Z" });
      publish(store, {
        workspaceId: WS_OTHER,
        graphId: "g3",
        revisionRef: "commit-a",
        builtAt: "2026-12-05T12:00:00.000Z",
      });
      expect(store.findPublishedWikiSnapshotByRevision(WS, "commit-a")?.snapshot.id).toBe(
        "wiki-g2",
      );
      expect(store.findPublishedWikiSnapshotByRevision(WS, "commit-missing")).toBeUndefined();
      store.close();
    });
  });

  it("lists a page's version rows across retained snapshots, newest first", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      publish(store, {
        graphId: "g2",
        builtAt: "2026-12-05T11:00:00.000Z",
        pages: [
          { id: "page:a", title: "Alpha", hash: "ha2" },
          { id: "page:b", title: "Beta", hash: "hb" },
        ],
      });
      const versions = store.listWikiPageVersions(WS, "page:a");
      expect(versions.map((entry) => [entry.wikiSnapshotId, entry.contentHash])).toEqual([
        ["wiki-g2", "ha2"],
        ["wiki-g1", "ha"],
      ]);
      expect(store.listWikiPageVersions(WS_OTHER, "page:a")).toEqual([]);
      store.close();
    });
  });
});

describe("SqliteWikiStore — bounded retention (prune)", () => {
  it("keeps the newest N published snapshots, deletes the rest including FTS rows, never touches other workspaces", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      const sids = [1, 2, 3, 4].map((n) =>
        publish(store, { graphId: `g${String(n)}`, builtAt: `2026-12-05T1${String(n)}:00:00.000Z` }),
      );
      publish(store, {
        workspaceId: WS_OTHER,
        graphId: "gx",
        builtAt: "2026-12-05T18:00:00.000Z",
      });
      expect(ftsCount(dbPath)).toBe(5 * 3);

      const pruned = store.pruneWikiSnapshots(WS, 2);
      expect(pruned).toEqual(["wiki-g2", "wiki-g1"]);
      expect(store.listPublishedWikiSnapshots(WS).map((entry) => entry.id)).toEqual([
        "wiki-g4",
        "wiki-g3",
      ]);
      expect(store.readWikiSnapshot("wiki-g1")).toBeUndefined();
      expect(store.readWikiSnapshot("wiki-gx")).toBeDefined();
      // FTS rows of pruned snapshots are gone (virtual table has no FK cascade).
      expect(ftsCount(dbPath, sids[0])).toBe(0);
      expect(ftsCount(dbPath, sids[1])).toBe(0);
      expect(ftsCount(dbPath, sids[3])).toBe(3);
      expect(ftsCount(dbPath)).toBe(3 * 3);
      // Idempotent.
      expect(store.pruneWikiSnapshots(WS, 2)).toEqual([]);
      store.close();
    });
  });

  it("rejects keep < 1 and keeps every snapshot when below the limit", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      expect(() => store.pruneWikiSnapshots(WS, 0)).toThrow(WikiStoreError);
      expect(store.pruneWikiSnapshots(WS, 5)).toEqual([]);
      expect(store.listPublishedWikiSnapshots(WS)).toHaveLength(1);
      store.close();
    });
  });

  it("also removes failed build rows (and their FTS rows) older than the newest published snapshot", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      const failedSid = store.beginWikiBuild({
        workspaceId: WS,
        graphSnapshotId: "g-failed",
        revisionRef: "rev-f",
        templateVersion: "tpl-test",
        createdAt: "2026-12-05T09:30:00.000Z",
      });
      store.indexWikiFts(failedSid, [{ pageId: "p", title: "t", body: "b" }]);
      store.failWikiBuild(failedSid, "boom");
      publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      store.pruneWikiSnapshots(WS, 5);
      expect(ftsCount(dbPath, failedSid)).toBe(0);
      store.close();
    });
  });
});

describe("SqliteWikiStore — overlay write guards", () => {
  function annotated(dbPath: string): SqliteWikiStore {
    registerWorkspaces(dbPath);
    const store = open(dbPath);
    store.writeAnnotation(WS, {
      id: "note-1",
      stablePageId: "page:a",
      sectionKey: "notes",
      authorKind: "human",
      origin: "human_note",
      body: "hello",
      annotationVersion: 0,
      updatedAt: CREATED_AT,
    });
    return store;
  }

  it("deleteAnnotationIfVersion deletes only when the version matches (one guarded statement)", () => {
    withTempDb((dbPath) => {
      const store = annotated(dbPath);
      try {
        store.deleteAnnotationIfVersion(WS, "note-1", 5);
        throw new Error("expected a conflict");
      } catch (error) {
        expect(error).toBeInstanceOf(WikiStoreError);
        expect((error as WikiStoreError).code).toBe("wiki/annotation-conflict");
      }
      expect(store.getAnnotation(WS, "note-1")).toBeDefined();
      store.deleteAnnotationIfVersion(WS, "note-1", 0);
      expect(store.getAnnotation(WS, "note-1")).toBeUndefined();
      try {
        store.deleteAnnotationIfVersion(WS, "note-1", 0);
        throw new Error("expected not-found");
      } catch (error) {
        expect((error as WikiStoreError).code).toBe("wiki/annotation-not-found");
      }
      store.close();
    });
  });

  it("deleteAnnotationIfVersion cannot delete another workspace's note", () => {
    withTempDb((dbPath) => {
      const store = annotated(dbPath);
      try {
        store.deleteAnnotationIfVersion(WS_OTHER, "note-1", 0);
        throw new Error("expected not-found");
      } catch (error) {
        expect((error as WikiStoreError).code).toBe("wiki/annotation-not-found");
      }
      expect(store.getAnnotation(WS, "note-1")).toBeDefined();
      store.close();
    });
  });

  it("deleteAlias removes exactly one alias row and reports a missing one", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      store.writeAlias(WS, { pageId: "page:a", alias: "old-name", source: "manual" });
      store.writeAlias(WS, { pageId: "page:a", alias: "older-name", source: "manual" });
      store.deleteAlias(WS, "page:a", "old-name");
      expect(store.listAliases(WS).map((entry) => entry.alias)).toEqual(["older-name"]);
      try {
        store.deleteAlias(WS, "page:a", "old-name");
        throw new Error("expected not-found");
      } catch (error) {
        expect((error as WikiStoreError).code).toBe("wiki/alias-not-found");
      }
      store.close();
    });
  });

  // Round 2, item 3: a page id that vanishes again must follow its LATEST successor. The build re-points the
  // existing build-recorded alias with one UPDATE (never delete + insert, so the redirect is never absent).
  it("retargetRenameAlias re-points a build-recorded alias in one step and leaves manual aliases alone", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      store.writeAlias(WS, {
        pageId: "page:a",
        alias: "old-name",
        source: "rename",
        candidateNewPageId: "page:b",
        matchConfidence: 0.9,
      });
      store.writeAlias(WS, { pageId: "page:a", alias: "mine", source: "manual" });

      store.retargetRenameAlias(WS, {
        pageId: "page:a",
        alias: "old-name",
        candidateNewPageId: "page:c",
        matchConfidence: 0.8,
      });
      expect(store.listAliases(WS)).toEqual([
        { pageId: "page:a", alias: "old-name", source: "rename", candidateNewPageId: "page:c", matchConfidence: 0.8 },
        { pageId: "page:a", alias: "mine", source: "manual" },
      ]);

      for (const alias of ["mine", "never-recorded"]) {
        try {
          store.retargetRenameAlias(WS, { pageId: "page:a", alias, candidateNewPageId: "page:d", matchConfidence: 0.9 });
          throw new Error("expected not-found");
        } catch (error) {
          expect((error as WikiStoreError).code).toBe("wiki/alias-not-found");
        }
      }
      try {
        store.retargetRenameAlias(WS_OTHER, {
          pageId: "page:a",
          alias: "old-name",
          candidateNewPageId: "page:d",
          matchConfidence: 0.9,
        });
        throw new Error("expected not-found");
      } catch (error) {
        expect((error as WikiStoreError).code).toBe("wiki/alias-not-found");
      }
      try {
        store.retargetRenameAlias(WS, {
          pageId: "page:a",
          alias: "old-name",
          candidateNewPageId: "page:d",
          matchConfidence: 2,
        });
        throw new Error("expected invalid-field");
      } catch (error) {
        expect((error as WikiStoreError).code).toBe("wiki/invalid-field");
      }
      expect(store.listAliases(WS)[0]).toMatchObject({ candidateNewPageId: "page:c", matchConfidence: 0.8 });
      store.close();
    });
  });
});

describe("SqliteWikiStore — copyForwardWikiPageSections (narrow incremental persist)", () => {
  // Changed in fix round 1 (SEC-2, CC-4): the primitive copies ONLY section rows. It used to copy the FTS
  // row (a full scan of every retained snapshot's wiki_fts rows per page: UNINDEXED columns have no index)
  // and a per-page link set nothing used; the caller re-indexes FTS in one call and copies links one by one.
  it("copies a page's section rows only (no FTS row, no links) from a published snapshot, in append order", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });

      const sid = store.beginWikiBuild({
        workspaceId: WS,
        graphSnapshotId: "g2",
        revisionRef: "rev-g2",
        templateVersion: "tpl-test",
        createdAt: "2026-12-05T11:00:00.000Z",
      });
      for (const [id, title, parent] of [
        ["page:root", "Overview", null],
        ["page:a", "Alpha", "page:root"],
        ["page:b", "Beta", "page:root"],
      ] as const) {
        store.addWikiPage(sid, {
          id,
          kind: parent === null ? "overview" : "module",
          parentId: parent,
          title,
          slug: title.toLowerCase(),
          route: `/wiki/${title.toLowerCase()}`,
          contentHash: id === "page:root" ? "hroot" : id === "page:a" ? "ha" : "hb",
          freshness: "fresh",
          coverage: { status: "complete" },
        });
      }
      expect(store.copyForwardWikiPageSections(sid, "wiki-g1", "page:a")).toBe(1);
      expect(store.copyForwardWikiPageSections(sid, "wiki-g1", "page:root")).toBe(1);
      store.addWikiPageSection(sid, {
        id: "sec:page:b",
        pageId: "page:b",
        sectionKey: "summary",
        generatedMarkdown: "body of Beta",
        evidenceRefs: [],
        status: "ok",
      });
      store.publishWiki(sid, "wiki-g2", "ready", "2026-12-05T11:00:00.000Z");

      const read = store.readWikiSnapshot("wiki-g2");
      expect(read?.sections.map((section) => section.pageId)).toEqual([
        "page:a",
        "page:root",
        "page:b",
      ]);
      // Sections only: neither the outgoing links of page:root nor any FTS row come along.
      expect(read?.links).toEqual([]);
      expect(ftsCount(dbPath, sid)).toBe(0);
      store.close();
    });
  });

  it("copies single links in caller order after the sections", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      const sid = store.beginWikiBuild({
        workspaceId: WS,
        graphSnapshotId: "g2",
        revisionRef: "rev-g2",
        templateVersion: "tpl-test",
        createdAt: "2026-12-05T11:00:00.000Z",
      });
      for (const [id, title, parent] of [
        ["page:root", "Overview", null],
        ["page:a", "Alpha", "page:root"],
        ["page:b", "Beta", "page:root"],
      ] as const) {
        store.addWikiPage(sid, {
          id,
          kind: parent === null ? "overview" : "module",
          parentId: parent,
          title,
          slug: title.toLowerCase(),
          route: `/wiki/${title.toLowerCase()}`,
          contentHash: "h",
          freshness: "fresh",
          coverage: { status: "complete" },
        });
      }
      expect(store.copyForwardWikiPageSections(sid, "wiki-g1", "page:root")).toBe(1);
      // Caller order wins: b before a (not the previous snapshot's order).
      expect(store.copyForwardWikiLink(sid, "wiki-g1", "link:root>page:b")).toBe(true);
      expect(store.copyForwardWikiLink(sid, "wiki-g1", "link:root>page:a")).toBe(true);
      expect(store.copyForwardWikiLink(sid, "wiki-g1", "link:missing")).toBe(false);
      store.publishWiki(sid, "wiki-g2", "ready", "2026-12-05T11:00:00.000Z");
      expect(store.readWikiSnapshot("wiki-g2")?.links.map((link) => link.id)).toEqual([
        "link:root>page:b",
        "link:root>page:a",
      ]);
    });
  });

  it("refuses to copy from a snapshot of another workspace or from an unpublished/unknown snapshot", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      publish(store, { workspaceId: WS_OTHER, graphId: "gx", builtAt: "2026-12-05T10:00:00.000Z" });
      const sid = store.beginWikiBuild({
        workspaceId: WS,
        graphSnapshotId: "g2",
        revisionRef: "rev-g2",
        templateVersion: "tpl-test",
        createdAt: "2026-12-05T11:00:00.000Z",
      });
      store.addWikiPage(sid, {
        id: "page:a",
        kind: "module",
        parentId: null,
        title: "Alpha",
        slug: "alpha",
        route: "/wiki/alpha",
        contentHash: "ha",
        freshness: "fresh",
        coverage: { status: "complete" },
      });
      for (const previousId of ["wiki-gx", "wiki-does-not-exist"]) {
        try {
          store.copyForwardWikiPageSections(sid, previousId, "page:a");
          throw new Error("expected refusal");
        } catch (error) {
          expect(error).toBeInstanceOf(WikiStoreError);
          expect((error as WikiStoreError).code).toBe("wiki/unknown-snapshot");
        }
      }
      store.close();
    });
  });

  it("only copies into an active build", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      const publishedSid = publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      try {
        store.copyForwardWikiPageSections(publishedSid, "wiki-g1", "page:a");
        throw new Error("expected refusal");
      } catch (error) {
        expect((error as WikiStoreError).code).toBe("wiki/build-not-active");
      }
      store.close();
    });
  });
});

describe("SqliteWikiStore — lightweight lookups for the annotate tool", () => {
  function note(id: string, pageId: string, sectionKey = "notes") {
    return {
      id,
      stablePageId: pageId,
      sectionKey,
      authorKind: "host_model_proposal" as const,
      origin: "host_model_proposal",
      verified: false,
      body: `body of ${id}`,
      annotationVersion: 0,
      updatedAt: CREATED_AT,
    };
  }

  it("returns the newest published snapshot id and page existence without loading the snapshot", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      expect(store.getLatestPublishedWikiSnapshotId(WS)).toBeUndefined();
      expect(store.latestPublishedWikiHasPage(WS, "page:a")).toBe(false);

      publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      publish(store, {
        graphId: "g2",
        builtAt: "2026-12-05T11:00:00.000Z",
        pages: [{ id: "page:b", title: "Beta", hash: "hb" }],
      });
      publish(store, { workspaceId: WS_OTHER, graphId: "g3", builtAt: "2026-12-05T12:00:00.000Z" });

      expect(store.getLatestPublishedWikiSnapshotId(WS)).toBe("wiki-g2");
      expect(store.getLatestPublishedWikiSnapshotId(WS_OTHER)).toBe("wiki-g3");
      // Only the NEWEST snapshot counts: page:a exists in g1 but not in g2.
      expect(store.latestPublishedWikiHasPage(WS, "page:a")).toBe(false);
      expect(store.latestPublishedWikiHasPage(WS, "page:b")).toBe(true);
      expect(store.latestPublishedWikiHasPage(WS, "page:root")).toBe(true);
      store.close();
    });
  });

  it("lists orphaned annotations (page absent from the newest snapshot) ordered by page, section, id, bounded, with the true total", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const store = open(dbPath);
      expect(store.listOrphanedAnnotations(WS, 10)).toBeUndefined();
      publish(store, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      store.writeAnnotation(WS, note("note-live", "page:a"));
      store.writeAnnotation(WS, note("note-z", "page:zeta-gone"));
      store.writeAnnotation(WS, note("note-b", "page:alpha-gone", "intro"));
      store.writeAnnotation(WS, note("note-a", "page:alpha-gone"));
      store.writeAnnotation(WS_OTHER, note("note-other", "page:other-gone"));

      const all = store.listOrphanedAnnotations(WS, 10);
      expect(all?.total).toBe(3);
      expect(all?.annotations.map((entry) => entry.id)).toEqual(["note-b", "note-a", "note-z"]);

      const bounded = store.listOrphanedAnnotations(WS, 2);
      expect(bounded?.total).toBe(3);
      expect(bounded?.annotations.map((entry) => entry.id)).toEqual(["note-b", "note-a"]);

      try {
        store.listOrphanedAnnotations(WS, 0);
        throw new Error("expected an invalid limit");
      } catch (error) {
        expect((error as WikiStoreError).code).toBe("wiki/invalid-field");
      }
      store.close();
    });
  });
});

describe("SqliteWikiStore — no schema change (migration proof)", () => {
  it("an existing v6 database re-opens with the new store and keeps every row", () => {
    withTempDb((dbPath) => {
      registerWorkspaces(dbPath);
      const first = open(dbPath);
      publish(first, { graphId: "g1", builtAt: "2026-12-05T10:00:00.000Z" });
      first.writeAnnotation(WS, {
        id: "note-1",
        stablePageId: "page:a",
        sectionKey: "notes",
        authorKind: "human",
        body: "kept",
        annotationVersion: 0,
        updatedAt: CREATED_AT,
      });
      first.close();

      const raw = new Database(dbPath);
      const version = raw.pragma("user_version", { simple: true });
      raw.close();
      expect(version).toBe(6);

      const second = open(dbPath);
      expect(second.getLatestPublishedWiki(WS)?.snapshot.id).toBe("wiki-g1");
      expect(second.getAnnotation(WS, "note-1")?.body).toBe("kept");
      second.close();
    });
  });
});
