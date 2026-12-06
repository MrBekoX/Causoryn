import { describe, expect, it } from "vitest";

import {
  checkContractCompatibility,
  discoverAsyncApiContracts,
  discoverJsonSchemaContracts,
  discoverOpenApiContracts,
  discoverProtobufContracts,
  discoverSqlContracts,
  evaluateContractPair,
  type ContractCandidate,
  type ContractCompatibilityFinding,
  type ContractPairEvaluation,
  type DiscoveryOutput,
} from "../src/index.js";

function only(output: DiscoveryOutput, matcher: (c: ContractCandidate) => boolean = () => true): ContractCandidate {
  const found = output.contracts.filter(matcher);
  expect(found).toHaveLength(1);
  return found[0] as ContractCandidate;
}

function finding(
  evaluation: ContractPairEvaluation,
  ruleId: string,
  property?: string,
): ContractCompatibilityFinding | undefined {
  return evaluation.findings.find(
    (entry) => entry.ruleId === ruleId && (property === undefined || entry.property === property),
  );
}

/* ------------------------------------------------------------------ */
/* OpenAPI request body                                                */
/* ------------------------------------------------------------------ */

function openApiDoc(amountType: string, extra = ""): string {
  return [
    "openapi: 3.1.0",
    "info: { title: T, version: 1.0.0 }",
    "paths:",
    "  /orders:",
    "    post:",
    "      operationId: createOrder",
    "      requestBody:",
    "        content:",
    "          application/json:",
    "            schema:",
    '              $ref: "#/components/schemas/CreateOrder"',
    "      responses: {}",
    "components:",
    "  schemas:",
    "    CreateOrder:",
    "      type: object",
    "      required: [amount]",
    "      properties:",
    "        amount:",
    `          type: ${amountType}`,
    extra,
  ].join("\n");
}

describe("property-type-changed — OpenAPI request body", () => {
  const base = discoverOpenApiContracts("ws", "openapi.yaml", openApiDoc("integer"));

  it("integer -> string is a breaking_candidate (was no-change-detected -> backward-safe)", () => {
    const target = discoverOpenApiContracts("ws", "openapi-v2.yaml", openApiDoc("string"));
    const evaluation = evaluateContractPair(only(base), only(target));
    expect(evaluation.classification).toBe("breaking_candidate");
    expect(evaluation.changeKind).toBe("modified");
    const typeFinding = finding(evaluation, "property-type-changed", "amount");
    expect(typeFinding?.classification).toBe("breaking_candidate");
    expect(typeFinding?.summary).toContain("integer");
    expect(typeFinding?.summary).toContain("string");
    expect(typeFinding?.evidence.map((span) => span.relativePath)).toEqual(["openapi.yaml", "openapi-v2.yaml"]);
    expect(finding(evaluation, "no-change-detected")).toBeUndefined();
  });

  it("integer -> number widens what a request accepts: backward-safe, still reported as a change", () => {
    const target = discoverOpenApiContracts("ws", "openapi-v2.yaml", openApiDoc("number"));
    const evaluation = evaluateContractPair(only(base), only(target));
    expect(finding(evaluation, "property-type-changed", "amount")?.classification).toBe("backward-safe");
    expect(evaluation.classification).toBe("backward-safe");
    expect(evaluation.changeKind).toBe("modified");
  });

  it("number -> integer narrows the request: breaking_candidate", () => {
    const numberBase = discoverOpenApiContracts("ws", "openapi.yaml", openApiDoc("number"));
    const target = discoverOpenApiContracts("ws", "openapi-v2.yaml", openApiDoc("integer"));
    const evaluation = evaluateContractPair(only(numberBase), only(target));
    expect(finding(evaluation, "property-type-changed", "amount")?.classification).toBe("breaking_candidate");
  });

  it("a differently spelled but equal type is no change at all", () => {
    const target = discoverOpenApiContracts("ws", "openapi-v2.yaml", openApiDoc("Integer"));
    const evaluation = evaluateContractPair(only(base), only(target));
    expect(evaluation.findings.map((entry) => entry.ruleId)).toEqual(["no-change-detected"]);
    expect(evaluation.changeKind).toBe("unchanged");
  });

  it("an unresolvable type on one side is unknown with a rationale, never a verdict", () => {
    const withRef = openApiDoc("integer").replace(
      "        amount:\n          type: integer",
      '        amount:\n          $ref: "#/components/schemas/Money"',
    );
    const target = discoverOpenApiContracts("ws", "openapi-v2.yaml", withRef);
    const evaluation = evaluateContractPair(only(base), only(target));
    const typeFinding = finding(evaluation, "property-type-changed", "amount");
    expect(typeFinding?.classification).toBe("unknown");
    expect(typeFinding?.summary).toMatch(/cannot be judged|not resolved/u);
  });

  it("works through checkContractCompatibility (report classification follows)", () => {
    const target = discoverOpenApiContracts("ws", "openapi-v2.yaml", openApiDoc("string"));
    expect(checkContractCompatibility(base, target).classification).toBe("breaking_candidate");
  });
});

