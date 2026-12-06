import { describe, expect, it } from "vitest";

import { symbolKey, type ContractIndexSourceFile, type ContractIndexSymbol } from "@causoryn/domain/ports";

import { collectAttachedAnchors } from "../src/contract-index-anchors.js";
import { matchContractEdges, matchContractEdgesBounded } from "../src/match.js";
import type { ServiceAnchor } from "../src/types.js";
import { contract, rng, timed } from "./helpers/match-fixtures.js";
import { referenceMatchContractEdges } from "./helpers/reference-matcher.js";
import { indexOf, specFile, sourceFile } from "./helpers/index-inputs.js";

/**
 * Hostile input shapes of the index-time layer (WP7b review round 2): the work must stay near
 * linear in the size of the input whatever the shape. R2-C1: thousands of anchors that all land on
 * ONE edge (same enclosing symbol, same route/topic/table) must not make the evidence merge
 * quadratic. R2-C2: thousands of declarations in one file must not make the anchor attachment
 * quadratic. Wall-clock bounds follow the repo convention (a generous multiple of the measured
 * time, far below the superlinear behaviour they guard against).
 */

const SAME_KEY_ANCHORS = 20_000;

function endpointAnchors(count: number, route = "/x/:id"): ServiceAnchor[] {
  return Array.from({ length: count }, (_, index) => ({
    anchorKind: "endpoint" as const,
    symbol: "Function|handler|src/a.ts",
    method: "GET",
    route,
    evidence: { relativePath: "src/a.ts", startLine: index + 1, endLine: index + 1 },
  }));
}

