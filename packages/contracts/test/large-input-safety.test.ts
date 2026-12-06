import { describe, expect, it } from "vitest";

import {
  checkContractCompatibility,
  detectContractDrift,
  discoverContractsFromTexts,
  discoverGraphqlContracts,
  discoverSqlContracts,
  type ContractCandidate,
  type ContractProperty,
  type DiscoveryOutput,
} from "../src/index.js";

/**
 * Inputs inside the 1 MiB / depth quotas can still hold more members than V8
 * accepts as call arguments (about 120k): `array.push(...bigArray)` then fails
 * with a raw RangeError instead of a result or a typed ContractDiscoveryError.
 * Every size below is above that limit.
 */

const ABOVE_ARGUMENT_LIMIT = 130_000;
const FIELD_COUNT = 126_000;

function name(prefix: string, index: number): string {
  return `${prefix}${index.toString(36)}`;
}

function joined(prefix: string, count: number, suffix: string, separator = " "): string {
  const parts: string[] = [];
  for (let index = 0; index < count; index += 1) parts.push(`${name(prefix, index)}${suffix}`);
  return parts.join(separator);
}

function discover(text: string, relativePath = "schema/big.graphql"): DiscoveryOutput {
  return discoverGraphqlContracts("ws", relativePath, text);
}

function candidate(overrides: Partial<ContractCandidate>): ContractCandidate {
  return {
    contractId: "node:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    sourceKind: "openapi",
    nodeKind: "ApiContract",
    name: "createOrder",
    qualifiedName: "createOrder",
    method: "POST",
    route: "/orders",
    responseSchemaIds: [],
    properties: [],
    requiredPropertyNames: [],
    resolvedRefs: [],
    certainty: "full",
    evidence: { relativePath: "openapi.yaml", startLine: 1, endLine: 1 },
    diagnostics: [],
    ...overrides,
  };
}

function propertyList(prefix: string, count: number): ContractProperty[] {
  const list: ContractProperty[] = [];
  for (let index = 0; index < count; index += 1) list.push({ name: name(prefix, index), type: "string", required: false });
  return list;
}

describe("GraphQL discovery stays a result (no RangeError) above V8's call-argument limit", () => {
  it("an enum with 130k distinct values", { timeout: 60_000 }, () => {
    const output = discover(`enum E { ${joined("v", ABOVE_ARGUMENT_LIMIT, "")} }`);
    expect(output.contracts).toHaveLength(1);
    expect(output.contracts[0]?.properties).toHaveLength(ABOVE_ARGUMENT_LIMIT);
  });

  it("an enum with 500k repeated values (the quota-sized repro)", { timeout: 60_000 }, () => {
    const output = discover(`enum E {${" a".repeat(500_000)} }`);
    expect(output.contracts[0]?.properties).toEqual([{ name: "a", type: "enum-value", required: true }]);
  });

  it("an object with 126k distinct fields, and 250k repeated ones", { timeout: 60_000 }, () => {
    const distinct = discover(`type A { ${joined("f", FIELD_COUNT, ":I")} }`);
    expect(distinct.contracts[0]?.properties).toHaveLength(FIELD_COUNT);
    const repeated = discover(`type A {${" a:I".repeat(250_000)} }`);
    expect(repeated.contracts[0]?.properties).toHaveLength(1);
    expect(repeated.diagnostics.map((entry) => entry.code)).toContain("contracts/graphql-duplicate-member");
  });

  it("an input object with 126k fields", { timeout: 60_000 }, () => {
    const output = discover(`input In { ${joined("f", FIELD_COUNT, ":I")} }`);
    expect(output.contracts[0]?.properties).toHaveLength(FIELD_COUNT);
  });

  it("a union with 130k members and an implements list with 130k interfaces", { timeout: 60_000 }, () => {
    const union = discover(`union U = ${joined("m", ABOVE_ARGUMENT_LIMIT, "", "|")}`);
    expect(union.contracts[0]?.properties).toHaveLength(ABOVE_ARGUMENT_LIMIT);
    const implemented = discover(`type A implements ${joined("i", ABOVE_ARGUMENT_LIMIT, "", "&")} { x: I }`);
    expect(implemented.contracts[0]?.properties).toHaveLength(ABOVE_ARGUMENT_LIMIT + 1);
  });

  it("126k root fields become 126k operation candidates through discoverContractsFromTexts", { timeout: 120_000 }, () => {
    const result = discoverContractsFromTexts("ws", [
      { relativePath: "schema/big.graphql", text: `type Query { ${joined("f", FIELD_COUNT, ":I")} }` },
    ]);
    expect(result.contracts).toHaveLength(FIELD_COUNT);
    expect(result.contracts[0]?.nodeKind).toBe("ApiContract");
  });

  it("125k repeated `union A` definitions report a bounded number of diagnostics", { timeout: 60_000 }, () => {
    const output = discover("union A ".repeat(125_000));
    expect(output.contracts).toHaveLength(1);
    const duplicates = output.diagnostics.filter((entry) => entry.code === "contracts/graphql-duplicate-definition");
    expect(duplicates.length).toBeLessThanOrEqual(51);
    expect(duplicates.some((entry) => entry.message.includes("more"))).toBe(true);
  });
});

