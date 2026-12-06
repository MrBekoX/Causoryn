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
  /**
   * The indexer now emits the Module layer, so every file has a Module page above it and a
   * file-level import rolls up to that page (the exact container, not a guess): imports inside
   * one module are the same page on both ends and make no link, an import across modules is a
   * module-to-module link, and no import is left unattributed. The original C5 fallback (one
   * declaration page per file, else counted and reported) now serves snapshots without the
   * layer and is covered by wiki-link-attribution-no-layer.test.ts.
   */
  it("rolls file-level imports up to Module pages: no symbol-to-symbol fan-out, none unattributed", async () => {
    const root = fanoutWorkspace();
    write(root, "lib/helper.ts", ["export function helper(): number {", "  return 1;", "}"]);
    write(root, "src/cross.ts", [
      'import { helper } from "../lib/helper.js";',
      "export function cross(): number {",
      "  return helper();",
      "}",
    ]);
    const pair = await harness.connect({ root });
    pair.context.indexService.runIndex(root);
    const built = await harness.buildWiki(pair, { mode: "full" });

    const wiki = pair.context.wikiStore?.getLatestPublishedWiki("default");
    const srcPage = pageIdOf(pair, "src");
    const libPage = pageIdOf(pair, "lib");
    const depends = (wiki?.links ?? []).filter((link) => link.kind === "DEPENDS_ON");

    // The only dependency link is src -> lib (cross.ts imports helper.ts across modules); the
    // imports among the files of src are one page on both ends and make no link.
    expect(depends.map((link) => [link.fromPageId, link.toPageId])).toEqual([[srcPage, libPage]]);
    expect(depends[0]?.evidenceRefs.length).toBeGreaterThan(0);
    const symbolPages = ["soloA", "soloB", "multiOne", "multiTwo", "userOne", "userTwo"].map((name) =>
      pageIdOf(pair, name),
    );
    for (const link of depends) {
      expect(symbolPages).not.toContain(link.fromPageId);
      expect(symbolPages).not.toContain(link.toPageId);
    }

    const warnings = built.warnings as string[];
    expect(warnings.some((message) => message.includes("not attributed to a page"))).toBe(false);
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
