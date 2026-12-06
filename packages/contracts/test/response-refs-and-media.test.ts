import { describe, expect, it } from "vitest";

import {
  discoverOpenApiContracts,
  evaluateContractPair,
  type ContractCandidate,
  type ContractCompatibilityFinding,
  type ContractPairEvaluation,
} from "../src/index.js";

/**
 * Response objects that are `$ref`s to `#/components/responses/*`, the media
 * type a response body is read from, and composition keywords (allOf/oneOf/
 * anyOf). Each case pins what a harmless refactor or an unreadable body must
 * NOT turn into: a fabricated breaking verdict or a fabricated "no change".
 */

const ORDER_SCHEMA = [
  "    Order:",
  "      type: object",
  "      required: [id, currency]",
  "      properties:",
  "        id: { type: string }",
  "        currency: { type: string }",
  "        note: { type: string }",
].join("\n");

const ORDER_LITE_SCHEMA = [
  "    OrderLite:",
  "      type: object",
  "      required: [id]",
  "      properties:",
  "        id: { type: string }",
].join("\n");

function spec(options: {
  readonly responses: string;
  readonly componentResponses?: string;
  readonly schemas?: string;
  readonly requestBody?: string;
}): string {
  return [
    "openapi: 3.1.0",
    "info: { title: T, version: 1.0.0 }",
    "paths:",
    "  /orders/{id}:",
    "    put:",
    "      operationId: putOrder",
    ...(options.requestBody === undefined ? [] : ["      requestBody:", options.requestBody]),
    "      responses:",
    options.responses,
    "components:",
    ...(options.componentResponses === undefined ? [] : ["  responses:", options.componentResponses]),
    "  schemas:",
    options.schemas ?? [ORDER_SCHEMA, ORDER_LITE_SCHEMA].join("\n"),
  ].join("\n");
}

function inlineResponse(schema: string, mediaType = "application/json", status = "200"): string {
  return [
    `        "${status}":`,
    "          description: ok",
    "          content:",
    `            ${mediaType}:`,
    "              schema:",
    `                $ref: "#/components/schemas/${schema}"`,
  ].join("\n");
}

function refResponse(ref: string, status = "200"): string {
  return [`        "${status}":`, `          $ref: "${ref}"`].join("\n");
}

function componentResponse(name: string, schema: string, mediaType = "application/json"): string {
  return [
    `    ${name}:`,
    "      description: ok",
    "      content:",
    `        ${mediaType}:`,
    "          schema:",
    `            $ref: "#/components/schemas/${schema}"`,
  ].join("\n");
}

function getOperation(text: string, file: string): ContractCandidate {
  const found = discoverOpenApiContracts("ws", file, text).contracts.filter((candidate) => candidate.method === "PUT");
  expect(found).toHaveLength(1);
  return found[0] as ContractCandidate;
}

function evaluate(base: string, target: string): ContractPairEvaluation {
  return evaluateContractPair(getOperation(base, "openapi.yaml"), getOperation(target, "openapi-v2.yaml"));
}

function find(evaluation: ContractPairEvaluation, ruleId: string, property?: string): ContractCompatibilityFinding | undefined {
  return evaluation.findings.find((entry) => entry.ruleId === ruleId && (property === undefined || entry.property === property));
}

const ORDER_PROPERTIES = [
  { name: "currency", type: "string", required: true },
  { name: "id", type: "string", required: true },
  { name: "note", type: "string", required: false },
];

