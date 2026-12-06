import { describe, expect, it } from "vitest";

import { createSnapshot, type NodeKind, type SnapshotGraph } from "@causoryn/domain";

import { CausorynToolError } from "../src/errors.js";
import { findSymbols } from "../src/tools/discover/find-symbols.js";
import type { ServiceDeps } from "../src/tools/shared/service-deps.js";
import { resolveSymbolNode } from "../src/tools/shared/symbol-resolve.js";

/**
 * WP7b review R2-C3: a workspace definition ranks first, a contract node (an operationId, a
 * message name) second and an `UnknownExternal` placeholder last, at both name-resolution sites of
 * the MCP layer (`resolveSymbolNode`, used by get_symbol_context / preflight_change, and
 * `find_symbols`). The graph queries (analyzeImpact, traceBusinessFlow) are covered in
 * packages/graph/test/contract-name-resolution.test.ts.
 */

const WS = "ws_contract_names";

interface FixtureNode {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

function snapshotOf(nodes: readonly FixtureNode[]): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg-contract-names",
    analyzerFingerprint: "fp-contract-names",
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

function hitsOf(snapshot: SnapshotGraph, query: string, kind?: NodeKind): Array<{ kind: string; qualifiedName: string }> {
  const envelope = findSymbols(depsOf(snapshot), "req-1", { query, ...(kind === undefined ? {} : { kind }) });
  return (envelope as unknown as { data: { hits: Array<{ kind: string; qualifiedName: string }> } }).data.hits;
}

const CONTRACT: FixtureNode = { kind: "ApiContract", qualifiedName: "createOrder", relativePath: "api/openapi.yaml" };
const EXTERNAL: FixtureNode = { kind: "UnknownExternal", qualifiedName: "createOrder" };
const FUNCTION: FixtureNode = { kind: "Function", qualifiedName: "createOrder", relativePath: "src/orders.ts" };

describe("resolveSymbolNode ranks workspace definition, contract, placeholder", () => {
  it("resolves [UnknownExternal, ApiContract] to the contract instead of reporting an ambiguity", () => {
    expect(resolveSymbolNode(snapshotOf([EXTERNAL, CONTRACT]), "createOrder").kind).toBe("ApiContract");
    expect(resolveSymbolNode(snapshotOf([CONTRACT, EXTERNAL]), "createOrder").kind).toBe("ApiContract");
  });

  it("resolves a workspace definition over both of them", () => {
    expect(resolveSymbolNode(snapshotOf([EXTERNAL, CONTRACT, FUNCTION]), "createOrder").kind).toBe("Function");
  });

  it("still reports two contracts of one name as ambiguous", () => {
    const snapshot = snapshotOf([CONTRACT, { ...CONTRACT, kind: "EventContract", relativePath: "api/events.yaml" }]);
    expect(() => resolveSymbolNode(snapshot, "createOrder")).toThrow(CausorynToolError);
  });
});

describe("find_symbols ranks workspace definition, contract, placeholder", () => {
  it("lists only the contract for [UnknownExternal, ApiContract], and answers instead of AMBIGUOUS_SYMBOL", () => {
    expect(hitsOf(snapshotOf([EXTERNAL, CONTRACT]), "createOrder").map((hit) => hit.kind)).toEqual(["ApiContract"]);
  });

  it("lists only the workspace definition when one exists", () => {
    expect(hitsOf(snapshotOf([EXTERNAL, CONTRACT, FUNCTION]), "createOrder").map((hit) => hit.kind)).toEqual(["Function"]);
  });

  it("lists the contract itself when the caller passes its kind", () => {
    expect(hitsOf(snapshotOf([EXTERNAL, CONTRACT, FUNCTION]), "createOrder", "ApiContract").map((hit) => hit.kind)).toEqual([
      "ApiContract",
    ]);
  });

  it("ranks per name: a substring search keeps a contract whose name no definition shares", () => {
    const snapshot = snapshotOf([
      FUNCTION,
      CONTRACT,
      { kind: "ApiContract", qualifiedName: "createOrderBatch", relativePath: "api/openapi.yaml" },
    ]);
    expect(hitsOf(snapshot, "createOrder").map((hit) => `${hit.kind}:${hit.qualifiedName}`)).toEqual([
      "Function:createOrder",
      "ApiContract:createOrderBatch",
    ]);
  });

  it("drops an UnknownExternal placeholder by LOWER-CASED name: a definition or a contract of any case outranks it", () => {
    // A call site spells the callee any way it likes, so the placeholder rule ignores case.
    const placeholder: FixtureNode = { kind: "UnknownExternal", qualifiedName: "createorder" };
    expect(hitsOf(snapshotOf([placeholder, FUNCTION]), "createOrder").map((hit) => hit.kind)).toEqual(["Function"]);
    expect(hitsOf(snapshotOf([placeholder, CONTRACT]), "createOrder").map((hit) => hit.kind)).toEqual(["ApiContract"]);
  });
});

/**
 * WP7b review R3-C2: the contract-versus-code tie-break is by the EXACT (case-sensitive)
 * qualifiedName, like `resolveSymbolNode`, `analyzeImpact` and `traceBusinessFlow`. A contract
 * `getOrder` (an operationId) is therefore not hidden by a code symbol `GetOrder`. find_symbols
 * matches case-insensitively, so two exact matches that differ only in case stay ambiguous and are
 * reported as candidates (the same answer as for two functions `GetOrder` and `getOrder`).
 */
describe("find_symbols does not hide a contract behind a code symbol that differs only in case (R3-C2)", () => {
  const GET_ORDER_FUNCTION: FixtureNode = { kind: "Function", qualifiedName: "GetOrder", relativePath: "src/Orders.cs" };
  const GET_ORDER_CONTRACT: FixtureNode = { kind: "ApiContract", qualifiedName: "getOrder", relativePath: "api/openapi.yaml" };

  function ambiguityOf(snapshot: SnapshotGraph, query: string): CausorynToolError {
    try {
      hitsOf(snapshot, query);
    } catch (error) {
      if (error instanceof CausorynToolError) return error;
      throw error;
    }
    throw new Error("expected an AMBIGUOUS_SYMBOL answer");
  }

  it("reports the contract as a candidate next to the code symbol instead of dropping it", () => {
    const error = ambiguityOf(snapshotOf([GET_ORDER_FUNCTION, GET_ORDER_CONTRACT]), "getOrder");
    expect(error.code).toBe("AMBIGUOUS_SYMBOL");
    const candidates = (error.details as { candidates: Array<{ kind: string; qualifiedName: string }> }).candidates;
    expect(candidates.map((candidate) => `${candidate.kind}:${candidate.qualifiedName}`).sort()).toEqual([
      "ApiContract:getOrder",
      "Function:GetOrder",
    ]);
  });

  it("returns the contract when the caller passes its kind, and resolveSymbolNode agrees on the exact name", () => {
    const snapshot = snapshotOf([GET_ORDER_FUNCTION, GET_ORDER_CONTRACT]);
    expect(hitsOf(snapshot, "getOrder", "ApiContract").map((hit) => hit.qualifiedName)).toEqual(["getOrder"]);
    expect(resolveSymbolNode(snapshot, "getOrder").kind).toBe("ApiContract");
    expect(resolveSymbolNode(snapshot, "GetOrder").kind).toBe("Function");
  });

  it("still lets a code symbol of the exact same name outrank the contract (R2-C3 is unchanged)", () => {
    const snapshot = snapshotOf([{ ...GET_ORDER_FUNCTION, qualifiedName: "getOrder" }, GET_ORDER_CONTRACT]);
    expect(hitsOf(snapshot, "getOrder").map((hit) => hit.kind)).toEqual(["Function"]);
  });
});
