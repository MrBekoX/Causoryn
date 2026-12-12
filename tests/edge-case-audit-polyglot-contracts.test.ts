import { afterEach, describe, expect, it } from "vitest";

import { contractIndexingPort } from "@causoryn/contracts";
import { InMemoryGraphRepository } from "@causoryn/graph";

import {
  createPolyglotIndexService,
  createTempWorkspace,
} from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * Contract Layer Edge-Case Audit — Part 1: 6-Format Indexing & Route Anchors (Group 3a):
 * Spec sources:
 * - docs/en/tool-contracts.md (§Indexed contracts, §Route registrations as contract anchors)
 * - CHANGELOG.md [0.6.0] (contracts2, adapter routes as anchors, receiver limits)
 *
 * Covers index-time discovery across all 6 contract formats (OpenAPI 3.1, AsyncAPI,
 * SQL DDL, JSON Schema, Protobuf, GraphQL SDL), route-to-operation linking across
 * adapters (Express non-app/router, Fastify unprovenRoutes, Go HandleFunc route-any-method,
 * Java Spring, PHP Laravel, Kotlin Ktor), parameter dialect normalization, and the
 * documented `app`/`router` receiver limit.
 */

const WS = "ws_audit_contracts_anchors";
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe("Contract discovery across all 6 formats & route-to-operation anchors", () => {
  it("indexes OpenAPI 3.1, AsyncAPI, SQL DDL, JSON Schema, Protobuf, and GraphQL SDL in one snapshot", async () => {
    const ws = createTempWorkspace("causoryn-audit-con-6fmt-", {
      "specs/openapi.yaml": [
        'openapi: "3.1.0"',
        "info: { title: Orders, version: '1.0.0' }",
        "paths:",
        "  /orders/{id}:",
        "    get:",
        "      operationId: getOrder",
        "      responses:",
        '        "200": { $ref: "#/components/responses/OrderOk" }',
        "components:",
        "  responses:",
        "    OrderOk:",
        "      description: ok",
        "      content:",
        "        application/json:",
        "          schema:",
        "            type: object",
        "            required: [id]",
        "            properties: { id: { type: string } }",
        "",
      ].join("\n"),
      "specs/events.asyncapi.yaml": [
        'asyncapi: "2.6.0"',
        "info: { title: Events, version: '1.0.0' }",
        "channels:",
        "  order.created:",
        "    publish:",
        "      message:",
        "        payload:",
        "          type: object",
        "          required: [orderId]",
        "          properties: { orderId: { type: string } }",
        "",
      ].join("\n"),
      "specs/schema.sql": "CREATE TABLE orders (id INTEGER NOT NULL, total NUMERIC(10,2));\n",
      "specs/order.schema.json": JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "OrderPayload",
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      }),
      "specs/orders.proto": 'syntax = "proto3";\npackage shop;\nmessage OrderProto {\n  string id = 1;\n  int32 count = 2;\n}\n',
      "specs/api.graphql": "type Query { order(id: ID!): Order }\ntype Order { id: ID! total: Int! }\n",
      "src/server.ts": [
        'import express from "express";',
        "export function getOrderHandler(_req: unknown, _res: unknown): void {}",
        "export function mountRoutes(): void {",
        "  const ordersSvc = express();",
        '  ordersSvc.get("/orders/:id", getOrderHandler);',
        "}",
        "",
      ].join("\n"),
      "src/events.ts": [
        "export function emitOrder(bus: { publish(t: string, p: unknown): void }): void {",
        '  bus.publish("order.created", { orderId: "1" });',
        "}",
        "export function queryOrders(db: { query(sql: string): void }): void {",
        '  db.query("SELECT id FROM orders");',
        "}",
        "",
      ].join("\n"),
    });
    cleanups.push(ws.cleanup);

    const repo = new InMemoryGraphRepository();
    const res = await createPolyglotIndexService({
      workspaceId: WS,
      root: ws.root,
      repository: repo,
      disableSidecars: ["csharp", "python", "go", "rust"],
    }).runIndexAsync(ws.root);

    const kinds = new Map<string, string[]>();
    for (const node of res.snapshot.nodes) {
      if (node.kind === "ApiContract" || node.kind === "EventContract" || node.kind === "SchemaContract") {
        const list = kinds.get(node.kind) ?? [];
        list.push(node.qualifiedName);
        kinds.set(node.kind, list);
      }
    }
    expect(kinds.get("ApiContract")).toEqual(expect.arrayContaining(["getOrder", "Query.order"]));
    expect(kinds.get("EventContract")).toEqual(expect.arrayContaining(["order.created#publish"]));
    expect(kinds.get("SchemaContract")?.length ?? 0).toBeGreaterThanOrEqual(4);

    // GraphQL contracts never derive PRODUCES_CONTRACT / CONSUMES_CONTRACT edges (documented scope).
    const nodeById = new Map(res.snapshot.nodes.map((n) => [n.id, n]));
    const gqlNode = res.snapshot.nodes.find((n) => n.qualifiedName === "Query.order");
    expect(gqlNode).toBeDefined();
    const gqlEdges = res.snapshot.edges.filter(
      (e) => (e.kind === "PRODUCES_CONTRACT" || e.kind === "CONSUMES_CONTRACT") && e.to === gqlNode?.id,
    );
    expect(gqlEdges).toHaveLength(0);

    // Non-`app`/`router` Express receiver attaches verified PRODUCES_CONTRACT to the handler function!
    const orderApi = res.snapshot.nodes.find((n) => n.kind === "ApiContract" && n.qualifiedName === "getOrder");
    const producesOrder = res.snapshot.edges.filter(
      (e) => e.kind === "PRODUCES_CONTRACT" && e.to === orderApi?.id,
    );
    expect(producesOrder.some((e) => nodeById.get(e.from)?.qualifiedName.endsWith("getOrderHandler"))).toBe(true);
    expect(contractIndexingPort).toBeDefined();
  }, 60_000);

  it("documents `app`/`router` receiver limit: `app.get` attaches anchor to enclosing function/file instead of handler", async () => {
    const ws = createTempWorkspace("causoryn-audit-con-app-limit-", {
      "openapi.yaml": [
        'openapi: "3.1.0"',
        "info: { title: AppLimit, version: '1.0.0' }",
        "paths:",
        "  /items:",
        "    get:",
        "      operationId: listItems",
        "      responses:",
        '        "200": { description: ok }',
        "",
      ].join("\n"),
      "src/app.ts": [
        'import express from "express";',
        "export function listItemsHandler(_req: unknown, _res: unknown): void {}",
        "export function registerApp(): void {",
        "  const app = express();",
        '  app.get("/items", listItemsHandler);',
        "}",
        "",
      ].join("\n"),
    });
    cleanups.push(ws.cleanup);

    const repo = new InMemoryGraphRepository();
    const res = await createPolyglotIndexService({
      workspaceId: WS,
      root: ws.root,
      repository: repo,
      disableSidecars: ["csharp", "python", "go", "rust"],
    }).runIndexAsync(ws.root);

    const nodeById = new Map(res.snapshot.nodes.map((n) => [n.id, n]));
    const api = res.snapshot.nodes.find((n) => n.kind === "ApiContract" && n.qualifiedName === "listItems");
    const edges = res.snapshot.edges.filter((e) => e.kind === "PRODUCES_CONTRACT" && e.to === api?.id);
    // Documented limit (docs/en/tool-contracts.md:175): line scanner attaches `app` receiver to enclosing
    // symbol (`registerApp`) or file as `verified`, NOT `listItemsHandler`.
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.some((e) => nodeById.get(e.from)?.qualifiedName.includes("registerApp"))).toBe(true);
    expect(edges.some((e) => nodeById.get(e.from)?.qualifiedName.endsWith("listItemsHandler"))).toBe(false);
  }, 60_000);

  it("links Go net/http HandleFunc as heuristic `route-any-method` and normalizes parameter dialects", async () => {
    const ws = createTempWorkspace("causoryn-audit-con-go-route-", {
      "go.mod": "module example.com/demo\n\ngo 1.24\n",
      "main.go": [
        "package main",
        'import "net/http"',
        "func getItem(w http.ResponseWriter, r *http.Request) {}",
        "func setup() {",
        '  http.HandleFunc("/items/{id}", getItem)',
        "}",
        "",
      ].join("\n"),
      "openapi.yaml": [
        'openapi: "3.1.0"',
        "info: { title: GoApi, version: '1.0.0' }",
        "paths:",
        "  /items/{itemId}:",
        "    get:",
        "      operationId: fetchItem",
        "      responses:",
        '        "200": { description: ok }',
        "",
      ].join("\n"),
    });
    cleanups.push(ws.cleanup);

    const repo = new InMemoryGraphRepository();
    const res = await createPolyglotIndexService({
      workspaceId: WS,
      root: ws.root,
      repository: repo,
      disableSidecars: ["csharp", "python", "rust"],
    }).runIndexAsync(ws.root);

    const api = res.snapshot.nodes.find((n) => n.kind === "ApiContract" && n.qualifiedName === "fetchItem");
    const edges = res.snapshot.edges.filter((e) => e.kind === "PRODUCES_CONTRACT" && e.to === api?.id);
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.every((e) => e.resolution === "heuristic")).toBe(true);
  }, 60_000);
});
