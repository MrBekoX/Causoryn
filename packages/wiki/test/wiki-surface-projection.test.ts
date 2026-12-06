import { describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { wikiProjectionCanonicalJson } from "../src/content-hash.js";
import {
  isEmptyWikiExtras,
  parseWikiProjectionExtras,
  sanitizeWikiExtrasText,
  WIKI_EXTRAS_LIMITS,
  type WikiProjectionExtrasInput,
} from "../src/extras.js";
import { projectWikiIncremental } from "../src/incremental.js";
import { deriveWikiSnapshotId, projectWiki } from "../src/projection.js";
import { WIKI_COMPONENT_PAGE_LIMIT } from "../src/projection-context.js";
import { detectWikiRenames } from "../src/rename-detection.js";
import { WikiPageKindSchema, type WikiProjection } from "../src/schema.js";

/**
 * WP4 / B12 — component, symbol, policy sayfaları ve business_flow /
 * timeline / onboarding kökleri (extras). Kanıt: TŞ v2.1 §16A.1 (sayfa
 * türleri, no_data kuralı), §16A.5 (incremental), §16A.10 (kabul).
 */

const WS = "ws_wiki_surface_projection";
const CREATED_AT = "2026-12-05T09:00:00.000Z";
const T1 = "2026-12-05T09:05:00.000Z";
const T2 = "2026-12-05T09:10:00.000Z";

type NodeInput = Parameters<typeof createSnapshot>[0]["nodes"][number];
type EdgeInput = Parameters<typeof createSnapshot>[0]["edges"][number];

function span(relativePath: string, startLine: number, tag = "v1") {
  return {
    relativePath,
    startLine,
    endLine: startLine + 2,
    sourceHash: `sha256:${relativePath}:${String(startLine)}:${tag}`,
  };
}

function edge(
  kind: EdgeInput["kind"],
  from: { kind: NodeInput["kind"]; qualifiedName: string },
  to: { kind: NodeInput["kind"]; qualifiedName: string },
  path: string,
  resolution: "verified" | "heuristic" | "unresolved" = "verified",
): EdgeInput {
  return {
    kind,
    from,
    to,
    resolution,
    evidence:
      resolution === "unresolved"
        ? []
        : [
            {
              kind: "structural",
              span: span(path, 1),
              analyzerId: "typescript",
              analyzerVersion: "5.9.3",
              rationale: `${kind} fixture edge`,
            },
          ],
  };
}

function graph(options: {
  readonly revision: string;
  readonly extraClasses?: number;
  readonly renameService?: boolean;
}): SnapshotGraph {
  const service = options.renameService === true ? "OrderManager" : "OrderService";
  const nodes: NodeInput[] = [
    { kind: "Workspace", qualifiedName: "shop" },
    { kind: "Module", qualifiedName: "module:orders", location: span("src/orders/index.ts", 1) },
    { kind: "Module", qualifiedName: "module:billing", location: span("src/billing/index.ts", 1) },
    {
      kind: "Class",
      qualifiedName: service,
      location: span("src/orders/order-service.ts", 3),
      language: "typescript",
    },
    {
      kind: "Method",
      qualifiedName: `${service}.create`,
      location: span("src/orders/order-service.ts", 8),
      language: "typescript",
    },
    {
      kind: "Function",
      qualifiedName: "chargeCard",
      location: span("src/billing/charge.ts", 2),
      language: "typescript",
    },
    { kind: "Endpoint", qualifiedName: "POST /orders", location: span("src/orders/routes.ts", 4) },
  ];
  const edges: EdgeInput[] = [
    edge("CONTAINS", { kind: "Module", qualifiedName: "module:orders" }, { kind: "Class", qualifiedName: service }, "src/orders/order-service.ts"),
    edge("CONTAINS", { kind: "Class", qualifiedName: service }, { kind: "Method", qualifiedName: `${service}.create` }, "src/orders/order-service.ts"),
    edge("CALLS", { kind: "Method", qualifiedName: `${service}.create` }, { kind: "Function", qualifiedName: "chargeCard" }, "src/orders/order-service.ts", "heuristic"),
    edge("DEPENDS_ON", { kind: "Module", qualifiedName: "module:orders" }, { kind: "Module", qualifiedName: "module:billing" }, "src/orders/order-service.ts"),
    edge("ROUTES_TO", { kind: "Endpoint", qualifiedName: "POST /orders" }, { kind: "Method", qualifiedName: `${service}.create` }, "src/orders/routes.ts"),
  ];
  for (let index = 0; index < (options.extraClasses ?? 0); index += 1) {
    const name = `Extra${String(index).padStart(4, "0")}`;
    nodes.push({ kind: "Class", qualifiedName: name, location: span(`src/extra/${name}.ts`, 1) });
  }
  return createSnapshot({
    workspaceId: WS,
    revision: { id: options.revision, sequence: 1 },
    configHash: "cfg-surface",
    analyzerFingerprint: "ts-adapter@1",
    state: "ready",
    createdAt: CREATED_AT,
    nodes,
    edges,
  });
}

const EXTRAS: WikiProjectionExtrasInput = {
  businessFlows: {
    flows: [
      {
        seed: "POST /orders",
        terminal: "chargeCard",
        certainty: "heuristic",
        hopCount: 2,
        truncated: false,
        steps: [
          { from: "POST /orders", to: "OrderService.create", edgeKind: "ROUTES_TO", resolution: "verified" },
          { from: "OrderService.create", to: "chargeCard", edgeKind: "CALLS", resolution: "heuristic" },
        ],
        evidenceIds: [],
      },
    ],
    omitted: 0,
  },
  onboarding: {
    entryPoints: [{ name: "POST /orders", kind: "Endpoint", reason: "endpoint-node" }],
    learningOrder: [{ order: 1, name: "module:orders", kind: "Module", cycleSize: 1 }],
    criticalFlows: [{ entry: "POST /orders", steps: ["OrderService.create", "chargeCard"] }],
    riskAreas: [],
  },
  timeline: {
    requestedPoints: 2,
    analyzedPoints: 2,
    points: [
      { ref: "aaaaaaaaaaaa", status: "analyzed", nodeCount: 10, edgeCount: 12 },
      { ref: "bbbbbbbbbbbb", status: "analyzed", nodeCount: 11, edgeCount: 14 },
    ],
    intervals: [{ fromRef: "aaaaaaaaaaaa", toRef: "bbbbbbbbbbbb", kind: "diff", added: 1, removed: 0, changed: 2 }],
  },
  policies: {
    rules: [
      { id: "no-cycles", ruleType: "no-cycles", severity: "error", scope: "modules", edgeKinds: ["IMPORTS"], description: "No cycles" },
      { id: "orders-no-billing", ruleType: "forbidden-dependency", severity: "warning", from: "src/orders/**", to: "src/billing/**", edgeKinds: ["IMPORTS"] },
    ],
    omitted: 0,
    sourcePath: ".causoryn/architecture.rules.yaml",
  },
};

function pagesOfKind(projection: WikiProjection, kind: string) {
  return projection.pages.filter((page) => page.kind === kind);
}

function rootOf(projection: WikiProjection, kind: string) {
  const page = projection.pages.find((entry) => entry.kind === kind && entry.parentId === null);
  if (page === undefined) throw new Error(`root ${kind} missing`);
  return page;
}

function sectionsOf(projection: WikiProjection, pageId: string) {
  return projection.sections.filter((section) => section.pageId === pageId);
}

describe("component and symbol pages (graph-derived)", () => {
  const g = graph({ revision: "r1" });
  const projection = projectWiki(g, { builtAt: T1 });

  it("projects Class/Interface/Type to component pages under projects-modules and Function/Method/Handler to symbol pages under architecture", () => {
    const components = pagesOfKind(projection, "component");
    expect(components.map((page) => page.title)).toEqual(["OrderService"]);
    expect(components[0]?.parentId).toBe(rootOf(projection, "project").id);
    expect(components[0]?.route).toBe("/wiki/projects-modules/orderservice");
    const symbols = pagesOfKind(projection, "symbol")
      .map((page) => page.title)
      .sort();
    expect(symbols).toEqual(["OrderService.create", "chargeCard"]);
    for (const symbol of pagesOfKind(projection, "symbol")) {
      expect(symbol.parentId).toBe(rootOf(projection, "architecture").id);
    }
    // Every generated page kind is a valid taxonomy kind.
    for (const page of projection.pages) {
      expect(WikiPageKindSchema.options).toContain(page.kind);
    }
  });

  it("component/symbol sections carry members, relations and calls with evidence", () => {
    const component = pagesOfKind(projection, "component")[0];
    const sections = sectionsOf(projection, component?.id ?? "");
    expect(sections.map((section) => section.sectionKey)).toEqual(["summary", "members", "relations"]);
    const members = sections.find((section) => section.sectionKey === "members");
    expect(members?.generatedMarkdown).toContain("OrderService.create");
    expect(members?.evidenceRefs.length).toBeGreaterThan(0);
    const symbol = pagesOfKind(projection, "symbol").find((page) => page.title === "OrderService.create");
    const symbolSections = sectionsOf(projection, symbol?.id ?? "");
    const calls = symbolSections.find((section) => section.sectionKey === "calls");
    expect(calls?.generatedMarkdown).toContain("CALLS → chargeCard [heuristic]");
    expect(calls?.status).toBe("ok");
    expect(symbolSections.find((section) => section.sectionKey === "called-by")?.status).toBe("no_data");
  });

  it("is deterministic across two projections", () => {
    const again = projectWiki(graph({ revision: "r1" }), { builtAt: T2 });
    expect(wikiProjectionCanonicalJson({ ...again, snapshot: { ...again.snapshot, builtAt: T1 } })).toBe(
      wikiProjectionCanonicalJson(projection),
    );
  });

  it("caps component pages at the documented limit, keeps the highest-degree nodes and reports the truncation", () => {
    const big = graph({ revision: "r2", extraClasses: WIKI_COMPONENT_PAGE_LIMIT + 20 });
    const result = projectWiki(big, { builtAt: T1 });
    const components = pagesOfKind(result, "component");
    expect(components).toHaveLength(WIKI_COMPONENT_PAGE_LIMIT);
    // OrderService has edges, so it survives although the Extra* names sort earlier.
    expect(components.some((page) => page.title === "OrderService")).toBe(true);
    expect(result.warnings.some((warning) => warning.includes("Page kind 'component'") && warning.includes("limit"))).toBe(true);
  });

  it("does not generate child pages of a category whose kind is unsupported", () => {
    const result = projectWiki(g, {
      builtAt: T1,
      supportedPageKinds: WikiPageKindSchema.options.filter((kind) => kind !== "project"),
    });
    expect(pagesOfKind(result, "component")).toHaveLength(0);
    expect(pagesOfKind(result, "symbol").length).toBeGreaterThan(0);
  });
});

describe("extras: business_flow / timeline / onboarding roots and policy pages", () => {
  const g = graph({ revision: "r1" });

  it("without extras keeps the previous id derivation and honest no_data roots", () => {
    const projection = projectWiki(g, { builtAt: T1 });
    expect(projection.snapshot.id).toBe(deriveWikiSnapshotId(g.meta.id));
    for (const kind of ["business_flow", "timeline", "onboarding"]) {
      const root = rootOf(projection, kind);
      expect(root.coverage.status).toBe("no_data");
      expect(sectionsOf(projection, root.id).every((section) => section.status === "no_data")).toBe(true);
    }
    expect(pagesOfKind(projection, "policy")).toHaveLength(0);
  });

  it("empty extras are treated as absent (same snapshot id and content)", () => {
    const plain = projectWiki(g, { builtAt: T1 });
    const withEmpty = projectWiki(g, { builtAt: T1, extras: {} });
    expect(withEmpty.snapshot.id).toBe(plain.snapshot.id);
    expect(wikiProjectionCanonicalJson(withEmpty)).toBe(wikiProjectionCanonicalJson(plain));
    expect(isEmptyWikiExtras(parseWikiProjectionExtras({}))).toBe(true);
  });

  it("fills the three roots from extras and mixes the extras digest into the snapshot id", () => {
    const projection = projectWiki(g, { builtAt: T1, extras: EXTRAS });
    expect(projection.snapshot.id).not.toBe(deriveWikiSnapshotId(g.meta.id));

    const flowRoot = rootOf(projection, "business_flow");
    expect(flowRoot.coverage.status).not.toBe("no_data");
    const flows = sectionsOf(projection, flowRoot.id)[0];
    expect(flows?.sectionKey).toBe("flows");
    expect(flows?.generatedMarkdown).toContain("POST /orders → chargeCard (heuristic, 2 hop)");
    expect(flows?.generatedMarkdown).toContain("1. ROUTES_TO: POST /orders → OrderService.create [verified]");

    const onboardingRoot = rootOf(projection, "onboarding");
    expect(sectionsOf(projection, onboardingRoot.id).map((section) => section.sectionKey)).toEqual([
      "entry-points",
      "path",
      "critical-flows",
      "risk-areas",
    ]);
    expect(onboardingRoot.coverage.status).toBe("partial");

    const timelineRoot = rootOf(projection, "timeline");
    const commits = sectionsOf(projection, timelineRoot.id)[0];
    expect(commits?.generatedMarkdown).toContain("aaaaaaaaaaaa: 10 node, 12 edge");

    const changed = projectWiki(g, {
      builtAt: T1,
      extras: { ...EXTRAS, noData: { onboarding: "different" } },
    });
    expect(changed.snapshot.id).not.toBe(projection.snapshot.id);
  });

  it("uses the engine-provided reason when a root has no data, never the old generic text", () => {
    const projection = projectWiki(g, {
      builtAt: T1,
      extras: { noData: { business_flow: "the graph has no Endpoint node", timeline: "fewer than 2 retained commit revisions" } },
    });
    expect(rootOf(projection, "business_flow").coverage).toEqual({
      status: "no_data",
      detail: "the graph has no Endpoint node",
    });
    expect(rootOf(projection, "timeline").coverage.detail).toBe("fewer than 2 retained commit revisions");
    // onboarding got no reason: falls back to the structural text, still no_data.
    expect(rootOf(projection, "onboarding").coverage.status).toBe("no_data");
  });

  it("creates one policy page per rule under contracts-policies, sorted by rule id, plus a policies section on the contracts root", () => {
    const projection = projectWiki(g, { builtAt: T1, extras: EXTRAS });
    const policies = pagesOfKind(projection, "policy");
    expect(policies.map((page) => page.title)).toEqual(["no-cycles", "orders-no-billing"]);
    const contractsRoot = rootOf(projection, "contract");
    for (const page of policies) {
      expect(page.parentId).toBe(contractsRoot.id);
      expect(page.route.startsWith("/wiki/contracts-policies/policy-")).toBe(true);
    }
    const definition = sectionsOf(projection, policies[1]?.id ?? "")[0];
    expect(definition?.generatedMarkdown).toContain("- From: src/orders/**");
    expect(definition?.generatedMarkdown).toContain("- Source: .causoryn/architecture.rules.yaml");
    expect(sectionsOf(projection, contractsRoot.id).map((section) => section.sectionKey)).toEqual([
      "contracts",
      "policies",
    ]);
  });

  it("does not generate policy pages when the contract kind is unsupported (adapter rule)", () => {
    const projection = projectWiki(g, {
      builtAt: T1,
      extras: EXTRAS,
      supportedPageKinds: WikiPageKindSchema.options.filter((kind) => kind !== "contract"),
    });
    expect(pagesOfKind(projection, "policy")).toHaveLength(0);
    expect(rootOf(projection, "contract").coverage.status).toBe("unsupported");
  });

  it("sanitizes untrusted text to a single bounded line and rejects over-limit collections", () => {
    expect(sanitizeWikiExtrasText("a\nb\r\n```\u0000c   d", 40)).toBe("a b ``` c d");
    expect(sanitizeWikiExtrasText("x".repeat(500), 20)).toHaveLength(20);
    expect(sanitizeWikiExtrasText("\n\t ")).toBe("-");
    const parsed = parseWikiProjectionExtras({
      noData: { business_flow: "line one\n# injected heading" },
    });
    expect(parsed.noData?.business_flow).toBe("line one # injected heading");
    expect(() =>
      parseWikiProjectionExtras({
        timeline: {
          requestedPoints: 99,
          analyzedPoints: 99,
          points: Array.from({ length: WIKI_EXTRAS_LIMITS.timelinePoints + 1 }, (_, index) => ({
            ref: `r${String(index)}`,
            status: "analyzed" as const,
          })),
          intervals: [],
        },
      }),
    ).toThrow(/WikiProjectionExtras validation failed/);
    expect(() => parseWikiProjectionExtras({ unexpected: true } as never)).toThrow();
  });
});

describe("incremental with extras", () => {
  const g1 = graph({ revision: "r1" });
  const g2 = graph({ revision: "r2", extraClasses: 1 });

  it("equals a full rebuild of the new graph with the same extras (canonical JSON)", () => {
    const previous = projectWiki(g1, { builtAt: T1, extras: EXTRAS });
    const incremental = projectWikiIncremental({
      previous,
      previousGraph: g1,
      nextGraph: g2,
      builtAt: T2,
      extras: EXTRAS,
    });
    const full = projectWiki(g2, { builtAt: T2, extras: EXTRAS });
    expect(incremental.report.mode).toBe("incremental");
    expect(wikiProjectionCanonicalJson(incremental.projection)).toBe(wikiProjectionCanonicalJson(full));
  });

  it("re-selects only extras-dependent pages when the graph is unchanged and keeps unchanged hashes", () => {
    const previous = projectWiki(g1, { builtAt: T1, extras: EXTRAS });
    const sameExtras = projectWikiIncremental({
      previous,
      previousGraph: g1,
      nextGraph: g1,
      builtAt: T2,
      extras: EXTRAS,
    });
    expect(sameExtras.report.mode).toBe("incremental");
    expect(sameExtras.report.regeneratedPageIds).toEqual([]);
    const changedExtras: WikiProjectionExtrasInput = {
      ...EXTRAS,
      policies: { ...EXTRAS.policies!, rules: EXTRAS.policies!.rules.slice(0, 1) },
    };
    const changed = projectWikiIncremental({
      previous,
      previousGraph: g1,
      nextGraph: g1,
      builtAt: T2,
      extras: changedExtras,
    });
    const full = projectWiki(g1, { builtAt: T2, extras: changedExtras });
    expect(wikiProjectionCanonicalJson(changed.projection)).toBe(wikiProjectionCanonicalJson(full));
    // The contracts root changed (policies section) and the dropped rule's page is gone.
    expect(pagesOfKind(changed.projection, "policy")).toHaveLength(1);
    expect(changed.report.regeneratedPageIds).toContain(rootOf(full, "contract").id);
    // Pages unrelated to extras keep their hash.
    expect(changed.report.preservedPageIds).toContain(rootOf(full, "api").id);
  });

  it("falls back to a full rebuild when the previous projection had extras and none are given now", () => {
    const previous = projectWiki(g1, { builtAt: T1, extras: EXTRAS });
    const result = projectWikiIncremental({
      previous,
      previousGraph: g1,
      nextGraph: g2,
      builtAt: T2,
    });
    expect(result.report.mode).toBe("full-rebuild");
    expect(result.report.reason).toContain("extras");
    expect(wikiProjectionCanonicalJson(result.projection)).toBe(
      wikiProjectionCanonicalJson(projectWiki(g2, { builtAt: T2 })),
    );
  });

  it("keeps the extras-free no-op unchanged (no pages selected)", () => {
    const previous = projectWiki(g1, { builtAt: T1 });
    const result = projectWikiIncremental({ previous, previousGraph: g1, nextGraph: g1, builtAt: T2 });
    expect(result.report.affectedPageIds).toEqual([]);
    expect(result.report.regeneratedPageIds).toEqual([]);
  });
});

describe("detectWikiRenames", () => {
  const view = (ids: readonly [string, string, string][], paths: Record<string, string[]>) => ({
    pages: ids.map(([id, kind, slug]) => ({ id, kind, slug })),
    sections: ids.map(([id]) => ({
      pageId: id,
      evidenceRefs: (paths[id] ?? []).map((relativePath) => ({ relativePath })),
    })),
  });

  it("pairs a vanished and an appeared page of the same kind with the identical non-empty evidence set", () => {
    const previous = view([["old", "component", "old-name"], ["keep", "component", "keep"]], {
      old: ["a.ts", "b.ts"],
      keep: ["k.ts"],
    });
    const next = view([["new", "component", "new-name"], ["keep", "component", "keep"]], {
      new: ["b.ts", "a.ts"],
      keep: ["k.ts"],
    });
    expect(detectWikiRenames(previous, next)).toEqual([
      { oldPageId: "old", oldSlug: "old-name", newPageId: "new", matchConfidence: 0.9 },
    ]);
  });

  it("writes nothing for ambiguous, kind-mismatched or evidence-less cases", () => {
    const shared = { a: ["a.ts"], b: ["a.ts"], c: ["a.ts"] };
    // Two new pages with the same evidence: ambiguous.
    expect(
      detectWikiRenames(view([["a", "component", "a"]], shared), view([["b", "component", "b"], ["c", "component", "c"]], shared)),
    ).toEqual([]);
    // Different kind.
    expect(
      detectWikiRenames(view([["a", "component", "a"]], shared), view([["b", "symbol", "b"]], shared)),
    ).toEqual([]);
    // No evidence on either side.
    expect(detectWikiRenames(view([["a", "component", "a"]], {}), view([["b", "component", "b"]], {}))).toEqual([]);
    // Different evidence files.
    expect(
      detectWikiRenames(view([["a", "component", "a"]], { a: ["a.ts"] }), view([["b", "component", "b"]], { b: ["z.ts"] })),
    ).toEqual([]);
  });

  it("detects a real class rename between two projections", () => {
    const before = projectWiki(graph({ revision: "r1" }), { builtAt: T1 });
    const after = projectWiki(graph({ revision: "r2", renameService: true }), { builtAt: T2 });
    const renames = detectWikiRenames(before, after);
    const oldComponent = pagesOfKind(before, "component")[0];
    const newComponent = pagesOfKind(after, "component")[0];
    expect(renames.map((rename) => [rename.oldPageId, rename.newPageId])).toContainEqual([
      oldComponent?.id,
      newComponent?.id,
    ]);
  });
});
