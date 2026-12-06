import { afterEach, describe, expect, it } from "vitest";

import {
  type SnapshotEdgeInput,
  type SnapshotGraph,
} from "@causoryn/domain";
import type {
  ContractIndexInput,
  ContractIndexingPort,
} from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexService } from "../src/index.js";
import {
  FIXED_CLOCK,
  createContractIndexService,
  createContractWorkspace,
  createEmptyWorkspace,
  type ContractWorkspace,
} from "./helpers/contract-workspace.js";
import {
  CSHARP,
  OPENAPI,
  csharpFacts,
  createShopWorkspace,
  createStubs,
  declaration,
  fileNode,
  ref,
  routesTo,
  serviceFor,
  sidecar,
  span,
  type FactsOf,
} from "./helpers/adapter-route-stubs.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * The contract layer links the route registrations the language adapters resolved
 * (`Endpoint` nodes with a `ROUTES_TO` handler) to the spec operation of the same route, not only
 * the `router.get("/x")` lines the line scanner reads.
 *
 * The sidecar adapters (C#, Python, Go, Rust) are stubbed with exact adapter-shaped output (see
 * `helpers/adapter-route-stubs.ts`). The stubs are asked only for the files they are given, so an
 * incremental run proves that cached `file_facts` (Endpoint nodes and ROUTES_TO edges included)
 * feed the layer exactly like a fresh adapter run does.
 */

const workspaces: ContractWorkspace[] = [];
function track(workspace: ContractWorkspace): ContractWorkspace {
  workspaces.push(workspace);
  return workspace;
}
afterEach(() => {
  for (const workspace of workspaces.splice(0)) workspace.dispose();
});

function shopWorkspace(): ContractWorkspace {
  return track(createShopWorkspace());
}


/* ------------------------------------------------------------------ */
/* Snapshot readers                                                   */
/* ------------------------------------------------------------------ */

interface ContractEdgeView {
  readonly kind: string;
  readonly from: string;
  readonly fromKind: string;
  readonly to: string;
  readonly resolution: string;
  readonly spans: readonly string[];
  readonly rationale: string;
}

/** Locale independent order, so the expectations hold on every machine. */
function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function contractEdgesOf(snapshot: SnapshotGraph): ContractEdgeView[] {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const evidence = new Map(snapshot.evidence.map((entry) => [entry.id, entry]));
  return snapshot.edges
    .filter((edge) => edge.kind === "PRODUCES_CONTRACT" || edge.kind === "CONSUMES_CONTRACT")
    .map((edge) => {
      const entries = edge.evidenceIds.map((id) => evidence.get(id));
      return {
        kind: edge.kind,
        from: nodes.get(edge.from)?.qualifiedName ?? "?",
        fromKind: nodes.get(edge.from)?.kind ?? "?",
        to: nodes.get(edge.to)?.qualifiedName ?? "?",
        resolution: edge.resolution,
        spans: entries.map((entry) => `${entry?.span?.relativePath}:${String(entry?.span?.startLine)}-${String(entry?.span?.endLine)}`),
        rationale: entries[0]?.rationale ?? "",
      };
    })
    .sort((a, b) => byCodePoint(`${a.from}>${a.to}`, `${b.from}>${b.to}`));
}

function edgeTo(snapshot: SnapshotGraph, contract: string): ContractEdgeView[] {
  return contractEdgesOf(snapshot).filter((edge) => edge.to === contract);
}

function graphOf(snapshot: SnapshotGraph): string {
  return JSON.stringify({ nodes: snapshot.nodes, edges: snapshot.edges, evidence: snapshot.evidence });
}

/* ------------------------------------------------------------------ */
/* Adapter registrations link to the spec route                         */
/* ------------------------------------------------------------------ */