describe("many anchors on one edge key (R2-C1)", () => {
  it("merges evidence exactly like the reference matcher, including the heuristic to verified replacement", () => {
    const random = rng(7);
    const routes = ["/x/:id", "/X/:id", "/x/{id}", "/x/:other"]; // verified, heuristic, verified, verified
    const symbols = ["Function|a|src/a.ts", "Function|b|src/b.ts"];
    let replacements = 0;
    for (let round = 0; round < 200; round += 1) {
      const anchors: ServiceAnchor[] = [];
      const count = 2 + Math.floor(random() * 40);
      for (let index = 0; index < count; index += 1) {
        const symbol = symbols[Math.floor(random() * symbols.length)] as string;
        const route = routes[Math.floor(random() * routes.length)] as string;
        const line = 1 + Math.floor(random() * 8); // few lines: duplicated spans are the norm
        anchors.push({
          anchorKind: "endpoint",
          symbol,
          method: "GET",
          route,
          evidence: { relativePath: symbol.split("|")[2] as string, startLine: line, endLine: line },
        });
      }
      const contracts = [contract({ contractId: "c1", sourceKind: "openapi", name: "getX", method: "GET", route: "/x/{id}" })];
      const reference = referenceMatchContractEdges(contracts, anchors);
      if (reference.some((edge) => edge.resolution === "verified") && anchors.some((a) => a.route === "/X/:id")) replacements += 1;
      expect(JSON.stringify(matchContractEdges(contracts, anchors)), `round ${String(round)}`).toBe(JSON.stringify(reference));
      expect(JSON.stringify(matchContractEdgesBounded(contracts, anchors, 1000).edges), `bounded ${String(round)}`).toBe(JSON.stringify(reference));
    }
    // The generator really mixes heuristic-first and verified-later arrivals.
    expect(replacements).toBeGreaterThan(50);
  });

  it("keeps the evidence of the first (heuristic) arrivals when a verified anchor replaces them", () => {
    const contracts = [contract({ contractId: "c1", sourceKind: "openapi", name: "getX", method: "GET", route: "/x/{id}" })];
    const anchors = [...endpointAnchors(5, "/X/:id"), ...endpointAnchors(3).map((a, i) => ({ ...a, evidence: { ...a.evidence, startLine: 100 + i, endLine: 100 + i } }))];
    const merged = matchContractEdges(contracts, anchors);
    expect(JSON.stringify(merged)).toBe(JSON.stringify(referenceMatchContractEdges(contracts, anchors)));
    expect(merged).toHaveLength(1);
    expect(merged[0]?.resolution).toBe("verified");
    // The verified edge's own spans come first, then the earlier heuristic spans (the reference order).
    expect(merged[0]?.evidence.map((span) => `${span.relativePath}:${String(span.startLine)}`)).toEqual([
      "src/a.ts:100",
      "specs/c1.yaml:1",
      "src/a.ts:1",
      "src/a.ts:2",
      "src/a.ts:3",
      "src/a.ts:4",
      "src/a.ts:5",
      "src/a.ts:101",
      "src/a.ts:102",
    ]);
  });

  it(`matches ${String(SAME_KEY_ANCHORS)} same-symbol same-route anchors in near-linear time`, () => {
    const contracts = [contract({ contractId: "c1", sourceKind: "openapi", name: "getX", method: "GET", route: "/x/{id}" })];
    const anchors = endpointAnchors(SAME_KEY_ANCHORS);
    const { value, ms } = timed(() => matchContractEdgesBounded(contracts, anchors, 5000));
    expect(value.truncated).toBe(false);
    expect(value.edges).toHaveLength(1);
    expect(value.edges[0]?.evidence).toHaveLength(SAME_KEY_ANCHORS + 1);
    expect(ms).toBeLessThan(3000);
  });

  it("merges the heuristic spans of one table and one topic in near-linear time too", () => {
    const sqlContract = contract({ contractId: "t1", sourceKind: "sql", name: "orders", qualifiedName: "table:orders" });
    const tableAnchors: ServiceAnchor[] = Array.from({ length: SAME_KEY_ANCHORS }, (_, index) => ({
      anchorKind: "table" as const,
      symbol: "Function|q|src/a.ts",
      table: "Orders",
      evidence: { relativePath: "src/a.ts", startLine: index + 1, endLine: index + 1 },
    }));
    const topicContract = contract({ contractId: "e1", sourceKind: "asyncapi", name: "t.1", topic: "t.1", channelDirection: "publish" });
    const topicAnchors: ServiceAnchor[] = Array.from({ length: SAME_KEY_ANCHORS }, (_, index) => ({
      anchorKind: "consumer" as const,
      symbol: "Function|c|src/a.ts",
      topic: "t.1",
      evidence: { relativePath: "src/a.ts", startLine: index + 1, endLine: index + 1 },
    }));
    const table = timed(() => matchContractEdgesBounded([sqlContract], tableAnchors, 5000));
    const topic = timed(() => matchContractEdgesBounded([topicContract], topicAnchors, 5000));
    expect(table.value.edges[0]?.resolution).toBe("heuristic");
    expect(topic.value.edges[0]?.resolution).toBe("heuristic");
    expect(table.ms).toBeLessThan(3000);
    expect(topic.ms).toBeLessThan(3000);
  });

  it("indexes one source file of the same call on every line in near-linear time through the port", () => {
    const spec = ["openapi: 3.1.0", "paths:", "  /x/{id}:", "    get: { operationId: getX, responses: { '200': { description: ok } } }", ""].join("\n");
    const text = Array.from({ length: SAME_KEY_ANCHORS }, () => 'app.get("/x/:id", h);').join("\n");
    const { value, ms } = timed(() => indexOf({ specs: [specFile("api/openapi.yaml", spec)], sources: [sourceFile("src/a.ts", text)] }));
    expect(value.edges).toHaveLength(1);
    expect(value.edges[0]?.resolution).toBe("verified");
    expect(value.stats.anchors).toBe(SAME_KEY_ANCHORS);
    expect(ms).toBeLessThan(5000);
  });
});

/** The attach rule before the sweep: smallest containing declaration, ties by smaller span key. */
function referenceInnermost(
  declarations: readonly ContractIndexSymbol[],
  file: ContractIndexSymbol,
  line: number,
): ContractIndexSymbol {
  let best: ContractIndexSymbol | undefined;
  for (const candidate of declarations) {
    if (line < candidate.startLine || line > candidate.endLine) continue;
    if (best === undefined) {
      best = candidate;
      continue;
    }
    const span = candidate.endLine - candidate.startLine;
    const bestSpan = best.endLine - best.startLine;
    if (span < bestSpan || (span === bestSpan && symbolKey(candidate.ref) < symbolKey(best.ref))) best = candidate;
  }
  return best ?? file;
}

