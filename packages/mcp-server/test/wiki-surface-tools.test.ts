import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CORE_TOOL_NAMES,
  EnvelopeSchema,
  TOOL_NAMES,
  WIKI_TOOL_NAMES,
  createCausorynContext,
  createCausorynMcpServer,
} from "../src/index.js";
import type { CausorynContext } from "../src/index.js";
import { wikiNoteId } from "../src/tools/wiki/index.js";

/**
 * WP4 wiki yüzeyi — notlar/alias (B9), sürüm geçmişi (B11), arama filtreleri.
 *
 * Kanıt: TŞ v2.1 §16A.6 (notlar ayrı onaylı akış; AI önerisi ayrışır;
 * optimistic concurrency), §16A.3 (arama), §16A.4 (versions/diff), §10.1
 * (sabit kodlar WIKI_NOTE_CONFLICT / WIKI_REVISION_NOT_AVAILABLE).
 * Yazma YALNIZCA os.tmpdir() altındaki data-root SQLite dosyasına gider;
 * fixture kopyalanır, örnek fixture'a asla yazılmaz (ADR-008).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");
const FIXED_NOW = "2026-12-05T10:00:00.000Z";

let tempRoot: string;
const open: { close: () => Promise<void> }[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), "causoryn-wiki-surface-"));
});

afterEach(async () => {
  for (const entry of open.splice(0)) await entry.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

interface Pair {
  readonly client: Client;
  readonly context: CausorynContext;
  readonly root: string;
}

async function connect(
  options: { dataRoot?: boolean; root?: string; allowedOutputDirs?: string[] } = {},
): Promise<Pair> {
  const root = options.root ?? FIXTURE_ROOT;
  const context = createCausorynContext(
    {
      workspaceId: "default",
      allowRoots: [root],
      results: { maxNodes: 250, maxSymbols: 100 },
      autoIndex: true,
      ...(options.dataRoot === false
        ? {}
        : { wiki: { dataDbPath: path.join(tempRoot, "wiki-data.sqlite") } }),
      ...(options.allowedOutputDirs === undefined
        ? {}
        : { output: { allowedOutputDirs: options.allowedOutputDirs } }),
    },
    { clock: () => FIXED_NOW },
  );
  const server = createCausorynMcpServer(context, {
    toolProfile: "wiki",
    outputSchemaProfile: "full",
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-wiki-surface", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  open.push({
    close: async () => {
      await client.close();
      await server.close();
      context.close();
    },
  });
  return { client, context, root };
}

async function call(pair: Pair, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await pair.client.callTool({ name, arguments: args })) as CallToolResult;
}

function envelopeOf(result: CallToolResult): Record<string, unknown> {
  expect(result.structuredContent).toBeDefined();
  const parsed = EnvelopeSchema.safeParse(result.structuredContent);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  return (parsed as { success: true; data: Record<string, unknown> }).data;
}

function dataOf(result: CallToolResult): Record<string, unknown> {
  expect(result.isError).toBeFalsy();
  return envelopeOf(result).data as Record<string, unknown>;
}

function errorOf(result: CallToolResult): { code: string; message: string; userAction: string } {
  const envelope = envelopeOf(result);
  expect(envelope.status).toBe("error");
  return envelope.error as { code: string; message: string; userAction: string };
}

async function buildWiki(pair: Pair): Promise<Record<string, unknown>> {
  return dataOf(await call(pair, "causoryn_wiki_build", { mode: "full" }));
}

async function firstPageId(pair: Pair, kind: string): Promise<string> {
  const tree = dataOf(await call(pair, "causoryn_wiki_get_tree", { limit: 200 }));
  const node = (tree.nodes as { pageId: string; kind: string }[]).find((entry) => entry.kind === kind);
  expect(node, `no ${kind} page in the tree`).toBeDefined();
  return (node as { pageId: string }).pageId;
}

describe("wiki surface — tool profile placement", { timeout: 60_000 }, () => {
  it("causoryn_wiki_annotate belongs to the wiki profile only (not core, not full)", () => {
    expect(WIKI_TOOL_NAMES).toContain("causoryn_wiki_annotate");
    expect(CORE_TOOL_NAMES as readonly string[]).not.toContain("causoryn_wiki_annotate");
    expect(TOOL_NAMES as readonly string[]).not.toContain("causoryn_wiki_annotate");
  });

  it("the wiki profile registers the annotate tool and the core profile does not", async () => {
    const pair = await connect();
    const listed = (await pair.client.listTools()).tools.map((tool) => tool.name);
    expect(listed).toContain("causoryn_wiki_annotate");

    const coreContext = createCausorynContext(
      { workspaceId: "default", allowRoots: [FIXTURE_ROOT], autoIndex: true },
      { clock: () => FIXED_NOW },
    );
    const coreServer = createCausorynMcpServer(coreContext, { toolProfile: "core" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const coreClient = new Client({ name: "vitest-core", version: "0.0.0" });
    await coreServer.connect(serverTransport);
    await coreClient.connect(clientTransport);
    open.push({
      close: async () => {
        await coreClient.close();
        await coreServer.close();
        coreContext.close();
      },
    });
    const coreListed = (await coreClient.listTools()).tools.map((tool) => tool.name);
    expect(coreListed).not.toContain("causoryn_wiki_annotate");
  });
});

describe("causoryn_wiki_annotate", { timeout: 90_000 }, () => {
  it("adds a note, is idempotent for the same content, and wiki_get_page renders it as an overlay", async () => {
    const pair = await connect();
    await buildWiki(pair);
    const pageId = await firstPageId(pair, "overview");

    const first = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "Owner: **payments** team <script>alert(1)</script>",
      }),
    );
    expect(first.changed).toBe(true);
    const note = first.note as Record<string, unknown>;
    expect(note.authorKind).toBe("host_model_proposal");
    expect(note.verified).toBe(false);
    expect(note.annotationVersion).toBe(0);
    expect(note.id).toBe(
      wikiNoteId(
        "default",
        pageId,
        "notes",
        "host_model_proposal",
        "Owner: **payments** team <script>alert(1)</script>",
      ),
    );

    const again = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "Owner: **payments** team <script>alert(1)</script>",
      }),
    );
    expect(again.changed).toBe(false);
    expect((again.note as Record<string, unknown>).id).toBe(note.id);

    const page = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId }));
    const annotations = page.annotations as Record<string, unknown>[];
    expect(annotations).toHaveLength(1);
    expect(annotations[0]?.id).toBe(note.id);
    const overlay = String(page.overlayMarkdown);
    expect(overlay).toContain("AI PROPOSAL");
    expect(overlay).not.toContain("<script>");
    expect(String(page.renderedMarkdown)).toContain(overlay);

    const hidden = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId, includeNotes: false }));
    expect(hidden.annotations).toEqual([]);
    expect(hidden.overlayMarkdown).toBe("");
  });

  it("update and remove use optimistic concurrency: a stale expectedVersion is WIKI_NOTE_CONFLICT", async () => {
    const pair = await connect();
    await buildWiki(pair);
    const pageId = await firstPageId(pair, "overview");
    const added = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "first",
      }),
    );
    const noteId = String((added.note as Record<string, unknown>).id);

    const updated = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "update_note",
        userApproved: true,
        noteId,
        expectedVersion: 0,
        body: "second",
      }),
    );
    expect((updated.note as Record<string, unknown>).annotationVersion).toBe(1);
    expect((updated.note as Record<string, unknown>).body).toBe("second");

    const stale = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "update_note",
        userApproved: true,
        noteId,
        expectedVersion: 0,
        body: "third",
      }),
    );
    expect(stale.code).toBe("WIKI_NOTE_CONFLICT");
    expect(stale.userAction).toContain("causoryn_wiki_get_page");

    const staleRemove = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_note",
        userApproved: true,
        noteId,
        expectedVersion: 0,
      }),
    );
    expect(staleRemove.code).toBe("WIKI_NOTE_CONFLICT");

    const removed = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_note",
        userApproved: true,
        noteId,
        expectedVersion: 1,
      }),
    );
    expect(removed.removedNoteId).toBe(noteId);
    const page = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId }));
    expect(page.annotations).toEqual([]);
  });

  it("notes survive a wiki rebuild (overlay is separate from the generated layer)", async () => {
    const pair = await connect();
    await buildWiki(pair);
    const pageId = await firstPageId(pair, "overview");
    dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "kept across rebuilds",
      }),
    );
    dataOf(await call(pair, "causoryn_wiki_build", { mode: "full" }));
    const page = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId }));
    expect((page.annotations as unknown[]).length).toBe(1);
  });

  it("adds and removes aliases; duplicates are idempotent; get_page lists them", async () => {
    const pair = await connect();
    await buildWiki(pair);
    const pageId = await firstPageId(pair, "overview");
    const added = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_alias",
        userApproved: true,
        pageId,
        alias: "  home  ",
      }),
    );
    expect(added.changed).toBe(true);
    expect((added.alias as Record<string, unknown>).alias).toBe("home");
    const repeat = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_alias",
        userApproved: true,
        pageId,
        alias: "home",
      }),
    );
    expect(repeat.changed).toBe(false);
    const page = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId }));
    expect((page.aliases as Record<string, unknown>[]).map((entry) => entry.alias)).toEqual(["home"]);

    dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_alias",
        userApproved: true,
        pageId,
        alias: "home",
      }),
    );
    const after = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId }));
    expect(after.aliases).toEqual([]);
    const missing = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_alias",
        userApproved: true,
        pageId,
        alias: "home",
      }),
    );
    expect(missing.code).toBe("INVALID_ARGUMENT");
  });

  it("validates input: consent literal, sizes, markup-free fields, page existence and data root", async () => {
    const pair = await connect();
    await buildWiki(pair);
    const pageId = await firstPageId(pair, "overview");

    // userApproved is optional in the schema (list_orphans is read-only), so the
    // handler enforces the confirmation flag for every writing action.
    const noConsent = errorOf(
      await call(pair, "causoryn_wiki_annotate", { action: "add_note", pageId, body: "x" }),
    );
    expect(noConsent.code).toBe("INVALID_ARGUMENT");
    expect(noConsent.message).toContain("userApproved");
    const falseConsent = await call(pair, "causoryn_wiki_annotate", {
      action: "add_note",
      userApproved: false,
      pageId,
      body: "x",
    });
    expect(falseConsent.isError).toBe(true);

    const base = { action: "add_note", userApproved: true, pageId } as const;
    expect(errorOf(await call(pair, "causoryn_wiki_annotate", { ...base, body: "  " })).code).toBe(
      "INVALID_ARGUMENT",
    );
    expect(errorOf(await call(pair, "causoryn_wiki_annotate", { ...base, body: "a\u0000b" })).code).toBe(
      "INVALID_ARGUMENT",
    );
    expect(
      errorOf(await call(pair, "causoryn_wiki_annotate", { ...base, body: "ok", sectionKey: "Bad Key" })).code,
    ).toBe("INVALID_ARGUMENT");
    expect(
      errorOf(await call(pair, "causoryn_wiki_annotate", { ...base, pageId: "page:nope", body: "ok" })).code,
    ).toBe("WIKI_PAGE_NOT_FOUND");
    expect(
      errorOf(
        await call(pair, "causoryn_wiki_annotate", {
          action: "add_alias",
          userApproved: true,
          pageId,
          alias: "line\nbreak",
        }),
      ).code,
    ).toBe("INVALID_ARGUMENT");
    expect(
      errorOf(
        await call(pair, "causoryn_wiki_annotate", {
          action: "update_note",
          userApproved: true,
          noteId: "note:x",
          body: "no expected version",
        }),
      ).code,
    ).toBe("INVALID_ARGUMENT");
  });

  it("enforces the per-page note limit with LIMIT_EXCEEDED", async () => {
    const pair = await connect();
    await buildWiki(pair);
    const pageId = await firstPageId(pair, "overview");
    for (let index = 0; index < 50; index += 1) {
      dataOf(
        await call(pair, "causoryn_wiki_annotate", {
          action: "add_note",
          userApproved: true,
          pageId,
          body: `note ${String(index)}`,
        }),
      );
    }
    const over = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "one too many",
      }),
    );
    expect(over.code).toBe("LIMIT_EXCEEDED");
  });

  it("refuses to write without a declared data root (PATH_DENIED)", async () => {
    const pair = await connect({ dataRoot: false });
    const denied = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId: "page:any",
        body: "x",
      }),
    );
    expect(denied.code).toBe("PATH_DENIED");
  });
});

describe("wiki_search filters", { timeout: 90_000 }, () => {
  it("kinds, scope, language and resolution narrow the result deterministically", async () => {
    const pair = await connect();
    await buildWiki(pair);

    const all = dataOf(await call(pair, "causoryn_wiki_search", { query: "orders", limit: 200 }));
    const allHits = all.hits as { kind: string; pageId: string }[];
    expect(allHits.length).toBeGreaterThan(0);

    const kind = allHits[0]?.kind as string;
    const byKind = dataOf(
      await call(pair, "causoryn_wiki_search", { query: "orders", kinds: [kind], limit: 200 }),
    );
    const kindHits = byKind.hits as { kind: string }[];
    expect(kindHits.length).toBeGreaterThan(0);
    expect(kindHits.every((hit) => hit.kind === kind)).toBe(true);
    expect(byKind.totalMatches).toBe(kindHits.length);

    const byScope = dataOf(
      await call(pair, "causoryn_wiki_search", { query: "orders", scope: "src/routes", limit: 200 }),
    );
    const scopeIds = (byScope.hits as { pageId: string }[]).map((hit) => hit.pageId);
    expect(scopeIds.length).toBeGreaterThan(0);
    expect(scopeIds.length).toBeLessThan(allHits.length);

    const byLanguage = dataOf(
      await call(pair, "causoryn_wiki_search", { query: "orders", language: "typescript", limit: 200 }),
    );
    expect((byLanguage.hits as unknown[]).length).toBeGreaterThan(0);
    const noPython = dataOf(
      await call(pair, "causoryn_wiki_search", { query: "orders", language: "python", limit: 200 }),
    );
    expect(noPython.hits).toEqual([]);
    expect(errorOf(await call(pair, "causoryn_wiki_search", { query: "orders", language: "cobol" })).code).toBe(
      "UNSUPPORTED_LANGUAGE",
    );

    const byResolution = dataOf(
      await call(pair, "causoryn_wiki_search", { query: "orders", resolution: "verified", limit: 200 }),
    );
    expect((byResolution.hits as unknown[]).length).toBeLessThanOrEqual(allHits.length);

    const repeat = dataOf(
      await call(pair, "causoryn_wiki_search", { query: "orders", scope: "src/routes", limit: 200 }),
    );
    expect(JSON.stringify(repeat)).toBe(JSON.stringify(byScope));

    expect(
      errorOf(await call(pair, "causoryn_wiki_search", { query: "orders", scope: "../escape" })).code,
    ).toBe("INVALID_ARGUMENT");
  });
});

/** Two retained snapshots: the fixture is copied, built, extended and built again. */
async function twoSnapshots(): Promise<{ pair: Pair; first: string; second: string }> {
  const copyRoot = path.join(tempRoot, "fixture-copy");
  cpSync(FIXTURE_ROOT, copyRoot, { recursive: true });
  const pair = await connect({ root: copyRoot });
  const first = String((await buildWiki(pair)).wikiSnapshotId);
  writeFileSync(
    path.join(copyRoot, "src", "routes", "history-extra.ts"),
    "export function historyExtra(): string {\n  return \"extra\";\n}\n",
    "utf8",
  );
  pair.context.indexService.runIndex(copyRoot);
  const second = String((await buildWiki(pair)).wikiSnapshotId);
  expect(second).not.toBe(first);
  return { pair, first, second };
}

