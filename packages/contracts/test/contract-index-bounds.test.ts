import { describe, expect, it } from "vitest";

import { scanServiceAnchors } from "../src/anchor-scan.js";
import { matchContractEdges, matchContractEdgesBounded } from "../src/match.js";
import type { ContractCandidate, ServiceAnchor } from "../src/types.js";
import { contract, rng, timed } from "./helpers/match-fixtures.js";
import { referenceMatchContractEdges } from "./helpers/reference-matcher.js";
import { OPENAPI_ORDERS, indexOf, specFile, sourceFile, fileSymbol, hashOf } from "./helpers/index-inputs.js";

/**
 * Resource bounds of the index-time layer (WP7b review SEC-1): matching must be linear-ish
 * (bucketed by route shape, topic and table name), the output must stay identical to the
 * original O(contracts x anchors) matcher whenever the pair budget is not hit, and a hostile
 * fan-out must be cut at a deterministic budget instead of being materialised.
 */

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)] as T;
}

const ROUTES = ["/orders", "/orders/{id}", "/orders/:id", "/Orders/{id}", "/order-s/{x}", "/a/b/{c}", "/a/b/:d", "/a/b/c", "/"];
const METHODS = ["GET", "get", "POST", "Delete"];
const TOPICS = ["t1", "t-1", "t.1", "orders.created"];
const TABLES = ["orders", "Orders", "order_s", "users", "t_1"];
const SYMBOLS = ["src/a.ts", "src/b.ts", "src/c.py"];

function randomCase(random: () => number): { contracts: ContractCandidate[]; anchors: ServiceAnchor[] } {
  const contracts: ContractCandidate[] = [];
  const contractCount = 1 + Math.floor(random() * 10);
  for (let index = 0; index < contractCount; index += 1) {
    const kind = pick(random, ["openapi", "asyncapi", "sql", "graphql"] as const);
    const contractId = `c${String(index)}`;
    if (kind === "openapi") {
      contracts.push(contract({ contractId, sourceKind: kind, name: `op${String(index)}`, method: pick(random, METHODS), route: pick(random, ROUTES) }));
    } else if (kind === "asyncapi") {
      contracts.push(contract({ contractId, sourceKind: kind, name: pick(random, TOPICS), topic: pick(random, TOPICS), channelDirection: pick(random, ["publish", "subscribe"] as const) }));
    } else if (kind === "sql") {
      contracts.push(contract({ contractId, sourceKind: kind, name: pick(random, TABLES), qualifiedName: `table:${String(index)}` }));
    } else {
      contracts.push(contract({ contractId, sourceKind: kind, name: `Type${String(index)}` }));
    }
  }
  const anchors: ServiceAnchor[] = [];
  const anchorCount = Math.floor(random() * 25);
  for (let index = 0; index < anchorCount; index += 1) {
    const symbol = pick(random, SYMBOLS);
    const evidence = { relativePath: symbol, startLine: 1 + Math.floor(random() * 6), endLine: 1 + Math.floor(random() * 6) };
    const anchorKind = pick(random, ["endpoint", "producer", "consumer", "table"] as const);
    if (anchorKind === "endpoint") {
      anchors.push({ anchorKind, symbol, method: pick(random, METHODS), route: pick(random, ROUTES), evidence });
    } else if (anchorKind === "table") {
      anchors.push({ anchorKind, symbol, table: pick(random, TABLES), evidence });
    } else {
      anchors.push({ anchorKind, symbol, topic: pick(random, TOPICS), evidence });
    }
  }
  return { contracts, anchors };
}

