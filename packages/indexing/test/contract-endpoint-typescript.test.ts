import { afterEach, describe, expect, it } from "vitest";

import type { SnapshotGraph } from "@causoryn/domain";
import type { ContractIndexInput, ContractIndexingPort } from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexService } from "../src/index.js";
import { FIXED_CLOCK, createEmptyWorkspace, type ContractWorkspace } from "./helpers/contract-workspace.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * A TypeScript route registration proves its handler only when a framework linker identified it.
 *
 * The TypeScript adapter has two route phases. The framework linkers (Express with a receiver bound
 * to `express()` / `Router()` in the same file, Next.js App Router exports) label the `Endpoint` with a
 * `framework` attribute. The generic phase takes ANY receiver, so a client call that hands a named
 * function to a library (`$.get("/api/orders", renderOrders)`) gets the same `Endpoint` and a
 * verified `ROUTES_TO` to that function, without the `framework` attribute. These tests run the real
 * TypeScript adapter and the real contract layer, so they pin both what the adapter emits and how the
 * layer reads it.
 */

const SPEC = [
  "openapi: 3.0.3",
  "info:",
  "  title: Orders",
  '  version: "1.0"',
  "paths:",
  ...["/api/orders:listOrders", "/api/items:listItems", "/api/health:getHealth", "/api/users:listUsers", "/api/products:listProducts"].flatMap(
    (entry) => {
      const [route, id] = entry.split(":") as [string, string];
      return [`  ${route}:`, "    get:", `      operationId: ${id}`, "      responses:", '        "200":', "          description: ok"];
    },
  ),
  "",
].join("\n");

const FILES: Readonly<Record<string, string>> = {
  "openapi.yaml": SPEC,
  // A client call that passes a declared function: the generic phase links it, no linker identifies it.
  "src/client.ts": [
    "declare const $: { get(url: string, cb: (data: unknown) => void): void };",
    "export function renderOrders(data: unknown): void { void data; }",
    "export function loadOrders(): void {",
    '  $.get("/api/orders", renderOrders);',
    "}",
    "",
  ].join("\n"),
  // Any receiver the scanner does not read, with a declared handler.
  "src/api.ts": [
    "export function itemsHandler(): void {}",
    "const api = { get: (path: string, handler: () => void): void => { void path; void handler; } };",
    'api.get("/api/items", itemsHandler);',
    "",
  ].join("\n"),
  // A `router` receiver the line scanner reads: verified through the scanner.
  "src/health.ts": [
    "export function healthHandler(): void {}",
    "const router = { get: (path: string, handler: () => void): void => { void path; void handler; } };",
    'router.get("/api/health", healthHandler);',
    "",
  ].join("\n"),
  // Express: the receiver is bound to express() in this file, so the linker labels the registration.
  "src/users-handlers.ts": "export function listUsersHandler(req: unknown): void { void req; }\n",
  "src/users.ts": [
    'import express from "express";',
    'import { listUsersHandler } from "./users-handlers.js";',
    "const server = express();",
    'server.get("/api/users", listUsersHandler);',
    "",
  ].join("\n"),
  // Next.js App Router: the file convention labels the export.
  "app/api/products/route.ts": "export function GET(): void {}\n",
};

const workspaces: ContractWorkspace[] = [];
afterEach(() => {
  for (const workspace of workspaces.splice(0)) workspace.dispose();
});

function workspaceWith(files: Readonly<Record<string, string>> = FILES): ContractWorkspace {
  const workspace = createEmptyWorkspace("causoryn-endpoint-ts-marker-");
  workspaces.push(workspace);
  for (const [relativePath, content] of Object.entries(files)) workspace.write(relativePath, content);
  return workspace;
}

function serviceOver(root: string, contracts?: ContractIndexingPort): IndexService {
  const adapters = createTestIndexingAdapters();
  return new IndexService({
    workspaceId: "ws-endpoint-ts-marker",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters: contracts === undefined ? adapters : { ...adapters, contracts },
    clock: FIXED_CLOCK,
    limits: { maxFiles: 500 },
  });
}

interface ProducerView {
  readonly from: string;
  readonly fromKind: string;
  readonly resolution: string;
  readonly rationale: string;
}

function producersOf(snapshot: SnapshotGraph, contract: string): ProducerView[] {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const evidence = new Map(snapshot.evidence.map((entry) => [entry.id, entry]));
  return snapshot.edges
    .filter((edge) => edge.kind === "PRODUCES_CONTRACT" && nodes.get(edge.to)?.qualifiedName === contract)
    .map((edge) => ({
      from: nodes.get(edge.from)?.qualifiedName ?? "?",
      fromKind: nodes.get(edge.from)?.kind ?? "?",
      resolution: edge.resolution,
      rationale: edge.evidenceIds.map((id) => evidence.get(id)?.rationale ?? "").join(" | "),
    }));
}

