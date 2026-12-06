import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { isCargoAvailable } from "@causoryn/adapter-rust";
import type { SnapshotGraph } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { buildRoslynWorkerBinary } from "../../../tests/roslyn-worker-build.js";
import { IndexService } from "../src/index.js";
import { TEST_INDEXING_ADAPTERS } from "./helpers/default-adapters.js";

/**
 * Against the REAL sidecar workers (no stubs): the route registrations the C#, Go, Rust and
 * Python adapters resolve reach the contract layer exactly as the synthetic tests assume (an
 * `Endpoint` node with `method` / `path`, a `ROUTES_TO` edge whose evidence span matches the
 * inventory hash), and link to the OpenAPI operation of the same route.
 *
 * Each block runs only when its toolchain exists (the repo's skipIf pattern: a block that cannot
 * run is reported as skipped, never as passed). The C# block is gated on `dotnet --version` alone,
 * like `index-service-csharp.test.ts`, and uses whatever worker the index service resolves
 * (`CAUSORYN_ROSLYN_WORKER_DLL`, the flat packaged DLL, then the Debug build; `service-config.ts`
 * does not consult the Release build, the adapter's own default does). It does not look for a worker
 * itself: the locked builder of the other C# suites makes sure one exists, and a block that still gets
 * no worker FAILS on its "Roslyn worker unavailable" assertion instead of being skipped. Fixtures are
 * copied into a temporary root; they are never written.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FIXTURES = path.join(REPO_ROOT, "examples");
const NOW = "2026-12-06T00:00:00.000Z";
const GO_BINARY = process.env["CAUSORYN_GO_BINARY"]?.trim() || "go";

function runs(command: string, args: readonly string[]): boolean {
  return spawnSync(command, [...args], { encoding: "utf8", shell: false }).status === 0;
}

const pythonAvailable = runs("python", ["--version"]);
const goAvailable = runs(GO_BINARY, ["version"]);
const cargoAvailable = isCargoAvailable();
const csharpAvailable = runs("dotnet", ["--version"]);

const missing = [
  pythonAvailable ? "" : "python",
  goAvailable ? "" : "go",
  cargoAvailable ? "" : "cargo",
  csharpAvailable ? "" : "dotnet",
].filter((name) => name !== "");
if (missing.length > 0) {
  console.error(`[contract-endpoint-live] toolchain not found (${missing.join(", ")}): those live blocks are skipped (reported as not run)`);
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A temporary root holding a copy of one language fixture plus the given extra files. */
function rootWith(fixture: string, extra: Readonly<Record<string, string>>): string {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "causoryn-endpoint-live-")));
  roots.push(root);
  cpSync(path.join(FIXTURES, fixture), root, { recursive: true });
  for (const [relativePath, text] of Object.entries(extra)) writeFileSync(path.join(root, ...relativePath.split("/")), text, "utf8");
  return root;
}

function service(root: string, repository = new InMemoryGraphRepository()): IndexService {
  return new IndexService({
    workspaceId: "ws-endpoint-live",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository,
    adapters: TEST_INDEXING_ADAPTERS,
    clock: () => NOW,
    limits: { maxFiles: 5_000 },
  });
}

function spec(operations: ReadonlyArray<{ readonly route: string; readonly method: string; readonly id: string }>): string {
  const byRoute = new Map<string, typeof operations>();
  for (const operation of operations) byRoute.set(operation.route, [...(byRoute.get(operation.route) ?? []), operation]);
  const lines = ["openapi: 3.0.3", "info:", "  title: Live", '  version: "1.0"', "paths:"];
  for (const [route, entries] of byRoute) {
    lines.push(`  ${route}:`);
    for (const entry of entries) {
      lines.push(`    ${entry.method}:`, `      operationId: ${entry.id}`, "      responses:", '        "200":', "          description: ok");
    }
  }
  return `${lines.join("\n")}\n`;
}

interface Producer {
  readonly from: string;
  readonly fromKind: string;
  readonly resolution: string;
  readonly spans: readonly string[];
  readonly rationale: string;
}

function producersOf(snapshot: SnapshotGraph, contract: string): Producer[] {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const evidence = new Map(snapshot.evidence.map((entry) => [entry.id, entry]));
  return snapshot.edges
    .filter((edge) => edge.kind === "PRODUCES_CONTRACT" && nodes.get(edge.to)?.qualifiedName === contract)
    .map((edge) => {
      const entries = edge.evidenceIds.map((id) => evidence.get(id));
      return {
        from: nodes.get(edge.from)?.qualifiedName ?? "?",
        fromKind: nodes.get(edge.from)?.kind ?? "?",
        resolution: edge.resolution,
        spans: entries.map((entry) => `${entry?.span?.relativePath}:${String(entry?.span?.startLine)}`),
        rationale: entries[0]?.rationale ?? "",
      };
    });
}

function onlyProducer(snapshot: SnapshotGraph, contract: string): Producer {
  const found = producersOf(snapshot, contract);
  expect(found, `PRODUCES_CONTRACT edges to ${contract}`).toHaveLength(1);
  return found[0] as Producer;
}

