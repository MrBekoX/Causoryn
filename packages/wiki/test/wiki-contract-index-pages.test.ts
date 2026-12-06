import { describe, expect, it } from "vitest";

import {
  createSnapshot,
  type SnapshotEdgeInput,
  type SnapshotGraph,
  type SnapshotNodeInput,
} from "@causoryn/domain";

import {
  projectWiki,
  wikiProjectionCanonicalJson,
  type WikiPage,
  type WikiProjection,
} from "../src/index.js";

/**
 * WP7b: contract nodes and PRODUCES_CONTRACT / CONSUMES_CONTRACT edges now arrive from the
 * index, so the Events & Integrations, Data & Schemas and Contracts & Policies pages are built
 * from them (TŞ v2.1 §16A.1 taxonomy; K-013). Without contract data the sections stay
 * `no_data` with empty content — nothing is invented (§16A.1).
 */

const WS = "ws_wiki_contracts";
const BUILT_AT = "2026-12-05T10:00:00.000Z";

function span(relativePath: string, startLine = 1, endLine = 1) {
  return { relativePath, startLine, endLine, sourceHash: `sha256:${relativePath}` };
}

const PRODUCER: SnapshotNodeInput = {
  kind: "Function",
  qualifiedName: "publishOrder",
  relativePath: "src/orders.ts",
  location: span("src/orders.ts", 3, 9),
  language: "typescript",
};
const CONSUMER: SnapshotNodeInput = {
  kind: "Function",
  qualifiedName: "onOrderCreated",
  relativePath: "src/billing.ts",
  location: span("src/billing.ts", 2, 6),
  language: "typescript",
};
const READER: SnapshotNodeInput = {
  kind: "Method",
  qualifiedName: "OrderRepository.insert",
  relativePath: "src/repo.ts",
  location: span("src/repo.ts", 4, 8),
  language: "typescript",
};
const EVENT_CONTRACT: SnapshotNodeInput = {
  kind: "EventContract",
  qualifiedName: "orders.created#publish",
  relativePath: "asyncapi.yaml",
  location: span("asyncapi.yaml", 5, 12),
  attributes: { sourceKind: "asyncapi", topic: "orders.created", channelDirection: "publish" },
};
const SQL_CONTRACT: SnapshotNodeInput = {
  kind: "SchemaContract",
  qualifiedName: "table:orders",
  relativePath: "db/001.sql",
  location: span("db/001.sql", 1, 6),
  attributes: { sourceKind: "sql" },
};
const JSON_SCHEMA_CONTRACT: SnapshotNodeInput = {
  kind: "SchemaContract",
  qualifiedName: "OrderCreatedPayload",
  relativePath: "schemas/order.schema.json",
  location: span("schemas/order.schema.json", 1, 20),
  attributes: { sourceKind: "json-schema" },
};
const API_CONTRACT: SnapshotNodeInput = {
  kind: "ApiContract",
  qualifiedName: "createOrder",
  relativePath: "openapi.yaml",
  location: span("openapi.yaml", 6, 20),
  attributes: { sourceKind: "openapi", method: "POST", route: "/orders" },
};

function evidence(relativePath: string) {
  return {
    kind: "contract-match",
    span: span(relativePath),
    analyzerId: "contracts-index",
    analyzerVersion: "0.1.0",
    rationale: `contract anchor in ${relativePath}`,
  };
}

function graph(nodes: readonly SnapshotNodeInput[], edges: readonly SnapshotEdgeInput[]): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-contracts", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp4|ts-adapter@0.1.0|derive=contracts1",
    state: "ready",
    createdAt: "2026-12-05T09:00:00.000Z",
    nodes: [{ kind: "Workspace", qualifiedName: "demo" }, ...nodes],
    edges,
  });
}

function fullGraph(reverse = false): SnapshotGraph {
  const nodes = [PRODUCER, CONSUMER, READER, EVENT_CONTRACT, SQL_CONTRACT, JSON_SCHEMA_CONTRACT, API_CONTRACT];
  const edges: SnapshotEdgeInput[] = [
      {
        kind: "PRODUCES_CONTRACT",
        from: PRODUCER,
        to: EVENT_CONTRACT,
        resolution: "verified",
        evidence: [evidence("src/orders.ts"), evidence("asyncapi.yaml")],
      },
      {
        kind: "CONSUMES_CONTRACT",
        from: CONSUMER,
        to: EVENT_CONTRACT,
        resolution: "heuristic",
        evidence: [evidence("src/billing.ts"), evidence("asyncapi.yaml")],
      },
      {
        kind: "CONSUMES_CONTRACT",
        from: READER,
        to: SQL_CONTRACT,
        resolution: "verified",
        evidence: [evidence("src/repo.ts"), evidence("db/001.sql")],
      },
      {
        kind: "PRODUCES_CONTRACT",
        from: PRODUCER,
        to: API_CONTRACT,
        resolution: "verified",
        evidence: [evidence("src/orders.ts"), evidence("openapi.yaml")],
      },
  ];
  return reverse ? graph([...nodes].reverse(), [...edges].reverse()) : graph(nodes, edges);
}

