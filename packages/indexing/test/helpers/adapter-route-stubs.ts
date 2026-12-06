import {
  sha256Hex,
  utf8Encode,
  type NodeRef,
  type SnapshotEdgeInput,
  type SnapshotNodeInput,
} from "@causoryn/domain";
import type {
  ContractIndexingPort,
  CSharpAdapterPortResult,
  IndexingAdaptersPort,
} from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexService } from "../../src/index.js";
import { FIXED_CLOCK, createEmptyWorkspace, type ContractWorkspace } from "./contract-workspace.js";
import { createTestIndexingAdapters } from "./default-adapters.js";

/**
 * Adapter-shaped stub output for the contract-layer tests: a small "shop" workspace
 * (one OpenAPI spec, one source file per sidecar language) and sidecar stubs that answer, for the
 * files they are handed, with the exact node and edge shapes the real adapters emit (`Endpoint`
 * nodes with `method` / `path` attributes, `ROUTES_TO` edges with `route-attribute` /
 * `route-registration` evidence). No .NET, Go, Rust or Python toolchain is needed.
 */

export const OPENAPI = [
  "openapi: 3.0.3",
  "info:",
  "  title: Shop",
  '  version: "1.0"',
  "paths:",
  "  /api/orders/{id}:",
  "    put:",
  "      operationId: updateOrder",
  "      responses:",
  '        "200":',
  "          description: ok",
  "  /health:",
  "    get:",
  "      operationId: getHealth",
  "      responses:",
  '        "200":',
  "          description: ok",
  "  /api/items:",
  "    post:",
  "      operationId: createItem",
  "      responses:",
  '        "201":',
  "          description: created",
  "  /api/items/{itemId}:",
  "    delete:",
  "      operationId: deleteItem",
  "      responses:",
  '        "204":',
  "          description: gone",
  "",
].join("\n");

export const CSHARP = [
  "namespace Shop;",
  "public class OrdersController {",
  '  [HttpPut("/api/orders/{id}")]',
  "  public void Update(int id) { }",
  '  [HttpPatch("/api/orders/{id}")]',
  "  public void Patch(int id) { }",
  "}",
  "",
].join("\n");

export const GO = [
  "package main",
  'import "net/http"',
  "func healthHandler(w http.ResponseWriter, r *http.Request) {}",
  "func main() {",
  '  http.HandleFunc("/health", healthHandler)',
  "}",
  "",
].join("\n");

export const RUST = [
  "use actix_web::*;",
  '#[post("/api/items")]',
  "async fn create_item() {}",
  "",
].join("\n");

export const PYTHON = [
  "from fastapi import APIRouter",
  "bp = APIRouter()",
  '@bp.delete("/api/items/{itemId}")',
  "def delete_item(item_id): ...",
  "",
].join("\n");

/* ------------------------------------------------------------------ */
/* Adapter-shaped stub output                                         */
/* ------------------------------------------------------------------ */

export const ANALYZER = { analyzerId: "stub-adapter", analyzerVersion: "0.0.1" } as const;

export interface Facts {
  readonly nodes: SnapshotNodeInput[];
  readonly edges: SnapshotEdgeInput[];
}

/** Builds the facts of one file from its text (hashes follow the text, as in a real adapter). */
export type FactsOf = (relativePath: string, content: string, hash: string) => Facts;

export function ref(kind: NodeRef["kind"], qualifiedName: string, relativePath?: string): NodeRef {
  return relativePath === undefined ? { kind, qualifiedName } : { kind, qualifiedName, relativePath };
}

export function span(relativePath: string, line: number, hash: string, endLine = line) {
  return { relativePath, startLine: line, endLine, sourceHash: hash };
}

export function fileNode(relativePath: string, language: string): SnapshotNodeInput {
  return { kind: "File", qualifiedName: relativePath, language, relativePath, attributes: {} };
}

export function declaration(
  kind: "Function" | "Method",
  qualifiedName: string,
  relativePath: string,
  language: string,
  hash: string,
  startLine: number,
  endLine = startLine,
): SnapshotNodeInput {
  return { kind, qualifiedName, language, relativePath, attributes: {}, location: span(relativePath, startLine, hash, endLine) };
}