describe("compatibility stays a result (no RangeError) above V8's call-argument limit", () => {
  it("a GraphQL enum that loses 130k values", { timeout: 120_000 }, () => {
    const base = discover(`enum E { ${joined("v", ABOVE_ARGUMENT_LIMIT, "")} }`, "schema/v1.graphql");
    const target = discover("enum E { v0 }", "schema/v2.graphql");
    const report = checkContractCompatibility(base, target);
    const evaluation = report.evaluations.find((entry) => entry.matchKey === "graphql SchemaContract E");
    expect(evaluation?.findings).toHaveLength(ABOVE_ARGUMENT_LIMIT - 1);
    expect(evaluation?.classification).toBe("breaking_candidate");
  });

  it("an OpenAPI-style pair that loses 130k request properties and 130k response properties", { timeout: 120_000 }, () => {
    const properties = propertyList("p", ABOVE_ARGUMENT_LIMIT);
    const base = candidate({
      properties,
      responses: [{ status: "200", resolved: true, properties }],
    });
    const target = candidate({ responses: [{ status: "200", resolved: true, properties: [] }] });
    const report = checkContractCompatibility(
      { contracts: [base], diagnostics: [] },
      { contracts: [target], diagnostics: [] },
    );
    const findings = report.evaluations[0]?.findings ?? [];
    expect(findings.filter((entry) => entry.ruleId === "optional-property-removed")).toHaveLength(ABOVE_ARGUMENT_LIMIT);
    expect(findings.filter((entry) => entry.ruleId === "response-property-removed")).toHaveLength(ABOVE_ARGUMENT_LIMIT);
  });

  it("a partial pair with 130k suppressed rules reports a bounded discovery-partial summary", { timeout: 120_000 }, () => {
    const added: ContractProperty[] = [];
    for (let index = 0; index < ABOVE_ARGUMENT_LIMIT; index += 1) {
      added.push({ name: name("added", index), type: "string", required: true });
    }
    const base = candidate({ certainty: "partial" });
    const target = candidate({ properties: added });
    const report = checkContractCompatibility(
      { contracts: [base], diagnostics: [] },
      { contracts: [target], diagnostics: [] },
    );
    const partial = (report.evaluations[0]?.findings ?? []).find((entry) => entry.ruleId === "discovery-partial");
    expect(partial?.classification).toBe("unknown");
    expect(partial?.summary.length).toBeLessThan(6_000);
    expect(partial?.summary).toContain(`${String(ABOVE_ARGUMENT_LIMIT)}`);
  });

  it("20k ALTER TABLE statements on one table are merged in near-linear time (not O(k^2 log k))", { timeout: 120_000 }, () => {
    const base = discoverSqlContracts("ws", "db/001_create.sql", "CREATE TABLE t (id INT, name TEXT);");
    const statements: string[] = [];
    for (let index = 0; index < 20_000; index += 1) statements.push(`ALTER TABLE t DROP COLUMN ${name("c", index)};`);
    const target = discoverSqlContracts("ws", "db/002_alter.sql", statements.join("\n"));
    const started = Date.now();
    const report = checkContractCompatibility(base, target);
    // Loose wall-clock safety net: the quadratic merge needs 25 s and more here, the linear one well under 2 s.
    expect(Date.now() - started).toBeLessThan(8_000);
    const dropped = report.evaluations.flatMap((entry) => entry.findings).filter((entry) => entry.ruleId === "column-dropped");
    expect(dropped).toHaveLength(20_000);
    expect(report.classification).toBe("breaking_candidate");
  });

  it("a 300 KB many-token SQL column type is compared in linear time and echoed only as a bounded head", { timeout: 120_000 }, () => {
    const tokens = "a ".repeat(150_000);
    const base = discoverSqlContracts("ws", "db/001.sql", `CREATE TABLE t (id INT, c ${tokens}b);`);
    const target = discoverSqlContracts("ws", "db/002.sql", `CREATE TABLE t (id INT, c ${tokens}c);`);
    const started = Date.now();
    const report = checkContractCompatibility(base, target);
    expect(Date.now() - started).toBeLessThan(5_000);
    const changed = report.evaluations.flatMap((entry) => entry.findings).find((entry) => entry.ruleId === "property-type-changed");
    expect(changed?.classification).toBe("unknown");
    expect((changed?.summary ?? "").length).toBeLessThan(800);
    expect(JSON.stringify(report).length).toBeLessThan(20_000);
  });

  it("a drift report with 126k added operations", { timeout: 180_000 }, () => {
    const drift = detectContractDrift({
      base: discover("scalar S", "schema/v1.graphql"),
      target: discover(`type Query { ${joined("f", FIELD_COUNT, ":I")} }`, "schema/v2.graphql"),
      baseEdges: [],
      targetEdges: [],
    });
    expect(drift.contractChanges.length).toBeGreaterThanOrEqual(FIELD_COUNT);
    expect(drift.unconsumedChanges.length).toBeGreaterThanOrEqual(FIELD_COUNT);
    expect(drift.rationale.length).toBeGreaterThan(FIELD_COUNT);
  });
});
