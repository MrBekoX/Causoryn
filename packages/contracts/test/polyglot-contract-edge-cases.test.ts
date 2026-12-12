import { describe, expect, it } from "vitest";

import {
  ContractDiscoveryError,
  checkContractCompatibility,
  discoverAsyncApiContracts,
  discoverJsonSchemaContracts,
  discoverOpenApiContracts,
  evaluateContractPair,
  matchContractEdges,
  type ContractCandidate,
  type ContractCompatibilityFinding,
  type ContractPairEvaluation,
  type ServiceAnchor,
} from "../src/index.js";
import { compareTypes } from "../src/type-compat.js";

const WS = "ws_poly_con";

function findRule(
  evaluation: ContractPairEvaluation | undefined,
  ruleId: string,
  property?: string,
): ContractCompatibilityFinding | undefined {
  return evaluation?.findings.find(
    (entry) => entry.ruleId === ruleId && (property === undefined || entry.property === property),
  );
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ContractDiscoveryError);
    return (err as ContractDiscoveryError).code;
  }
  throw new Error("expected ContractDiscoveryError");
}

function oasWithProp(side: "request" | "response", propYaml: string): string {
  if (side === "request") {
    return [
      'openapi: "3.1.0"',
      "info: { title: T, version: '1.0.0' }",
      "paths:",
      "  /items:",
      "    post:",
      "      operationId: createItem",
      "      requestBody:",
      "        content:",
      "          application/json:",
      "            schema:",
      "              type: object",
      "              required: [field]",
      `              properties: { field: ${propYaml} }`,
      "      responses: {}",
    ].join("\n");
  }
  return [
    'openapi: "3.1.0"',
    "info: { title: T, version: '1.0.0' }",
    "paths:",
    "  /items:",
    "    get:",
    "      operationId: getItem",
    "      responses:",
    '        "200":',
    "          description: ok",
    "          content:",
    "            application/json:",
    "              schema:",
    "                type: object",
    "                required: [field]",
    `                properties: { field: ${propYaml} }`,
  ].join("\n");
}

function nestedOpenApi(side: "request" | "response", addressBody: string): string {
  const indent = side === "request" ? "                  " : "                    ";
  const block = addressBody
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");
  if (side === "request") {
    return [
      'openapi: "3.1.0"',
      "info: { title: Nested, version: '1.0.0' }",
      "paths:",
      "  /orders:",
      "    post:",
      "      operationId: createOrder",
      "      requestBody:",
      "        content:",
      "          application/json:",
      "            schema:",
      "              type: object",
      "              required: [address]",
      "              properties:",
      "                address:",
      block,
      "      responses: {}",
    ].join("\n");
  }
  return [
    'openapi: "3.1.0"',
    "info: { title: Nested, version: '1.0.0' }",
    "paths:",
    "  /orders/{id}:",
    "    get:",
    "      operationId: getOrder",
    "      responses:",
    '        "200":',
    "          description: ok",
    "          content:",
    "            application/json:",
    "              schema:",
    "                type: object",
    "                required: [address]",
    "                properties:",
    "                  address:",
    block,
  ].join("\n");
}

function deepNestedOpenApi(levels: number, leafType: string): string {
  const lines = [
    'openapi: "3.1.0"',
    "info: { title: Deep, version: '1.0.0' }",
    "paths:",
    "  /deep:",
    "    get:",
    "      operationId: getDeep",
    "      responses:",
    '        "200":',
    "          description: ok",
    "          content:",
    "            application/json:",
    "              schema:",
  ];
  let indent = "                ";
  for (let i = 0; i < levels; i += 1) {
    lines.push(`${indent}type: object`, `${indent}required: [l${String(i)}]`, `${indent}properties:`, `${indent}  l${String(i)}:`);
    indent += "    ";
  }
  lines.push(`${indent}type: ${leafType}`);
  return lines.join("\n");
}

