import { describe, expect, it } from "vitest";

import {
  createSnapshot,
  type SnapshotEdgeInput,
  type SnapshotGraph,
  type SnapshotNodeInput,
} from "@causoryn/domain";

import { WIKI_TEMPLATE_VERSION, projectWiki, type WikiPage, type WikiProjection } from "../src/index.js";

/**
 * A graph that carries both the contract layer (contract nodes and PRODUCES_CONTRACT /
 * CONSUMES_CONTRACT edges) and the derived Package/Module layer. The wiki shows both: contract
 * sections and pages, and module pages. The overview `Graph:` line counts the analyzed graph
 * (contract nodes included) but not the derived layer.
 */

const WS = "ws_wiki_layers_contracts";
const BUILT_AT = "2026-12-06T10:00:00.000Z";

function span(relativePath: string, startLine = 1, endLine = 1) {
  return { relativePath, startLine, endLine, sourceHash: `sha256:${relativePath}` };
}

function evidence(relativePath: string, kind = "contract-match") {
  return {
    kind,
    span: span(relativePath),
    analyzerId: "indexing",
    analyzerVersion: "0.1.0",
    rationale: `anchor in ${relativePath}`,
  };
}

const FILE_ORDERS: SnapshotNodeInput = {
  kind: "File",
  qualifiedName: "src/orders/orders.ts",
  relativePath: "src/orders/orders.ts",
  location: span("src/orders/orders.ts"),
  language: "typescript",
};
const FILE_BILLING: SnapshotNodeInput = {
  kind: "File",
  qualifiedName: "src/billing/billing.ts",
  relativePath: "src/billing/billing.ts",
  location: span("src/billing/billing.ts"),
  language: "typescript",
};
const PRODUCER: SnapshotNodeInput = {
  kind: "Function",
  qualifiedName: "publishOrder",
  relativePath: "src/orders/orders.ts",
  location: span("src/orders/orders.ts", 3, 9),
  language: "typescript",
};
const CONSUMER: SnapshotNodeInput = {
  kind: "Function",
  qualifiedName: "onOrderCreated",
  relativePath: "src/billing/billing.ts",
  location: span("src/billing/billing.ts", 2, 6),
  language: "typescript",
};
const EVENT_CONTRACT: SnapshotNodeInput = {
  kind: "EventContract",
  qualifiedName: "orders.created#publish",
  relativePath: "asyncapi.yaml",
  location: span("asyncapi.yaml", 5, 12),
  attributes: { sourceKind: "asyncapi", topic: "orders.created", channelDirection: "publish" },
};
const API_CONTRACT: SnapshotNodeInput = {
  kind: "ApiContract",
  qualifiedName: "createOrder",
  relativePath: "openapi.yaml",
  location: span("openapi.yaml", 6, 20),
  attributes: { sourceKind: "openapi", method: "POST", route: "/orders" },
};

const CODE_NODES = [FILE_ORDERS, FILE_BILLING, PRODUCER, CONSUMER];
const CONTRACT_NODES = [EVENT_CONTRACT, API_CONTRACT];
const MODULES = ["src/billing", "src/orders"] as const;

const CODE_EDGES: SnapshotEdgeInput[] = [
  { kind: "DECLARES", from: FILE_ORDERS, to: PRODUCER, resolution: "verified", evidence: [evidence("src/orders/orders.ts", "ast")] },
  { kind: "DECLARES", from: FILE_BILLING, to: CONSUMER, resolution: "verified", evidence: [evidence("src/billing/billing.ts", "ast")] },
];
const CONTRACT_EDGES: SnapshotEdgeInput[] = [
  { kind: "PRODUCES_CONTRACT", from: PRODUCER, to: EVENT_CONTRACT, resolution: "verified", evidence: [evidence("src/orders/orders.ts"), evidence("asyncapi.yaml")] },
  { kind: "CONSUMES_CONTRACT", from: CONSUMER, to: EVENT_CONTRACT, resolution: "heuristic", evidence: [evidence("src/billing/billing.ts"), evidence("asyncapi.yaml")] },
  { kind: "PRODUCES_CONTRACT", from: PRODUCER, to: API_CONTRACT, resolution: "verified", evidence: [evidence("src/orders/orders.ts"), evidence("openapi.yaml")] },
];

/** The derived layer as the indexer writes it: location-less Module nodes, CONTAINS and DEPENDS_ON. */
function layerNodes(): SnapshotNodeInput[] {
  return MODULES.map((directory) => ({ kind: "Module" as const, qualifiedName: directory }));
}
function layerEdges(): SnapshotEdgeInput[] {
  const contains: SnapshotEdgeInput[] = [
    {
      kind: "CONTAINS",
      from: { kind: "Module", qualifiedName: "src/orders" },
      to: FILE_ORDERS,
      resolution: "verified",
      evidence: [evidence("src/orders/orders.ts", "inventory")],
    },
    {
      kind: "CONTAINS",
      from: { kind: "Module", qualifiedName: "src/billing" },
      to: FILE_BILLING,
      resolution: "verified",
      evidence: [evidence("src/billing/billing.ts", "inventory")],
    },
  ];
  const dependsOn: SnapshotEdgeInput = {
    kind: "DEPENDS_ON",
    from: { kind: "Module", qualifiedName: "src/billing" },
    to: { kind: "Module", qualifiedName: "src/orders" },
    resolution: "unresolved",
    evidence: [{ kind: "module-layer:CALLS", analyzerId: "indexing", analyzerVersion: "0.1.0", rationale: "derived" }],
  };
  return [...contains, dependsOn];
}

