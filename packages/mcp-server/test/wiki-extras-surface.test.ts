import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { ServiceDeps } from "../src/tools/shared/service-deps.js";
import { buildWikiExtras } from "../src/tools/wiki/extras-builder.js";
import { call, dataOf, useWikiHarness, type WikiPair } from "./wiki-surface-harness.js";

/**
 * WP4 fix round 1 — extras builder.
 *
 * C1: the timeline keeps only commit-like, resolvable retained revisions; a
 * revision label that is not a commit (a build without `revision`) is skipped
 * and counted instead of aborting the whole timeline.
 * SEC-7: a failing engine degrades to a FIXED reason; the raw message (paths,
 * policy content, git stderr) goes to the stderr logger only.
 *
 * Evidence: TŞ v2.1 §16A.1 (honest no_data), §10.1 (cache-only history).
 */

const harness = useWikiHarness("causoryn-wiki-extras-");
const COMMIT_LIKE = /^[0-9a-f]{7,64}$/;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

interface TreeNode {
  pageId: string;
  title: string;
  coverage: { status: string; detail?: string };
}

async function timelineRoot(pair: WikiPair): Promise<TreeNode> {
  const nodes = dataOf(await call(pair, "causoryn_wiki_get_tree", { limit: 200 })).nodes as TreeNode[];
  const root = nodes.find((entry) => entry.title.toLowerCase().startsWith("architecture timeline"));
  expect(root, "timeline root").toBeDefined();
  // The tree carries only the coverage status; the reason is on the page itself.
  const page = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId: (root as TreeNode).pageId })).page as {
    coverage: { status: string; detail?: string };
  };
  return { ...(root as TreeNode), coverage: page.coverage };
}

function commitsMarkdown(pair: WikiPair, pageId: string): string {
  const wiki = pair.context.wikiStore?.getLatestPublishedWiki("default");
  expect(wiki).toBeDefined();
  return (
    wiki?.sections.find((entry) => entry.pageId === pageId && entry.sectionKey === "commits")?.generatedMarkdown ?? ""
  );
}

function retainedRefs(pair: WikiPair): string[] {
  return (pair.context.wikiStore?.listPublishedWikiSnapshots("default", 20) ?? []).map((entry) => entry.revisionRef);
}

/**
 * A git workspace whose retained wiki revisions are [commit A, working-tree, commit B]: build A with
 * `revision=<sha>`, build a dirty tree WITHOUT `revision` (label `working-tree`), commit it as B and
 * build B. Only B is analyzable cache-only (it is the latest graph snapshot), so the timeline is
 * `partial` with exactly one skipped (non-commit) revision.
 */
async function mixedWorkspace(): Promise<{ pair: WikiPair; shaA: string; shaB: string }> {
  const root = harness.copyFixture("timeline-mixed");
  git(root, "init");
  git(root, "config", "user.email", "vitest@example.com");
  git(root, "config", "user.name", "vitest");
  git(root, "add", "-A");
  git(root, "commit", "-m", "state-a");
  const shaA = git(root, "rev-parse", "HEAD").trim();
  const pair = await harness.connect({ root });
  await harness.buildWiki(pair, { mode: "full", revision: shaA });

  await buildWorkingTree(pair, root);

  writeFileSync(path.join(root, "src", "routes", "timeline-extra.ts"), "export function timelineExtra(): number {\n  return 1;\n}\n", "utf8");
  git(root, "add", "-A");
  git(root, "commit", "-m", "state-b");
  const shaB = git(root, "rev-parse", "HEAD").trim();
  pair.context.indexService.runIndex(root);
  await harness.buildWiki(pair, { mode: "full", revision: shaB });
  return { pair, shaA, shaB };
}

/** Changes the working tree (uncommitted) and builds WITHOUT `revision`. */
async function buildWorkingTree(pair: WikiPair, root: string): Promise<void> {
  writeFileSync(path.join(root, "src", "routes", "working-tree-only.ts"), "export function workingTreeOnly(): number {\n  return 2;\n}\n", "utf8");
  pair.context.indexService.runIndex(root);
  await harness.buildWiki(pair, { mode: "full" });
}