function project(source: SnapshotGraph): WikiProjection {
  return projectWiki(source, { builtAt: BUILT_AT });
}

function children(projection: WikiProjection, kind: WikiPage["kind"]): WikiPage[] {
  return projection.pages.filter((page) => page.kind === kind && page.parentId !== null);
}

function root(projection: WikiProjection, kind: WikiPage["kind"]): WikiPage {
  const page = projection.pages.find((entry) => entry.kind === kind && entry.parentId === null);
  expect(page, `root ${kind}`).toBeDefined();
  return page as WikiPage;
}

function sectionOf(projection: WikiProjection, page: WikiPage, sectionKey: string) {
  const section = projection.sections.find((entry) => entry.pageId === page.id && entry.sectionKey === sectionKey);
  expect(section, `${page.route} section ${sectionKey}`).toBeDefined();
  return section as NonNullable<typeof section>;
}

describe("Events & Integrations page", () => {
  it("lists EventContract nodes and gives each a page with publishers and subscribers", () => {
    const projection = project(fullGraph());
    const events = sectionOf(projection, root(projection, "event"), "events");
    expect(events.status).toBe("ok");
    expect(events.generatedMarkdown).toContain("orders.created#publish");

    const eventPages = children(projection, "event");
    expect(eventPages.map((page) => page.title)).toEqual(["orders.created#publish"]);
    const page = eventPages[0] as WikiPage;
    expect(page.route.startsWith("/wiki/events-integrations/")).toBe(true);

    const publishers = sectionOf(projection, page, "publishers");
    expect(publishers.status).toBe("ok");
    expect(publishers.generatedMarkdown).toContain("publishOrder");
    expect(publishers.evidenceRefs.length).toBeGreaterThan(0);

    const subscribers = sectionOf(projection, page, "subscribers");
    expect(subscribers.generatedMarkdown).toContain("onOrderCreated");
    // A heuristic consumer match is never presented as verified.
    expect(subscribers.status).toBe("partial");
    expect(subscribers.generatedMarkdown).toContain("heuristic");
  });
});

describe("Data & Schemas page", () => {
  it("lists SQL SchemaContract nodes with their readers/writers and leaves other schemas to the contract pages", () => {
    const projection = project(fullGraph());
    const schemas = sectionOf(projection, root(projection, "data"), "schemas");
    expect(schemas.status).toBe("ok");
    expect(schemas.generatedMarkdown).toContain("sql");

    const dataPages = children(projection, "data");
    expect(dataPages.map((page) => page.title)).toEqual(["table:orders"]);
    const access = sectionOf(projection, dataPages[0] as WikiPage, "readers-writers");
    expect(access.status).toBe("ok");
    expect(access.generatedMarkdown).toContain("OrderRepository.insert");
  });
});

describe("Contracts & Policies page", () => {
  it("lists every contract node and shows producers and consumers on the contract page", () => {
    const projection = project(fullGraph());
    const list = sectionOf(projection, root(projection, "contract"), "contracts");
    expect(list.status).toBe("ok");
    for (const name of ["orders.created#publish", "table:orders", "OrderCreatedPayload", "createOrder"]) {
      expect(list.generatedMarkdown).toContain(name);
    }
    const contractPages = children(projection, "contract");
    expect(contractPages).toHaveLength(4);
    const apiPage = contractPages.find((page) => page.title === "createOrder") as WikiPage;
    const apiProducers = sectionOf(projection, apiPage, "producers-consumers");
    expect(apiProducers.status).toBe("ok");
    expect(apiProducers.generatedMarkdown).toContain("publishOrder");
    // Definition section keeps working.
    expect(sectionOf(projection, apiPage, "definition").status).toBe("ok");
  });
});