describe("POLY-CON-01: type arrays and unresolved type guards", () => {
  it("compareTypes never short-circuits unknown or ref as equal and compares type unions as value sets", () => {
    expect(compareTypes("openapi", "unknown", "unknown").relation).toBe("undecidable");
    expect(compareTypes("openapi", "ref", "ref").relation).toBe("undecidable");
    expect(compareTypes("json-schema", "null | string", "integer | null").relation).toBe("incompatible");
    expect(compareTypes("openapi", "string | null", "null | string").relation).toBe("equal");
    expect(compareTypes("openapi", "string", "null | string").relation).toBe("widening");
    expect(compareTypes("openapi", "null | string", "string").relation).toBe("narrowing");
    expect(compareTypes("openapi", "integer | null", "null | number").relation).toBe("widening");
    expect(compareTypes("openapi", "null | number", "integer | null").relation).toBe("narrowing");
    expect(compareTypes("openapi", "integer | number", "number").relation).toBe("equal");
  });

  it("OpenAPI 3.1 response & request type array changes are classified direction-safely", () => {
    const resBase = discoverOpenApiContracts(WS, "v1.yaml", oasWithProp("response", '{ type: ["string", "null"] }'));
    const resTarget = discoverOpenApiContracts(WS, "v2.yaml", oasWithProp("response", '{ type: ["integer", "null"] }'));
    const resEval = checkContractCompatibility(resBase, resTarget).evaluations[0];
    expect(resEval?.classification).toBe("breaking_candidate");
    expect(findRule(resEval, "response-property-type-changed", "field")?.classification).toBe("breaking_candidate");

    const resReordered = discoverOpenApiContracts(WS, "v2.yaml", oasWithProp("response", '{ type: ["null", "string"] }'));
    expect(checkContractCompatibility(resBase, resReordered).evaluations[0]?.findings.map((f) => f.ruleId)).toEqual(["no-change-detected"]);

    const scalar = discoverOpenApiContracts(WS, "v1.yaml", oasWithProp("request", "{ type: string }"));
    const singleArr = discoverOpenApiContracts(WS, "v2.yaml", oasWithProp("request", '{ type: ["string"] }'));
    expect(checkContractCompatibility(scalar, singleArr).evaluations[0]?.findings.map((f) => f.ruleId)).toEqual(["no-change-detected"]);

    const reqNullable = discoverOpenApiContracts(WS, "v2.yaml", oasWithProp("request", '{ type: ["string", "null"] }'));
    expect(findRule(checkContractCompatibility(scalar, reqNullable).evaluations[0], "property-type-changed", "field")?.classification).toBe("backward-safe");
    expect(findRule(checkContractCompatibility(reqNullable, scalar).evaluations[0], "property-type-changed", "field")?.classification).toBe("breaking_candidate");

    const resScalar = discoverOpenApiContracts(WS, "v1.yaml", oasWithProp("response", "{ type: string }"));
    expect(findRule(checkContractCompatibility(resScalar, resBase).evaluations[0], "response-property-type-changed", "field")?.classification).toBe("breaking_candidate");
    expect(findRule(checkContractCompatibility(resBase, resScalar).evaluations[0], "response-property-type-changed", "field")?.classification).toBe("backward-safe");
  });

  it("JSON Schema, AsyncAPI, and OpenAPI root response body preserve type arrays", () => {
    const jsDoc = (t: readonly string[]): string =>
      JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", title: "User", type: "object", required: ["nick"], properties: { nick: { type: t } } });
    expect(
      checkContractCompatibility(
        discoverJsonSchemaContracts(WS, "v1.schema.json", jsDoc(["string", "null"])),
        discoverJsonSchemaContracts(WS, "v2.schema.json", jsDoc(["integer", "null"])),
      ).evaluations[0]?.classification,
    ).toBe("breaking_candidate");

    const aaDoc = (t: string): string =>
      ['asyncapi: "2.6.0"', "info: { title: Ev, version: '1.0.0' }", "channels:", "  u.changed:", "    publish:", `      message: { payload: { type: object, required: [nick], properties: { nick: { type: ${t} } } } }`].join("\n");
    expect(
      checkContractCompatibility(
        discoverAsyncApiContracts(WS, "ev1.yaml", aaDoc('["string", "null"]')),
        discoverAsyncApiContracts(WS, "ev2.yaml", aaDoc('["integer", "null"]')),
      ).evaluations[0]?.classification,
    ).toBe("breaking_candidate");

    const bodyDoc = (t: string): string =>
      ['openapi: "3.1.0"', "info: { title: B, version: '1.0.0' }", "paths:", "  /val:", "    get:", "      operationId: getVal", "      responses:", '        "200":', "          description: ok", `          content: { application/json: { schema: { type: ${t} } } }`].join("\n");
    const bodyEval = checkContractCompatibility(
      discoverOpenApiContracts(WS, "b1.yaml", bodyDoc('["string", "null"]')),
      discoverOpenApiContracts(WS, "b2.yaml", bodyDoc('["integer", "null"]')),
    ).evaluations[0];
    expect(findRule(bodyEval, "response-body-type-changed")?.classification).toBe("breaking_candidate");
  });

  it("unresolvable property type on both sides reports discovery-partial unknown, never silent backward-safe", () => {
    const v1 = discoverOpenApiContracts(WS, "v1.yaml", oasWithProp("response", "{ oneOf: [{ type: string }] }"));
    const v2 = discoverOpenApiContracts(WS, "v2.yaml", oasWithProp("response", "{ oneOf: [{ type: integer }] }"));
    const evaluation = checkContractCompatibility(v1, v2).evaluations[0];
    expect(evaluation?.classification).toBe("unknown");
    expect(findRule(evaluation, "discovery-partial")).toBeDefined();
  });
});