describe("response objects that are $ref to components.responses (C2)", () => {
  it("a local $ref response is followed one level and read like an inline one", () => {
    const text = spec({
      responses: refResponse("#/components/responses/OrderOk"),
      componentResponses: componentResponse("OrderOk", "Order"),
    });
    expect(getOperation(text, "openapi.yaml").responses).toEqual([
      {
        status: "200",
        mediaType: "application/json",
        schemaId: "Order",
        bodyType: "object",
        resolved: true,
        properties: ORDER_PROPERTIES,
      },
    ]);
  });

  it("moving an inline response into components/responses is no change, in both directions", () => {
    const inline = spec({ responses: inlineResponse("Order") });
    const viaRef = spec({
      responses: refResponse("#/components/responses/OrderOk"),
      componentResponses: componentResponse("OrderOk", "Order"),
    });
    for (const [base, target] of [
      [inline, viaRef],
      [viaRef, inline],
    ] as const) {
      const evaluation = evaluate(base, target);
      expect(evaluation.findings.map((entry) => entry.ruleId)).toEqual(["no-change-detected"]);
      expect(evaluation.classification).toBe("backward-safe");
      expect(evaluation.changeKind).toBe("unchanged");
    }
  });

  it("a real change behind the $ref is still found: inline -> $ref that loses a property is breaking, never a schema removal", () => {
    const evaluation = evaluate(
      spec({ responses: inlineResponse("Order") }),
      spec({
        responses: refResponse("#/components/responses/OrderOk"),
        componentResponses: componentResponse("OrderOk", "OrderLite"),
      }),
    );
    expect(find(evaluation, "response-schema-removed")).toBeUndefined();
    expect(find(evaluation, "response-property-removed", "currency")?.classification).toBe("breaking_candidate");
    expect(evaluation.classification).toBe("breaking_candidate");
  });

  it("a real change behind the $ref is still found: $ref -> inline that loses a property is breaking, never a false 'schema added'", () => {
    const evaluation = evaluate(
      spec({
        responses: refResponse("#/components/responses/OrderOk"),
        componentResponses: componentResponse("OrderOk", "Order"),
      }),
      spec({ responses: inlineResponse("OrderLite") }),
    );
    expect(find(evaluation, "response-schema-added")).toBeUndefined();
    expect(find(evaluation, "response-property-removed", "currency")?.classification).toBe("breaking_candidate");
    expect(evaluation.classification).toBe("breaking_candidate");
  });

  it("two operations sharing one component response read the same shape", () => {
    const text = spec({
      responses: refResponse("#/components/responses/OrderOk"),
      componentResponses: componentResponse("OrderOk", "Order"),
    });
    const first = getOperation(text, "openapi.yaml").responses;
    const second = getOperation(text, "openapi.yaml").responses;
    expect(second).toEqual(first);
  });

  it.each([
    ["a missing component response", "#/components/responses/Missing"],
    ["an external file", "other.yaml#/components/responses/OrderOk"],
    ["an absolute URL", "https://example.test/spec.yaml#/components/responses/OrderOk"],
    ["a prototype key", "#/components/responses/__proto__"],
    ["an inherited key", "#/components/responses/constructor"],
    ["a nested pointer", "#/components/responses/OrderOk/content"],
    ["an escaped pointer", "#/components/responses/Order~1Ok"],
    ["an empty name", "#/components/responses/"],
  ])("%s is carried as unreadable (resolved:false, presence unknown), never as an absent response", (_label, ref) => {
    const text = spec({
      responses: refResponse(ref),
      componentResponses: componentResponse("OrderOk", "Order"),
    });
    const [shape] = getOperation(text, "openapi.yaml").responses ?? [];
    expect(shape).toEqual({ status: "200", resolved: false, presenceUnknown: true, properties: [] });
  });

  it("an unreadable $ref response against a readable one is discovery-partial unknown, in both directions", () => {
    const inline = spec({ responses: inlineResponse("Order") });
    const unreadable = spec({ responses: refResponse("#/components/responses/Missing") });
    for (const [base, target] of [
      [inline, unreadable],
      [unreadable, inline],
    ] as const) {
      const evaluation = evaluate(base, target);
      expect(find(evaluation, "response-schema-removed")).toBeUndefined();
      expect(find(evaluation, "response-schema-added")).toBeUndefined();
      expect(find(evaluation, "response-property-removed")).toBeUndefined();
      const partial = find(evaluation, "discovery-partial");
      expect(partial?.classification).toBe("unknown");
      expect(partial?.summary).toContain("200");
      expect(evaluation.classification).toBe("unknown");
    }
  });

  it("a component response that is itself a $ref is not followed (one level only) and is unreadable", () => {
    const text = spec({
      responses: refResponse("#/components/responses/Outer"),
      componentResponses: [
        '    Outer:',
        '      $ref: "#/components/responses/OrderOk"',
        componentResponse("OrderOk", "Order"),
      ].join("\n"),
    });
    const [shape] = getOperation(text, "openapi.yaml").responses ?? [];
    expect(shape?.resolved).toBe(false);
    expect(shape?.presenceUnknown).toBe(true);
  });

  it("a readable component response without a body schema declares no schema, exactly like an inline one", () => {
    const text = spec({
      responses: refResponse("#/components/responses/NoBody"),
      componentResponses: ["    NoBody:", "      description: nothing to read"].join("\n"),
    });
    expect(getOperation(text, "openapi.yaml").responses).toBeUndefined();
  });
});