function graphOf(snapshot: SnapshotGraph): string {
  return JSON.stringify({ nodes: snapshot.nodes, edges: snapshot.edges, evidence: snapshot.evidence });
}

describe.skipIf(!csharpAvailable)("real Roslyn worker: ASP.NET routes link to the spec operation", { timeout: 300_000 }, () => {
  beforeAll(() => {
    // The index service resolves the worker itself (env override, flat packaged DLL, then the Debug
    // build) and the adapter does not look further. The locked builder `index-service-csharp.test.ts`
    // uses makes sure one exists (an up-to-date build returns in seconds; a failed build fails the block).
    if ((process.env["CAUSORYN_ROSLYN_WORKER_DLL"] ?? "").trim() !== "") return;
    const build = buildRoslynWorkerBinary();
    if (build.status !== 0) throw new Error(`Roslyn worker build failed (exit=${String(build.status)})`);
  }, 300_000);

  it("links a minimal-API route and two controller routes (a differently named path parameter is the same shape)", async () => {
    const root = rootWith("fixture-csharp-orders", {
      "openapi.yaml": spec([
        { route: "/health", method: "get", id: "getHealth" },
        { route: "/api/Orders", method: "post", id: "createOrderApi" },
        { route: "/api/Orders/{orderId}", method: "get", id: "getOrderApi" },
      ]),
    });
    const result = await service(root).runIndexAsync(root);
    expect(result.published).toBe(true);
    // dotnet exists, so a missing worker is a failure of this block, not a reason to skip it.
    expect(result.warnings.filter((warning) => warning.includes("Roslyn worker unavailable"))).toEqual([]);

    const health = onlyProducer(result.snapshot, "getHealth");
    expect(health).toMatchObject({ from: "Program.Health", resolution: "verified" });
    expect(health.spans[0]).toBe("Program.cs:23");
    const create = onlyProducer(result.snapshot, "createOrderApi");
    expect(create.from).toMatch(/OrdersController\.Create$/u);
    expect(create.resolution).toBe("verified");
    expect(create.spans[0]).toBe("Controllers/OrdersController.cs:36");
    const byId = onlyProducer(result.snapshot, "getOrderApi");
    expect(byId.from).toMatch(/OrdersController\.GetById$/u);
    expect(byId.resolution).toBe("verified");
  });

  it("an incremental run that only changes the spec serves the C# facts from the cache and equals a fresh full run", async () => {
    const root = rootWith("fixture-csharp-orders", {
      "openapi.yaml": spec([{ route: "/health", method: "get", id: "getHealth" }]),
    });
    const repository = new InMemoryGraphRepository();
    const first = await service(root, repository).runIndexAsync(root);
    expect(onlyProducer(first.snapshot, "getHealth").from).toBe("Program.Health");

    writeFileSync(
      path.join(root, "openapi.yaml"),
      spec([
        { route: "/health", method: "get", id: "getHealth" },
        { route: "/api/Orders", method: "post", id: "createOrderApi" },
      ]),
      "utf8",
    );
    const incremental = await service(root, repository).runIncrementalIndexAsync(root, ["openapi.yaml"]);
    expect(incremental.outcome).toBe("published");
    expect(incremental.reanalyzedFiles ?? 0).toBe(0);
    expect(incremental.cachedFiles ?? 0).toBeGreaterThan(0);
    expect(onlyProducer(incremental.snapshot, "createOrderApi").resolution).toBe("verified");

    const fresh = await service(root).runIndexAsync(root);
    expect(graphOf(incremental.snapshot)).toBe(graphOf(fresh.snapshot));
  });
});

