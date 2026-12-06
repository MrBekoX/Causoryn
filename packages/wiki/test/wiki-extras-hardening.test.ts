import { describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { parseWikiProjectionExtras, sanitizeWikiExtrasText, type WikiProjectionExtrasInput } from "../src/extras.js";
import { projectWiki } from "../src/projection.js";
import { wikiChildPageId } from "../src/projection-context.js";
import type { WikiProjection } from "../src/schema.js";

/**
 * WP4 fix round 1 — extras hardening.
 *
 * SEC-3: an untrusted policy file must not be able to break the projection;
 * rules whose ids collide after sanitising are disambiguated, never thrown on.
 * C1: the timeline DTO reports how many retained revisions were skipped.
 * CC-6: the extras sanitiser treats NBSP, NEL, line and paragraph separators
 * as whitespace (no invisible literal in the source).
 *
 * Evidence: TŞ v2.1 §16A.1 (honest no_data, never an invented page),
 * §16A.5 (deterministic projection).
 */

const WS = "ws_wiki_extras_hardening";
const T1 = "2026-12-05T09:05:00.000Z";

/** Builds a string from code points so the source holds no invisible characters. */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

function tinyGraph(): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "r1", sequence: 1 },
    configHash: "cfg-extras",
    analyzerFingerprint: "ts-adapter@1",
    state: "ready",
    createdAt: "2026-12-05T09:00:00.000Z",
    nodes: [{ kind: "Workspace", qualifiedName: "shop" }],
    edges: [],
  });
}

function rule(id: string, severity = "error"): NonNullable<WikiProjectionExtrasInput["policies"]>["rules"][number] {
  return { id, ruleType: "no-cycles", severity, scope: "modules", edgeKinds: ["IMPORTS"] };
}

function policyExtras(ids: readonly string[]): WikiProjectionExtrasInput {
  return {
    policies: {
      rules: ids.map((id) => rule(id)),
      omitted: 0,
      sourcePath: ".causoryn/architecture.rules.yaml",
    },
  };
}

function policyPages(projection: WikiProjection) {
  return projection.pages.filter((page) => page.kind === "policy");
}

describe("policy page id collisions (SEC-3)", () => {
  const g = tinyGraph();

  it("does not throw when two rule ids differ only after the 120-character sanitiser cut", () => {
    const base = "a".repeat(130);
    const projection = projectWiki(g, { builtAt: T1, extras: policyExtras([`${base}x`, `${base}y`]) });
    const pages = policyPages(projection);
    expect(pages).toHaveLength(2);
    expect(new Set(pages.map((page) => page.id)).size).toBe(2);
    expect(new Set(pages.map((page) => page.route)).size).toBe(2);
    const sectionIds = projection.sections.map((section) => section.id);
    expect(new Set(sectionIds).size).toBe(sectionIds.length);
  });

  it("does not throw when two rule ids differ only in whitespace", () => {
    const projection = projectWiki(g, { builtAt: T1, extras: policyExtras(["rule a", "rule  a"]) });
    const pages = policyPages(projection);
    expect(pages).toHaveLength(2);
    expect(new Set(pages.map((page) => page.id)).size).toBe(2);
  });

  it("keeps the id of a non-colliding rule unchanged and is independent of the input order", () => {
    const ids = ["rule a", "rule  a", "other"];
    const forward = projectWiki(g, { builtAt: T1, extras: policyExtras(ids) });
    const reversed = projectWiki(g, { builtAt: T1, extras: policyExtras([...ids].reverse()) });
    const idOf = (projection: WikiProjection, title: string) =>
      policyPages(projection)
        .filter((page) => page.title === title)
        .map((page) => page.id);
    expect(idOf(forward, "other")).toEqual([wikiChildPageId(WS, "policy", "policy-rule:other")]);
    expect(idOf(forward, "rule a").sort()).toEqual(idOf(reversed, "rule a").sort());
    expect(policyPages(forward).map((page) => page.id)).toEqual(policyPages(reversed).map((page) => page.id));
  });

  it("is deterministic across two projections of the same colliding rules", () => {
    const extras = policyExtras([`${"b".repeat(130)}1`, `${"b".repeat(130)}2`, `${"b".repeat(130)}3`]);
    const first = projectWiki(g, { builtAt: T1, extras });
    const second = projectWiki(g, { builtAt: T1, extras });
    expect(policyPages(first).map((page) => page.id)).toEqual(policyPages(second).map((page) => page.id));
    expect(policyPages(first)).toHaveLength(3);
  });
});

