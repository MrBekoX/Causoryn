import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  checkContractCompatibility,
  discoverAsyncApiContracts,
  discoverGraphqlContracts,
  discoverJsonSchemaContracts,
  discoverOpenApiContracts,
  discoverProtobufContracts,
  discoverSqlContracts,
} from "@causoryn/contracts";
import {
  EnvelopeSchema,
  createCausorynContext,
  createCausorynMcpServer,
} from "@causoryn/mcp-server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";

import {
  FIXED_CLOCK_T0,
  createTempWorkspace,
} from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * Contract Layer Edge-Case Audit — Part 2: Compatibility, Drift & Spec GAPs (Group 3b):
 * Spec sources:
 * - docs/en/tool-contracts.md (§Contract Compatibility Rules)
 * - raw/context-inject/standards/openapi-openapis-org-3.1.0.md
 * - raw/context-inject/standards/json-schema-ietf-2020-12.md
 */

const WS = "ws_audit_contracts_drift";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function openContractsClient(root: string): Promise<Client> {
  const ctx = createCausorynContext(
    { workspaceId: WS, allowRoots: [root], autoIndex: true },
    { clock: () => FIXED_CLOCK_T0, logger: () => {} },
  );
  const server = createCausorynMcpServer(ctx, { toolProfile: "core", outputSchemaProfile: "full" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "audit-contracts-drift", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    ctx.close();
  });
  return client;
}

