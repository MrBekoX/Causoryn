import { describe, expect, it } from "vitest";

import { createSnapshot, type NodeKind, type SnapshotGraph } from "@causoryn/domain";

import { findSymbols } from "../src/tools/discover/find-symbols.js";
import type { ServiceDeps } from "../src/tools/shared/service-deps.js";
import { resolveSymbolNode } from "../src/tools/shared/symbol-resolve.js";

/**
 * A graph with both layers: the derived Package/Module layer (location-less nodes) and the
 * contract layer. At both name-resolution sites (`find_symbols`, `resolveSymbolNode`) the layer is
 * excluded FIRST, then the contract-versus-code tie-break runs on what remains: a directory named
 * like a contract is not a "workspace definition" that outranks the contract or a placeholder.
 * An explicit `kind` is a direct lookup of that kind: `ApiContract` and `Module` both work.
 */

const WS = "ws_layer_contract_names";

interface FixtureNode {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

const LAYER_MODULE: FixtureNode = { kind: "Module", qualifiedName: "createOrder" };
const LAYER_PACKAGE: FixtureNode = { kind: "Package", qualifiedName: "orders" };
const CONTRACT: FixtureNode = { kind: "ApiContract", qualifiedName: "createOrder", relativePath: "api/openapi.yaml" };
const EVENT_CONTRACT: FixtureNode = { kind: "EventContract", qualifiedName: "orders#publish", relativePath: "asyncapi.yaml" };
const EXTERNAL: FixtureNode = { kind: "UnknownExternal", qualifiedName: "createOrder" };
const FUNCTION: FixtureNode = { kind: "Function", qualifiedName: "createOrder", relativePath: "src/orders.ts" };

function snapshotOf(nodes: readonly FixtureNode[]): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg-layer-contract-names",
    analyzerFingerprint: "fp4|derive=contracts1+modules1",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes: [...nodes],
    edges: [],
  });
}

function depsOf(snapshot: SnapshotGraph): ServiceDeps {
  return {
    config: { workspaceId: WS, allowRoots: ["/workspace"], results: { maxSymbols: 50 } },
    policy: { authorizeRoot: () => ({ allowed: true, canonicalRoot: "/workspace" }) },
    repository: { getLatestPublished: () => ({ snapshot, stale: false }) },
  } as unknown as ServiceDeps;
}

function hitsOf(snapshot: SnapshotGraph, query: string, kind?: NodeKind): string[] {
  const envelope = findSymbols(depsOf(snapshot), "req-1", { query, ...(kind === undefined ? {} : { kind }) });
  const hits = (envelope as unknown as { data: { hits: Array<{ kind: string; qualifiedName: string }> } }).data.hits;
  return hits.map((hit) => `${hit.kind}:${hit.qualifiedName}`);
}

describe("find_symbols over both layers", () => {
  it("lists only the contract for [Module, ApiContract, UnknownExternal]: the module is neither a hit nor a definition that drops the contract", () => {
    expect(hitsOf(snapshotOf([LAYER_MODULE, CONTRACT, EXTERNAL]), "createOrder")).toEqual(["ApiContract:createOrder"]);
    expect(hitsOf(snapshotOf([EXTERNAL, CONTRACT, LAYER_MODULE]), "createOrder")).toEqual(["ApiContract:createOrder"]);
  });

  it("keeps a placeholder when the only same-named node is a layer module (no workspace definition)", () => {
    expect(hitsOf(snapshotOf([LAYER_MODULE, EXTERNAL]), "createOrder")).toEqual(["UnknownExternal:createOrder"]);
  });

  it("lists only the code symbol when one exists, with both layers present", () => {
    expect(hitsOf(snapshotOf([LAYER_MODULE, CONTRACT, EXTERNAL, FUNCTION]), "createOrder")).toEqual(["Function:createOrder"]);
  });

  it("an explicit kind is a direct lookup: ApiContract lists the contract, Module lists the layer module", () => {
    const snapshot = snapshotOf([LAYER_MODULE, CONTRACT, EXTERNAL, FUNCTION, LAYER_PACKAGE, EVENT_CONTRACT]);
    expect(hitsOf(snapshot, "createOrder", "ApiContract")).toEqual(["ApiContract:createOrder"]);
    expect(hitsOf(snapshot, "createOrder", "Module")).toEqual(["Module:createOrder"]);
    expect(hitsOf(snapshot, "orders", "Package")).toEqual(["Package:orders"]);
    expect(hitsOf(snapshot, "orders", "EventContract")).toEqual(["EventContract:orders#publish"]);
  });

  it("never lists a layer node when no kind is given", () => {
    const snapshot = snapshotOf([LAYER_MODULE, LAYER_PACKAGE, CONTRACT, EVENT_CONTRACT]);
    for (const query of ["createOrder", "orders", "order"]) {
      expect(hitsOf(snapshot, query).filter((hit) => hit.startsWith("Module:") || hit.startsWith("Package:"))).toEqual([]);
    }
    // The contracts of the same graph stay visible by substring search.
    expect(hitsOf(snapshot, "order").sort()).toEqual(["ApiContract:createOrder", "EventContract:orders#publish"]);
  });
});

describe("resolveSymbolNode over both layers", () => {
  it("resolves the contract instead of reporting an ambiguity with the layer module", () => {
    expect(resolveSymbolNode(snapshotOf([LAYER_MODULE, CONTRACT, EXTERNAL]), "createOrder").kind).toBe("ApiContract");
  });

  it("resolves the code symbol over both the contract and the layer module", () => {
    expect(resolveSymbolNode(snapshotOf([LAYER_MODULE, CONTRACT, FUNCTION]), "createOrder").kind).toBe("Function");
  });

  it("a placeholder is not outranked by a layer module of the same name", () => {
    expect(resolveSymbolNode(snapshotOf([LAYER_MODULE, EXTERNAL]), "createOrder").kind).toBe("UnknownExternal");
  });
});