describe("bucketed matcher equals the original matcher", () => {
  it("gives byte-identical output on 400 random cases with many collisions", () => {
    const random = rng(20261206);
    let nonEmpty = 0;
    for (let index = 0; index < 400; index += 1) {
      const { contracts, anchors } = randomCase(random);
      const reference = referenceMatchContractEdges(contracts, anchors);
      if (reference.length > 0) nonEmpty += 1;
      expect(JSON.stringify(matchContractEdges(contracts, anchors)), `case ${String(index)}`).toBe(JSON.stringify(reference));
      const bounded = matchContractEdgesBounded(contracts, anchors, 1000);
      expect(bounded.truncated).toBe(false);
      expect(JSON.stringify(bounded.edges), `bounded case ${String(index)}`).toBe(JSON.stringify(reference));
    }
    // The generator really exercises edges (not 400 empty comparisons).
    expect(nonEmpty).toBeGreaterThan(200);
  });

  it("gives byte-identical output on the contract-drift style inputs scanned from source text", () => {
    const openapi = [
      "openapi: 3.1.0",
      "paths:",
      "  /orders:",
      "    post: { operationId: createOrder, responses: { '201': { description: ok } } }",
      "  /orders/{id}:",
      "    get: { operationId: getOrder, responses: { '200': { description: ok } } }",
      "",
    ].join("\n");
    const result = indexOf({
      specs: [specFile("openapi.yaml", openapi)],
      sources: [
        sourceFile("src/a.ts", 'app.post("/orders", h);\napp.get("/orders/:id", h);\n'),
        sourceFile("src/b.ts", 'app.get("/Orders/:id", h);\n'),
      ],
    });
    expect(result.edges.map((edge) => edge.resolution).sort()).toEqual(["heuristic", "verified", "verified"]);
    const anchors = scanServiceAnchors("src/a.ts", 'app.post("/orders", h);\napp.get("/orders/:id", h);\n', "src/a.ts");
    const contracts: ContractCandidate[] = [
      contract({ contractId: "p", sourceKind: "openapi", name: "createOrder", method: "POST", route: "/orders" }),
      contract({ contractId: "g", sourceKind: "openapi", name: "getOrder", method: "GET", route: "/orders/{id}" }),
    ];
    expect(JSON.stringify(matchContractEdges(contracts, anchors))).toBe(
      JSON.stringify(referenceMatchContractEdges(contracts, anchors)),
    );
  });
});

describe("matching is bounded by a pair budget", () => {
  it("cuts an all-pairs fan-out at maxEdges with verified edges only and says so", () => {
    const contracts = Array.from({ length: 400 }, (_, index) =>
      contract({ contractId: `op${String(index).padStart(4, "0")}`, sourceKind: "openapi", name: `op${String(index)}`, method: "GET", route: `/x/{p${String(index)}}` }),
    );
    const anchors: ServiceAnchor[] = Array.from({ length: 4000 }, (_, index) => ({
      anchorKind: "endpoint" as const,
      symbol: `fn${String(index).padStart(5, "0")}`,
      method: "GET",
      route: "/x/:id",
      evidence: { relativePath: "src/a.ts", startLine: index + 1, endLine: index + 1 },
    }));
    const { value: bounded, ms: elapsed } = timed(() => matchContractEdgesBounded(contracts, anchors, 100));
    expect(bounded.truncated).toBe(true);
    expect(bounded.edges).toHaveLength(100);
    expect(bounded.edges.every((edge) => edge.resolution === "verified")).toBe(true);
    expect(elapsed).toBeLessThan(3000);
    // Deterministic: the same input gives the same cut.
    expect(JSON.stringify(matchContractEdgesBounded(contracts, anchors, 100))).toBe(JSON.stringify(bounded));
  });

  it("keeps verified edges ahead of heuristic ones when the budget is hit", () => {
    const heuristicContracts = Array.from({ length: 300 }, (_, index) =>
      contract({ contractId: `h${String(index).padStart(4, "0")}`, sourceKind: "openapi", name: `h${String(index)}`, method: "GET", route: "/Ab/Cd" }),
    );
    const verifiedContract = contract({ contractId: "zzz-verified", sourceKind: "openapi", name: "v", method: "GET", route: "/ab/cd" });
    const anchors: ServiceAnchor[] = Array.from({ length: 300 }, (_, index) => ({
      anchorKind: "endpoint" as const,
      symbol: `fn${String(index).padStart(4, "0")}`,
      method: "GET",
      route: "/ab/cd",
      evidence: { relativePath: "src/a.ts", startLine: index + 1, endLine: index + 1 },
    }));
    const bounded = matchContractEdgesBounded([...heuristicContracts, verifiedContract], anchors, 50);
    expect(bounded.truncated).toBe(true);
    expect(bounded.edges).toHaveLength(50);
    expect(bounded.edges.filter((edge) => edge.resolution === "verified")).toHaveLength(50);
    expect(bounded.edges.every((edge) => edge.toContractId === "zzz-verified")).toBe(true);
  });
});