describe("wiki version history over retained snapshots", { timeout: 120_000 }, () => {
  it("get_versions lists every retained snapshot newest first with the retention bound", async () => {
    const { pair, first, second } = await twoSnapshots();
    const versions = dataOf(await call(pair, "causoryn_wiki_get_versions", {}));
    const entries = versions.versions as { wikiSnapshotId: string; latest?: boolean }[];
    expect(entries.map((entry) => entry.wikiSnapshotId)).toEqual([second, first]);
    expect(entries[0]?.latest).toBe(true);
    expect(entries[1]?.latest).toBe(false);
    expect(versions.retention).toEqual({ keepLatest: 20, retained: 2 });

    const overviewId = await firstPageId(pair, "overview");
    const pageVersions = dataOf(await call(pair, "causoryn_wiki_get_versions", { pageId: overviewId }));
    const pageEntries = pageVersions.versions as { wikiSnapshotId: string; contentHash: string }[];
    expect(pageEntries.map((entry) => entry.wikiSnapshotId)).toEqual([second, first]);
    expect(pageEntries.every((entry) => /^[0-9a-f]{64}$/.test(entry.contentHash))).toBe(true);
  });

  it("wiki_diff compares any two retained snapshots and a pruned or unknown id is not available", async () => {
    const { pair, first, second } = await twoSnapshots();
    const diff = dataOf(await call(pair, "causoryn_wiki_diff", { base: first, target: second }));
    expect(diff.baseWikiSnapshotId).toBe(first);
    expect(diff.targetWikiSnapshotId).toBe(second);
    expect((diff.addedPages as string[]).length).toBeGreaterThan(0);

    const neverBuilt = `wiki:${"0".repeat(64)}`;
    const missing = errorOf(await call(pair, "causoryn_wiki_diff", { base: neverBuilt, target: second }));
    expect(missing.code).toBe("WIKI_REVISION_NOT_AVAILABLE");
    expect(missing.userAction).toContain("causoryn_wiki_get_versions");

    const commitLike = errorOf(await call(pair, "causoryn_wiki_diff", { base: "deadbeef1234", target: second }));
    expect(commitLike.code).toBe("WIKI_REVISION_NOT_AVAILABLE");

    const garbage = errorOf(await call(pair, "causoryn_wiki_diff", { base: "not-a-revision", target: second }));
    expect(garbage.code).toBe("INVALID_REVISION");
  });

  it("wiki_search can target a retained snapshot through revision, and rejects a conflicting snapshotId", async () => {
    const { pair, first, second } = await twoSnapshots();
    const old = dataOf(await call(pair, "causoryn_wiki_search", { query: "orders", revision: first }));
    expect(old.wikiSnapshotId).toBe(first);
    const conflict = errorOf(
      await call(pair, "causoryn_wiki_search", { query: "orders", revision: first, snapshotId: second }),
    );
    expect(conflict.code).toBe("INVALID_ARGUMENT");
  });
});