export function routesTo(
  endpoint: NodeRef,
  handler: NodeRef,
  evidenceKind: string,
  at: ReturnType<typeof span>,
  resolution: SnapshotEdgeInput["resolution"] = "verified",
): SnapshotEdgeInput {
  return {
    kind: "ROUTES_TO",
    from: endpoint,
    to: handler,
    resolution,
    evidence: [{ kind: evidenceKind, span: at, ...ANALYZER, rationale: "ROUTES_TO: route registration resolved to its handler." }],
  };
}

/** Lines are 1-based; `line` finds the first line that contains `needle`. */
export function lineOf(content: string, needle: string): number {
  const index = content.split("\n").findIndex((text) => text.includes(needle));
  if (index < 0) throw new Error(`stub: '${needle}' not found`);
  return index + 1;
}

export const csharpFacts: FactsOf = (path, content, hash) => {
  const put = ref("Endpoint", "PUT /api/orders/{id}", path);
  const patch = ref("Endpoint", "PATCH /api/orders/{id}", path);
  const update = declaration("Method", "Shop.OrdersController.Update", path, "csharp", hash, lineOf(content, "void Update"));
  const patchMethod = declaration("Method", "Shop.OrdersController.Patch", path, "csharp", hash, lineOf(content, "void Patch"));
  const putLine = lineOf(content, "HttpPut");
  const patchLine = lineOf(content, "HttpPatch");
  return {
    nodes: [
      fileNode(path, "csharp"),
      update,
      patchMethod,
      { kind: "Endpoint", qualifiedName: put.qualifiedName, language: "csharp", relativePath: path, attributes: { method: "PUT", path: "/api/orders/{id}" }, location: span(path, putLine, hash) },
      { kind: "Endpoint", qualifiedName: patch.qualifiedName, language: "csharp", relativePath: path, attributes: { method: "PATCH", path: "/api/orders/{id}" }, location: span(path, patchLine, hash) },
    ],
    edges: [
      routesTo(put, ref("Method", update.qualifiedName, path), "route-attribute", span(path, putLine, hash)),
      routesTo(patch, ref("Method", patchMethod.qualifiedName, path), "route-attribute", span(path, patchLine, hash)),
    ],
  };
};

/** Go: the verb is unknown (`*`); the Endpoint node carries no location, only the edge evidence does. */
export const goFacts: FactsOf = (path, content, hash) => {
  const endpoint = ref("Endpoint", "* /health", path);
  const handler = declaration("Function", "main.healthHandler", path, "go", hash, lineOf(content, "func healthHandler"));
  const main = declaration("Function", "main.main", path, "go", hash, lineOf(content, "func main"), lineOf(content, "func main") + 2);
  return {
    nodes: [
      fileNode(path, "go"),
      handler,
      main,
      { kind: "Endpoint", qualifiedName: endpoint.qualifiedName, language: "go", relativePath: path, attributes: { method: "*", path: "/health" } },
    ],
    edges: [routesTo(endpoint, ref("Function", handler.qualifiedName, path), "route-registration", span(path, lineOf(content, "HandleFunc"), hash))],
  };
};

/** Rust: the Endpoint node is virtual (no relativePath); its place is in the edge evidence only. */
export const rustFacts: FactsOf = (path, content, hash) => {
  const endpoint = ref("Endpoint", "POST /api/items");
  const handler = declaration("Function", "create_item", path, "rust", hash, lineOf(content, "async fn create_item"));
  return {
    nodes: [
      fileNode(path, "rust"),
      handler,
      { kind: "Endpoint", qualifiedName: endpoint.qualifiedName, language: "rust", attributes: { method: "POST", path: "/api/items" } },
    ],
    edges: [routesTo(endpoint, ref("Function", handler.qualifiedName, path), "route-attribute", span(path, lineOf(content, "#[post"), hash))],
  };
};