describe("without contract data", () => {
  it("keeps the three category sections no_data and empty, and adds no child pages", () => {
    const projection = project(graph([PRODUCER], []));
    expect(sectionOf(projection, root(projection, "event"), "events").status).toBe("no_data");
    expect(sectionOf(projection, root(projection, "data"), "schemas").status).toBe("no_data");
    expect(sectionOf(projection, root(projection, "contract"), "contracts").status).toBe("no_data");
    expect(sectionOf(projection, root(projection, "event"), "events").generatedMarkdown).toBe("");
    expect(children(projection, "event")).toEqual([]);
    expect(children(projection, "data")).toEqual([]);
    expect(children(projection, "contract")).toEqual([]);
  });

  it("a contract-only snapshot without edges shows no producers or consumers instead of inventing them", () => {
    const projection = project(graph([EVENT_CONTRACT, SQL_CONTRACT], []));
    const eventPage = children(projection, "event")[0] as WikiPage;
    expect(sectionOf(projection, eventPage, "publishers").status).toBe("no_data");
    expect(sectionOf(projection, eventPage, "subscribers").status).toBe("no_data");
    const dataPage = children(projection, "data")[0] as WikiPage;
    expect(sectionOf(projection, dataPage, "readers-writers").status).toBe("no_data");
    // A contract page without edges keeps its definition only: the section list of graphs
    // that carry no contract edge is unchanged by this feature.
    for (const page of children(projection, "contract")) {
      expect(projection.sections.filter((entry) => entry.pageId === page.id).map((entry) => entry.sectionKey)).toEqual([
        "definition",
      ]);
    }
  });

  it("a snapshot with only a JSON Schema contract has a contract page but no data page", () => {
    const projection = project(graph([JSON_SCHEMA_CONTRACT], []));
    expect(children(projection, "contract")).toHaveLength(1);
    expect(children(projection, "data")).toEqual([]);
    expect(sectionOf(projection, root(projection, "data"), "schemas").status).toBe("no_data");
  });
});

describe("caps and determinism", () => {
  function manyEventContracts(count: number): SnapshotNodeInput[] {
    return Array.from({ length: count }, (_, index) => ({
      kind: "EventContract" as const,
      qualifiedName: `topic-${String(index).padStart(4, "0")}#publish`,
      relativePath: "asyncapi.yaml",
      location: span("asyncapi.yaml", index + 1, index + 1),
      attributes: { sourceKind: "asyncapi" },
    }));
  }

  it("caps contract-derived child pages and reports the limit", () => {
    const projection = project(graph(manyEventContracts(350), []));
    expect(children(projection, "event")).toHaveLength(300);
    expect(children(projection, "contract")).toHaveLength(300);
    expect(projection.warnings.some((warning) => warning.includes("Page kind 'event'"))).toBe(true);
    expect(projection.warnings.some((warning) => warning.includes("Page kind 'contract'"))).toBe(true);
  });

  it("keeps Event/Topic/Queue and Table pages uncapped: only contract nodes count against the limit (C4)", () => {
    const topics: SnapshotNodeInput[] = Array.from({ length: 320 }, (_, index) => ({
      kind: "Topic" as const,
      qualifiedName: `topic-${String(index).padStart(4, "0")}`,
    }));
    const tables: SnapshotNodeInput[] = Array.from({ length: 320 }, (_, index) => ({
      kind: "Table" as const,
      qualifiedName: `table_${String(index).padStart(4, "0")}`,
    }));
    const projection = project(graph([...topics, ...tables, ...manyEventContracts(10)], []));
    // Every legacy node keeps its page (the previous behaviour), and so do the few contracts.
    expect(children(projection, "event")).toHaveLength(330);
    expect(children(projection, "data")).toHaveLength(320);
    expect(projection.warnings.some((warning) => warning.includes("Page kind 'event'"))).toBe(false);
    expect(projection.warnings.some((warning) => warning.includes("Page kind 'data'"))).toBe(false);
  });

  it("caps only the contract part of a mixed event page set and says that it did", () => {
    const topics: SnapshotNodeInput[] = Array.from({ length: 5 }, (_, index) => ({
      kind: "Topic" as const,
      qualifiedName: `legacy-topic-${String(index)}`,
    }));
    const projection = project(graph([...topics, ...manyEventContracts(305)], []));
    expect(children(projection, "event")).toHaveLength(305);
    const warning = projection.warnings.find((entry) => entry.includes("Page kind 'event'"));
    expect(warning).toContain("305 matching contract nodes");
    expect(warning).toContain("300 contract pages generated");
  });

  it("is deterministic and independent of node and edge order", () => {
    const forward = wikiProjectionCanonicalJson(project(fullGraph()));
    expect(wikiProjectionCanonicalJson(project(fullGraph()))).toBe(forward);
    expect(wikiProjectionCanonicalJson(project(fullGraph(true)))).toBe(forward);
  });
});