describe("causoryn_export_documentation view=wiki", { timeout: 90_000 }, () => {
  it("exports the published wiki as an offline static site through the output policy, never including notes", async () => {
    const outDir = path.join(tempRoot, "exports");
    mkdirSync(outDir);
    const pair = await connect({ allowedOutputDirs: [outDir] });
    await buildWiki(pair);
    const pageId = await firstPageId(pair, "overview");
    dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "SECRET-NOTE-MARKER must not be exported",
      }),
    );

    const exported = dataOf(
      await call(pair, "causoryn_export_documentation", {
        format: "html",
        view: "wiki",
        outputDir: outDir,
      }),
    );
    expect(exported.view).toBe("wiki");
    expect(exported.atomic).toBe(true);
    const summary = exported.wiki as { files: { relativePath: string; path: string }[]; fileCount: number };
    const relative = summary.files.map((file) => file.relativePath);
    expect(relative).toContain("index.html");
    expect(relative).toContain("markdown/index.md");
    expect(summary.fileCount).toBe(summary.files.length);
    for (const file of summary.files) {
      expect(existsSync(file.path)).toBe(true);
      expect(readFileSync(file.path, "utf8")).not.toContain("SECRET-NOTE-MARKER");
    }
    const html = readFileSync(path.join(outDir, "index.html"), "utf8");
    expect(html).toContain("Content-Security-Policy");

    // The export never touches the workspace and is deterministic.
    const again = dataOf(
      await call(pair, "causoryn_export_documentation", {
        format: "markdown",
        view: "wiki",
        outputDir: outDir,
      }),
    );
    expect(((again.wiki as { files: unknown[] }).files).length).toBe(summary.files.length);
    expect(readFileSync(path.join(outDir, "index.html"), "utf8")).toBe(html);
  });

  it("fails closed: unauthorized directory, no declaration, wrong format, extra arguments, no wiki", async () => {
    const outDir = path.join(tempRoot, "exports");
    const foreign = path.join(tempRoot, "foreign");
    mkdirSync(outDir);
    mkdirSync(foreign);
    const pair = await connect({ allowedOutputDirs: [outDir] });

    const noWiki = errorOf(
      await call(pair, "causoryn_export_documentation", { format: "html", view: "wiki", outputDir: outDir }),
    );
    expect(noWiki.code).toBe("INDEX_NOT_READY");

    await buildWiki(pair);
    expect(
      errorOf(await call(pair, "causoryn_export_documentation", { format: "html", view: "wiki", outputDir: foreign }))
        .code,
    ).toBe("EXPORT_NOT_ALLOWED");
    expect(
      errorOf(await call(pair, "causoryn_export_documentation", { format: "json", view: "wiki", outputDir: outDir }))
        .code,
    ).toBe("INVALID_ARGUMENT");
    expect(
      errorOf(
        await call(pair, "causoryn_export_documentation", {
          format: "html",
          view: "wiki",
          outputDir: outDir,
          fileName: "x.html",
        }),
      ).code,
    ).toBe("INVALID_ARGUMENT");
    expect(existsSync(path.join(foreign, "index.html"))).toBe(false);

    const undeclared = await connect();
    await buildWiki(undeclared);
    expect(
      errorOf(await call(undeclared, "causoryn_export_documentation", { format: "html", view: "wiki", outputDir: outDir }))
        .code,
    ).toBe("EXPORT_NOT_ALLOWED");
  });
});