function buildSqlWorkload(tables: number, lines: number) {
  const sql = Array.from({ length: tables }, (_, index) => `CREATE TABLE t_${String(index)} (id INT);`).join("\n");
  const ts = Array.from({ length: lines }, (_, index) => `const q${String(index)} = "SELECT * FROM other_${String(index)}";`).join("\n");
  return { sql, ts };
}

describe("hostile fan-out through the port stays fast", { timeout: 120_000 }, () => {
  it("2000 SQL tables x 20000 anchor lines that match nothing", () => {
    const { sql, ts } = buildSqlWorkload(2000, 20_000);
    const { value: result, ms: elapsed } = timed(() => indexOf({ specs: [specFile("db/schema.sql", sql)], sources: [sourceFile("src/a.ts", ts)] }));
    expect(result.nodes).toHaveLength(2000);
    expect(result.edges).toHaveLength(0);
    expect(elapsed).toBeLessThan(10_000);
  });

  it("2000 OpenAPI operations x 20000 route registrations that match nothing", () => {
    const paths = Array.from({ length: 2000 }, (_, index) => `  /r_${String(index)}/{id}/x:\n    get:\n      operationId: op${String(index)}\n      responses:\n        "200": { description: ok }`).join("\n");
    const yaml = `openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths:\n${paths}\n`;
    const ts = Array.from({ length: 20_000 }, (_, index) => `app.get("/q_${String(index)}/:id/y", h);`).join("\n");
    const { value: result, ms: elapsed } = timed(() => indexOf({ specs: [specFile("api/openapi.yaml", yaml)], sources: [sourceFile("src/a.ts", ts)] }));
    expect(result.nodes).toHaveLength(2000);
    expect(result.edges).toHaveLength(0);
    expect(elapsed).toBeLessThan(10_000);
  });

  it("400 shape-equal operations x 4000 functions that all match: capped, flagged, not materialised", () => {
    const paths = Array.from({ length: 400 }, (_, index) => `  /x/{p_${String(index)}}:\n    get:\n      operationId: op${String(index)}\n      responses:\n        "200": { description: ok }`).join("\n");
    const yaml = `openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths:\n${paths}\n`;
    const ts = Array.from({ length: 4000 }, (_, index) => `function f${String(index)}() { app.get("/x/:id", h); }`).join("\n");
    const symbols = [
      fileSymbol("src/a.ts", ts),
      ...Array.from({ length: 4000 }, (_, index) => ({
        ref: { kind: "Function" as const, qualifiedName: `f${String(index)}`, relativePath: "src/a.ts" },
        startLine: index + 1,
        endLine: index + 1,
      })),
    ];
    const { value: result, ms: elapsed } = timed(() => indexOf({ specs: [specFile("api/openapi.yaml", yaml)], sources: [sourceFile("src/a.ts", ts)], symbols }));
    expect(result.edges).toHaveLength(5000);
    expect(result.edges.every((edge) => edge.resolution === "verified")).toBe(true);
    const truncation = result.diagnostics.at(-1);
    expect(truncation?.code).toBe("contracts/index-truncated");
    expect(truncation?.message).toContain("edge candidate pairs");
    expect(result.stats.truncated).toBe(true);
    expect(elapsed).toBeLessThan(10_000);
    // Evidence is spec-relative, with the inventory hash of the spec file.
    expect(result.edges[0]?.evidence?.at(-1)?.span?.sourceHash).toBe(hashOf("api/openapi.yaml"));
  });
});

