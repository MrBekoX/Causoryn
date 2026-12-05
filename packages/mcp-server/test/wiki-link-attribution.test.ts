import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { useWikiHarness, type WikiPair } from "./wiki-surface-harness.js";

/**
 * WP4 fix round 1 — C5: a file-level IMPORTS edge is only turned into a wiki
 * link when the granularity is true. A file that declares exactly one page
 * gets the link; a file that declares several pages (or none) does not get an
 * arbitrary fan-out, the imports are counted and reported instead.
 *
 * Evidence: TŞ v2.1 §16A.1 (links carry evidence, no invented relations),
 * ADR-010 (a guess is never presented as fact).
 */

const harness = useWikiHarness("causoryn-wiki-links-");

function write(root: string, relative: string, lines: readonly string[]): void {
  const target = path.join(root, ...relative.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${lines.join("\n")}\n`, "utf8");
}

/** soloA -> soloB (both single-declaration files); soloA -> multi.ts and multi-user.ts -> soloB are not attributable. */
function fanoutWorkspace(): string {
  const root = path.join(harness.tempRoot, "fanout-root");
  write(root, "src/solo-b.ts", ["export function soloB(): number {", "  return 1;", "}"]);
  write(root, "src/solo-a.ts", [
    'import { soloB } from "./solo-b.js";',
    'import { multiOne } from "./multi.js";',
    "export function soloA(): number {",
    "  return soloB() + multiOne();",
    "}",
  ]);
  write(root, "src/multi.ts", [
    "export function multiOne(): number {",
    "  return 1;",
    "}",
    "export function multiTwo(): number {",
    "  return 2;",
    "}",
  ]);
  write(root, "src/multi-user.ts", [
    'import { soloB } from "./solo-b.js";',
    "export function userOne(): number {",
    "  return soloB();",
    "}",
    "export function userTwo(): number {",
    "  return soloB() + 1;",
    "}",
  ]);
  return root;
}

function pageIdOf(pair: WikiPair, title: string): string {
  const wiki = pair.context.wikiStore?.getLatestPublishedWiki("default");
  const page = wiki?.pages.find((entry) => entry.title === title || entry.title.endsWith(`.${title}`) || entry.title.endsWith(`/${title}`));
  expect(page, `page ${title}`).toBeDefined();
  return (page as { id: string }).id;
}

describe("file-level imports and wiki links (C5)", { timeout: 180_000 }, () => {
  it("links only single-declaration files, never fans out to several pages, and reports the unattributed imports", async () => {
    const root = fanoutWorkspace();
    const pair = await harness.connect({ root });
    pair.context.indexService.runIndex(root);
    const built = await harness.buildWiki(pair, { mode: "full" });

    const wiki = pair.context.wikiStore?.getLatestPublishedWiki("default");
    const depends = (wiki?.links ?? []).filter((link) => link.kind === "DEPENDS_ON");
    const soloA = pageIdOf(pair, "soloA");
    const soloB = pageIdOf(pair, "soloB");
    expect(depends.filter((link) => link.fromPageId === soloA && link.toPageId === soloB)).toHaveLength(1);

    const multiPages = ["multiOne", "multiTwo", "userOne", "userTwo"].map((name) => pageIdOf(pair, name));
    for (const link of depends) {
      expect(multiPages, `no guessed link ${link.fromPageId} -> ${String(link.toPageId)}`).not.toContain(link.fromPageId);
      expect(multiPages).not.toContain(link.toPageId);
      // an inference from a file import is never presented as verified
      expect(link.resolution).not.toBe("verified");
    }
    expect(depends).toHaveLength(1);

    const warnings = built.warnings as string[];
    const note = warnings.find((message) => message.includes("not attributed to a page"));
    expect(note, `warnings: ${JSON.stringify(warnings)}`).toBeDefined();
    expect(note).toMatch(/^2 file-level imports not attributed to a page/);
  });

  it("does not warn when every file-level import can be attributed", async () => {
    const root = path.join(harness.tempRoot, "clean-root");
    write(root, "src/one.ts", ["export function one(): number {", "  return 1;", "}"]);
    write(root, "src/two.ts", ['import { one } from "./one.js";', "export function two(): number {", "  return one();", "}"]);
    const pair = await harness.connect({ root });
    pair.context.indexService.runIndex(root);
    const built = await harness.buildWiki(pair, { mode: "full" });
    expect((built.warnings as string[]).some((message) => message.includes("not attributed to a page"))).toBe(false);
  });
});
