import { describe, expect, it } from "vitest";

import { matchAnchorGroups } from "../src/contract-index-match.js";
import { MAX_ANCHOR_ROUTE_CHARS, matchContractEdgesBounded } from "../src/match.js";
import type { ServiceAnchor } from "../src/types.js";
import { contract, timed } from "./helpers/match-fixtures.js";

/**
 * Grouped matching shared by the index-time contract layer and `causoryn_detect_contract_drift`.
 * Both callers must bound what one edge carries and what one route string can cost, so the rules
 * live in the matcher, not in a caller.
 */

const OPERATION = contract({
  contractId: "api-get-order",
  sourceKind: "openapi",
  name: "getOrder",
  method: "GET",
  route: "/orders/{id}",
});

function endpointAnchor(symbol: string, line: number, route = "/orders/{id}", method = "GET"): ServiceAnchor {
  return {
    anchorKind: "endpoint",
    symbol,
    method,
    route,
    evidence: { relativePath: "src/routes.ts", startLine: line, endLine: line },
  };
}

describe("matchAnchorGroups — evidence per edge", () => {
  it("keeps the spec span plus the first 5 code spans in canonical order, whatever the fan-in", () => {
    // 40 registrations of one route shape inside one symbol: one edge, 40 candidate spans.
    const anchors = Array.from({ length: 40 }, (_, index) =>
      endpointAnchor("File|src/routes.ts", 40 - index, `/orders/{p${String(index)}}`),
    );
    const { edges } = matchAnchorGroups([OPERATION], { strong: [], unprovenEndpoints: anchors }, 100);
    expect(edges).toHaveLength(1);
    const evidence = edges[0]?.evidence ?? [];
    expect(evidence).toHaveLength(6);
    expect(evidence.slice(0, 5).map((span) => span.startLine)).toEqual([1, 2, 3, 4, 5]);
    expect(evidence[5]).toEqual(OPERATION.evidence);
  });

  it("applies the same cap to proven (strong) anchors and to a strong edge that replaces an unproven twin", () => {
    const strong = Array.from({ length: 12 }, (_, index) => endpointAnchor("File|src/routes.ts", 100 + index));
    const unproven = Array.from({ length: 12 }, (_, index) => endpointAnchor("File|src/routes.ts", 200 + index));
    const { edges } = matchAnchorGroups([OPERATION], { strong, unprovenEndpoints: unproven }, 100);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("verified");
    expect(edges[0]?.evidence).toHaveLength(6);
    expect(edges[0]?.evidence.slice(0, 5).map((span) => span.startLine)).toEqual([100, 101, 102, 103, 104]);
  });

  it("orders the code spans canonically, spec span last, when there are only a few", () => {
    const anchors = [endpointAnchor("File|src/routes.ts", 9), endpointAnchor("File|src/routes.ts", 3)];
    const { edges } = matchAnchorGroups([OPERATION], { strong: anchors }, 100);
    expect(edges[0]?.evidence.map((span) => `${span.relativePath}:${String(span.startLine)}`)).toEqual([
      "src/routes.ts:3",
      "src/routes.ts:9",
      "specs/api-get-order.yaml:1",
    ]);
  });
});