describe("policy page slug and route collisions (round 2, item 2)", () => {
  const g = tinyGraph();

  /** Rule ids "x" and "x " sanitise to the same id; "x-1" has the natural slug the suffix scheme wants. */
  const colliding = ["x", "x ", "x-1"];

  function slugsAndRoutes(projection: WikiProjection) {
    const pages = policyPages(projection);
    return { slugs: pages.map((page) => page.slug), routes: pages.map((page) => page.route) };
  }

  it("never gives two policy pages the same slug or route (x, 'x ', x-1)", () => {
    const projection = projectWiki(g, { builtAt: T1, extras: policyExtras(colliding) });
    const { slugs, routes } = slugsAndRoutes(projection);
    expect(slugs).toHaveLength(3);
    expect(new Set(slugs).size).toBe(3);
    expect(new Set(routes).size).toBe(3);
    // The rule that does not collide on the sanitised id keeps its natural slug.
    expect(policyPages(projection).find((page) => page.title === "x-1")?.slug).toBe("policy-x-1");
  });

  it("assigns the same slug and route to the same rule whatever the input order", () => {
    const pairs = (ids: readonly string[]) =>
      policyPages(projectWiki(g, { builtAt: T1, extras: policyExtras(ids) }))
        .map((page) => `${page.id}|${page.slug}|${page.route}`)
        .sort();
    const forward = pairs(colliding);
    expect(pairs([...colliding].reverse())).toEqual(forward);
    expect(pairs([colliding[1] as string, colliding[2] as string, colliding[0] as string])).toEqual(forward);
  });

  it("stays unique when two rules share an id and other rules own the natural -1 and -2 suffix slugs", () => {
    const base = "c".repeat(116);
    const ids = [base, `${base} `, `${base}-1`, `${base}-2`];
    const { slugs, routes } = slugsAndRoutes(projectWiki(g, { builtAt: T1, extras: policyExtras(ids) }));
    expect(new Set(slugs).size).toBe(ids.length);
    expect(new Set(routes).size).toBe(ids.length);
  });

  it("leaves non-colliding rules on their natural slug", () => {
    const projection = projectWiki(g, { builtAt: T1, extras: policyExtras(["alpha", "beta"]) });
    expect(policyPages(projection).map((page) => page.slug).sort()).toEqual(["policy-alpha", "policy-beta"]);
  });
});

describe("timeline skipped revisions (C1)", () => {
  const base = {
    requestedPoints: 2,
    analyzedPoints: 2,
    points: [
      { ref: "aaaaaaaaaaaa", status: "analyzed" as const, nodeCount: 10, edgeCount: 12 },
      { ref: "bbbbbbbbbbbb", status: "analyzed" as const, nodeCount: 11, edgeCount: 14 },
    ],
    intervals: [],
  };

  it("accepts a skipped-revision count and says so in the commits section", () => {
    const projection = projectWiki(tinyGraph(), {
      builtAt: T1,
      extras: { timeline: { ...base, skippedRefs: 2 } },
    });
    const root = projection.pages.find((page) => page.kind === "timeline" && page.parentId === null);
    expect(root).toBeDefined();
    const commits = projection.sections.find((section) => section.pageId === root?.id && section.sectionKey === "commits");
    expect(commits?.generatedMarkdown).toContain("2 retained revision(s) skipped");
    expect(commits?.generatedMarkdown).toContain("not a commit id");
  });

  it("omits the line without skipped revisions and keeps the digest of such builds unchanged", () => {
    const commitsOf = (projection: WikiProjection) => {
      const root = projection.pages.find((page) => page.kind === "timeline" && page.parentId === null);
      return projection.sections.find((section) => section.pageId === root?.id && section.sectionKey === "commits");
    };
    const without = projectWiki(tinyGraph(), { builtAt: T1, extras: { timeline: base } });
    const zero = projectWiki(tinyGraph(), { builtAt: T1, extras: { timeline: { ...base, skippedRefs: 0 } } });
    expect(commitsOf(without)?.generatedMarkdown).not.toContain("skipped");
    expect(commitsOf(zero)?.generatedMarkdown).toBe(commitsOf(without)?.generatedMarkdown);
    expect(parseWikiProjectionExtras({ timeline: base }).timeline).not.toHaveProperty("skippedRefs");
  });
});

describe("extras sanitiser whitespace (CC-6)", () => {
  it("treats NBSP, NEL, line separator and paragraph separator as whitespace", () => {
    const text = `a${cp(0xa0)}b${cp(0x85)}c${cp(0x2028)}d${cp(0x2029)}e`;
    expect(sanitizeWikiExtrasText(text)).toBe("a b c d e");
    expect(sanitizeWikiExtrasText(`${cp(0x85)}${cp(0x2028)}`)).toBe("-");
  });

  it("still keeps ordinary non-ASCII letters", () => {
    expect(sanitizeWikiExtrasText("Sipariş ğüşiöç")).toBe("Sipariş ğüşiöç");
  });
});