/** Python: the receiver is `bp`, which the line scanner does not read; only the adapter sees the route. */
export const pythonFacts: FactsOf = (path, content, hash) => {
  const endpoint = ref("Endpoint", "delete /api/items/{itemId}", path);
  const handler = declaration("Function", "items.delete_item", path, "python", hash, lineOf(content, "def delete_item"));
  return {
    nodes: [
      fileNode(path, "python"),
      handler,
      { kind: "Endpoint", qualifiedName: endpoint.qualifiedName, language: "python", relativePath: path, attributes: { method: "DELETE", path: "/api/items/{itemId}" }, location: span(path, lineOf(content, "@bp.delete"), hash) },
    ],
    edges: [routesTo(endpoint, ref("Function", handler.qualifiedName, path), "route-attribute", span(path, lineOf(content, "@bp.delete"), hash))],
  };
};

export interface Sidecar {
  readonly calls: string[][];
  analyze(input: { readonly files: readonly { readonly path: string; readonly content: string }[] }): Promise<CSharpAdapterPortResult>;
}

/** An adapter stub that answers only for the files it is handed and records every call. */
export function sidecar(factsOf: FactsOf): Sidecar {
  const calls: string[][] = [];
  return {
    calls,
    async analyze(input) {
      calls.push(input.files.map((file) => file.path));
      const nodes: SnapshotNodeInput[] = [];
      const edges: SnapshotEdgeInput[] = [];
      for (const file of input.files) {
        const facts = factsOf(file.path, file.content, sha256Hex(utf8Encode(file.content)));
        nodes.push(...facts.nodes);
        edges.push(...facts.edges);
      }
      return {
        analyzerId: "stub-adapter",
        analyzerVersion: "0.0.1",
        workerAvailable: true,
        state: "ready",
        coverageRatio: 1,
        capabilities: {
          astParse: true,
          symbolResolution: true,
          containsEdges: true,
          callEdges: true,
          importEdges: true,
          routeDetection: "attribute-routing",
          frameworkLinkers: false,
        },
        unsupportedConstructs: [],
        warnings: [],
        diagnostics: [],
        nodes,
        edges,
        evidence: [],
      };
    },
  };
}

export interface Stubs {
  readonly csharp: Sidecar;
  readonly python: Sidecar;
  readonly go: Sidecar;
  readonly rust: Sidecar;
}

export function createStubs(): Stubs {
  return { csharp: sidecar(csharpFacts), python: sidecar(pythonFacts), go: sidecar(goFacts), rust: sidecar(rustFacts) };
}

export function adaptersWith(stubs: Stubs, contracts?: ContractIndexingPort): IndexingAdaptersPort {
  const base = createTestIndexingAdapters();
  return {
    ...base,
    ...(contracts === undefined ? {} : { contracts }),
    csharp: { ...base.csharp, analyzeWorkspace: (input) => stubs.csharp.analyze(input) },
    python: { ...base.python, analyzeWorkspace: (input) => stubs.python.analyze(input) },
    go: { ...base.go, analyzeWorkspace: (input) => stubs.go.analyze(input) },
    rust: { ...base.rust, analyzeWorkspace: (input) => stubs.rust.analyze(input) },
  };
}

export function serviceFor(root: string, stubs: Stubs, repository = new InMemoryGraphRepository(), contracts?: ContractIndexingPort): IndexService {
  return new IndexService({
    workspaceId: "ws-endpoint-anchors",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository,
    adapters: adaptersWith(stubs, contracts),
    clock: FIXED_CLOCK,
    limits: { maxFiles: 500 },
  });
}

/** The shop workspace: a spec plus one source file per sidecar language. The caller disposes it. */
export function createShopWorkspace(): ContractWorkspace {
  const workspace = createEmptyWorkspace("causoryn-endpoint-anchors-");
  workspace.write("openapi.yaml", OPENAPI);
  workspace.write("src/Orders.cs", CSHARP);
  workspace.write("src/server.go", GO);
  workspace.write("src/lib.rs", RUST);
  workspace.write("src/items.py", PYTHON);
  return workspace;
}