describe("a long SQL migration history stays linear (SEC-2)", { timeout: 60_000 }, () => {
  const TABLE_PROPERTY_CAP = 10_000;
  const oneMebibyteOf = (line: string): string =>
    Array.from({ length: Math.floor((1024 * 1024) / (line.length + 1)) }, () => line).join("\n");

  it("1 MiB of ALTER TABLE ... ADD COLUMN on one table is fast, capped per table and says so", () => {
    const sql = oneMebibyteOf("ALTER TABLE t ADD COLUMN c INT;");
    const { value: result, ms: elapsed } = timed(() => indexOf({ specs: [specFile("db/m.sql", sql)] }));
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.attributes?.["propertyCount"]).toBe(TABLE_PROPERTY_CAP);
    expect(result.notes.map((note) => note.code)).toContain("contracts/sql-columns-capped");
    expect(result.notes.find((note) => note.code === "contracts/sql-columns-capped")?.relativePath).toBe("db/m.sql");
    expect(elapsed).toBeLessThan(3000);
  });

  it("1 MiB of repeated CREATE TABLE of one name is fast and capped the same way", () => {
    const sql = oneMebibyteOf("CREATE TABLE t (a INT, b INT);");
    const { value: result, ms: elapsed } = timed(() => indexOf({ specs: [specFile("db/m.sql", sql)] }));
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.attributes?.["propertyCount"]).toBe(TABLE_PROPERTY_CAP);
    expect(result.notes.map((note) => note.code)).toContain("contracts/sql-columns-capped");
    expect(elapsed).toBeLessThan(3000);
  });

  it("a table below the cap is unchanged: no note, every column kept", () => {
    const result = indexOf({
      specs: [specFile("db/m.sql", "CREATE TABLE t (a INT);\nALTER TABLE t ADD COLUMN b TEXT NOT NULL;\n")],
    });
    expect(result.nodes[0]?.attributes?.["propertyCount"]).toBe(2);
    expect(result.notes.map((note) => note.code)).not.toContain("contracts/sql-columns-capped");
  });

  it("stops parsing further spec files once the total spec work budget is spent, and reports it", () => {
    const tables = (prefix: string): string =>
      Array.from({ length: 30 }, (_, index) => `CREATE TABLE ${prefix}_${String(index)} (id INT);`).join("\n");
    const result = indexOf({
      specs: [
        specFile("db/a.sql", tables("a")),
        specFile("db/b.sql", tables("b")),
        specFile("db/c.sql", tables("c")),
      ],
      limits: { maxSpecWork: 50 },
    });
    // a (30 contracts + 30 columns) already spends the budget of 50 units: b and c are not parsed.
    expect(result.stats.specFilesParsed).toBe(1);
    expect(result.nodes).toHaveLength(30);
    const truncation = result.diagnostics.at(-1);
    expect(truncation?.code).toBe("contracts/index-truncated");
    expect(truncation?.message).toContain("spec work (2 dropped, cap 50)");
    expect(result.stats.truncated).toBe(true);
  });
});

describe("the anchor cap (maxAnchors)", () => {
  it("stops scanning at the cap, keeps the anchors found so far and reports the cut", () => {
    const sources = Array.from({ length: 5 }, (_, index) =>
      sourceFile(`src/s${String(index)}.ts`, `function f${String(index)}() { app.get("/orders/:id", h); }\n`),
    );
    const result = indexOf({
      specs: [specFile("api/openapi.yaml", OPENAPI_ORDERS)],
      sources,
      limits: { maxAnchors: 2 },
    });
    expect(result.stats.anchors).toBe(2);
    expect(result.stats.truncated).toBe(true);
    expect(result.edges).toHaveLength(2);
    expect(result.diagnostics.at(-1)?.message).toContain("anchors (cap 2 reached)");
  });

  it("does not scan any source file when no contract was found", () => {
    const result = indexOf({
      specs: [],
      sources: [sourceFile("src/a.ts", 'function f() { app.get("/orders/:id", h); }\n')],
    });
    expect(result.stats.anchors).toBe(0);
    expect(result.diagnostics).toEqual([]);
  });
});
