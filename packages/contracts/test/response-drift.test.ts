import { describe, expect, it } from "vitest";

import {
  checkContractCompatibility,
  discoverOpenApiContracts,
  evaluateContractPair,
  type ContractCandidate,
  type ContractCompatibilityFinding,
  type ContractPairEvaluation,
} from "../src/index.js";

/* ------------------------------------------------------------------ */
/* Helpers: one GET /orders/{id} operation whose 200 response is $ref  */
/* ------------------------------------------------------------------ */

interface OrderSchemaSpec {
  readonly required: readonly string[];
  readonly properties: Readonly<Record<string, string>>;
}

function orderSchema(spec: OrderSchemaSpec): string {
  const props = Object.entries(spec.properties).map(([name, type]) => `        ${name}:\n          type: ${type}`);
  return [
    "    Order:",
    "      type: object",
    `      required: [${spec.required.join(", ")}]`,
    "      properties:",
    ...props,
  ].join("\n");
}

function doc(options: {
  readonly order: OrderSchemaSpec;
  readonly responses?: string;
  readonly extraSchemas?: string;
}): string {
  const responses =
    options.responses ??
    [
      '        "200":',
      "          description: ok",
      "          content:",
      "            application/json:",
      "              schema:",
      '                $ref: "#/components/schemas/Order"',
    ].join("\n");
  return [
    "openapi: 3.1.0",
    "info: { title: T, version: 1.0.0 }",
    "paths:",
    "  /orders/{id}:",
    "    get:",
    "      operationId: getOrder",
    "      responses:",
    responses,
    "components:",
    "  schemas:",
    orderSchema(options.order),
    options.extraSchemas ?? "",
  ].join("\n");
}

function getOperation(text: string, file: string): ContractCandidate {
  const output = discoverOpenApiContracts("ws", file, text);
  const found = output.contracts.filter((candidate) => candidate.method === "GET");
  expect(found).toHaveLength(1);
  return found[0] as ContractCandidate;
}

function evaluate(base: string, target: string): ContractPairEvaluation {
  return evaluateContractPair(getOperation(base, "openapi.yaml"), getOperation(target, "openapi-v2.yaml"));
}

function finding(evaluation: ContractPairEvaluation, ruleId: string, property?: string): ContractCompatibilityFinding | undefined {
  return evaluation.findings.find(
    (entry) => entry.ruleId === ruleId && (property === undefined || entry.property === property),
  );
}

const V1: OrderSchemaSpec = {
  required: ["id", "currency"],
  properties: { id: "string", currency: "string", note: "string", count: "integer" },
};

/* ------------------------------------------------------------------ */
/* Discovery: the response side is carried on the candidate            */
/* ------------------------------------------------------------------ */

describe("openapi discovery — response shapes", () => {
  it("carries one shape per response with a content schema, resolved through a local $ref", () => {
    const candidate = getOperation(doc({ order: V1 }), "openapi.yaml");
    expect(candidate.responses).toEqual([
      {
        status: "200",
        mediaType: "application/json",
        schemaId: "Order",
        bodyType: "object",
        resolved: true,
        properties: [
          { name: "count", type: "integer", required: false },
          { name: "currency", type: "string", required: true },
          { name: "id", type: "string", required: true },
          { name: "note", type: "string", required: false },
        ],
      },
    ]);
    expect(candidate.responseSchemaIds).toEqual(["Order"]);
  });

  it("unwraps one array level (array of $ref) and marks the body as an array", () => {
    const responses = [
      '        "200":',
      "          content:",
      "            application/json:",
      "              schema:",
      "                type: array",
      "                items:",
      '                  $ref: "#/components/schemas/Order"',
    ].join("\n");
    const candidate = getOperation(doc({ order: V1, responses }), "openapi.yaml");
    const shape = candidate.responses?.[0];
    expect(shape?.bodyType).toBe("array");
    expect(shape?.schemaId).toBe("Order");
    expect(shape?.resolved).toBe(true);
    expect(shape?.properties.map((property) => property.name)).toEqual(["count", "currency", "id", "note"]);
  });

  it("an external $ref is carried unresolved with no properties (no fabricated claim)", () => {
    const responses = [
      '        "200":',
      "          content:",
      "            application/json:",
      "              schema:",
      '                $ref: "https://example.test/schemas.yaml#/Order"',
    ].join("\n");
    const candidate = getOperation(doc({ order: V1, responses }), "openapi.yaml");
    expect(candidate.responses).toEqual([
      {
        status: "200",
        mediaType: "application/json",
        schemaId: "Order",
        bodyType: "unknown",
        resolved: false,
        properties: [],
      },
    ]);
  });

  it("an inline response schema is read like a component", () => {
    const responses = [
      '        "200":',
      "          content:",
      "            application/json:",
      "              schema:",
      "                type: object",
      "                required: [a]",
      "                properties:",
      "                  a: { type: string }",
    ].join("\n");
    const candidate = getOperation(doc({ order: V1, responses }), "openapi.yaml");
    expect(candidate.responses?.[0]?.properties).toEqual([{ name: "a", type: "string", required: true }]);
    expect(candidate.responses?.[0]?.schemaId).toBeUndefined();
  });

  it("status codes are listed in numeric then lexical order", () => {
    const schema = ["          content:", "            application/json:", "              schema: { type: object }"].join("\n");
    const responses = ['        "404":', schema, '        "200":', schema, "        default:", schema].join("\n");
    const candidate = getOperation(doc({ order: V1, responses }), "openapi.yaml");
    expect(candidate.responses?.map((shape) => shape.status)).toEqual(["200", "404", "default"]);
  });
});