async function indexFiles(files: Readonly<Record<string, string>> = FILES): Promise<SnapshotGraph> {
  const workspace = workspaceWith(files);
  const result = await serviceOver(workspace.root).runIndexAsync(workspace.root);
  expect(result.published).toBe(true);
  return result.snapshot;
}

describe("a TypeScript registration without a framework linker does not prove its handler", () => {
  it("a client call with a named callback is a heuristic link, never a verified producer", async () => {
    const snapshot = await indexFiles();
    const edges = producersOf(snapshot, "listOrders");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ProducerView];
    expect(edge.resolution).toBe("heuristic");
    expect(edge.fromKind).toBe("Function");
    expect(edge.from).toBe("loadOrders");
    expect(edge.rationale).toContain("handler is not proven by the adapter");
    expect(edge.rationale).toContain("may be a client call");
    expect(edges.some((candidate) => candidate.from === "renderOrders")).toBe(false);
  });

  it("any other receiver with a declared handler is heuristic too", async () => {
    const edges = producersOf(await indexFiles(), "listItems");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ProducerView];
    expect(edge.resolution).toBe("heuristic");
    expect(edge.fromKind).toBe("File");
    expect(edge.from).toBe("src/api.ts");
    expect(edge.rationale).toContain("handler is not proven by the adapter");
  });

  it("the adapter keeps both as unproven sites on their File nodes, with no Endpoint node (what the rule relies on)", async () => {
    const snapshot = await indexFiles();
    const endpoints = snapshot.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName);
    expect(endpoints).not.toContain("GET /api/orders");
    expect(endpoints).not.toContain("GET /api/items");
    const sitesOf = (relativePath: string): Array<Record<string, unknown>> => {
      const file = snapshot.nodes.find((node) => node.kind === "File" && node.qualifiedName === relativePath);
      return (file?.attributes["unprovenRoutes"] ?? []) as Array<Record<string, unknown>>;
    };
    expect(sitesOf("src/client.ts")).toMatchObject([
      { method: "GET", path: "/api/orders", handler: { kind: "Function", qualifiedName: "renderOrders", relativePath: "src/client.ts" } },
    ]);
    expect(sitesOf("src/api.ts")).toMatchObject([
      { method: "GET", path: "/api/items", handler: { kind: "Function", qualifiedName: "itemsHandler", relativePath: "src/api.ts" } },
    ]);
  });
});

describe("a TypeScript route stays verified when it is a real server route", () => {
  it("router.get on a receiver the line scanner reads stays verified", async () => {
    const edges = producersOf(await indexFiles(), "getHealth");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ProducerView];
    expect(edge.resolution).toBe("verified");
    expect(edge.fromKind).toBe("File");
    expect(edge.from).toBe("src/health.ts");
    expect(edge.rationale).not.toContain("not proven");
  });

  it("an Express route on a receiver bound to express() is verified from its handler function", async () => {
    const snapshot = await indexFiles();
    const endpoint = snapshot.nodes.find((node) => node.kind === "Endpoint" && node.qualifiedName === "GET /api/users");
    expect(endpoint?.attributes?.["framework"]).toBe("express");
    const edges = producersOf(snapshot, "listUsers");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ProducerView];
    expect(edge.resolution).toBe("verified");
    expect(edge.fromKind).toBe("Function");
    expect(edge.from).toBe("listUsersHandler");
    expect(edge.rationale).not.toContain("not proven");
  });

  it("a Next.js App Router export is verified from its handler function", async () => {
    const snapshot = await indexFiles();
    const endpoint = snapshot.nodes.find((node) => node.kind === "Endpoint" && node.qualifiedName === "GET /api/products");
    expect(endpoint?.attributes?.["framework"]).toBe("nextjs");
    const edges = producersOf(snapshot, "listProducts");
    expect(edges).toHaveLength(1);
    const [edge] = edges as [ProducerView];
    expect(edge.resolution).toBe("verified");
    expect(edge.fromKind).toBe("Function");
    expect(edge.from).toBe("GET");
  });

  it("only the client call and the plain receiver are left out of the proven registrations the port receives", async () => {
    const workspace = workspaceWith();
    const inputs: ContractIndexInput[] = [];
    const real = createTestIndexingAdapters().contracts;
    const spy: ContractIndexingPort = {
      analyzerId: real.analyzerId,
      version: real.version,
      indexContracts: (input) => {
        inputs.push(input);
        return real.indexContracts(input);
      },
    };
    await serviceOver(workspace.root, spy).runIndexAsync(workspace.root);
    const registrations = (inputs[0]?.endpoints ?? []).map((endpoint) => `${endpoint.route}:${endpoint.handler === undefined ? "unproven" : "proven"}`);
    expect(registrations).toEqual(
      expect.arrayContaining(["/api/orders:unproven", "/api/items:unproven", "/api/users:proven", "/api/products:proven"]),
    );
  });
});
