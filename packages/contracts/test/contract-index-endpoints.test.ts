import { describe, expect, it } from "vitest";

import type {
  ContractIndexEndpoint,
  ContractIndexInput,
  ContractIndexResult,
  ContractIndexSymbol,
} from "@causoryn/domain/ports";

import { contractIndexingPort } from "../src/index.js";
import { endpointAnchorsOf, remainingAnchorBudget } from "../src/contract-index-endpoints.js";
import { fileSymbol, hashOf, sourceFile, specFile } from "./helpers/index-inputs.js";

/**
 * Adapter endpoint anchors: the language adapters resolve route registrations to
 * `Endpoint` nodes with a `ROUTES_TO` handler, and the contract layer links the handler to the
 * spec operation. Evidence: TŞ v2.1 §11 (verified only for an exact route; similarity stays
 * heuristic), §8 (determinism, every edge carries evidence).
 */

const OPENAPI = [
  "openapi: 3.1.0",
  "info: { title: Orders, version: '1.0.0' }",
  "paths:",
  "  /api/orders/{id}:",
  "    post:",
  "      operationId: updateOrder",
  "      responses:",
  '        "200": { description: ok }',
  "    get:",
  "      operationId: getOrder",
  "      responses:",
  '        "200": { description: ok }',
  "  /api/items:",
  "    get:",
  "      operationId: listItems",
  "      responses:",
  '        "200": { description: ok }',
  "",
].join("\n");

const ORDERS_CS = "src/Orders.cs";
/** 30 lines of C#-ish text that carries no regex anchor (the scanner finds nothing in it). */
const ORDERS_TEXT = Array.from({ length: 30 }, (_, index) => `// line ${String(index + 1)}`).join("\n");

const UPDATE = { kind: "Method", qualifiedName: "Orders.Controller.Update", relativePath: ORDERS_CS } as const;
const GET = { kind: "Method", qualifiedName: "Orders.Controller.Get", relativePath: ORDERS_CS } as const;

const SYMBOLS: readonly ContractIndexSymbol[] = [
  fileSymbol(ORDERS_CS, ORDERS_TEXT),
  { ref: UPDATE, startLine: 10, endLine: 20 },
  { ref: GET, startLine: 22, endLine: 28 },
];

function endpoint(
  method: string,
  route: string,
  handler: ContractIndexEndpoint["handler"],
  line = 11,
  relativePath = ORDERS_CS,
): ContractIndexEndpoint {
  return {
    method,
    route,
    ...(handler === undefined ? {} : { handler }),
    span: { relativePath, startLine: line, endLine: line },
  };
}

function run(
  endpoints: readonly ContractIndexEndpoint[] | undefined,
  overrides: Partial<ContractIndexInput> = {},
): ContractIndexResult {
  return contractIndexingPort.indexContracts({
    workspaceId: "ws-test",
    specFiles: [specFile("openapi.yaml", OPENAPI)],
    sourceFiles: [sourceFile(ORDERS_CS, ORDERS_TEXT)],
    symbols: SYMBOLS,
    ...(endpoints === undefined ? {} : { endpoints }),
    ...overrides,
  });
}

function edgesTo(result: ContractIndexResult, contractName: string) {
  return result.edges.filter((edge) => edge.to.qualifiedName === contractName);
}