describe("Contract compatibility & drift rules (property types, AsyncAPI versions, SQL rename, Protobuf, GraphQL)", () => {
  it("classifies request vs response property type changes, AsyncAPI event versions, SQL renames, Protobuf, and GraphQL direction-aware rules", () => {
    // 1. OpenAPI response-property-type-changed (breaking) & widening direction asymmetry
    const oaBase = discoverOpenApiContracts(
      WS,
      "oa-v1.yaml",
      [
        'openapi: "3.1.0"',
        "info: { title: A, version: '1.0.0' }",
        "paths:",
        "  /orders:",
        "    post:",
        "      operationId: createOrder",
        "      requestBody:",
        "        content:",
        "          application/json:",
        "            schema: { type: object, required: [qty], properties: { qty: { type: integer } } }",
        "      responses:",
        '        "200":',
        "          description: ok",
        "          content:",
        "            application/json:",
        "              schema: { type: object, required: [total], properties: { total: { type: integer } } }",
        "",
      ].join("\n"),
    );
    const oaTarget = discoverOpenApiContracts(
      WS,
      "oa-v2.yaml",
      [
        'openapi: "3.1.0"',
        "info: { title: A, version: '1.0.0' }",
        "paths:",
        "  /orders:",
        "    post:",
        "      operationId: createOrder",
        "      requestBody:",
        "        content:",
        "          application/json:",
        "            schema: { type: object, required: [qty], properties: { qty: { type: number } } }",
        "      responses:",
        '        "200":',
        "          description: ok",
        "          content:",
        "            application/json:",
        "              schema: { type: object, required: [total], properties: { total: { type: number } } }",
        "",
      ].join("\n"),
    );
    const oaReport = checkContractCompatibility(oaBase, oaTarget);
    const reqFinding = oaReport.evaluations[0]?.findings.find((f) => f.ruleId === "property-type-changed");
    const resFinding = oaReport.evaluations[0]?.findings.find((f) => f.ruleId === "response-property-type-changed");
    expect(reqFinding?.classification).toBe("backward-safe");
    expect(resFinding?.classification).toBe("breaking_candidate");

    // 2. AsyncAPI breaking without major bump
    const evBase = discoverAsyncApiContracts(
      WS,
      "ev-v1.yaml",
      [
        'asyncapi: "2.6.0"',
        "info: { title: Ev, version: '1.0.0' }",
        "channels:",
        "  orders.paid:",
        "    publish:",
        "      message: { payload: { type: object, required: [id, amount], properties: { id: { type: string }, amount: { type: integer } } } }",
        "",
      ].join("\n"),
    );
    const evTarget = discoverAsyncApiContracts(
      WS,
      "ev-v2.yaml",
      [
        'asyncapi: "2.6.0"',
        "info: { title: Ev, version: '1.1.0' }",
        "channels:",
        "  orders.paid:",
        "    publish:",
        "      message: { payload: { type: object, required: [id], properties: { id: { type: string } } } }",
        "",
      ].join("\n"),
    );
    const evReport = checkContractCompatibility(evBase, evTarget);
    expect(
      evReport.evaluations.flatMap((p) => p.findings).some((f) => f.ruleId === "event-breaking-without-major-bump"),
    ).toBe(true);

    // 3. SQL RENAME COLUMN => breaking_candidate; ENUM('on') -> ENUM('ON') => unknown
    const sqlBase = discoverSqlContracts(WS, "001.sql", "CREATE TABLE orders (id INT, status ENUM('on'));\n");
    const sqlTarget = discoverSqlContracts(
      WS,
      "002.sql",
      "CREATE TABLE orders (id INT, status ENUM('ON'));\nALTER TABLE orders RENAME COLUMN id TO order_id;\n",
    );
    const sqlReport = checkContractCompatibility(sqlBase, sqlTarget);
    const allSqlFindings = [
      ...sqlReport.evaluations.flatMap((p) => p.findings),
      ...sqlReport.unattachedFindings,
    ];
    expect(allSqlFindings.some((f) => f.ruleId === "column-renamed" && f.classification === "breaking_candidate")).toBe(true);
    expect(allSqlFindings.some((f) => f.ruleId === "property-type-changed" && f.classification === "unknown")).toBe(true);

    // 4. Protobuf incompatible type change & GraphQL output vs input rules
    const pb1 = discoverProtobufContracts(WS, "v1.proto", 'syntax = "proto3";\nmessage M {\n  int32 x = 1;\n}\n');
    const pb2 = discoverProtobufContracts(WS, "v2.proto", 'syntax = "proto3";\nmessage M {\n  string x = 1;\n}\n');
    expect(checkContractCompatibility(pb1, pb2).evaluations[0]?.classification).toBe("breaking_candidate");

    const gql1 = discoverGraphqlContracts(WS, "v1.graphql", "enum Status { OPEN }\ntype Query { status(id: ID!): Status! }\n");
    const gql2 = discoverGraphqlContracts(WS, "v2.graphql", "enum Status { OPEN CLOSED }\ntype Query { status(id: ID!): Status }\n");
    const gqlReport = checkContractCompatibility(gql1, gql2);
    const gqlFindings = gqlReport.evaluations.flatMap((p) => p.findings);
    expect(gqlFindings.some((f) => f.ruleId === "graphql-enum-value-added" && f.classification === "risk")).toBe(true);
    expect(gqlFindings.some((f) => f.classification === "breaking_candidate")).toBe(true);
  });

  it("causoryn_contracts action: 'check' works over MCP with JSON Schema files", async () => {
    const ws = createTempWorkspace("causoryn-audit-con-mcp-", {
      "v1.schema.json": JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "Customer",
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      }),
      "v2.schema.json": JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "Customer",
        type: "object",
        required: ["id"],
        properties: { id: { type: "integer" } },
      }),
      "src/noop.ts": "export const ok = 1;\n",
    });
    cleanups.push(ws.cleanup);

    const client = await openContractsClient(ws.root);
    const res = (await client.callTool({
      name: "causoryn_contracts",
      arguments: {
        action: "check",
        contracts: [{ name: "customer", base: "v1.schema.json", target: "v2.schema.json" }],
      },
    })) as CallToolResult;
    expect(res.isError, JSON.stringify(res.structuredContent)).toBeFalsy();
    const env = EnvelopeSchema.parse(res.structuredContent);
    const data = env.data as { summary: { byClassification: { breakingCandidate: number } } };
    expect(data.summary.byClassification.breakingCandidate).toBeGreaterThanOrEqual(1);
    expect(path.isAbsolute(ws.root)).toBe(true);
  }, 60_000);
});