/* ------------------------------------------------------------------ */
/* JSON Schema                                                         */
/* ------------------------------------------------------------------ */

describe("property-type-changed — JSON Schema", () => {
  const schema = (type: string): string =>
    JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.test/order.json",
      type: "object",
      required: ["total"],
      properties: { total: { type } },
    });

  it("string -> integer is breaking; integer -> number is a safe widening", () => {
    const base = discoverJsonSchemaContracts("ws", "schemas/order-v1.json", schema("string"));
    const target = discoverJsonSchemaContracts("ws", "schemas/order-v2.json", schema("integer"));
    expect(finding(evaluateContractPair(only(base), only(target)), "property-type-changed", "total")?.classification).toBe(
      "breaking_candidate",
    );
    const intBase = discoverJsonSchemaContracts("ws", "schemas/order-v1.json", schema("integer"));
    const numTarget = discoverJsonSchemaContracts("ws", "schemas/order-v2.json", schema("number"));
    expect(
      finding(evaluateContractPair(only(intBase), only(numTarget)), "property-type-changed", "total")?.classification,
    ).toBe("backward-safe");
  });
});

/* ------------------------------------------------------------------ */
/* AsyncAPI payload                                                    */
/* ------------------------------------------------------------------ */

describe("property-type-changed — AsyncAPI payload", () => {
  const doc = (type: string): string =>
    [
      "asyncapi: 2.6.0",
      "info: { title: E, version: 1.0.0 }",
      "channels:",
      "  order.created:",
      "    publish:",
      "      message:",
      "        payload:",
      '          $ref: "#/components/schemas/OrderCreated"',
      "components:",
      "  schemas:",
      "    OrderCreated:",
      "      type: object",
      "      properties:",
      "        amountMinor:",
      `          type: ${type}`,
    ].join("\n");

  it("integer -> string on an event payload is breaking_candidate", () => {
    const base = discoverAsyncApiContracts("ws", "events-v1.yaml", doc("integer"));
    const target = discoverAsyncApiContracts("ws", "events-v2.yaml", doc("string"));
    const evaluation = evaluateContractPair(only(base), only(target));
    expect(finding(evaluation, "property-type-changed", "amountMinor")?.classification).toBe("breaking_candidate");
    expect(evaluation.classification).toBe("breaking_candidate");
  });
});

/* ------------------------------------------------------------------ */
/* Protobuf                                                            */
/* ------------------------------------------------------------------ */

function proto(fieldType: string): string {
  return ['syntax = "proto3";', "package acme;", "message Order {", `  ${fieldType} total = 1;`, "}"].join("\n");
}

describe("property-type-changed — Protobuf", () => {
  it("int32 -> string changes the wire type: breaking_candidate", () => {
    const base = discoverProtobufContracts("ws", "order-v1.proto", proto("int32"));
    const target = discoverProtobufContracts("ws", "order-v2.proto", proto("string"));
    const evaluation = evaluateContractPair(only(base), only(target));
    expect(finding(evaluation, "property-type-changed", "total")?.classification).toBe("breaking_candidate");
    expect(evaluation.classification).toBe("breaking_candidate");
  });

  it("int32 -> int64 is wire-compatible widening: backward-safe", () => {
    const base = discoverProtobufContracts("ws", "order-v1.proto", proto("int32"));
    const target = discoverProtobufContracts("ws", "order-v2.proto", proto("int64"));
    const evaluation = evaluateContractPair(only(base), only(target));
    expect(finding(evaluation, "property-type-changed", "total")?.classification).toBe("backward-safe");
    expect(evaluation.classification).toBe("backward-safe");
  });

  it("int64 -> int32 truncates: breaking_candidate; int32 -> uint32 is undecidable: unknown", () => {
    const wide = discoverProtobufContracts("ws", "order-v1.proto", proto("int64"));
    const narrow = discoverProtobufContracts("ws", "order-v2.proto", proto("int32"));
    expect(
      finding(evaluateContractPair(only(wide), only(narrow)), "property-type-changed", "total")?.classification,
    ).toBe("breaking_candidate");
    const signed = discoverProtobufContracts("ws", "order-v1.proto", proto("int32"));
    const unsigned = discoverProtobufContracts("ws", "order-v2.proto", proto("uint32"));
    const evaluation = evaluateContractPair(only(signed), only(unsigned));
    const typeFinding = finding(evaluation, "property-type-changed", "total");
    expect(typeFinding?.classification).toBe("unknown");
    expect(typeFinding?.summary).toContain("reinterprets");
  });

  it("an unchanged field next to a map field (partial candidate) still reports the type change", () => {
    const text = (type: string): string =>
      ['syntax = "proto3";', "message Order {", `  ${type} total = 1;`, "  map<string, string> meta = 2;", "}"].join("\n");
    const base = discoverProtobufContracts("ws", "a.proto", text("int32"));
    const target = discoverProtobufContracts("ws", "b.proto", text("string"));
    const evaluation = evaluateContractPair(only(base), only(target));
    expect(finding(evaluation, "property-type-changed", "total")?.classification).toBe("breaking_candidate");
    expect(finding(evaluation, "serializer-unknown")).toBeDefined();
  });
});