describe("index-time contract layer — adapter route registrations", () => {
  it("links a C# attribute route to the spec operation: verified, from the handler method", async () => {
    const workspace = shopWorkspace();
    const result = await serviceFor(workspace.root, createStubs()).runIndexAsync(workspace.root);
    expect(result.published).toBe(true);
    const edges = edgeTo(result.snapshot, "updateOrder");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ContractEdgeView];
    expect(edge.kind).toBe("PRODUCES_CONTRACT");
    expect(edge.from).toBe("Shop.OrdersController.Update");
    expect(edge.fromKind).toBe("Method");
    expect(edge.resolution).toBe("verified");
    // The code span is the registration line, then the spec span.
    expect(edge.spans).toEqual(["src/Orders.cs:3-3", "openapi.yaml:6-6"]);
    expect(edge.rationale).toContain("method and path shape equal");
  });

  it("does not link a PATCH registration to a PUT operation of the same path", async () => {
    const workspace = shopWorkspace();
    const result = await serviceFor(workspace.root, createStubs()).runIndexAsync(workspace.root);
    const producers = contractEdgesOf(result.snapshot).map((edge) => edge.from);
    expect(producers).not.toContain("Shop.OrdersController.Patch");
  });

  it("links a Go registration without a method as heuristic route-any-method, never verified", async () => {
    const workspace = shopWorkspace();
    const result = await serviceFor(workspace.root, createStubs()).runIndexAsync(workspace.root);
    const edges = edgeTo(result.snapshot, "getHealth");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ContractEdgeView];
    expect(edge.from).toBe("main.healthHandler");
    expect(edge.fromKind).toBe("Function");
    expect(edge.resolution).toBe("heuristic");
    expect(edge.spans).toEqual(["src/server.go:5-5", "openapi.yaml:12-12"]);
    expect(edge.rationale).toContain("carries no HTTP method");
  });

  it("links a Rust route whose Endpoint node is virtual (no file): its place is the edge evidence", async () => {
    const workspace = shopWorkspace();
    const result = await serviceFor(workspace.root, createStubs()).runIndexAsync(workspace.root);
    const edges = edgeTo(result.snapshot, "createItem");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ContractEdgeView];
    expect(edge.from).toBe("create_item");
    expect(edge.resolution).toBe("verified");
    expect(edge.spans).toEqual(["src/lib.rs:2-2", "openapi.yaml:18-18"]);
  });

  it("links a Python decorator route that the line scanner does not read", async () => {
    const workspace = shopWorkspace();
    const result = await serviceFor(workspace.root, createStubs()).runIndexAsync(workspace.root);
    const edges = edgeTo(result.snapshot, "deleteItem");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ContractEdgeView];
    expect(edge.from).toBe("items.delete_item");
    expect(edge.resolution).toBe("verified");
    expect(edge.spans).toEqual(["src/items.py:3-3", "openapi.yaml:24-24"]);
  });

  it("the synchronous run keeps its L0 file nodes and adds no adapter route (no deep analysis there)", () => {
    const workspace = shopWorkspace();
    const result = serviceFor(workspace.root, createStubs()).runIndex(workspace.root);
    // A synchronous run cannot run the sidecars, so no registration is known: no edge, no crash.
    expect(contractEdgesOf(result.snapshot).filter((edge) => edge.to === "updateOrder")).toEqual([]);
    expect(result.published).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* What the layer hands to the port, and what it refuses to trust     */
/* ------------------------------------------------------------------ */

function spyPort(): { readonly port: ContractIndexingPort; readonly inputs: ContractIndexInput[] } {
  const inputs: ContractIndexInput[] = [];
  const real = createTestIndexingAdapters().contracts;
  return {
    inputs,
    port: {
      analyzerId: real.analyzerId,
      version: real.version,
      indexContracts(input) {
        inputs.push(input);
        return real.indexContracts(input);
      },
    },
  };
}

describe("index-time contract layer — what an adapter registration must carry", () => {
  it("passes the registrations of every sidecar to the port with their span and verified handler", async () => {
    const workspace = shopWorkspace();
    const spy = spyPort();
    await serviceFor(workspace.root, createStubs(), new InMemoryGraphRepository(), spy.port).runIndexAsync(workspace.root);
    expect(spy.inputs).toHaveLength(1);
    const endpoints = [...((spy.inputs[0] as ContractIndexInput).endpoints ?? [])]
      .map((endpoint) => ({
        method: endpoint.method,
        route: endpoint.route,
        handler: endpoint.handler?.qualifiedName,
        span: `${endpoint.span.relativePath}:${String(endpoint.span.startLine)}`,
      }))
      .sort((a, b) => byCodePoint(a.span, b.span));
    expect(endpoints).toEqual([
      { method: "PUT", route: "/api/orders/{id}", handler: "Shop.OrdersController.Update", span: "src/Orders.cs:3" },
      { method: "PATCH", route: "/api/orders/{id}", handler: "Shop.OrdersController.Patch", span: "src/Orders.cs:5" },
      { method: "DELETE", route: "/api/items/{itemId}", handler: "items.delete_item", span: "src/items.py:3" },
      { method: "POST", route: "/api/items", handler: "create_item", span: "src/lib.rs:2" },
      { method: "*", route: "/health", handler: "main.healthHandler", span: "src/server.go:5" },
    ]);
  });

  it("falls back to the symbol around the registration line when the handler link is only heuristic", async () => {
    const workspace = track(createEmptyWorkspace("causoryn-endpoint-heuristic-"));
    workspace.write("openapi.yaml", OPENAPI);
    workspace.write("src/Startup.cs", ["namespace Shop;", "public class Startup {", '  public void Configure() { app.Map("/health"); }', "}", ""].join("\n"));
    const stubs = createStubs();
    const guessed: FactsOf = (path, _content, hash) => {
      const endpoint = ref("Endpoint", "GET /health", path);
      const configure = declaration("Method", "Shop.Startup.Configure", path, "csharp", hash, 3);
      const guess = declaration("Method", "Shop.Other.Guess", path, "csharp", hash, 4);
      return {
        nodes: [
          fileNode(path, "csharp"),
          configure,
          guess,
          { kind: "Endpoint", qualifiedName: endpoint.qualifiedName, language: "csharp", relativePath: path, attributes: { method: "GET", path: "/health" }, location: span(path, 3, hash) },
        ],
        edges: [routesTo(endpoint, ref("Method", guess.qualifiedName, path), "route-attribute", span(path, 3, hash), "heuristic")],
      };
    };
    const result = await serviceFor(workspace.root, { ...stubs, csharp: sidecar(guessed) }).runIndexAsync(workspace.root);
    const edges = edgeTo(result.snapshot, "getHealth");
    expect(edges.map((edge) => edge.from)).toEqual(["Shop.Startup.Configure"]);
    // No adapter proved the handler: the link is never verified.
    expect(edges.map((edge) => edge.resolution)).toEqual(["heuristic"]);
    expect(edges[0]?.rationale).toMatch(/handler is not proven/u);
  });

  it("does not trust a handler outside the analysis set (an external target): the registering symbol, heuristic", async () => {
    const workspace = track(createEmptyWorkspace("causoryn-endpoint-external-"));
    workspace.write("openapi.yaml", OPENAPI);
    workspace.write("src/Startup.cs", ["namespace Shop;", "public class Startup {", '  public void Configure() { app.Map("/health"); }', "}", ""].join("\n"));
    const external: FactsOf = (path, _content, hash) => {
      const endpoint = ref("Endpoint", "GET /health", path);
      const configure = declaration("Method", "Shop.Startup.Configure", path, "csharp", hash, 3);
      return {
        nodes: [
          fileNode(path, "csharp"),
          configure,
          { kind: "Endpoint", qualifiedName: endpoint.qualifiedName, language: "csharp", relativePath: path, attributes: { method: "GET", path: "/health" }, location: span(path, 3, hash) },
          { kind: "UnknownExternal", qualifiedName: "HealthHandler", attributes: {} },
        ],
        edges: [routesTo(endpoint, ref("UnknownExternal", "HealthHandler"), "route-attribute", span(path, 3, hash))],
      };
    };
    const result = await serviceFor(workspace.root, { ...createStubs(), csharp: sidecar(external) }).runIndexAsync(workspace.root);
    const edges = edgeTo(result.snapshot, "getHealth");
    expect(edges.map((edge) => edge.from)).toEqual(["Shop.Startup.Configure"]);
    expect(edges.map((edge) => edge.resolution)).toEqual(["heuristic"]);
  });

  it("an Endpoint without a ROUTES_TO edge sits at its own location: one heuristic edge from the symbol around it", async () => {
    const workspace = track(createEmptyWorkspace("causoryn-endpoint-bare-"));
    workspace.write("openapi.yaml", OPENAPI);
    workspace.write("src/Startup.cs", ["namespace Shop;", "public class Startup {", '  public void Configure() { app.Map("/health"); }', "}", ""].join("\n"));
    const bare: FactsOf = (path, _content, hash) => ({
      nodes: [
        fileNode(path, "csharp"),
        declaration("Method", "Shop.Startup.Configure", path, "csharp", hash, 3),
        { kind: "Endpoint", qualifiedName: "GET /health", language: "csharp", relativePath: path, attributes: { method: "GET", path: "/health" }, location: span(path, 3, hash) },
      ],
      edges: [],
    });
    const result = await serviceFor(workspace.root, { ...createStubs(), csharp: sidecar(bare) }).runIndexAsync(workspace.root);
    const edges = edgeTo(result.snapshot, "getHealth");
    expect(edges.map((edge) => `${edge.from}:${edge.resolution}`)).toEqual(["Shop.Startup.Configure:heuristic"]);
    expect(edges[0]?.spans[0]).toBe("src/Startup.cs:3-3");
  });

  it("ignores an Endpoint without a ROUTES_TO edge whose own location describes other file content", async () => {
    const workspace = track(createEmptyWorkspace("causoryn-endpoint-bare-stale-"));
    workspace.write("openapi.yaml", OPENAPI);
    workspace.write("src/Startup.cs", ["namespace Shop;", "public class Startup {", '  public void Configure() { app.Map("/health"); }', "}", ""].join("\n"));
    const stale: FactsOf = (path, _content, hash) => ({
      nodes: [
        fileNode(path, "csharp"),
        declaration("Method", "Shop.Startup.Configure", path, "csharp", hash, 3),
        { kind: "Endpoint", qualifiedName: "GET /health", language: "csharp", relativePath: path, attributes: { method: "GET", path: "/health" }, location: span(path, 3, "0".repeat(64)) },
      ],
      edges: [],
    });
    const result = await serviceFor(workspace.root, { ...createStubs(), csharp: sidecar(stale) }).runIndexAsync(workspace.root);
    expect(edgeTo(result.snapshot, "getHealth")).toEqual([]);
  });

  it("ignores a registration whose evidence span describes other file content than the inventory", async () => {
    const workspace = track(createEmptyWorkspace("causoryn-endpoint-stale-"));
    workspace.write("openapi.yaml", OPENAPI);
    workspace.write("src/Orders.cs", CSHARP);
    const stale: FactsOf = (path, content, hash) => {
      const facts = csharpFacts(path, content, hash);
      return {
        nodes: facts.nodes,
        edges: facts.edges.map((edge) => ({
          ...edge,
          evidence: (edge.evidence ?? []).map((entry) => ({
            ...entry,
            span: entry.span === undefined ? undefined : { ...entry.span, sourceHash: "0".repeat(64) },
          })),
        })) as SnapshotEdgeInput[],
      };
    };
    const result = await serviceFor(workspace.root, { ...createStubs(), csharp: sidecar(stale) }).runIndexAsync(workspace.root);
    expect(edgeTo(result.snapshot, "updateOrder")).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* Incremental = full, with the Endpoint facts served from the cache  */
/* ------------------------------------------------------------------ */

describe("index-time contract layer — incremental runs equal a fresh full run", () => {
  it("a spec-only change republishes the same graph while the sidecars are not asked again (cached Endpoint facts)", async () => {
    const workspace = shopWorkspace();
    const stubs = createStubs();
    const repository = new InMemoryGraphRepository();
    const service = serviceFor(workspace.root, stubs, repository);
    const first = await service.runIndexAsync(workspace.root);
    expect(edgeTo(first.snapshot, "updateOrder")).toHaveLength(1);
    const askedAfterFull = {
      csharp: stubs.csharp.calls.length,
      python: stubs.python.calls.length,
      go: stubs.go.calls.length,
      rust: stubs.rust.calls.length,
    };

    workspace.write("openapi.yaml", `${OPENAPI}  /api/extra:\n    get:\n      operationId: getExtra\n      responses:\n        "200":\n          description: ok\n`);
    const incremental = await service.runIncrementalIndexAsync(workspace.root, ["openapi.yaml"]);
    expect(incremental.outcome).toBe("published");
    // Nothing of the sidecars was re-analysed: every Endpoint and ROUTES_TO came from file_facts.
    expect(stubs.csharp.calls.length).toBe(askedAfterFull.csharp);
    expect(stubs.python.calls.length).toBe(askedAfterFull.python);
    expect(stubs.go.calls.length).toBe(askedAfterFull.go);
    expect(stubs.rust.calls.length).toBe(askedAfterFull.rust);
    expect(edgeTo(incremental.snapshot, "updateOrder")).toHaveLength(1);
    expect(edgeTo(incremental.snapshot, "getHealth")).toHaveLength(1);
    expect(edgeTo(incremental.snapshot, "createItem")).toHaveLength(1);
    expect(edgeTo(incremental.snapshot, "deleteItem")).toHaveLength(1);

    const fresh = await serviceFor(workspace.root, createStubs()).runIndexAsync(workspace.root);
    expect(graphOf(incremental.snapshot)).toBe(graphOf(fresh.snapshot));
  });

  it("a changed C# file moves its registration lines; the other languages stay cached; still equal to a full run", async () => {
    const workspace = shopWorkspace();
    const stubs = createStubs();
    const repository = new InMemoryGraphRepository();
    const service = serviceFor(workspace.root, stubs, repository);
    await service.runIndexAsync(workspace.root);
    const goCalls = stubs.go.calls.length;
    const rustCalls = stubs.rust.calls.length;
    const pythonCalls = stubs.python.calls.length;

    workspace.write("src/Orders.cs", `// moved down by two lines\n// second line\n${CSHARP}`);
    const incremental = await service.runIncrementalIndexAsync(workspace.root, ["src/Orders.cs"]);
    expect(incremental.outcome).toBe("published");
    expect(stubs.csharp.calls.at(-1)).toEqual(["src/Orders.cs"]);
    expect(stubs.go.calls.length).toBe(goCalls);
    expect(stubs.rust.calls.length).toBe(rustCalls);
    expect(stubs.python.calls.length).toBe(pythonCalls);

    const moved = edgeTo(incremental.snapshot, "updateOrder");
    expect(moved).toHaveLength(1);
    expect((moved[0] as ContractEdgeView).spans[0]).toBe("src/Orders.cs:5-5");

    const fresh = await serviceFor(workspace.root, createStubs()).runIndexAsync(workspace.root);
    expect(graphOf(incremental.snapshot)).toBe(graphOf(fresh.snapshot));
  });

  it("deleting the Go file drops its edge and equals a fresh full run", async () => {
    const workspace = shopWorkspace();
    const service = serviceFor(workspace.root, createStubs(), new InMemoryGraphRepository());
    await service.runIndexAsync(workspace.root);
    workspace.remove("src/server.go");
    const incremental = await service.runIncrementalIndexAsync(workspace.root, ["src/server.go"]);
    expect(edgeTo(incremental.snapshot, "getHealth")).toEqual([]);
    const fresh = await serviceFor(workspace.root, createStubs()).runIndexAsync(workspace.root);
    expect(graphOf(incremental.snapshot)).toBe(graphOf(fresh.snapshot));
  });
});

/* ------------------------------------------------------------------ */
/* TypeScript workspaces keep exactly the edges they had              */
/* ------------------------------------------------------------------ */

/**
 * Captured from the index layer BEFORE adapter endpoints were passed to the port: the fixture's `router.post("/orders", ...)` registrations are TypeScript routes the line
 * scanner already links; the adapter's `Endpoint` for the same line must not add or change an edge.
 */
const TS_GOLDEN: readonly string[] = [
  "CONSUMES_CONTRACT Function:registerOrdersApi -> billing.invoice-created#subscribe verified [src/services/orders-service.ts:26-26 ; asyncapi.yaml:13-13] The publish/subscribe call names the same topic as the spec channel and its direction matches the spec.",
  "CONSUMES_CONTRACT Method:BillingService.totalFor -> table:orders heuristic [src/services/billing-service.ts:18-18 ; db/001_create_orders.sql:2-7] The names match only after case/separator normalisation; kept as a heuristic link.",
  "CONSUMES_CONTRACT Method:BillingService.totalFor -> table:orders heuristic [src/services/billing-service.ts:18-18 ; db/002_alter_orders.sql:5-5] The names match only after case/separator normalisation; kept as a heuristic link.",
  "CONSUMES_CONTRACT Method:OrderRepository.insert -> table:orders verified [src/repositories/order-repository.ts:17-17 ; db/001_create_orders.sql:2-7] The code accesses a table whose name equals the SQL contract's table name.",
  "CONSUMES_CONTRACT Method:OrderRepository.insert -> table:orders verified [src/repositories/order-repository.ts:17-17 ; db/002_alter_orders.sql:5-5] The code accesses a table whose name equals the SQL contract's table name.",
  "PRODUCES_CONTRACT Function:registerOrdersApi -> createOrder verified [src/services/orders-service.ts:23-23 ; openapi-v2.yaml:6-6] The code registers an HTTP route whose method and path shape equal the spec operation's.",
  "PRODUCES_CONTRACT Function:registerOrdersApi -> createOrder verified [src/services/orders-service.ts:23-23 ; openapi.yaml:6-6] The code registers an HTTP route whose method and path shape equal the spec operation's.",
  "PRODUCES_CONTRACT Function:registerOrdersApi -> getOrder verified [src/services/orders-service.ts:24-24 ; openapi-v2.yaml:33-33] The code registers an HTTP route whose method and path shape equal the spec operation's.",
  "PRODUCES_CONTRACT Function:registerOrdersApi -> getOrder verified [src/services/orders-service.ts:24-24 ; openapi.yaml:23-23] The code registers an HTTP route whose method and path shape equal the spec operation's.",
  "PRODUCES_CONTRACT Function:registerOrdersApi -> order-created-v1#publish verified [src/services/orders-service.ts:25-25 ; asyncapi.yaml:6-6] The publish/subscribe call names the same topic as the spec channel and its direction matches the spec.",
];

/**
 * The line scanner reads `router` and `app` receivers only. An Express receiver of another name
 * (`const server = express()`) is new to the contract layer: the real TypeScript adapter (in process,
 * no stub) labels it with its Express linker and supplies the registration, in the asynchronous and
 * the synchronous run. A receiver no linker identifies stays unproven (see
 * `contract-endpoint-typescript.test.ts`).
 */
const API_SERVER_TS = [
  'import express from "express";',
  'import { updateOrder } from "./handlers";',
  "const server = express();",
  'server.put("/api/orders/:id", updateOrder);',
  "",
].join("\n");

describe("index-time contract layer — an Express route on a receiver the scanner does not read", () => {
  function apiWorkspace(): ContractWorkspace {
    const workspace = track(createEmptyWorkspace("causoryn-endpoint-ts-api-"));
    workspace.write("openapi.yaml", OPENAPI);
    workspace.write("src/handlers.ts", "export function updateOrder(): void {}\n");
    workspace.write("src/server.ts", API_SERVER_TS);
    return workspace;
  }

  function producersOf(snapshot: SnapshotGraph): ContractEdgeView[] {
    return edgeTo(snapshot, "updateOrder");
  }

  it("the asynchronous run links the handler to the spec operation, verified", async () => {
    const workspace = apiWorkspace();
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const edges = producersOf(result.snapshot);
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ContractEdgeView];
    expect(edge.fromKind).toBe("Function");
    expect(edge.from).toBe("updateOrder");
    expect(edge.resolution).toBe("verified");
    expect(edge.spans).toEqual(["src/server.ts:4-4", "openapi.yaml:6-6"]);
  });

  it("the synchronous run publishes the same edge (its TypeScript edges reach the layer too)", async () => {
    const workspace = apiWorkspace();
    const asyncResult = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const syncResult = createContractIndexService(workspace.root).runIndex(workspace.root);
    expect(producersOf(syncResult.snapshot)).toHaveLength(1);
    expect(producersOf(syncResult.snapshot)).toEqual(producersOf(asyncResult.snapshot));
  });
});

/**
 * The TypeScript adapter accepts `<x>.<verb>("/path", y)` on ANY receiver, an outgoing HTTP client call
 * included. A registration whose handler the adapter did not prove must never become a verified
 * producer of the operation it merely calls; it stays a heuristic link.
 */
const CLIENT_TS = [
  "declare const axios: { post(path: string, body: unknown): Promise<unknown> };",
  "declare const app2: { get(path: string, handler: () => Promise<string>): void };",
  "",
  "export async function submitItem(payload: object): Promise<unknown> {",
  '  return axios.post("/api/items", payload);',
  "}",
  "",
  'app2.get("/health", async () => "ok");',
  "",
].join("\n");

/** A second file: one Endpoint node exists per (route, file), so a second call in client.ts would share it. */
const INLINE_CLIENT_TS = [
  "declare const axios: { post(path: string, body: unknown): Promise<unknown> };",
  "",
  "export async function submitInline(): Promise<unknown> {",
  '  return axios.post("/api/items", { name: "inline" });',
  "}",
  "",
].join("\n");

describe("index-time contract layer — a TypeScript HTTP client call is never a verified producer", () => {
  function clientWorkspace(): ContractWorkspace {
    const workspace = track(createEmptyWorkspace("causoryn-endpoint-ts-client-"));
    workspace.write("openapi.yaml", OPENAPI);
    workspace.write("src/client.ts", CLIENT_TS);
    workspace.write("src/inline-client.ts", INLINE_CLIENT_TS);
    return workspace;
  }

  it("axios.post(path, identifier) and axios.post(path, {...}) link as heuristic, from the calling function", async () => {
    const workspace = clientWorkspace();
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const edges = edgeTo(result.snapshot, "createItem");
    expect(edges.map((edge) => `${edge.from}:${edge.resolution}`)).toEqual(["submitInline:heuristic", "submitItem:heuristic"]);
    expect(edges.every((edge) => edge.rationale.includes("handler is not proven"))).toBe(true);
  });

  it("an inline handler on a receiver the scanner does not read gives one heuristic edge", async () => {
    const workspace = clientWorkspace();
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const edges = edgeTo(result.snapshot, "getHealth");
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ from: "src/client.ts", fromKind: "File", resolution: "heuristic" });
    expect(edges[0]?.spans[0]).toBe("src/client.ts:8-8");
  });

  it("no edge of the workspace is verified", async () => {
    const workspace = clientWorkspace();
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(contractEdgesOf(result.snapshot).filter((edge) => edge.resolution === "verified")).toEqual([]);
  });

  it("the synchronous run and an incremental run publish the same graph as a fresh full run", async () => {
    const workspace = clientWorkspace();
    const service = createContractIndexService(workspace.root, new InMemoryGraphRepository());
    const full = await service.runIndexAsync(workspace.root);
    expect(createContractIndexService(workspace.root).runIndex(workspace.root).snapshot.edges.length).toBeGreaterThan(0);
    workspace.write("src/extra.ts", "export function extra(): number { return 2; }\n");
    const incremental = await service.runIncrementalIndexAsync(workspace.root, ["src/extra.ts"]);
    const fresh = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(graphOf(incremental.snapshot)).toBe(graphOf(fresh.snapshot));
    expect(edgeTo(incremental.snapshot, "createItem")).toHaveLength(edgeTo(full.snapshot, "createItem").length);
  });
});

describe("index-time contract layer — incremental runs keep an Express route the scanner does not read", () => {
  function apiWorkspace(): ContractWorkspace {
    const workspace = track(createEmptyWorkspace("causoryn-endpoint-ts-inc-"));
    workspace.write("openapi.yaml", OPENAPI);
    workspace.write("src/handlers.ts", "export function updateOrder(): void {}\n");
    workspace.write("src/server.ts", API_SERVER_TS);
    return workspace;
  }

  it("runIncrementalIndexAsync after an unrelated change equals a fresh full run", async () => {
    const workspace = apiWorkspace();
    const service = createContractIndexService(workspace.root, new InMemoryGraphRepository());
    await service.runIndexAsync(workspace.root);
    workspace.write("src/extra.ts", "export function extra(): number { return 2; }\n");
    const incremental = await service.runIncrementalIndexAsync(workspace.root, ["src/extra.ts"]);
    expect(edgeTo(incremental.snapshot, "updateOrder")).toHaveLength(1);
    const fresh = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    expect(graphOf(incremental.snapshot)).toBe(graphOf(fresh.snapshot));
  });

  it("runIncrementalIndex (synchronous) keeps the edge too", async () => {
    const workspace = apiWorkspace();
    const service = createContractIndexService(workspace.root, new InMemoryGraphRepository());
    await service.runIndexAsync(workspace.root);
    workspace.write("src/extra.ts", "export function extra(): number { return 2; }\n");
    const incremental = service.runIncrementalIndex(workspace.root, ["src/extra.ts"]);
    expect(incremental.published).toBe(true);
    expect(edgeTo(incremental.snapshot, "updateOrder")).toHaveLength(1);
  });
});

describe("index-time contract layer — TypeScript workspaces are unchanged by adapter endpoints", () => {
  it("hands the TypeScript registrations to the port too (so the golden below is not a vacuous check)", async () => {
    const workspace = track(createContractWorkspace());
    const spy = spyPort();
    await new IndexService({
      workspaceId: "ws-endpoint-anchors-ts",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [workspace.root] }),
      repository: new InMemoryGraphRepository(),
      adapters: { ...createTestIndexingAdapters(), contracts: spy.port },
      clock: FIXED_CLOCK,
      limits: { maxFiles: 500 },
    }).runIndexAsync(workspace.root);
    const registrations = ((spy.inputs[0] as ContractIndexInput).endpoints ?? []).map(
      (endpoint) => `${endpoint.method} ${endpoint.route} ${endpoint.span.relativePath}:${String(endpoint.span.startLine)}`,
    );
    expect(registrations).toEqual(
      expect.arrayContaining([
        "POST /orders src/services/orders-service.ts:23",
        "GET /orders/:orderId src/services/orders-service.ts:24",
      ]),
    );
  });

  it("publishes the same contract edges, labels and evidence as before for the contract-drift fixture", async () => {
    const workspace = track(createContractWorkspace());
    const result = await createContractIndexService(workspace.root).runIndexAsync(workspace.root);
    const nodes = new Map(result.snapshot.nodes.map((node) => [node.id, node]));
    const evidence = new Map(result.snapshot.evidence.map((entry) => [entry.id, entry]));
    const lines = result.snapshot.edges
      .filter((edge) => edge.kind === "PRODUCES_CONTRACT" || edge.kind === "CONSUMES_CONTRACT")
      .map((edge) => {
        const from = nodes.get(edge.from);
        const entries = edge.evidenceIds.map((id) => evidence.get(id));
        const spans = entries.map((entry) => `${entry?.span?.relativePath}:${String(entry?.span?.startLine)}-${String(entry?.span?.endLine)}`).join(" ; ");
        return `${edge.kind} ${from?.kind}:${from?.qualifiedName} -> ${nodes.get(edge.to)?.qualifiedName} ${edge.resolution} [${spans}] ${entries[0]?.rationale}`;
      })
      .sort();
    expect(lines).toEqual([...TS_GOLDEN]);
  });
});