describe("Contract layer spec GAPs (expected RED until fixed)", () => {
  // Spec: raw/context-inject/standards/openapi-openapis-org-3.1.0.md §Data Types &
  // raw/context-inject/standards/json-schema-ietf-2020-12.md (type array syntax),
  // docs/en/tool-contracts.md:182 ("whatever cannot be proven returns unknown").
  // Suspected production files: packages/contracts/src/schema-shape.ts:60-66,
  // packages/contracts/src/json-schema-discovery.ts:40-44, packages/contracts/src/type-compat.ts:63-66.
  it("GAP: [POLY-CON-01] OpenAPI 3.1 type array change ['string','null'] -> ['integer','null'] must not silently claim backward-safe", () => {
    const base = discoverOpenApiContracts(
      WS,
      "oas31-v1.yaml",
      [
        'openapi: "3.1.0"',
        "info: { title: Nullable, version: '1.0.0' }",
        "paths:",
        "  /users:",
        "    get:",
        "      operationId: listUsers",
        "      responses:",
        '        "200":',
        "          description: ok",
        "          content:",
        "            application/json:",
        "              schema:",
        "                type: object",
        "                required: [nickname]",
        "                properties:",
        '                  nickname: { type: ["string", "null"] }',
        "",
      ].join("\n"),
    );
    const target = discoverOpenApiContracts(
      WS,
      "oas31-v2.yaml",
      [
        'openapi: "3.1.0"',
        "info: { title: Nullable, version: '1.0.0' }",
        "paths:",
        "  /users:",
        "    get:",
        "      operationId: listUsers",
        "      responses:",
        '        "200":',
        "          description: ok",
        "          content:",
        "            application/json:",
        "              schema:",
        "                type: object",
        "                required: [nickname]",
        "                properties:",
        '                  nickname: { type: ["integer", "null"] }',
        "",
      ].join("\n"),
    );
    const report = checkContractCompatibility(base, target);
    expect(report.evaluations[0]?.classification).not.toBe("backward-safe");
  });

  // Spec: docs/en/tool-contracts.md:182 ("whatever cannot be proven returns unknown").
  // Suspected production files: packages/contracts/src/schema-shape.ts:64-65,
  // packages/contracts/src/type-compat.ts:63 (`if (a === b) return EQUAL_TYPES` runs before !JSON_TYPES.has check).
  it("GAP: [POLY-CON-02] Property $ref target change (#/$defs/CustomerV1 -> BillingV2) must not silently claim backward-safe", () => {
    const base = discoverJsonSchemaContracts(
      WS,
      "envelope.schema.json",
      JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "Envelope",
        type: "object",
        required: ["payload"],
        properties: { payload: { $ref: "#/$defs/CustomerV1" } },
        $defs: {
          CustomerV1: { type: "object", properties: { name: { type: "string" } } },
          BillingV2: { type: "object", properties: { amount: { type: "integer" } } },
        },
      }),
    );
    const target = discoverJsonSchemaContracts(
      WS,
      "envelope.schema.json",
      JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "Envelope",
        type: "object",
        required: ["payload"],
        properties: { payload: { $ref: "#/$defs/BillingV2" } },
        $defs: {
          CustomerV1: { type: "object", properties: { name: { type: "string" } } },
          BillingV2: { type: "object", properties: { amount: { type: "integer" } } },
        },
      }),
    );
    const report = checkContractCompatibility(base, target);
    expect(report.evaluations[0]?.classification).not.toBe("backward-safe");
  });

  // Spec: CHANGELOG.md:22 ("Still open: ... nested response objects in OpenAPI drift") &
  // docs/en/tool-contracts.md:182 ("whatever cannot be proven returns unknown with a rationale").
  // Suspected production files: packages/contracts/src/schema-shape.ts:58-68, packages/contracts/src/compat-responses.ts:111-120.
  it("GAP: [POLY-CON-03] Breaking change inside nested OpenAPI response object must report breaking_candidate or unknown, never silent backward-safe", () => {
    const base = discoverOpenApiContracts(
      WS,
      "nested-v1.yaml",
      [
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
        "                    type: object",
        "                    required: [zip]",
        "                    properties: { zip: { type: string } }",
        "",
      ].join("\n"),
    );
    const target = discoverOpenApiContracts(
      WS,
      "nested-v2.yaml",
      [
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
        "                    type: object",
        "                    properties: {}",
        "",
      ].join("\n"),
    );
    const report = checkContractCompatibility(base, target);
    expect(report.evaluations[0]?.classification).not.toBe("backward-safe");
  });

  // Spec: raw/context-inject/standards/openapi-openapis-org-3.1.0.md §Definitions:
  // "The OpenAPI document MUST contain at least one paths field, a components field or a webhooks field."
  // Suspected production file: packages/contracts/src/openapi-discovery.ts:120-126.
  it("GAP: [POLY-CON-04] OpenAPI 3.1.0 webhooks-only document must not throw contracts/spec-invalid requiring paths", () => {
    const webhooksOnly = [
      'openapi: "3.1.0"',
      "info: { title: WebhooksOnly, version: '1.0.0' }",
      "webhooks:",
      "  orderShipped:",
      "    post:",
      "      operationId: onOrderShipped",
      "      responses:",
      '        "200": { description: ack }',
      "",
    ].join("\n");
    expect(() => discoverOpenApiContracts(WS, "webhooks.yaml", webhooksOnly)).not.toThrow();
  });
});