describe("route length", () => {
  const LONG = `/orders/{${"a".repeat(1_000_000)}}`;

  it("skips an anchor whose route is over the cap, counts it, and never matches it", () => {
    const anchors = [endpointAnchor("File|src/routes.ts", 1), endpointAnchor("File|src/long.ts", 2, LONG)];
    const bounded = matchContractEdgesBounded([OPERATION], anchors, 100);
    expect(bounded.edges).toHaveLength(1);
    expect(bounded.edges[0]?.fromSymbol).toBe("File|src/routes.ts");
    expect(bounded.skippedRoutes).toBe(1);
    const grouped = matchAnchorGroups([OPERATION], { strong: anchors }, 100);
    expect(grouped.skippedRoutes).toBe(1);
    expect(grouped.edges.map((edge) => edge.fromSymbol)).toEqual(["File|src/routes.ts"]);
  });

  it("accepts a route of exactly the cap", () => {
    const route = `/orders/{${"b".repeat(MAX_ANCHOR_ROUTE_CHARS - "/orders/{}".length)}}`;
    expect(route).toHaveLength(MAX_ANCHOR_ROUTE_CHARS);
    const grouped = matchAnchorGroups([OPERATION], { strong: [endpointAnchor("File|src/routes.ts", 1, route)] }, 100);
    expect(grouped.skippedRoutes).toBe(0);
    expect(grouped.edges).toHaveLength(1);
  });

  it("stays fast with many 1 MB routes against many same-shape operations", () => {
    const operations = Array.from({ length: 200 }, (_, index) =>
      contract({
        contractId: `api-op${String(index)}`,
        sourceKind: "openapi",
        name: `op${String(index)}`,
        method: "GET",
        route: `/orders/{op${String(index)}}`,
      }),
    );
    const anchors = Array.from({ length: 25 }, (_, index) => endpointAnchor(`File|src/f${String(index)}.ts`, 1, LONG));
    const { value, ms } = timed(() => matchAnchorGroups(operations, { strong: anchors, unprovenEndpoints: anchors }, 5000));
    expect(value.edges).toEqual([]);
    expect(value.skippedRoutes).toBe(50);
    expect(ms).toBeLessThan(2000);
  });
});

describe("spec route length", () => {
  const HUGE_SPEC_ROUTE = `/a${"/".repeat(100_000)}b`;
  const hugeOperation = contract({ contractId: "api-get-a", sourceKind: "openapi", name: "getOne", method: "GET", route: HUGE_SPEC_ROUTE });

  it("treats an operation whose route is over the cap as unmatchable, counts it, and stays fast", () => {
    const anchors = Array.from({ length: 20_000 }, (_, index) => endpointAnchor(`File|src/f${String(index)}.ts`, 1, "/a/b"));
    const { value, ms } = timed(() => matchAnchorGroups([hugeOperation, OPERATION], { strong: anchors, unprovenEndpoints: anchors.slice(0, 1_000) }, 5000));
    expect(value.edges).toEqual([]);
    expect(value.skippedRoutes).toBe(1);
    expect(ms).toBeLessThan(3000);
  });

  it("counts each over-long operation once, whatever the number of anchor groups", () => {
    const second = contract({ contractId: "api-put-a", sourceKind: "openapi", name: "putOne", method: "PUT", route: HUGE_SPEC_ROUTE });
    const anchor = endpointAnchor("File|src/routes.ts", 1, "/orders/{id}");
    const grouped = matchAnchorGroups([hugeOperation, second, OPERATION], { strong: [anchor], weak: [anchor], unprovenEndpoints: [anchor] }, 100);
    expect(grouped.skippedRoutes).toBe(2);
    expect(grouped.edges.map((edge) => edge.toContractId)).toEqual(["api-get-order"]);
  });

  it("the bounded matcher reports the skipped operation apart from the skipped anchors", () => {
    const bounded = matchContractEdgesBounded([hugeOperation], [endpointAnchor("File|src/routes.ts", 1, "/a/b")], 100);
    expect(bounded.edges).toEqual([]);
    expect(bounded.skippedRoutes).toBe(0);
    expect(bounded.skippedContractRoutes).toBe(1);
  });

  it("accepts an operation route of exactly the cap", () => {
    const route = `/orders/{${"c".repeat(MAX_ANCHOR_ROUTE_CHARS - "/orders/{}".length)}}`;
    const exact = contract({ contractId: "api-get-exact", sourceKind: "openapi", name: "getExact", method: "GET", route });
    const grouped = matchAnchorGroups([exact], { strong: [endpointAnchor("File|src/routes.ts", 1, route)] }, 100);
    expect(grouped.skippedRoutes).toBe(0);
    expect(grouped.edges).toHaveLength(1);
  });
});
