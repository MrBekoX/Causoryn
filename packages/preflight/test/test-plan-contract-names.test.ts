import { describe, expect, it } from "vitest";

import { deriveTestPlan } from "../src/test-plan.js";
import { idOf, node, snapshotFor, type Graph } from "./helpers/contract-graph.js";

/**
 * Exact-name resolution of the test plan next to the contract index.
 *
 * An OpenAPI operation becomes an `ApiContract` node whose name is the operationId, and an
 * operationId usually equals the handler function's name (`getOrder`). The other name resolvers
 * rank code before contracts (`preferCodeNodes`); the test plan has to follow the same order, or
 * every such symbol is reported as an ambiguous target and gets no plan.
 */

const WS = "ws_test_plan_contract_names";
const CODE = "src/orders.ts";
const SPEC = "api/openapi.yaml";

function planFor(graph: Graph, symbol: string) {
  return deriveTestPlan(snapshotFor(WS, "names", graph), { changedSymbols: [symbol] });
}

describe("deriveTestPlan — exact-name targets next to contract nodes", () => {
  it("identifies the code symbol when a contract of the same name exists", () => {
    const result = planFor(
      { nodes: [node("Function", "getOrder", CODE), node("ApiContract", "getOrder", SPEC)], edges: [] },
      "getOrder",
    );

    expect(result.unresolvedSymbols).toEqual([]);
    expect(result.identifiedSymbols).toEqual([
      {
        nodeId: idOf(WS, "Function", "getOrder", CODE),
        kind: "Function",
        qualifiedName: "getOrder",
      },
    ]);
    expect(result.rationales.join("\n")).not.toContain("ambiguous target");
  });

  it("identifies the contract when the name is carried by a contract only", () => {
    const result = planFor({ nodes: [node("ApiContract", "listOrders", SPEC)], edges: [] }, "listOrders");

    expect(result.unresolvedSymbols).toEqual([]);
    expect(result.identifiedSymbols.map((symbol) => symbol.kind)).toEqual(["ApiContract"]);
  });

  it("keeps two contracts of one name ambiguous", () => {
    const result = planFor(
      {
        nodes: [node("ApiContract", "getOrder", SPEC), node("ApiContract", "getOrder", "api/other.yaml")],
        edges: [],
      },
      "getOrder",
    );

    expect(result.identifiedSymbols).toEqual([]);
    expect(result.unresolvedSymbols).toHaveLength(1);
    expect(result.unresolvedSymbols[0]?.reason).toContain("ambiguous target");
  });

  it("keeps a code symbol next to an UnknownExternal placeholder ambiguous, as before the contract index", () => {
    const result = planFor(
      { nodes: [node("Function", "getOrder", CODE), node("UnknownExternal", "getOrder", "src/ext.ts")], edges: [] },
      "getOrder",
    );

    expect(result.identifiedSymbols).toEqual([]);
    expect(result.unresolvedSymbols).toHaveLength(1);
    expect(result.unresolvedSymbols[0]?.reason).toContain("ambiguous target");
  });
});