/* ------------------------------------------------------------------ */
/* Direction: consumers READ responses                                 */
/* ------------------------------------------------------------------ */

describe("response-side compatibility (gate 7a)", () => {
  it("removing a required response property is breaking_candidate (the fixture v1 -> v2 scenario)", () => {
    const evaluation = evaluate(
      doc({ order: V1 }),
      doc({ order: { required: ["id"], properties: { id: "string", note: "string", count: "integer" } } }),
    );
    const removed = finding(evaluation, "response-property-removed", "currency");
    expect(removed?.classification).toBe("breaking_candidate");
    expect(removed?.evidence.map((span) => span.relativePath)).toEqual(["openapi.yaml", "openapi-v2.yaml"]);
    expect(evaluation.classification).toBe("breaking_candidate");
    expect(evaluation.changeKind).toBe("modified");
  });

  it("removing an OPTIONAL response property is breaking_candidate too (consumers may read it)", () => {
    const evaluation = evaluate(
      doc({ order: V1 }),
      doc({ order: { required: ["id", "currency"], properties: { id: "string", currency: "string", count: "integer" } } }),
    );
    expect(finding(evaluation, "response-property-removed", "note")?.classification).toBe("breaking_candidate");
  });

  it("required -> optional on a response is breaking_candidate", () => {
    const evaluation = evaluate(doc({ order: V1 }), doc({ order: { ...V1, required: ["id"] } }));
    expect(finding(evaluation, "response-property-made-optional", "currency")?.classification).toBe(
      "breaking_candidate",
    );
  });

  it("optional -> required on a response is backward-safe (the producer guarantees more)", () => {
    const evaluation = evaluate(doc({ order: V1 }), doc({ order: { ...V1, required: ["id", "currency", "note"] } }));
    expect(finding(evaluation, "response-property-made-required", "note")?.classification).toBe("backward-safe");
    expect(evaluation.classification).toBe("backward-safe");
  });

  it("adding an optional or a required response property is backward-safe", () => {
    const evaluation = evaluate(
      doc({ order: V1 }),
      doc({ order: { required: ["id", "currency", "total"], properties: { ...V1.properties, total: "number", tag: "string" } } }),
    );
    expect(finding(evaluation, "response-property-added", "tag")?.classification).toBe("backward-safe");
    expect(finding(evaluation, "response-property-added", "total")?.classification).toBe("backward-safe");
    expect(evaluation.classification).toBe("backward-safe");
    expect(evaluation.changeKind).toBe("modified");
  });

  it("an incompatible response type change is breaking_candidate", () => {
    const evaluation = evaluate(
      doc({ order: V1 }),
      doc({ order: { ...V1, properties: { ...V1.properties, count: "string" } } }),
    );
    expect(finding(evaluation, "response-property-type-changed", "count")?.classification).toBe("breaking_candidate");
  });

  it("direction is mirrored: integer -> number breaks consumers, number -> integer does not", () => {
    const widened = evaluate(
      doc({ order: V1 }),
      doc({ order: { ...V1, properties: { ...V1.properties, count: "number" } } }),
    );
    expect(finding(widened, "response-property-type-changed", "count")?.classification).toBe("breaking_candidate");
    const numberBase = doc({ order: { ...V1, properties: { ...V1.properties, count: "number" } } });
    const narrowed = evaluate(numberBase, doc({ order: V1 }));
    expect(finding(narrowed, "response-property-type-changed", "count")?.classification).toBe("backward-safe");
  });

  it("an identical response is no change at all", () => {
    const evaluation = evaluate(doc({ order: V1 }), doc({ order: V1 }));
    expect(evaluation.findings.map((entry) => entry.ruleId)).toEqual(["no-change-detected"]);
  });

  it("array-of-$ref responses are compared through their items", () => {
    const arrayResponses = [
      '        "200":',
      "          content:",
      "            application/json:",
      "              schema:",
      "                type: array",
      "                items:",
      '                  $ref: "#/components/schemas/Order"',
    ].join("\n");
    const evaluation = evaluate(
      doc({ order: V1, responses: arrayResponses }),
      doc({ order: { required: ["id"], properties: { id: "string" } }, responses: arrayResponses }),
    );
    expect(finding(evaluation, "response-property-removed", "currency")?.classification).toBe("breaking_candidate");
  });

  it("object -> array body at the same status is breaking_candidate", () => {
    const arrayResponses = [
      '        "200":',
      "          content:",
      "            application/json:",
      "              schema:",
      "                type: array",
      "                items:",
      '                  $ref: "#/components/schemas/Order"',
    ].join("\n");
    const evaluation = evaluate(doc({ order: V1 }), doc({ order: V1, responses: arrayResponses }));
    expect(finding(evaluation, "response-body-type-changed")?.classification).toBe("breaking_candidate");
  });

  it("an unresolved response schema on one side is discovery-partial unknown, not 'all properties removed'", () => {
    const externalResponses = [
      '        "200":',
      "          content:",
      "            application/json:",
      "              schema:",
      '                $ref: "https://example.test/schemas.yaml#/Order"',
    ].join("\n");
    const evaluation = evaluate(doc({ order: V1 }), doc({ order: V1, responses: externalResponses }));
    expect(finding(evaluation, "response-property-removed")).toBeUndefined();
    const partial = finding(evaluation, "discovery-partial");
    expect(partial?.classification).toBe("unknown");
    expect(partial?.summary).toContain("200");
    expect(evaluation.classification).toBe("unknown");
  });

  it("removing the success response schema is breaking_candidate; an error response is a risk; adding one is safe", () => {
    const schema = ["          content:", "            application/json:", "              schema: { type: object }"].join("\n");
    const both = ['        "200":', schema, '        "404":', schema].join("\n");
    const only200 = ['        "200":', schema].join("\n");
    const only404 = ['        "404":', schema].join("\n");

    const removedError = evaluate(doc({ order: V1, responses: both }), doc({ order: V1, responses: only200 }));
    expect(finding(removedError, "response-schema-removed")?.classification).toBe("risk");
    expect(removedError.classification).toBe("risk");

    const removedSuccess = evaluate(doc({ order: V1, responses: both }), doc({ order: V1, responses: only404 }));
    expect(finding(removedSuccess, "response-schema-removed")?.classification).toBe("breaking_candidate");

    const added = evaluate(doc({ order: V1, responses: only200 }), doc({ order: V1, responses: both }));
    expect(finding(added, "response-schema-added")?.classification).toBe("backward-safe");
  });

  it("response drift flows through checkContractCompatibility and stays deterministic", () => {
    const base = discoverOpenApiContracts("ws", "openapi.yaml", doc({ order: V1 }));
    const target = discoverOpenApiContracts(
      "ws",
      "openapi-v2.yaml",
      doc({ order: { required: ["id"], properties: { id: "string" } } }),
    );
    const report = checkContractCompatibility(base, target);
    expect(report.classification).toBe("breaking_candidate");
    expect(JSON.stringify(report)).toBe(JSON.stringify(checkContractCompatibility(base, target)));
  });
});