function graph(options: { readonly contracts: boolean; readonly layer: boolean }): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-both", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp4|ts-adapter@0.1.0|derive=contracts1+modules1",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes: [
      { kind: "Workspace", qualifiedName: "demo" },
      ...CODE_NODES,
      ...(options.contracts ? CONTRACT_NODES : []),
      ...(options.layer ? layerNodes() : []),
    ],
    edges: [...CODE_EDGES, ...(options.contracts ? CONTRACT_EDGES : []), ...(options.layer ? layerEdges() : [])],
  });
}

const project = (source: SnapshotGraph): WikiProjection => projectWiki(source, { builtAt: BUILT_AT });

function pagesOf(projection: WikiProjection, kind: WikiPage["kind"]): WikiPage[] {
  return projection.pages.filter((page) => page.kind === kind && page.parentId !== null);
}

function sectionsOf(projection: WikiProjection, page: WikiPage): string {
  return JSON.stringify(projection.sections.filter((section) => section.pageId === page.id));
}

function graphLine(projection: WikiProjection): { nodes: number; edges: number; evidence: number } {
  const text = JSON.stringify(projection.sections.filter((section) => section.sectionKey === "summary"));
  const match = /Graph: ([0-9]+) node, ([0-9]+) edge, ([0-9]+) evidence/u.exec(text);
  expect(match, "overview Graph line").not.toBeNull();
  return { nodes: Number(match?.[1]), edges: Number(match?.[2]), evidence: Number(match?.[3]) };
}

describe("wiki over a graph with the contract layer and the Package/Module layer", () => {
  const both = project(graph({ contracts: true, layer: true }));
  const contractsOnly = project(graph({ contracts: true, layer: false }));
  const codeOnly = project(graph({ contracts: false, layer: false }));

  it("ships one template version for both changes", () => {
    expect(WIKI_TEMPLATE_VERSION).toBe("1.3.0");
  });

  it("the overview Graph line counts contract nodes and edges but not the derived layer", () => {
    expect(graphLine(both)).toEqual(graphLine(contractsOnly));
    const code = graphLine(codeOnly);
    const withContracts = graphLine(both);
    expect(withContracts.nodes - code.nodes).toBe(CONTRACT_NODES.length);
    expect(withContracts.edges - code.edges).toBe(CONTRACT_EDGES.length);
    expect(withContracts.evidence).toBeGreaterThan(code.evidence);
  });

  it("shows module pages and contract pages together", () => {
    expect(pagesOf(both, "module").map((page) => page.title)).toEqual([...MODULES]);
    expect(pagesOf(both, "event").map((page) => page.title)).toEqual(["orders.created#publish"]);
    expect(pagesOf(both, "contract").map((page) => page.title).sort()).toEqual(["createOrder", "orders.created#publish"]);
  });

  it("a contract node never becomes a module page, and the layer never becomes a contract page", () => {
    expect(pagesOf(both, "module").map((page) => page.title).filter((title) => title.includes("#") || title === "createOrder")).toEqual([]);
    for (const kind of ["event", "data", "contract"] as const) {
      expect(pagesOf(both, kind).map((page) => page.title).filter((title) => MODULES.includes(title as never))).toEqual([]);
    }
  });

  it("the contract pages and sections read the same with and without the derived layer", () => {
    for (const kind of ["event", "data", "contract"] as const) {
      const withLayer = pagesOf(both, kind);
      const without = pagesOf(contractsOnly, kind);
      expect(withLayer.map((page) => page.title)).toEqual(without.map((page) => page.title));
      for (const [index, page] of withLayer.entries()) {
        expect(sectionsOf(both, page)).toBe(sectionsOf(contractsOnly, without[index] as WikiPage));
      }
      const rootOf = (projection: WikiProjection): string =>
        JSON.stringify(
          projection.sections.filter(
            (section) => projection.pages.find((page) => page.id === section.pageId)?.kind === kind && projection.pages.find((page) => page.id === section.pageId)?.parentId === null,
          ),
        );
      expect(rootOf(both)).toBe(rootOf(contractsOnly));
    }
  });

  it("the module pages read the same with and without the contract layer", () => {
    const withContracts = pagesOf(both, "module");
    const without = pagesOf(project(graph({ contracts: false, layer: true })), "module");
    expect(withContracts.map((page) => page.title)).toEqual(without.map((page) => page.title));
  });

  it("a PRODUCES_CONTRACT edge is not an unresolved edge of the coverage report, and a layer edge is not either", () => {
    const unresolved = (projection: WikiProjection): string =>
      JSON.stringify(projection.sections.filter((section) => section.sectionKey === "unresolved"));
    expect(unresolved(both)).toBe(unresolved(contractsOnly));
  });

  it("is deterministic: the same graph projects to the same pages and sections", () => {
    const again = project(graph({ contracts: true, layer: true }));
    expect(JSON.stringify(again.pages)).toBe(JSON.stringify(both.pages));
    expect(JSON.stringify(again.sections)).toBe(JSON.stringify(both.sections));
  });
});