describe("POLY-CON-02: property $ref target preservation and comparison", () => {
  it("compareTypes reports undecidable for different or unexpanded $ref targets", () => {
    const diffRef = compareTypes("json-schema", "$ref:#/$defs/CustomerV1", "$ref:#/$defs/BillingV2");
    expect(diffRef.relation).toBe("undecidable");
    expect(diffRef.reason).toContain("#/$defs/CustomerV1");
    expect(diffRef.reason).toContain("#/$defs/BillingV2");
    const sameRef = compareTypes("json-schema", "$ref:#/$defs/CustomerV1", "$ref:#/$defs/CustomerV1");
    expect(sameRef.relation).toBe("undecidable");
    expect(sameRef.reason).toContain("#/$defs/CustomerV1");
  });

  it("changing a property $ref target in JSON Schema or OpenAPI reports unknown, never backward-safe", () => {
    const jsDoc = (ref: string): string =>
      JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "Envelope",
        type: "object",
        required: ["payload"],
        properties: { payload: { $ref: ref } },
        $defs: { CustomerV1: { type: "object", properties: { name: { type: "string" } } }, BillingV2: { type: "object", properties: { amount: { type: "integer" } } } },
      });
    const evaluation = checkContractCompatibility(
      discoverJsonSchemaContracts(WS, "env.schema.json", jsDoc("#/$defs/CustomerV1")),
      discoverJsonSchemaContracts(WS, "env.schema.json", jsDoc("#/$defs/BillingV2")),
    ).evaluations[0];
    expect(evaluation?.classification).toBe("unknown");
    expect(evaluation?.changeKind).toBe("modified");
    const typeChange = findRule(evaluation, "property-type-changed", "payload");
    expect(typeChange?.classification).toBe("unknown");
    expect(typeChange?.summary).toContain("#/$defs/CustomerV1");
    expect(typeChange?.summary).toContain("#/$defs/BillingV2");

    const oaEval = checkContractCompatibility(
      discoverOpenApiContracts(WS, "v1.yaml", oasWithProp("response", '{ $ref: "#/components/schemas/A" }')),
      discoverOpenApiContracts(WS, "v2.yaml", oasWithProp("response", '{ $ref: "#/components/schemas/B" }')),
    ).evaluations[0];
    expect(oaEval?.classification).toBe("unknown");
    expect(findRule(oaEval, "response-property-type-changed", "field")?.classification).toBe("unknown");
  });

  it("same $ref target whose $defs definition changed reports discovery-partial unknown, never silent backward-safe", () => {
    const make = (customerDef: Record<string, unknown>): string =>
      JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "Envelope",
        type: "object",
        required: ["payload"],
        properties: { payload: { $ref: "#/$defs/Customer" } },
        $defs: { Customer: customerDef },
      });
    const evaluation = checkContractCompatibility(
      discoverJsonSchemaContracts(WS, "env.schema.json", make({ type: "object", required: ["name"], properties: { name: { type: "string" } } })),
      discoverJsonSchemaContracts(WS, "env.schema.json", make({ type: "object", properties: {} })),
    ).evaluations[0];
    expect(evaluation?.classification).toBe("unknown");
    expect(findRule(evaluation, "discovery-partial")).toBeDefined();
  });
});