describe.skipIf(!goAvailable)("real Go worker: http.HandleFunc carries no method, so the link is heuristic", { timeout: 300_000 }, () => {
  it("links each registration to the operation of the same path as route-any-method, never verified", async () => {
    const root = rootWith("fixture-go-app", {
      "openapi.yaml": spec([
        { route: "/orders", method: "get", id: "listOrders" },
        { route: "/orders/create", method: "post", id: "createOrder" },
        { route: "/health", method: "get", id: "getHealth" },
      ]),
    });
    const result = await service(root).runIndexAsync(root);
    expect(result.published).toBe(true);
    for (const [contract, handler, line] of [
      ["listOrders", "main.ordersHandler", "main.go:60"],
      ["createOrder", "main.createOrderHandler", "main.go:61"],
      ["getHealth", "main.healthHandler", "main.go:62"],
    ] as const) {
      const producer = onlyProducer(result.snapshot, contract);
      expect(producer).toMatchObject({ from: handler, fromKind: "Function", resolution: "heuristic" });
      expect(producer.spans[0]).toBe(line);
      expect(producer.rationale).toContain("carries no HTTP method");
    }
  });

  it("a Go HTTP client call with a relative path never becomes a verified producer", async () => {
    // `http.Post(path, contentType, body)` and `client.Post(path, contentType, body)` look like a route
    // registration to the go-worker when the first argument is a "/"-prefixed literal: it emits an
    // `Endpoint` named after the verb (`POST /client-orders`) and a `ROUTES_TO` edge whose target is an
    // unresolved external name (the content-type literal stands in the handler position). The contract
    // layer must not call the calling function a verified producer of the operation it merely calls.
    const clientGo = `package main

import "net/http"

func submitOrder(client *http.Client) {
    http.Post("/client-orders", "application/json", nil)
    client.Post("/client-items", "application/json", nil)
}
`;
    const root = rootWith("fixture-go-app", {
      "client.go": clientGo,
      "openapi.yaml": spec([
        { route: "/client-orders", method: "post", id: "createClientOrder" },
        { route: "/client-items", method: "post", id: "createClientItem" },
      ]),
    });
    const result = await service(root).runIndexAsync(root);
    expect(result.published).toBe(true);
    const endpoints = result.snapshot.nodes
      .filter((node) => node.kind === "Endpoint" && node.qualifiedName.includes("/client-"))
      .map((node) => node.qualifiedName)
      .sort();
    // What the worker really emits: the verb of the call becomes the Endpoint method.
    expect(endpoints).toEqual(["POST /client-items", "POST /client-orders"]);
    for (const [contract, line] of [
      ["createClientOrder", "client.go:6"],
      ["createClientItem", "client.go:7"],
    ] as const) {
      const producer = onlyProducer(result.snapshot, contract);
      expect(producer).toMatchObject({ from: "main.submitOrder", fromKind: "Function", resolution: "heuristic" });
      expect(producer.spans[0]).toBe(line);
      expect(producer.rationale).toContain("handler is not proven by the adapter");
    }
  });

  it("an incremental run that only changes the spec keeps the Go edges and equals a fresh full run", async () => {
    const root = rootWith("fixture-go-app", {
      "openapi.yaml": spec([{ route: "/health", method: "get", id: "getHealth" }]),
    });
    const repository = new InMemoryGraphRepository();
    await service(root, repository).runIndexAsync(root);
    writeFileSync(
      path.join(root, "openapi.yaml"),
      spec([
        { route: "/health", method: "get", id: "getHealth" },
        { route: "/orders", method: "get", id: "listOrders" },
      ]),
      "utf8",
    );
    const incremental = await service(root, repository).runIncrementalIndexAsync(root, ["openapi.yaml"]);
    expect(incremental.outcome).toBe("published");
    expect(incremental.cachedFiles ?? 0).toBeGreaterThan(0);
    expect(onlyProducer(incremental.snapshot, "listOrders").from).toBe("main.ordersHandler");
    const fresh = await service(root).runIndexAsync(root);
    expect(graphOf(incremental.snapshot)).toBe(graphOf(fresh.snapshot));
  });
});

describe.skipIf(!cargoAvailable)("real Rust worker: virtual Endpoint nodes link through their edge evidence", { timeout: 600_000 }, () => {
  it("links #[get] and #[post] routes to their operations, verified", async () => {
    const root = rootWith("fixture-rust-app", {
      "openapi.yaml": spec([
        { route: "/orders", method: "get", id: "listOrdersRs" },
        { route: "/orders", method: "post", id: "createOrderRs" },
      ]),
    });
    const result = await service(root).runIndexAsync(root);
    expect(result.published).toBe(true);
    const list = onlyProducer(result.snapshot, "listOrdersRs");
    expect(list).toMatchObject({ from: "crate::list_orders", resolution: "verified" });
    expect(list.spans[0]).toBe("main.rs:12");
    const create = onlyProducer(result.snapshot, "createOrderRs");
    expect(create).toMatchObject({ from: "crate::create_order", resolution: "verified" });
    expect(create.spans[0]).toBe("main.rs:20");
  });
});

describe.skipIf(!pythonAvailable)("real Python worker: decorator routes the line scanner cannot read", { timeout: 300_000 }, () => {
  it("links a route on a differently named receiver, and does not duplicate the ones the scanner already reads", async () => {
    const root = rootWith("fixture-python-app", {
      "items_routes.py": [
        "from fastapi import APIRouter",
        "",
        "bp = APIRouter()",
        "",
        "",
        '@bp.delete("/items/{item_id}")',
        "def delete_item(item_id: int) -> None:",
        "    return None",
        "",
      ].join("\n"),
      "openapi.yaml": spec([
        { route: "/items/{itemId}", method: "delete", id: "deleteItem" },
        { route: "/orders", method: "get", id: "listOrders" },
      ]),
    });
    const result = await service(root).runIndexAsync(root);
    expect(result.published).toBe(true);

    const item = onlyProducer(result.snapshot, "deleteItem");
    expect(item.from).toMatch(/delete_item$/u);
    expect(item.resolution).toBe("verified");
    expect(item.spans[0]).toBe("items_routes.py:6");

    // `@app.get("/orders")` is read by the scanner AND resolved by the adapter: one edge, not two, and
    // it keeps the scanner's attachment (the decorator line lies in no function span, so the file node),
    // exactly as before the adapter registrations were passed on.
    const orders = onlyProducer(result.snapshot, "listOrders");
    expect(orders).toMatchObject({ from: "app.py", fromKind: "File", resolution: "verified" });
    expect(orders.spans[0]).toBe("app.py:20");
  });
});