/* ------------------------------------------------------------------ */
/* SQL                                                                 */
/* ------------------------------------------------------------------ */

function createTable(type: string, extra = ""): string {
  return ["CREATE TABLE orders (", "  id INTEGER NOT NULL,", `  code ${type},`, `  note TEXT${extra}`, ");"].join("\n");
}

describe("property-type-changed — SQL columns", () => {
  const sqlPair = (before: string, after: string): ContractPairEvaluation =>
    evaluateContractPair(
      only(discoverSqlContracts("ws", "db/001.sql", createTable(before))),
      only(discoverSqlContracts("ws", "db/002.sql", createTable(after))),
    );

  it("VARCHAR(3) -> VARCHAR(256) is a provable widening: backward-safe", () => {
    const evaluation = sqlPair("VARCHAR(3)", "VARCHAR(256)");
    expect(finding(evaluation, "property-type-changed", "code")?.classification).toBe("backward-safe");
    expect(evaluation.classification).toBe("backward-safe");
  });

  it("VARCHAR(256) -> VARCHAR(3) narrows: breaking_candidate", () => {
    expect(finding(sqlPair("VARCHAR(256)", "VARCHAR(3)"), "property-type-changed", "code")?.classification).toBe(
      "breaking_candidate",
    );
  });

  it("INTEGER -> VARCHAR(10) changes the type family: breaking_candidate", () => {
    const evaluation = sqlPair("INTEGER", "VARCHAR(10)");
    expect(finding(evaluation, "property-type-changed", "code")?.classification).toBe("breaking_candidate");
    expect(evaluation.classification).toBe("breaking_candidate");
  });

  it("INT vs INTEGER, varchar( 3 ) vs VARCHAR(3): no change (alias and whitespace normalised)", () => {
    expect(sqlPair("INT", "INTEGER").findings.map((entry) => entry.ruleId)).toEqual(["no-change-detected"]);
    expect(sqlPair("VARCHAR(3)", "varchar( 3 )").findings.map((entry) => entry.ruleId)).toEqual([
      "no-change-detected",
    ]);
  });

  it("custom/unknown types are unknown with a rationale", () => {
    const typeFinding = finding(sqlPair("status_t", "status2_t"), "property-type-changed", "code");
    expect(typeFinding?.classification).toBe("unknown");
    expect(typeFinding?.summary).toContain("status_t");
  });

  it("a type change on a column added by ALTER in both partial candidates is still reported", () => {
    const alter = (type: string): string => `ALTER TABLE orders ADD COLUMN code ${type};`;
    const base = discoverSqlContracts("ws", "db/001.sql", alter("VARCHAR(3)"));
    const target = discoverSqlContracts("ws", "db/002.sql", alter("INTEGER"));
    const evaluation = evaluateContractPair(only(base), only(target));
    expect(finding(evaluation, "property-type-changed", "code")?.classification).toBe("breaking_candidate");
  });
});

/* ------------------------------------------------------------------ */
/* Determinism                                                         */
/* ------------------------------------------------------------------ */

describe("property-type-changed — determinism", () => {
  it("same input twice yields byte-identical JSON", () => {
    const base = discoverOpenApiContracts("ws", "openapi.yaml", openApiDoc("integer"));
    const target = discoverOpenApiContracts("ws", "openapi-v2.yaml", openApiDoc("string"));
    const first = JSON.stringify(checkContractCompatibility(base, target));
    const second = JSON.stringify(checkContractCompatibility(base, target));
    expect(first).toBe(second);
  });
});