describe("the media type a response body is read from (C3)", () => {
  const both = [
    '        "200":',
    "          description: ok",
    "          content:",
    "            application/hal+json:",
    "              schema:",
    '                $ref: "#/components/schemas/OrderLite"',
    "            application/json:",
    "              schema:",
    '                $ref: "#/components/schemas/Order"',
  ].join("\n");

  it("application/json is preferred and the chosen media type is recorded", () => {
    const [shape] = getOperation(spec({ responses: both }), "openapi.yaml").responses ?? [];
    expect(shape?.mediaType).toBe("application/json");
    expect(shape?.schemaId).toBe("Order");
    expect(shape?.properties).toEqual(ORDER_PROPERTIES);
  });

  it("without application/json the alphabetically first media type with a schema is used", () => {
    const text = spec({ responses: inlineResponse("Order", "application/xml") });
    expect(getOperation(text, "openapi.yaml").responses?.[0]?.mediaType).toBe("application/xml");
  });

  it("adding a content-negotiation variant that sorts first leaves the application/json comparison untouched", () => {
    const evaluation = evaluate(spec({ responses: inlineResponse("Order") }), spec({ responses: both }));
    expect(evaluation.findings.map((entry) => entry.ruleId)).toEqual(["no-change-detected"]);
    expect(evaluation.classification).toBe("backward-safe");
  });

  it("when the compared media types differ the pair is discovery-partial, never a fabricated removal", () => {
    const evaluation = evaluate(
      spec({ responses: inlineResponse("Order", "application/json") }),
      spec({ responses: inlineResponse("OrderLite", "application/xml") }),
    );
    expect(find(evaluation, "response-property-removed")).toBeUndefined();
    expect(find(evaluation, "response-body-type-changed")).toBeUndefined();
    const partial = find(evaluation, "discovery-partial");
    expect(partial?.classification).toBe("unknown");
    expect(partial?.summary).toContain("200");
    expect(evaluation.classification).toBe("unknown");
  });
});

describe("response bodies the projection cannot expand (SEC-4)", () => {
  const compositionSchemas = (members: string): string =>
    [
      "    Wrapper:",
      "      allOf:",
      '        - $ref: "#/components/schemas/Inner"',
      "    Inner:",
      "      type: object",
      "      required: [id]",
      "      properties:",
      `        id: { type: string }${members}`,
    ].join("\n");

  function wrapped(keyword: "allOf" | "oneOf" | "anyOf", members: string): string {
    return spec({
      responses: inlineResponse("Wrapper"),
      schemas: compositionSchemas(members).replace("allOf:", `${keyword}:`),
    });
  }

  it.each(["allOf", "oneOf", "anyOf"] as const)(
    "a %s body is carried as unreadable (resolved:false) instead of resolved with no properties",
    (keyword) => {
      const [shape] = getOperation(wrapped(keyword, ""), "openapi.yaml").responses ?? [];
      expect(shape?.resolved).toBe(false);
      expect(shape?.properties).toEqual([]);
      expect(shape?.schemaId).toBe("Wrapper");
    },
  );

  it("an allOf pair whose component lost a property is discovery-partial unknown, not no-change-detected", () => {
    const evaluation = evaluate(
      wrapped("allOf", "\n        name: { type: string }"),
      wrapped("allOf", ""),
    );
    expect(find(evaluation, "no-change-detected")).toBeUndefined();
    const partial = find(evaluation, "discovery-partial");
    expect(partial?.classification).toBe("unknown");
    expect(evaluation.classification).toBe("unknown");
  });

  it("an inline allOf body and an array whose items are allOf are unreadable too", () => {
    const inlineAllOf = spec({
      responses: [
        '        "200":',
        "          content:",
        "            application/json:",
        "              schema:",
        "                allOf:",
        '                  - $ref: "#/components/schemas/Order"',
      ].join("\n"),
    });
    expect(getOperation(inlineAllOf, "openapi.yaml").responses?.[0]?.resolved).toBe(false);
    const arrayOfAllOf = spec({
      responses: [
        '        "200":',
        "          content:",
        "            application/json:",
        "              schema:",
        "                type: array",
        "                items:",
        "                  oneOf:",
        '                    - $ref: "#/components/schemas/Order"',
      ].join("\n"),
    });
    expect(getOperation(arrayOfAllOf, "openapi.yaml").responses?.[0]?.resolved).toBe(false);
  });

  it("a plain object body is still resolved (the composition rule does not over-reach)", () => {
    const [shape] = getOperation(spec({ responses: inlineResponse("Order") }), "openapi.yaml").responses ?? [];
    expect(shape?.resolved).toBe(true);
  });
});

function requestBody(schema: string, mediaType = "application/json"): string {
  return [
    "        content:",
    `          ${mediaType}:`,
    "            schema:",
    `              $ref: "#/components/schemas/${schema}"`,
  ].join("\n");
}

const OK_RESPONSE = inlineResponse("Order");