function declaration(name: string, startLine: number, endLine: number, kind: "Function" | "Method" | "Handler" = "Function"): ContractIndexSymbol {
  return { ref: { kind, qualifiedName: name, relativePath: "src/a.ts" }, startLine, endLine };
}

describe("anchor attachment (R2-C2)", () => {
  it("attaches every line to the same symbol as the original scan over all declarations", () => {
    const random = rng(11);
    const lines = 24;
    const text = Array.from({ length: lines }, () => 'app.get("/q/:id", h);').join("\n");
    const source: ContractIndexSourceFile = sourceFile("src/a.ts", text);
    let nested = 0;
    for (let round = 0; round < 300; round += 1) {
      const declarations: ContractIndexSymbol[] = [];
      const count = Math.floor(random() * 14);
      for (let index = 0; index < count; index += 1) {
        const start = 1 + Math.floor(random() * lines);
        const end = random() < 0.1 ? start - 1 : Math.min(lines + 3, start + Math.floor(random() * 10));
        const kind = (["Function", "Method", "Handler"] as const)[Math.floor(random() * 3)] as "Function";
        // Few distinct names: equal spans with different names exercise the key tie-break.
        declarations.push(declaration(`d${String(Math.floor(random() * 5))}`, start, end, kind));
      }
      const file: ContractIndexSymbol = { ref: { kind: "File", qualifiedName: "src/a.ts", relativePath: "src/a.ts" }, startLine: 1, endLine: lines };
      if (declarations.some((d) => declarations.some((e) => e !== d && e.startLine <= d.startLine && d.endLine <= e.endLine))) nested += 1;
      const attached = collectAttachedAnchors([source], [file, ...declarations], 1000);
      const seen = new Map<number, string>();
      for (const anchor of [...attached.strong, ...attached.weak]) seen.set(anchor.evidence.startLine, anchor.symbol);
      expect(seen.size, `round ${String(round)}`).toBe(lines);
      for (let line = 1; line <= lines; line += 1) {
        expect(seen.get(line), `round ${String(round)} line ${String(line)}`).toBe(symbolKey(referenceInnermost(declarations, file, line).ref));
      }
    }
    expect(nested).toBeGreaterThan(100);
  });

  it("attaches 30,000 one-line functions in near-linear time", () => {
    const count = 30_000;
    const text = Array.from({ length: count }, (_, index) => `function f${String(index)}() { app.get("/q/:id", h); }`).join("\n");
    const symbols: ContractIndexSymbol[] = [
      { ref: { kind: "File", qualifiedName: "src/a.ts", relativePath: "src/a.ts" }, startLine: 1, endLine: count },
      ...Array.from({ length: count }, (_, index) => declaration(`f${String(index)}`, index + 1, index + 1)),
    ];
    // The anchor cap is lifted here so that every one of the 30,000 anchors is attached (the scan
    // is the work being timed, not the cap).
    const { value, ms } = timed(() => collectAttachedAnchors([sourceFile("src/a.ts", text)], symbols, count + 1));
    expect(value.anchorCount).toBe(count);
    expect(value.truncated).toBe(false);
    expect(value.strong[0]?.symbol).toBe("Function|f0|src/a.ts");
    expect(value.strong[count - 1]?.symbol).toBe("Function|f29999|src/a.ts");
    expect(ms).toBeLessThan(1500);
  });

  it("attaches a deeply nested file (every function contains the next) in near-linear time", () => {
    const count = 20_000;
    // Function k spans lines k+1 .. count: the innermost function of line L is the last one that started.
    const text = Array.from({ length: count }, () => 'app.get("/q/:id", h);').join("\n");
    const symbols: ContractIndexSymbol[] = [
      { ref: { kind: "File", qualifiedName: "src/a.ts", relativePath: "src/a.ts" }, startLine: 1, endLine: count },
      ...Array.from({ length: count }, (_, index) => declaration(`n${String(index).padStart(5, "0")}`, index + 1, count)),
    ];
    const { value, ms } = timed(() => collectAttachedAnchors([sourceFile("src/a.ts", text)], symbols, count + 1));
    expect(value.anchorCount).toBe(count);
    expect(value.strong[0]?.symbol).toBe("Function|n00000|src/a.ts");
    expect(value.strong[count - 1]?.symbol).toBe("Function|n19999|src/a.ts");
    expect(ms).toBeLessThan(1500);
  });
});