describe("endpoint anchors — exact route and method", () => {
  it("links the ROUTES_TO handler to the spec operation as a verified PRODUCES edge", () => {
    const result = run([endpoint("POST", "/api/orders/{id}", UPDATE)]);
    const edges = edgesTo(result, "updateOrder");
    expect(edges).toHaveLength(1);
    const edge = edges[0];
    expect(edge?.kind).toBe("PRODUCES_CONTRACT");
    expect(edge?.resolution).toBe("verified");
    expect(edge?.from).toEqual(UPDATE);
    const evidence = edge?.evidence ?? [];
    expect(evidence).toHaveLength(2);
    expect(evidence[0]?.span).toMatchObject({
      relativePath: ORDERS_CS,
      startLine: 11,
      endLine: 11,
      sourceHash: hashOf(ORDERS_CS),
    });
    expect(evidence[1]?.span?.relativePath).toBe("openapi.yaml");
    expect(evidence.every((item) => item.kind === "contract-match")).toBe(true);
    expect(evidence[0]?.rationale).toMatch(/route/u);
    expect(result.stats.anchors).toBe(1);
  });

  it("treats a typed route parameter ({id:int}) and a differently named one as the same shape", () => {
    const typed = edgesTo(run([endpoint("POST", "/api/orders/{id:int}", UPDATE)]), "updateOrder");
    expect(typed).toHaveLength(1);
    expect(typed[0]?.resolution).toBe("verified");
    const colon = edgesTo(run([endpoint("POST", "/api/orders/:orderId", UPDATE)]), "updateOrder");
    expect(colon).toHaveLength(1);
    expect(colon[0]?.resolution).toBe("verified");
  });

  it("compares the method case-insensitively", () => {
    const edges = edgesTo(run([endpoint("post", "/api/orders/{id}", UPDATE)]), "updateOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("verified");
  });

  it("produces no edge when the method differs", () => {
    const result = run([endpoint("DELETE", "/api/orders/{id}", UPDATE)]);
    expect(result.edges).toEqual([]);
    // The endpoint still counts as an anchor that was looked at.
    expect(result.stats.anchors).toBe(1);
  });

  it("keeps a route that differs only by letter case heuristic", () => {
    const edges = edgesTo(run([endpoint("GET", "/API/orders/{id}", GET, 23)]), "getOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("heuristic");
    expect(edges[0]?.evidence?.[0]?.rationale).toMatch(/normalis/u);
  });

  it("gives each handler its own edge for its own route", () => {
    const result = run([
      endpoint("POST", "/api/orders/{id}", UPDATE, 11),
      endpoint("GET", "/api/orders/{id}", GET, 23),
    ]);
    expect(result.edges.map((edge) => `${edge.from.qualifiedName}->${edge.to.qualifiedName}`).sort()).toEqual([
      "Orders.Controller.Get->getOrder",
      "Orders.Controller.Update->updateOrder",
    ]);
  });
});

describe("endpoint anchors — registration without an HTTP method (Go Handle/HandleFunc)", () => {
  it("links a method-less registration whose path shape equals the operation's as heuristic only", () => {
    const result = run([endpoint("*", "/api/orders/{id}", UPDATE)]);
    // The registration serves every method: both operations of the path are candidates, none is verified.
    expect(result.edges.map((edge) => `${edge.to.qualifiedName}:${edge.resolution}`).sort()).toEqual([
      "getOrder:heuristic",
      "updateOrder:heuristic",
    ]);
    for (const edge of result.edges) {
      expect(edge.kind).toBe("PRODUCES_CONTRACT");
      expect(edge.from).toEqual(UPDATE);
      expect(edge.evidence?.[0]?.rationale).toMatch(/no (?:HTTP )?method/u);
    }
  });

  it("matches a method-less registration on a parameter-shape equal path, never on a different one", () => {
    expect(edgesTo(run([endpoint("*", "/api/orders/:orderId", UPDATE)]), "updateOrder")).toHaveLength(1);
    expect(run([endpoint("*", "/api/other", UPDATE)]).edges).toEqual([]);
    // A letter-case difference is not enough when the method is unknown as well.
    expect(run([endpoint("*", "/API/orders/{id}", UPDATE)]).edges).toEqual([]);
  });

  it("never upgrades a method-less registration to verified, even next to a verified one", () => {
    const result = run([
      endpoint("*", "/api/orders/{id}", UPDATE, 11),
      endpoint("POST", "/api/orders/{id}", UPDATE, 12),
    ]);
    const update = edgesTo(result, "updateOrder");
    expect(update).toHaveLength(1);
    // The exact registration wins over its heuristic twin (one edge per handler and contract).
    expect(update[0]?.resolution).toBe("verified");
    expect(edgesTo(result, "getOrder")[0]?.resolution).toBe("heuristic");
  });
});

describe("endpoint anchors — a handler the adapter did not prove", () => {
  it("caps an exact route on a registration without a proven handler at heuristic", () => {
    const edges = edgesTo(run([endpoint("POST", "/api/orders/{id}", undefined, 11)]), "updateOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("heuristic");
    // The anchor still attaches to the symbol around the registration line, with the evidence of the line.
    expect(edges[0]?.from).toEqual(UPDATE);
    expect(edges[0]?.evidence?.[0]?.span).toMatchObject({ relativePath: ORDERS_CS, startLine: 11 });
    expect(edges[0]?.evidence?.[0]?.rationale).toMatch(/handler is not proven/u);
    expect(edges[0]?.evidence?.[0]?.rationale).toMatch(/client call/u);
  });

  it("never reports a client-style registration as verified, whatever its method or route form", () => {
    const result = run([
      endpoint("POST", "/api/orders/{id}", undefined, 11),
      endpoint("GET", "/api/orders/{id}", undefined, 23),
      endpoint("*", "/api/orders/{id}", undefined, 24),
    ]);
    expect(result.edges.length).toBeGreaterThan(0);
    expect(result.edges.every((edge) => edge.resolution === "heuristic")).toBe(true);
  });

  it("keeps a handler the adapter proved verified even when its node is not in the analysis set", () => {
    const ghost = { kind: "Method", qualifiedName: "Ghost.Missing", relativePath: ORDERS_CS } as const;
    const edges = edgesTo(run([endpoint("POST", "/api/orders/{id}", ghost, 11)]), "updateOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("verified");
    expect(edges[0]?.from).toEqual(UPDATE);
  });

  it("lets a proven registration win over an unproven twin of the same symbol and contract", () => {
    const result = run([
      endpoint("POST", "/api/orders/{id}", undefined, 12),
      endpoint("POST", "/api/orders/{id}", UPDATE, 11),
    ]);
    const edges = edgesTo(result, "updateOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("verified");
    expect(edges[0]?.evidence?.[0]?.span?.startLine).toBe(11);
  });

  it("keeps an unproven method-less registration heuristic too", () => {
    const edges = edgesTo(run([endpoint("*", "/api/orders/{id}", undefined, 11)]), "updateOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("heuristic");
  });

  it("counts unproven registrations against the same anchor cap", () => {
    const mixed = [
      ...Array.from({ length: 6 }, (_, index) => endpoint("GET", `/mixed/p${String(index)}`, UPDATE, 11)),
      ...Array.from({ length: 6 }, (_, index) => endpoint("GET", `/mixed/u${String(index)}`, undefined, 12)),
    ];
    const result = run(mixed, { limits: { maxAnchors: 8 } });
    expect(result.stats.anchors).toBe(8);
    expect(result.stats.truncated).toBe(true);
  });

  it("is independent of the input order with proven and unproven registrations mixed", () => {
    const list = [
      endpoint("POST", "/api/orders/{id}", undefined, 12),
      endpoint("POST", "/api/orders/{id}", UPDATE, 11),
      endpoint("GET", "/api/orders/{id}", undefined, 23),
    ];
    const forward = run(list);
    const reversed = run([...list].reverse(), { symbols: [...SYMBOLS].reverse() });
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
  });
});

describe("endpoint anchors — attach point", () => {
  it("falls back to the enclosing symbol of the registration line when the handler is unknown", () => {
    const ghost = { kind: "Method", qualifiedName: "Ghost.Missing", relativePath: ORDERS_CS } as const;
    const edges = edgesTo(run([endpoint("POST", "/api/orders/{id}", ghost, 11)]), "updateOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.from).toEqual(UPDATE);
  });

  it("falls back to the enclosing symbol when the endpoint has no handler at all", () => {
    const edges = edgesTo(run([endpoint("POST", "/api/orders/{id}", undefined, 11)]), "updateOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.from).toEqual(UPDATE);
  });

  it("falls back to the file node when no declaration covers the line", () => {
    const edges = edgesTo(run([endpoint("POST", "/api/orders/{id}", undefined, 30)]), "updateOrder");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.from).toMatchObject({ kind: "File", qualifiedName: ORDERS_CS });
  });

  it("drops an anchor that has no node to attach to", () => {
    const result = run([endpoint("POST", "/api/orders/{id}", undefined, 11)], { symbols: [] });
    expect(result.edges).toEqual([]);
    expect(result.stats.anchors).toBe(0);
  });

  it("skips registrations in test files, like the line scanner does", () => {
    const testPath = "src/Orders.Tests.cs";
    const result = run([endpoint("POST", "/api/orders/{id}", undefined, 11, testPath)], {
      sourceFiles: [sourceFile(ORDERS_CS, ORDERS_TEXT), sourceFile(testPath, ORDERS_TEXT)],
      symbols: [...SYMBOLS, fileSymbol(testPath, ORDERS_TEXT)],
    });
    expect(result.edges).toEqual([]);
    expect(result.stats.anchors).toBe(0);
  });

  it("drops a registration whose file is not one of the scanned source files", () => {
    const result = run([endpoint("POST", "/api/orders/{id}", UPDATE, 11, "src/Unknown.cs")]);
    expect(result.edges).toEqual([]);
    expect(result.stats.anchors).toBe(0);
  });
});

describe("endpoint anchors — next to the line scanner", () => {
  const ROUTES_TS = "src/routes.ts";
  const ROUTES_TEXT = [
    "export function registerRoutes(router: Router): void {",
    '  router.post("/api/orders/{id}", update);',
    "}",
    "",
    "export function update(): void {",
    "  return;",
    "}",
    "",
  ].join("\n");
  const REGISTER = { kind: "Function", qualifiedName: "registerRoutes", relativePath: ROUTES_TS } as const;
  const UPDATE_FN = { kind: "Function", qualifiedName: "update", relativePath: ROUTES_TS } as const;
  const tsSymbols: ContractIndexSymbol[] = [
    fileSymbol(ROUTES_TS, ROUTES_TEXT),
    { ref: REGISTER, startLine: 1, endLine: 3 },
    { ref: UPDATE_FN, startLine: 5, endLine: 7 },
  ];
  const tsInput = (endpoints?: readonly ContractIndexEndpoint[]): ContractIndexResult =>
    contractIndexingPort.indexContracts({
      workspaceId: "ws-test",
      specFiles: [specFile("openapi.yaml", OPENAPI)],
      sourceFiles: [sourceFile(ROUTES_TS, ROUTES_TEXT)],
      symbols: tsSymbols,
      ...(endpoints === undefined ? {} : { endpoints }),
    });

  it("keeps the scanner's edge when the adapter reports the same registration line (TS edges unchanged)", () => {
    const without = tsInput();
    const withEndpoint = tsInput([endpoint("POST", "/api/orders/{id}", UPDATE_FN, 2, ROUTES_TS)]);
    expect(withEndpoint.edges.map((edge) => edge.from.qualifiedName)).toEqual(["registerRoutes"]);
    expect(JSON.stringify(withEndpoint.edges)).toBe(JSON.stringify(without.edges));
    expect(JSON.stringify(withEndpoint.nodes)).toBe(JSON.stringify(without.nodes));
    expect(withEndpoint.stats.anchors).toBe(without.stats.anchors);
  });

  it("does not add an unproven registration the scanner already read on that line", () => {
    const without = tsInput();
    const withEndpoint = tsInput([endpoint("POST", "/api/orders/{id}", undefined, 2, ROUTES_TS)]);
    expect(JSON.stringify(withEndpoint.edges)).toBe(JSON.stringify(without.edges));
    expect(withEndpoint.edges.every((edge) => edge.resolution === "verified")).toBe(true);
  });

  it("adds the handler edge when the scanner did not see the registration", () => {
    // The adapter resolved a registration on another line (for example a multi-line call).
    const result = tsInput([endpoint("POST", "/api/orders/{id}", UPDATE_FN, 6, ROUTES_TS)]);
    expect(result.edges.map((edge) => edge.from.qualifiedName).sort()).toEqual(["registerRoutes", "update"]);
  });
});

describe("endpoint anchors — inputs and bounds", () => {
  it("does not process endpoints when the workspace has no contract", () => {
    const result = run([endpoint("POST", "/api/orders/{id}", UPDATE)], { specFiles: [] });
    expect(result.edges).toEqual([]);
    expect(result.nodes).toEqual([]);
    expect(result.stats.anchors).toBe(0);
  });

  it("changes nothing when no endpoints are given or the list is empty", () => {
    const none = run(undefined);
    const empty = run([]);
    expect(JSON.stringify(empty)).toBe(JSON.stringify(none));
    expect(none.edges).toEqual([]);
  });

  it("counts endpoints against the anchor cap and reports the truncation once, last", () => {
    const many: ContractIndexEndpoint[] = Array.from({ length: 50_000 }, (_, index) =>
      endpoint("GET", `/bulk/${String(index)}`, UPDATE, 11),
    );
    const result = run(many);
    expect(result.stats.anchors).toBe(20_000);
    expect(result.stats.truncated).toBe(true);
    const diagnostics = result.diagnostics;
    expect(diagnostics[diagnostics.length - 1]?.code).toBe("contracts/index-truncated");
    expect(diagnostics.filter((entry) => entry.code === "contracts/index-truncated")).toHaveLength(1);
    const message = diagnostics[diagnostics.length - 1]?.message ?? "";
    expect(message.match(/anchors \(cap 20000 reached\)/gu)).toHaveLength(1);
  });

  it("honours a lowered cap and keeps the same prefix whatever the input order", () => {
    const routes = Array.from({ length: 40 }, (_, index) => `/api/bulk/${String(index).padStart(2, "0")}`);
    const all = routes.map((route) => endpoint("GET", route, UPDATE, 11));
    const forward = run(all, { limits: { maxAnchors: 7 } });
    const reversed = run([...all].reverse(), { limits: { maxAnchors: 7 } });
    expect(forward.stats.anchors).toBe(7);
    expect(forward.stats.truncated).toBe(true);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
  });

  it("is independent of the order of endpoints and symbols", () => {
    const list = [
      endpoint("POST", "/api/orders/{id}", UPDATE, 11),
      endpoint("GET", "/api/orders/{id}", GET, 23),
      endpoint("*", "/api/items", GET, 24),
    ];
    const forward = run(list);
    const shuffled = run([list[2], list[0], list[1]] as ContractIndexEndpoint[], {
      symbols: [...SYMBOLS].reverse(),
    });
    expect(forward.edges.length).toBe(3);
    expect(JSON.stringify(shuffled)).toBe(JSON.stringify(forward));
  });
});

describe("endpoint anchors — one budget rule: proven registrations first", () => {
  const sourcePaths = new Set([ORDERS_CS]);

  it("keeps every proven registration before any unproven one when the budget bites", () => {
    // Canonically the unproven ones come first (earlier lines); the budget must still go to the proven ones.
    const list = [
      endpoint("GET", "/u/one", undefined, 2),
      endpoint("GET", "/u/two", undefined, 3),
      endpoint("GET", "/u/three", undefined, 4),
      endpoint("GET", "/p/one", UPDATE, 11),
      endpoint("GET", "/p/two", UPDATE, 12),
      endpoint("GET", "/p/three", UPDATE, 13),
    ];
    const found = endpointAnchorsOf(list, SYMBOLS, sourcePaths, [], 4);
    expect(found.anchors.map((anchor) => anchor.route)).toEqual(["/p/one", "/p/two", "/p/three"]);
    expect(found.unproven.map((anchor) => anchor.route)).toEqual(["/u/one"]);
    expect(found.truncated).toBe(true);
    const reversed = endpointAnchorsOf([...list].reverse(), [...SYMBOLS].reverse(), sourcePaths, [], 4);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(found));
  });

  it("through the port: a cap smaller than the registrations keeps the proven edges, not the earlier unproven ones", () => {
    const list = [
      endpoint("GET", "/u/one", undefined, 2),
      endpoint("GET", "/u/two", undefined, 3),
      endpoint("GET", "/u/three", undefined, 4),
      endpoint("POST", "/api/orders/{id}", UPDATE, 11),
      endpoint("GET", "/api/orders/{id}", GET, 23),
      endpoint("GET", "/api/items", GET, 24),
    ];
    const result = run(list, { limits: { maxAnchors: 3 } });
    expect(result.stats.anchors).toBe(3);
    expect(result.stats.truncated).toBe(true);
    expect(result.edges.map((edge) => `${edge.to.qualifiedName}:${edge.resolution}`).sort()).toEqual([
      "getOrder:verified",
      "listItems:verified",
      "updateOrder:verified",
    ]);
  });

  it("shares one remaining-budget rule between the callers", () => {
    expect(remainingAnchorBudget(20_000, 0)).toBe(20_000);
    expect(remainingAnchorBudget(20_000, 19_990)).toBe(10);
    expect(remainingAnchorBudget(20_000, 25_000)).toBe(0);
  });
});

describe("endpoint anchors — an absurd route is skipped and counted", () => {
  const LONG = `/bulk/{${"a".repeat(1_000_000)}}`;

  it("skips registrations over the route cap, keeps the others, and reports a fixed-text count", () => {
    const list = [
      endpoint("POST", "/api/orders/{id}", UPDATE, 11),
      ...Array.from({ length: 3 }, (_, index) => endpoint("GET", `${LONG}${String(index)}`, UPDATE, 12 + index)),
    ];
    const started = performance.now();
    const result = run(list);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(edgesTo(result, "updateOrder").map((edge) => edge.resolution)).toEqual(["verified"]);
    expect(result.stats.truncated).toBe(true);
    const message = result.diagnostics[result.diagnostics.length - 1]?.message ?? "";
    expect(message).toContain("routes over the length limit (3 dropped, cap 2048)");
    expect(message).not.toContain("aaaa");
  });

  it("does not count a skipped route as an anchor", () => {
    const result = run([endpoint("GET", LONG, UPDATE, 11)]);
    expect(result.stats.anchors).toBe(0);
    expect(result.edges).toEqual([]);
  });

  it("skips a line-scanner anchor with an absurd route too, and reports it", () => {
    const text = [...ORDERS_TEXT.split("\n").slice(0, 4), `app.get("${LONG}", handler);`, ...ORDERS_TEXT.split("\n").slice(5)].join("\n");
    const started = performance.now();
    const result = run(undefined, { sourceFiles: [sourceFile(ORDERS_CS, text)] });
    expect(performance.now() - started).toBeLessThan(3000);
    expect(result.edges).toEqual([]);
    const message = result.diagnostics[result.diagnostics.length - 1]?.message ?? "";
    expect(message).toContain("routes over the length limit (1 dropped, cap 2048)");
  });

  it("counts one over-long line once when the scanner and the adapter both report it", () => {
    const lines = ORDERS_TEXT.split(String.fromCharCode(10));
    const text = [...lines.slice(0, 4), `app.get("${LONG}", handler);`, ...lines.slice(5)].join(String.fromCharCode(10));
    const result = run([endpoint("GET", LONG, UPDATE, 5)], { sourceFiles: [sourceFile(ORDERS_CS, text)] });
    const message = result.diagnostics[result.diagnostics.length - 1]?.message ?? "";
    expect(message).toContain("routes over the length limit (1 dropped, cap 2048)");
  });

  it("counts an over-long registration the scanner did not read on its own", () => {
    const result = run([endpoint("GET", LONG, UPDATE, 5)]);
    const message = result.diagnostics[result.diagnostics.length - 1]?.message ?? "";
    expect(message).toContain("routes over the length limit (1 dropped, cap 2048)");
  });

  it("counts the same registration seen twice (two links on one line) once", () => {
    const result = run([endpoint("GET", LONG, UPDATE, 5), endpoint("GET", LONG, GET, 5)]);
    const message = result.diagnostics[result.diagnostics.length - 1]?.message ?? "";
    expect(message).toContain("routes over the length limit (1 dropped, cap 2048)");
  });
});

describe("endpoint anchors — a spec route over the cap matches nothing and is counted", () => {
  it("skips the operation, reports it with the fixed text, and stays quick", () => {
    // JSON: a YAML implicit key is limited to 1024 characters, a JSON key is not.
    const route = `/api/orders${"/".repeat(100_000)}{id}`;
    const spec = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Orders", version: "1.0.0" },
      paths: { [route]: { get: { operationId: "hugeOne", responses: { "200": { description: "ok" } } } } },
    });
    const lines = Array.from({ length: 200 }, () => 'router.get("/api/orders/{id}", handler);').join(String.fromCharCode(10));
    const started = performance.now();
    const result = run(undefined, { specFiles: [specFile("openapi.json", spec)], sourceFiles: [sourceFile(ORDERS_CS, lines)] });
    expect(performance.now() - started).toBeLessThan(3000);
    expect(edgesTo(result, "hugeOne")).toEqual([]);
    const message = result.diagnostics[result.diagnostics.length - 1]?.message ?? "";
    expect(message).toContain("routes over the length limit (1 dropped, cap 2048)");
    expect(message).not.toContain("////");
  });
});
