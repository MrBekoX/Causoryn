import { cpSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  REPO_ROOT,
  call,
  dataOf,
  useWikiHarness,
  type WikiPair,
} from "./wiki-surface-harness.js";

/**
 * WP7b (CD3): contracts discovered at index time reach the snapshot-driven tools that already
 * existed — business flow event chains, the agent-context contract leg, the architecture
 * portal summary and the three wiki categories. Each test indexes a real workspace (a copy of
 * examples/fixture-contract-drift plus a consumer service) through the MCP server and reads
 * the tool outputs. Evidence: TŞ v2.1 §11, §14, §16, §16A.1.
 */

const harness = useWikiHarness("causoryn-contract-consumers-");

const CONTRACT_FIXTURE = path.join(REPO_ROOT, "examples", "fixture-contract-drift");

const CONSUMER_SERVICE = [
  "export interface Bus {",
  "  subscribe(topic: string, handler: () => void): void;",
  "}",
  "",
  "export function consumeOrderCreated(bus: Bus): void {",
  '  bus.subscribe("order-created-v1", () => undefined);',
  "}",
  "",
].join("\n");

const GRAPHQL_SDL = "type Query {\n  order(id: ID!): Order\n}\n\ntype Order {\n  id: ID!\n}\n";

function contractWorkspace(extraFiles: Readonly<Record<string, string>> = {}): string {
  const root = path.join(harness.tempRoot, "workspace");
  cpSync(CONTRACT_FIXTURE, root, { recursive: true });
  mkdirSync(path.join(root, "api"), { recursive: true });
  writeFileSync(path.join(root, "api", "schema.graphql"), GRAPHQL_SDL, "utf8");
  writeFileSync(path.join(root, "src", "services", "invoice-consumer.ts"), CONSUMER_SERVICE, "utf8");
  for (const [relativePath, content] of Object.entries(extraFiles)) {
    const target = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return root;
}

async function connectFull(
  extraFiles: Readonly<Record<string, string>> = {},
): Promise<{ pair: WikiPair; outDir: string }> {
  const root = contractWorkspace(extraFiles);
  const outDir = path.join(harness.tempRoot, "exports");
  mkdirSync(outDir, { recursive: true });
  const pair = await harness.connect({ root, toolProfile: "full", allowedOutputDirs: [outDir] });
  return { pair, outDir };
}

describe("business-flow event chains over indexed contracts", { timeout: 90_000 }, () => {
  it("reaches the consumer through the indexed EventContract (producer -> contract -> consumer)", async () => {
    const { pair } = await connectFull();
    const data = dataOf(await call(pair, "causoryn_trace_business_flow", { flowSeed: "registerOrdersApi" }));
    const flows = data.flows as Array<Record<string, unknown>>;
    // The seed also produces the HTTP contracts (createOrder, getOrder): pick the chain that
    // crosses the indexed event contract.
    const eventFlow = flows.find(
      (flow) =>
        ((flow.chainKinds as string[]) ?? []).includes("event") &&
        JSON.stringify(flow.segments).includes("order-created-v1#publish"),
    );
    expect(eventFlow, "an event chain through order-created-v1#publish").toBeDefined();
    const segments = (eventFlow as Record<string, unknown>).segments as Array<Record<string, unknown>>;
    const edges = segments.map((segment) => segment.edge as Record<string, unknown> | null);
    expect(edges.map((edge) => edge?.kind)).toContain("PRODUCES_CONTRACT");
    expect(edges.map((edge) => edge?.kind)).toContain("CONSUMES_CONTRACT");
    expect(edges.map((edge) => edge?.direction)).toContain("reverse");
    const reached = JSON.stringify(segments);
    expect(reached).toContain("order-created-v1#publish");
    expect(reached).toContain("consumeOrderCreated");
  });
});

describe("exact-name symbol resolution next to contract nodes", { timeout: 90_000 }, () => {
  // An OpenAPI operationId usually equals a handler name. Contract nodes are read from the graph
  // by kind; they must not join the symbol search, or the name stops resolving to the one function.
  const CREATE_ORDER_FUNCTION = "export function createOrder(): string {\n  return \"order\";\n}\n";

  it("find_symbols resolves a function named like an operationId to that function alone", async () => {
    const { pair } = await connectFull({ "src/create-order.ts": CREATE_ORDER_FUNCTION });
    const data = dataOf(await call(pair, "causoryn_find_symbols", { query: "createOrder" }));
    const hits = data.hits as Array<{ kind: string; qualifiedName: string; relativePath?: string }>;
    expect(hits.map((hit) => hit.kind)).not.toContain("ApiContract");
    const exact = hits.filter((hit) => hit.qualifiedName === "createOrder");
    expect(exact).toHaveLength(1);
    expect(exact[0]?.kind).toBe("Function");
    expect(exact[0]?.relativePath).toBe("src/create-order.ts");
  });

  it("preflight_change identifies targetSymbols createOrder without asking to disambiguate", async () => {
    const { pair } = await connectFull({ "src/create-order.ts": CREATE_ORDER_FUNCTION });
    const data = dataOf(
      await call(pair, "causoryn_preflight_change", {
        intent: "change the order creation",
        targetSymbols: ["createOrder"],
      }),
    );
    expect(data.requiresDisambiguation).not.toBe(true);
    const identified = data.identifiedTargets as Array<{ qualifiedName: string }>;
    expect(identified.map((target) => target.qualifiedName)).toContain("createOrder");
  });

  it("get_symbol_context resolves the name to the function and still reaches the contract by node id and kind", async () => {
    const { pair } = await connectFull({ "src/create-order.ts": CREATE_ORDER_FUNCTION });
    const byName = dataOf(await call(pair, "causoryn_get_symbol_context", { symbolId: "createOrder" }));
    const symbol = byName.symbol as { kind: string; qualifiedName: string; relativePath?: string };
    expect(symbol.kind).toBe("Function");
    expect(symbol.relativePath).toBe("src/create-order.ts");

    // Contract nodes stay readable by kind and by node id.
    const byKind = dataOf(
      await call(pair, "causoryn_find_symbols", { query: "order-created-v1", kind: "EventContract" }),
    );
    const contractHits = byKind.hits as Array<{ symbolId: string; kind: string }>;
    expect(contractHits.length).toBeGreaterThan(0);
    expect(contractHits.every((hit) => hit.kind === "EventContract")).toBe(true);
    const contractId = contractHits[0]?.symbolId as string;
    const byId = dataOf(await call(pair, "causoryn_get_symbol_context", { symbolId: contractId }));
    expect((byId.symbol as { kind: string }).kind).toBe("EventContract");
  });

  it("a business-flow seed named like an operationId is not reported as ambiguous", async () => {
    const { pair } = await connectFull({ "src/create-order.ts": CREATE_ORDER_FUNCTION });
    const data = dataOf(await call(pair, "causoryn_trace_business_flow", { flowSeed: "createOrder" }));
    expect(JSON.stringify(data)).not.toContain("ambiguous seed");
  });
});

describe("agent-context contract leg over indexed contracts", { timeout: 90_000 }, () => {
  it("fills the contract leg from the index instead of degrading it", async () => {
    const { pair } = await connectFull();
    const data = dataOf(
      await call(pair, "causoryn_get_agent_context", {
        // The contract leg intersects the task words with the split identifier parts of the
        // contract name (create, order), not with the whole camelCase identifier.
        task: "inspect the create order contract",
        tokenBudget: 2048,
      }),
    );
    const degraded = data.degradedLegs as Array<Record<string, unknown>>;
    expect(degraded.some((leg) => leg.leg === "contract")).toBe(false);
    expect(data.legsApplied as string[]).toContain("contract");
    const items = data.contextItems as Array<Record<string, unknown>>;
    const contractItem = items.find((item) => item.qualifiedName === "createOrder");
    expect(contractItem, "createOrder context item").toBeDefined();
    expect((contractItem?.legs as string[]) ?? []).toContain("contract");
  });
});

describe("architecture portal over indexed contracts", { timeout: 90_000 }, () => {
  it("reports contractCount > 0 and lists the contract nodes in the exported blueprint", async () => {
    const { pair, outDir } = await connectFull();
    const data = dataOf(
      await call(pair, "causoryn_export_documentation", { format: "json", outputDir: outDir }),
    );
    const summary = data.architectureSummary as { contractCount: number };
    expect(summary.contractCount).toBeGreaterThan(0);
    const exported = readFileSync(String(data.path), "utf8");
    expect(exported).toContain("createOrder");
    // The exported file never carries an absolute workspace path.
    expect(exported).not.toContain(path.join(harness.tempRoot, "workspace"));
    expect(exported).not.toContain(path.join(harness.tempRoot, "workspace").replaceAll("\\", "/"));
  });
});

describe("wiki categories over indexed contracts", { timeout: 120_000 }, () => {
  async function pagesOfKind(pair: WikiPair, kind: string): Promise<string[]> {
    const tree = dataOf(await call(pair, "causoryn_wiki_get_tree", { limit: 200 }));
    const nodes = (tree.nodes as Array<{ pageId: string; kind: string }>).filter((node) => node.kind === kind);
    const rendered: string[] = [];
    for (const node of nodes) {
      const page = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId: node.pageId }));
      rendered.push(String(page.renderedMarkdown));
    }
    return rendered;
  }

  it("generates events-integrations, data-schemas and contracts-policies pages from the index", async () => {
    const { pair } = await connectFull();
    dataOf(await call(pair, "causoryn_wiki_build", { mode: "full" }));

    const events = (await pagesOfKind(pair, "event")).join("\n");
    expect(events).toContain("order-created-v1#publish");
    expect(events).toContain("registerOrdersApi");
    expect(events).toContain("consumeOrderCreated");

    const data = (await pagesOfKind(pair, "data")).join("\n");
    expect(data).toContain("table:orders");
    expect(data).toContain("OrderRepository.insert");

    const contracts = (await pagesOfKind(pair, "contract")).join("\n");
    expect(contracts).toContain("createOrder");
    expect(contracts).toContain("table:orders");
    expect(contracts).toContain("order-created-v1#publish");
  });
});
