import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  EnvelopeSchema,
  createCausorynContext,
  createCausorynMcpServer,
} from "../src/index.js";
import type { CausorynContext } from "../src/index.js";
import { DEFAULT_INDEXED_ADAPTERS } from "../src/composition/index.js";
import { wikiSupportedPageKinds } from "../src/tools/wiki/supported-kinds.js";

/**
 * WP4 wiki build pipeline: generic IMPORTS -> DEPENDS_ON links, graph-derived
 * business_flow/onboarding/policy roots with honest no_data, adapter-derived
 * supported kinds, narrow incremental persist (== full rebuild), snapshot
 * retention and rename aliases.
 *
 * Evidence: TŞ v2.1 §16A.1 (taxonomy, unsupported rule, rename -> alias),
 * §16A.4 (versions), §16A.5 (incremental), §16A.7 (data model).
 * Writes go only to temp data-root SQLite files; the fixture is copied first.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");
const FIXED_NOW = "2026-12-05T10:00:00.000Z";

let tempRoot: string;
const open: { close: () => Promise<void> }[] = [];

beforeEach(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), "causoryn-wiki-build-"));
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

async function connect(options: { root?: string; dbName?: string } = {}): Promise<Pair> {
  const root = options.root ?? FIXTURE_ROOT;
  const context = createCausorynContext(
    {
      workspaceId: "default",
      allowRoots: [root],
      results: { maxNodes: 250, maxSymbols: 100 },
      autoIndex: true,
      wiki: { dataDbPath: path.join(tempRoot, options.dbName ?? "wiki-data.sqlite") },
    },
    { clock: () => FIXED_NOW },
  );
  const server = createCausorynMcpServer(context, {
    toolProfile: "wiki",
    outputSchemaProfile: "full",
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-wiki-build", version: "0.0.0" });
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

function dataOf(result: CallToolResult): Record<string, unknown> {
  expect(result.structuredContent).toBeDefined();
  const parsed = EnvelopeSchema.safeParse(result.structuredContent);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  expect(result.isError).toBeFalsy();
  return (parsed as { success: true; data: { data: Record<string, unknown> } }).data.data;
}

async function build(pair: Pair, mode: "full" | "incremental"): Promise<Record<string, unknown>> {
  return dataOf(await call(pair, "causoryn_wiki_build", { mode }));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function copyFixture(name: string): string {
  const copyRoot = path.join(tempRoot, name);
  cpSync(FIXTURE_ROOT, copyRoot, { recursive: true });
  return copyRoot;
}

function latestWiki(pair: Pair) {
  const store = pair.context.wikiStore;
  expect(store).not.toBeNull();
  const read = store?.getLatestPublishedWiki("default");
  expect(read).toBeDefined();
  return read as NonNullable<typeof read>;
}

interface TreeNode {
  pageId: string;
  kind: string;
  title: string;
  coverage: { status: string };
}

async function treeNodes(pair: Pair): Promise<TreeNode[]> {
  const nodes: TreeNode[] = [];
  let cursor: string | undefined;
  do {
    const page = dataOf(
      await call(pair, "causoryn_wiki_get_tree", { limit: 200, ...(cursor === undefined ? {} : { cursor }) }),
    );
    nodes.push(...(page.nodes as TreeNode[]));
    cursor = (page.nextCursor as string | null) ?? undefined;
  } while (cursor !== undefined);
  return nodes;
}

function rootOf(nodes: readonly TreeNode[], titleStart: string): TreeNode {
  const node = nodes.find((entry) => entry.title.toLowerCase().startsWith(titleStart));
  expect(node, `root ${titleStart}`).toBeDefined();
  return node as TreeNode;
}

describe("wiki build: supported page kinds from adapter capabilities", { timeout: 60_000 }, () => {
  it("derives the kind set from the real adapters and drops api when no present adapter has a framework linker", async () => {
    const pair = await connect();
    const read = pair.context.repository.getLatestPublished("default");
    expect(read).toBeDefined();
    const graph = (read as NonNullable<typeof read>).snapshot;

    const withDefaults = wikiSupportedPageKinds(graph, DEFAULT_INDEXED_ADAPTERS);
    expect(withDefaults).toContain("api");
    expect(withDefaults).toContain("component");

    const linkerless = DEFAULT_INDEXED_ADAPTERS.map((adapter) => ({
      ...adapter,
      levels: { ...adapter.levels, frameworkLinkers: "none" },
    }));
    const without = wikiSupportedPageKinds(graph, linkerless);
    expect(without).not.toContain("api");
    expect(without.length).toBe(withDefaults.length - 1);
    expect(without).toContain("module");
  });
});

describe("wiki build: generic links, component and symbol pages", { timeout: 120_000 }, () => {
  it("file-level IMPORTS edges become DEPENDS_ON wiki links with evidence; component and symbol pages exist", async () => {
    const pair = await connect();
    await build(pair, "full");
    const wiki = latestWiki(pair);

    const kinds = new Set(wiki.pages.map((page) => page.kind));
    expect(kinds.has("component")).toBe(true);
    expect(kinds.has("symbol")).toBe(true);

    const depends = wiki.links.filter((link) => link.kind === "DEPENDS_ON");
    expect(depends.length).toBeGreaterThan(0);
    const pageIds = new Set(wiki.pages.map((page) => page.id));
    for (const link of depends) {
      expect(pageIds.has(link.fromPageId)).toBe(true);
      expect(link.fromPageId).not.toBe(link.toPageId);
      if (link.resolution === "verified") expect(link.evidenceRefs.length).toBeGreaterThan(0);
    }
    // Collapsing is deterministic: no two links share (kind, from, to).
    const keys = wiki.links.map((link) => `${link.kind}|${link.fromPageId}|${String(link.toPageId)}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("two independent builds of the same workspace produce byte-identical pages, sections and links", async () => {
    const first = await connect({ dbName: "a.sqlite" });
    const second = await connect({ dbName: "b.sqlite" });
    await build(first, "full");
    await build(second, "full");
    const a = latestWiki(first);
    const b = latestWiki(second);
    const norm = (read: typeof a) =>
      JSON.stringify({
        pages: read.pages.map((page) => [page.id, page.kind, page.parentId, page.contentHash, page.coverage]),
        sections: read.sections.map((section) => [section.pageId, section.sectionKey, section.generatedMarkdown]),
        links: read.links.map((link) => [link.id, link.kind, link.toPageId, link.resolution, link.evidenceRefs]),
      });
    expect(norm(a)).toBe(norm(b));
  });
});

describe("wiki build: business_flow / onboarding / timeline / policy roots", { timeout: 120_000 }, () => {
  it("derives flows and onboarding from the graph engines and keeps the timeline an honest no_data with its reason", async () => {
    const pair = await connect();
    await build(pair, "full");
    const nodes = await treeNodes(pair);

    const flows = rootOf(nodes, "business flows");
    expect(flows.coverage.status).not.toBe("no_data");
    const onboarding = rootOf(nodes, "onboarding");
    expect(onboarding.coverage.status).not.toBe("no_data");
    const timeline = rootOf(nodes, "architecture timeline");
    expect(timeline.coverage.status).toBe("no_data");

    const timelinePage = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId: timeline.pageId }));
    expect((timelinePage.page as { coverage: { detail?: string } }).coverage.detail).toContain("at least 2");
    const flowPage = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId: flows.pageId }));
    expect(String(flowPage.renderedMarkdown)).toContain("→");
    const onboardingPage = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId: onboarding.pageId }));
    expect(String(onboardingPage.renderedMarkdown).length).toBeGreaterThan(0);
  });

  it("fills the timeline root from retained commit revisions, cache-only: an unanalyzable commit stays an honest unanalyzed point", async () => {
    const copyRoot = copyFixture("timeline-copy");
    git(copyRoot, "init");
    git(copyRoot, "config", "user.email", "vitest@example.com");
    git(copyRoot, "config", "user.name", "vitest");
    git(copyRoot, "add", "-A");
    git(copyRoot, "commit", "-m", "state-a");
    const shaA = git(copyRoot, "rev-parse", "HEAD").trim();
    const pair = await connect({ root: copyRoot });
    dataOf(await call(pair, "causoryn_wiki_build", { mode: "full", revision: shaA }));
    const before = rootOf(await treeNodes(pair), "architecture timeline");
    expect(before.coverage.status).toBe("no_data");

    writeFileSync(path.join(copyRoot, "src", "routes", "timeline-extra.ts"), "export function timelineExtra(): number {\n  return 1;\n}\n", "utf8");
    git(copyRoot, "add", "-A");
    git(copyRoot, "commit", "-m", "state-b");
    const shaB = git(copyRoot, "rev-parse", "HEAD").trim();
    pair.context.indexService.runIndex(copyRoot);
    dataOf(await call(pair, "causoryn_wiki_build", { mode: "full", revision: shaB }));

    const timeline = rootOf(await treeNodes(pair), "architecture timeline");
    expect(timeline.coverage.status).toBe("partial");
    const wiki = latestWiki(pair);
    const section = wiki.sections.find((entry) => entry.pageId === timeline.pageId && entry.sectionKey === "commits");
    const markdown = section?.generatedMarkdown ?? "";
    expect(markdown).toContain(shaA);
    expect(markdown).toContain(shaB);
    expect(markdown).toContain("not analyzed");
    expect(markdown).toContain("1 analyzed of 2 requested");
    // The wiki build is read-only toward git: no new commit, no checkout.
    expect(git(copyRoot, "rev-parse", "HEAD").trim()).toBe(shaB);
  });

  it("builds policy pages from .causoryn/architecture.rules.yaml; a missing file is an honest no_data reason", async () => {
    const plain = await connect({ dbName: "plain.sqlite" });
    await build(plain, "full");
    expect(latestWiki(plain).pages.some((page) => page.kind === "policy")).toBe(false);

    const copyRoot = copyFixture("policy-copy");
    mkdirSync(path.join(copyRoot, ".causoryn"), { recursive: true });
    writeFileSync(
      path.join(copyRoot, ".causoryn", "architecture.rules.yaml"),
      [
        "version: 1",
        "rules:",
        "  - id: services-must-not-call-repositories",
        "    type: forbidden-dependency",
        '    from: "**/services/**"',
        '    to: "**/repositories/**"',
        "    edgeKinds: [CALLS]",
        "    severity: error",
        "",
      ].join("\n"),
      "utf8",
    );
    const pair = await connect({ root: copyRoot, dbName: "policy.sqlite" });
    await build(pair, "full");
    const wiki = latestWiki(pair);
    const policyPages = wiki.pages.filter((page) => page.kind === "policy");
    expect(policyPages.length).toBe(1);
    const section = wiki.sections.find((entry) => entry.pageId === policyPages[0]?.id);
    expect(section?.generatedMarkdown).toContain("services-must-not-call-repositories");
    expect(section?.generatedMarkdown).toContain("forbidden-dependency");
  });

  it("an unchanged workspace is an idempotent no-op for both build modes (extras are part of the snapshot identity)", async () => {
    const pair = await connect();
    const first = await build(pair, "full");
    const again = await build(pair, "full");
    expect(again.wikiSnapshotId).toBe(first.wikiSnapshotId);
    expect(again.pagesRegenerated).toBe(0);
    const incremental = await build(pair, "incremental");
    expect(incremental.wikiSnapshotId).toBe(first.wikiSnapshotId);
    expect(incremental.pagesRegenerated).toBe(0);
    expect(incremental.pagesCopiedForward).toBe(0);
  });
});

describe("wiki build: narrow incremental persist", { timeout: 180_000 }, () => {
  it("copies unchanged pages forward and the result equals a full rebuild of the same workspace", async () => {
    const copyRoot = copyFixture("incremental-copy");
    const incremental = await connect({ root: copyRoot, dbName: "inc.sqlite" });
    await build(incremental, "full");
    writeFileSync(
      path.join(copyRoot, "src", "routes", "shipments.ts"),
      "export function createShipmentsRoute(): string {\n  return \"shipments\";\n}\n",
      "utf8",
    );
    incremental.context.indexService.runIndex(copyRoot);
    const data = await build(incremental, "incremental");

    expect(data.mode).toBe("incremental");
    const total = latestWiki(incremental).pages.length;
    expect(Number(data.pagesCopiedForward)).toBeGreaterThan(0);
    expect(Number(data.linksCopiedForward)).toBeGreaterThan(0);
    expect(Number(data.pagesRegenerated)).toBeLessThan(total);
    expect(Number(data.pagesCopiedForward) + Number(data.pagesRegenerated)).toBeLessThanOrEqual(total);

    const fullPair = await connect({ root: copyRoot, dbName: "full.sqlite" });
    fullPair.context.indexService.runIndex(copyRoot);
    await build(fullPair, "full");

    const norm = (read: ReturnType<typeof latestWiki>) =>
      JSON.stringify({
        pages: read.pages.map((page) => [page.id, page.kind, page.parentId, page.title, page.slug, page.route, page.contentHash, page.freshness, page.coverage]),
        sections: read.sections.map((section) => [section.pageId, section.sectionKey, section.generatedMarkdown, section.evidenceRefs, section.status]),
        links: read.links.map((link) => [link.id, link.fromPageId, link.toPageId, link.kind, link.resolution, link.evidenceRefs]),
        versions: read.versions.map((version) => [version.pageId, version.contentHash, version.linkSetHash, version.templateVersion]),
      });
    expect(norm(latestWiki(incremental))).toBe(norm(latestWiki(fullPair)));
    expect(latestWiki(incremental).snapshot.id).toBe(latestWiki(fullPair).snapshot.id);

    // Search over the incrementally persisted snapshot equals search over the full rebuild: the same hits in
    // the same order with the same snippets (the FTS documents of copied pages are rebuilt, not copied).
    for (const query of ["orders", "route", "createShipmentsRoute", "OrderRepository", "service"]) {
      const fromIncremental = dataOf(await call(incremental, "causoryn_wiki_search", { query, limit: 50 }));
      const fromFull = dataOf(await call(fullPair, "causoryn_wiki_search", { query, limit: 50 }));
      expect(fromIncremental.hits, `search "${query}"`).toEqual(fromFull.hits);
    }
    const hits = dataOf(await call(incremental, "causoryn_wiki_search", { query: "orders", limit: 50 }));
    expect((hits.hits as unknown[]).length).toBeGreaterThan(0);
  });
});

describe("wiki build: retention and rename aliases", { timeout: 180_000 }, () => {
  it("keeps only the newest 20 published snapshots and reports what it pruned", async () => {
    const pair = await connect();
    const store = pair.context.wikiStore;
    expect(store).not.toBeNull();
    for (let index = 0; index < 21; index += 1) {
      const stamp = `2026-12-01T00:00:${String(index).padStart(2, "0")}.000Z`;
      const sid = store?.beginWikiBuild({
        workspaceId: "default",
        graphSnapshotId: `graph-synthetic-${String(index)}`,
        revisionRef: `synthetic-${String(index)}`,
        templateVersion: "tpl-test",
        createdAt: stamp,
      }) as number;
      store?.addWikiPage(sid, {
        id: `page:synthetic-${String(index)}`,
        kind: "overview",
        parentId: null,
        title: "Overview",
        slug: "overview",
        route: "/wiki/overview",
        contentHash: `h${String(index)}`,
        freshness: "fresh",
        coverage: { status: "complete" },
      });
      store?.publishWiki(sid, `wiki:synthetic-${String(index)}`, "ready", stamp);
    }
    const data = await build(pair, "full");
    expect(data.snapshotsPruned).toBe(2);
    expect((data.warnings as string[]).some((warning) => warning.includes("pruned"))).toBe(true);

    const versions = dataOf(await call(pair, "causoryn_wiki_get_versions", {}));
    const entries = versions.versions as { wikiSnapshotId: string }[];
    expect(entries.length).toBe(20);
    expect(entries[0]?.wikiSnapshotId).toBe(data.wikiSnapshotId);
    expect(versions.retention).toEqual({ keepLatest: 20, retained: 20 });
    expect(entries.map((entry) => entry.wikiSnapshotId)).not.toContain("wiki:synthetic-0");
  });

  it("a renamed symbol records an alias redirect candidate (never a silent mapping) and the build is idempotent about it", async () => {
    const copyRoot = copyFixture("rename-copy");
    const target = path.join(copyRoot, "src", "routes", "rename-me.ts");
    // The handler calls a helper so its page carries evidence (rename
    // detection matches vanished and new pages by their evidence files; a
    // leaf node with no edge has no evidence and is honestly not matched).
    const helper = "function helper(): string {\n  return \"alpha\";\n}\n";
    writeFileSync(target, `${helper}export function alphaHandler(): string {\n  return helper();\n}\n`, "utf8");
    const pair = await connect({ root: copyRoot });
    pair.context.indexService.runIndex(copyRoot);
    await build(pair, "full");

    writeFileSync(target, `${helper}export function betaHandler(): string {\n  return helper();\n}\n`, "utf8");
    pair.context.indexService.runIndex(copyRoot);
    const data = await build(pair, "incremental");
    expect(Number(data.aliasesRecorded)).toBeGreaterThanOrEqual(1);

    const aliases = pair.context.wikiStore?.listAliases("default") ?? [];
    const renamed = aliases.filter((alias) => alias.source === "rename");
    expect(renamed.length).toBeGreaterThanOrEqual(1);
    for (const alias of renamed) {
      expect(alias.matchConfidence).toBeLessThan(1);
      expect(alias.candidateNewPageId).toBeTruthy();
    }
    const newIds = new Set(latestWiki(pair).pages.map((page) => page.id));
    expect(renamed.some((alias) => newIds.has(String(alias.candidateNewPageId)))).toBe(true);

    // Idempotent: a repeat build records nothing more and keeps the same alias rows.
    const before = renamed.length;
    await build(pair, "full");
    const after = (pair.context.wikiStore?.listAliases("default") ?? []).filter((alias) => alias.source === "rename");
    expect(after.length).toBe(before);
  });
});