describe("POLY-CON-03: bounded-depth nested object comparison", () => {
  it("response nested object: removal and widening break; narrowing is safe; unchanged is backward-safe", () => {
    const base = discoverOpenApiContracts(WS, "v1.yaml", nestedOpenApi("response", "type: object\nrequired: [zip]\nproperties:\n  zip: { type: integer }\n  line2: { type: string }"));
    const removed = discoverOpenApiContracts(WS, "v2.yaml", nestedOpenApi("response", "type: object\nproperties: {}"));
    const removedEval = checkContractCompatibility(base, removed).evaluations[0];
    expect(removedEval?.classification).toBe("breaking_candidate");
    expect(findRule(removedEval, "response-property-removed", "address.zip")?.classification).toBe("breaking_candidate");
    expect(findRule(removedEval, "response-property-removed", "address.line2")?.classification).toBe("breaking_candidate");

    const widened = discoverOpenApiContracts(WS, "v2.yaml", nestedOpenApi("response", "type: object\nrequired: [zip]\nproperties:\n  zip: { type: number }\n  line2: { type: string }"));
    expect(findRule(checkContractCompatibility(base, widened).evaluations[0], "response-property-type-changed", "address.zip")?.classification).toBe("breaking_candidate");
    expect(findRule(checkContractCompatibility(widened, base).evaluations[0], "response-property-type-changed", "address.zip")?.classification).toBe("backward-safe");
    expect(checkContractCompatibility(base, base).evaluations[0]?.findings.map((f) => f.ruleId)).toEqual(["no-change-detected"]);
  });

  it("request nested object mirrors direction and JSON Schema nested objects also detect breaks", () => {
    const base = discoverOpenApiContracts(WS, "v1.yaml", nestedOpenApi("request", "type: object\nrequired: [zip]\nproperties:\n  zip: { type: integer }"));
    const widened = discoverOpenApiContracts(WS, "v2.yaml", nestedOpenApi("request", "type: object\nrequired: [zip]\nproperties:\n  zip: { type: number }"));
    expect(findRule(checkContractCompatibility(base, widened).evaluations[0], "property-type-changed", "address.zip")?.classification).toBe("backward-safe");
    expect(findRule(checkContractCompatibility(widened, base).evaluations[0], "property-type-changed", "address.zip")?.classification).toBe("breaking_candidate");

    const relaxed = discoverOpenApiContracts(WS, "v2.yaml", nestedOpenApi("request", "type: object\nproperties:\n  zip: { type: integer }"));
    expect(findRule(checkContractCompatibility(base, relaxed).evaluations[0], "required-property-relaxed", "address.zip")?.classification).toBe("backward-safe");
    expect(findRule(checkContractCompatibility(relaxed, base).evaluations[0], "optional-property-made-required", "address.zip")?.classification).toBe("risk");

    const jsV1 = discoverJsonSchemaContracts(WS, "s.json", JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", title: "Order", type: "object", required: ["addr"], properties: { addr: { type: "object", required: ["zip"], properties: { zip: { type: "string" } } } } }));
    const jsV2 = discoverJsonSchemaContracts(WS, "s.json", JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", title: "Order", type: "object", required: ["addr"], properties: { addr: { type: "object", properties: {} } } }));
    expect(findRule(checkContractCompatibility(jsV1, jsV2).evaluations[0], "required-property-removed", "addr.zip")?.classification).toBe("breaking_candidate");
  });

  it("hitting depth cap, nested node cap, or nested composition emits explicit discovery-partial unknown", () => {
    const deepEval = checkContractCompatibility(
      discoverOpenApiContracts(WS, "d1.yaml", deepNestedOpenApi(11, "string")),
      discoverOpenApiContracts(WS, "d2.yaml", deepNestedOpenApi(11, "integer")),
    ).evaluations[0];
    expect(deepEval?.classification).toBe("unknown");
    expect(findRule(deepEval, "discovery-partial")).toBeDefined();

    const manyProps = Array.from({ length: 1_050 }, (_, i) => `  p${String(i)}: { type: string }`).join("\n");
    const wide = discoverOpenApiContracts(WS, "w.yaml", nestedOpenApi("response", `type: object\nproperties:\n${manyProps}`));
    const wideEval = checkContractCompatibility(wide, wide).evaluations[0];
    expect(wideEval?.classification).toBe("unknown");
    expect(findRule(wideEval, "discovery-partial")).toBeDefined();

    const composed = discoverOpenApiContracts(WS, "c.yaml", nestedOpenApi("response", "type: object\nallOf:\n  - type: object"));
    const compEval = checkContractCompatibility(composed, composed).evaluations[0];
    expect(compEval?.classification).toBe("unknown");
    expect(findRule(compEval, "discovery-partial")).toBeDefined();
  });

  it("nested comparison is deterministic and synthetic cyclic ContractProperty trees terminate safely", () => {
    const a = discoverOpenApiContracts(WS, "v1.yaml", nestedOpenApi("response", "type: object\nrequired: [b, a]\nproperties:\n  b: { type: string }\n  a: { type: integer }"));
    const b = discoverOpenApiContracts(WS, "v2.yaml", nestedOpenApi("response", "type: object\nrequired: [a]\nproperties:\n  a: { type: number }"));
    expect(JSON.stringify(checkContractCompatibility(a, b))).toBe(JSON.stringify(checkContractCompatibility(a, b)));

    const selfProp: { name: string; type: string; required: boolean; properties?: unknown[] } = { name: "node", type: "object", required: true };
    selfProp.properties = [selfProp];
    const cyclic: ContractCandidate = {
      contractId: "node:" + "a".repeat(64),
      sourceKind: "openapi",
      nodeKind: "ApiContract",
      name: "op",
      qualifiedName: "op",
      method: "GET",
      route: "/x",
      responseSchemaIds: [],
      properties: [selfProp as ContractCandidate["properties"][number]],
      requiredPropertyNames: [],
      resolvedRefs: [],
      certainty: "full",
      evidence: { relativePath: "a.yaml", startLine: 1, endLine: 1 },
      diagnostics: [],
    };
    const evaluation = evaluateContractPair(cyclic, cyclic);
    expect(evaluation.classification).toBe("unknown");
    expect(findRule(evaluation, "discovery-partial")).toBeDefined();
  });
});

describe("POLY-CON-04: OpenAPI 3.1.0 webhooks and components without paths", () => {
  const webhooksOnly = [
    'openapi: "3.1.0"',
    "info: { title: WebhooksOnly, version: '1.0.0' }",
    "webhooks:",
    "  orderShipped:",
    "    post:",
    "      operationId: onOrderShipped",
    "      requestBody:",
    "        content: { application/json: { schema: { type: object, required: [orderId], properties: { orderId: { type: string } } } } }",
    '      responses: { "200": { description: ack } }',
  ].join("\n");

  it("accepts OAS 3.1.0 webhooks-only document, discovers webhook operation, and never falsely matches HTTP route anchors", () => {
    const out = discoverOpenApiContracts(WS, "webhooks.yaml", webhooksOnly);
    expect(out.diagnostics).toEqual([]);
    expect(out.contracts).toHaveLength(1);
    expect(out.contracts[0]?.qualifiedName).toBe("onOrderShipped");
    expect(out.contracts[0]?.method).toBe("POST");
    expect(out.contracts[0]?.route).toBeUndefined();
    expect(out.contracts[0]?.requiredPropertyNames).toEqual(["orderId"]);

    const anchor: ServiceAnchor = {
      anchorKind: "endpoint",
      symbol: "handler",
      method: "POST",
      route: "/orderShipped",
      evidence: { relativePath: "src/server.ts", startLine: 1, endLine: 1 },
    };
    expect(matchContractEdges(out.contracts, [anchor])).toEqual([]);
  });

  it("accepts OAS 3.1.0 components-only document with no paths or webhooks", () => {
    const componentsOnly = [
      'openapi: "3.1.0"',
      "info: { title: SharedSchemas, version: '1.0.0' }",
      "components:",
      "  schemas:",
      "    Money: { type: object, properties: { amount: { type: integer } } }",
    ].join("\n");
    const out = discoverOpenApiContracts(WS, "components.yaml", componentsOnly);
    expect(out.contracts).toEqual([]);
    expect(out.diagnostics).toEqual([]);
  });

  it("rejects OpenAPI 3.0.x without paths, OAS 3.1.0 with none of paths/components/webhooks, and non-mapping fields", () => {
    expect(errorCode(() => discoverOpenApiContracts(WS, "oas30.yaml", webhooksOnly.replace('openapi: "3.1.0"', 'openapi: "3.0.3"')))).toBe("contracts/spec-invalid");
    expect(errorCode(() => discoverOpenApiContracts(WS, "oas30c.yaml", 'openapi: "3.0.3"\ninfo: { title: S, version: "1" }\ncomponents: { schemas: {} }\n'))).toBe("contracts/spec-invalid");
    expect(errorCode(() => discoverOpenApiContracts(WS, "empty31.yaml", 'openapi: "3.1.0"\ninfo: { title: E, version: "1" }\n'))).toBe("contracts/spec-invalid");
    expect(errorCode(() => discoverOpenApiContracts(WS, "badwh.yaml", 'openapi: "3.1.0"\ninfo: { title: B, version: "1" }\nwebhooks: []\n'))).toBe("contracts/spec-invalid");
  });
});