describe("timeline with a non-commit retained revision (C1)", { timeout: 240_000 }, () => {
  it("keeps the commit points, skips the working-tree build and reports how many were skipped", async () => {
    const { pair, shaA, shaB } = await mixedWorkspace();

    const refs = retainedRefs(pair);
    expect(refs).toContain(shaA);
    expect(refs).toContain(shaB);
    expect(refs.filter((ref) => !COMMIT_LIKE.test(ref)), "a non-commit retained revision must exist").toHaveLength(1);

    const timeline = await timelineRoot(pair);
    expect(timeline.coverage.status, JSON.stringify(timeline.coverage)).not.toBe("no_data");
    const markdown = commitsMarkdown(pair, timeline.pageId);
    expect(markdown).toContain(shaA);
    expect(markdown).toContain(shaB);
    expect(markdown).toContain("1 retained revision(s) skipped");
  });

  it("is an honest no_data when fewer than two commit points remain after filtering, and says how many were skipped", async () => {
    const root = harness.copyFixture("timeline-single");
    git(root, "init");
    git(root, "config", "user.email", "vitest@example.com");
    git(root, "config", "user.name", "vitest");
    git(root, "add", "-A");
    git(root, "commit", "-m", "state-a");
    const shaA = git(root, "rev-parse", "HEAD").trim();
    const pair = await harness.connect({ root });
    await harness.buildWiki(pair, { mode: "full", revision: shaA });
    await buildWorkingTree(pair, root);

    const timeline = await timelineRoot(pair);
    expect(timeline.coverage.status).toBe("no_data");
    expect(timeline.coverage.detail).toContain("at least 2");
    expect(timeline.coverage.detail).toContain("1 retained revision(s) skipped");
    expect(timeline.coverage.detail).not.toContain("could not be computed");
  });

  it("never lets a git failure escape as raw text: unresolvable commit-like labels are skipped with a fixed reason", async () => {
    const lines: string[] = [];
    const root = harness.copyFixture("timeline-nogit");
    const pair = await harness.connect({ root, logger: (message) => lines.push(message) });
    await harness.buildWiki(pair, { mode: "full", revision: "abcdef1" });
    writeFileSync(path.join(root, "src", "routes", "nogit-extra.ts"), "export function nogitExtra(): number {\n  return 3;\n}\n", "utf8");
    pair.context.indexService.runIndex(root);
    await harness.buildWiki(pair, { mode: "full", revision: "abcdef2" });

    const timeline = await timelineRoot(pair);
    expect(timeline.coverage.status).toBe("no_data");
    const detail = timeline.coverage.detail ?? "";
    expect(detail).toContain("skipped");
    expect(detail).not.toContain(harness.tempRoot);
    expect(detail.toLowerCase()).not.toContain("fatal");
    expect(detail.toLowerCase()).not.toContain("not a git repository");
  });
});

describe("noData reasons are fixed text (SEC-7)", { timeout: 120_000 }, () => {
  it("a malformed policy file gives a fixed reason; the raw parser message only reaches the stderr logger", async () => {
    const lines: string[] = [];
    const root = harness.copyFixture("policy-bad");
    mkdirSync(path.join(root, ".causoryn"), { recursive: true });
    writeFileSync(
      path.join(root, ".causoryn", "architecture.rules.yaml"),
      "version: 1\nrules:\n  - id: SECRET_MARKER_RULE\n    type: bogus-rule-type\n    severity: error\n",
      "utf8",
    );
    const pair = await harness.connect({ root, logger: (message) => lines.push(message) });
    pair.context.indexService.runIndex(root);
    const snapshot = pair.context.repository.getLatestPublished("default")?.snapshot;
    expect(snapshot).toBeDefined();

    const extras = await buildWikiExtras({
      deps: pair.context as unknown as ServiceDeps,
      workspaceId: "default",
      // Production passes the authorized, realpath-resolved root (macOS tmpdir is a symlink).
      canonicalRoot: realpathSync.native(root),
      snapshot: snapshot as NonNullable<typeof snapshot>,
      currentRevision: "r1",
    });
    const reason = extras.noData?.policy ?? "";
    expect(reason).toContain("policy file");
    expect(reason).not.toContain("SECRET_MARKER_RULE");
    expect(reason).not.toContain("bogus-rule-type");
    expect(reason).not.toContain(harness.tempRoot);
    expect(reason).toContain("server log");
    // The detail is not lost: it is written to the logger (stderr), never to the response.
    expect(lines.some((line) => line.includes("policy file"))).toBe(true);
  });
});