describe("the media type a request body is read from (round 2)", () => {
  const both = [
    "        content:",
    "          application/hal+json:",
    "            schema:",
    '              $ref: "#/components/schemas/OrderLite"',
    "          application/json:",
    "            schema:",
    '              $ref: "#/components/schemas/Order"',
  ].join("\n");

  it("application/json is preferred and the chosen request media type is recorded", () => {
    const candidate = getOperation(spec({ responses: OK_RESPONSE, requestBody: both }), "openapi.yaml");
    expect(candidate.requestMediaType).toBe("application/json");
    expect(candidate.requestSchemaId).toBe("Order");
    expect(candidate.properties.map((property) => property.name)).toEqual(["currency", "id", "note"]);
  });

  it("without application/json the alphabetically first media type with a schema is used", () => {
    const candidate = getOperation(
      spec({ responses: OK_RESPONSE, requestBody: requestBody("Order", "application/xml") }),
      "openapi.yaml",
    );
    expect(candidate.requestMediaType).toBe("application/xml");
  });

  it("a request without a body carries no request media type", () => {
    expect(getOperation(spec({ responses: OK_RESPONSE }), "openapi.yaml").requestMediaType).toBeUndefined();
  });

  it("adding a content-negotiation request variant that sorts first leaves the application/json comparison untouched", () => {
    const evaluation = evaluate(
      spec({ responses: OK_RESPONSE, requestBody: requestBody("Order") }),
      spec({ responses: OK_RESPONSE, requestBody: both }),
    );
    expect(evaluation.findings.map((entry) => entry.ruleId)).toEqual(["no-change-detected"]);
    expect(evaluation.classification).toBe("backward-safe");
  });

  it("when the compared request media types differ the pair is discovery-partial, never a fabricated finding", () => {
    for (const [base, target] of [
      [requestBody("Order", "application/json"), requestBody("OrderLite", "application/xml")],
      [requestBody("OrderLite", "application/xml"), requestBody("Order", "application/json")],
    ] as const) {
      const evaluation = evaluate(
        spec({ responses: OK_RESPONSE, requestBody: base }),
        spec({ responses: OK_RESPONSE, requestBody: target }),
      );
      const ruleIds = evaluation.findings.map((entry) => entry.ruleId);
      expect(ruleIds.filter((ruleId) => ruleId.endsWith("-removed") || ruleId.endsWith("-added"))).toEqual([]);
      expect(ruleIds.filter((ruleId) => ruleId.startsWith("required-") || ruleId.startsWith("optional-"))).toEqual([]);
      const partial = find(evaluation, "discovery-partial");
      expect(partial?.classification).toBe("unknown");
      expect(partial?.summary).toContain("request");
      expect(evaluation.classification).toBe("unknown");
    }
  });

  it("the same request media type is still compared property by property", () => {
    const evaluation = evaluate(
      spec({ responses: OK_RESPONSE, requestBody: requestBody("Order") }),
      spec({ responses: OK_RESPONSE, requestBody: requestBody("OrderLite") }),
    );
    expect(find(evaluation, "required-property-removed", "currency")?.classification).toBe("breaking_candidate");
    expect(find(evaluation, "discovery-partial")).toBeUndefined();
  });
});

describe("responseSchemaIds follows a local response $ref one level (round 2)", () => {
  const viaRef = (name: string, componentResponsesText: string | undefined): string =>
    spec({
      responses: refResponse(`#/components/responses/${name}`),
      ...(componentResponsesText === undefined ? {} : { componentResponses: componentResponsesText }),
    });

  it("an inline response and a $ref response carry the same response schema ids", () => {
    const inline = getOperation(spec({ responses: inlineResponse("Order") }), "openapi.yaml");
    const referenced = getOperation(viaRef("OrderOk", componentResponse("OrderOk", "Order")), "openapi.yaml");
    expect(inline.responseSchemaIds).toEqual(["Order"]);
    expect(referenced.responseSchemaIds).toEqual(["Order"]);
  });

  it("an unreadable response $ref contributes no id and never throws", () => {
    for (const ref of ["Missing", "__proto__", "constructor", "Order~1Ok", "OrderOk/content", ""]) {
      const candidate = getOperation(viaRef(ref, componentResponse("OrderOk", "Order")), "openapi.yaml");
      expect(candidate.responseSchemaIds).toEqual([]);
    }
  });

  it("a component response that is itself a $ref is not followed", () => {
    const text = viaRef(
      "Outer",
      ["    Outer:", '      $ref: "#/components/responses/OrderOk"', componentResponse("OrderOk", "Order")].join("\n"),
    );
    expect(getOperation(text, "openapi.yaml").responseSchemaIds).toEqual([]);
  });

  it("the ids use the same media type rule as the response shapes (application/json first)", () => {
    const responses = [
      '        "200":',
      "          content:",
      "            application/hal+json:",
      "              schema:",
      '                $ref: "#/components/schemas/OrderLite"',
      "            application/json:",
      "              schema:",
      '                $ref: "#/components/schemas/Order"',
    ].join("\n");
    const candidate = getOperation(spec({ responses }), "openapi.yaml");
    expect(candidate.responseSchemaIds).toEqual(["Order"]);
    expect(candidate.responses?.[0]?.schemaId).toBe("Order");
  });
});
