import { describe, expect, it } from "vitest";

import { replaceControlCharacters } from "../src/contract-index-names.js";
import { looksLikeContractSpec } from "../src/contract-spec-select.js";
import { OPENAPI_ORDERS, indexOf, sourceFile, specFile } from "./helpers/index-inputs.js";

/**
 * Index-boundary behaviour of the contract layer (WP7b review C5, C7, SEC-3): specs that yield
 * nothing are visible, and spec-derived identity strings are bounded and printable.
 */

const OPENAPI_NO_OPERATIONS = "openapi: 3.1.0\ninfo: { title: t, version: '1' }\npaths: {}\n";

const OPENAPI_QUOTED_KEYS = [
  "{",
  '  "openapi": "3.1.0",',
  '  "info": { "title": "t", "version": "1" },',
  '  "paths": { "/ping": { "get": { "operationId": "ping", "responses": { "200": { "description": "ok" } } } } }',
  "}",
  "",
].join("\n");

const ASYNCAPI_JSON =
  '{"asyncapi":"2.6.0","info":{"title":"t","version":"1"},"channels":{"ping-topic":{"publish":{"operationId":"pingPublished","message":{"payload":{"type":"object"}}}}}}';

function openapiWithOperationId(operationId: string): string {
  return [
    "openapi: 3.1.0",
    "info: { title: t, version: '1' }",
    "paths:",
    "  /x:",
    "    get:",
    `      operationId: ${operationId}`,
    "      responses:",
    '        "200": { description: ok }',
    "",
  ].join("\n");
}

describe("a spec that yields no contract is reported as a note (C5)", () => {
  it("adds contracts/spec-no-contracts for an OpenAPI document without operations", () => {
    const result = indexOf({ specs: [specFile("api/openapi.yaml", OPENAPI_NO_OPERATIONS)] });
    expect(result.nodes).toEqual([]);
    const note = result.notes.find((entry) => entry.code === "contracts/spec-no-contracts");
    expect(note?.relativePath).toBe("api/openapi.yaml");
    expect(note?.line).toBeGreaterThanOrEqual(1);
    expect(note?.message).not.toContain("api/openapi.yaml");
  });

  it("adds no such note for a spec that produced contracts, and none for a spec that failed to parse", () => {
    const ok = indexOf({ specs: [specFile("api/openapi.yaml", OPENAPI_ORDERS)] });
    expect(ok.notes.map((entry) => entry.code)).not.toContain("contracts/spec-no-contracts");
    const broken = indexOf({ specs: [specFile("api/openapi.yaml", "openapi: 3.1.0\npaths: [\n  - /orders\n")] });
    expect(broken.diagnostics.map((entry) => entry.code)).toEqual(["contracts/spec-yaml-invalid"]);
    expect(broken.notes.map((entry) => entry.code)).not.toContain("contracts/spec-no-contracts");
  });
});

describe("quoted and JSON-formatted specs are recognised (C5)", () => {
  it("accepts a YAML OpenAPI document written with quoted keys", () => {
    expect(looksLikeContractSpec("api/openapi.yaml", OPENAPI_QUOTED_KEYS)).toBe(true);
    const result = indexOf({ specs: [specFile("api/openapi.yaml", OPENAPI_QUOTED_KEYS)] });
    expect(result.nodes.map((node) => `${node.kind}:${node.qualifiedName}`)).toEqual(["ApiContract:ping"]);
  });

  it("routes a .json file with a root openapi key to the OpenAPI reader", () => {
    expect(looksLikeContractSpec("api/openapi.json", OPENAPI_QUOTED_KEYS)).toBe(true);
    const result = indexOf({ specs: [specFile("api/openapi.json", OPENAPI_QUOTED_KEYS)] });
    expect(result.nodes.map((node) => `${node.kind}:${node.qualifiedName}`)).toEqual(["ApiContract:ping"]);
    expect(result.diagnostics).toEqual([]);
  });

  it("routes a .json file with a root asyncapi key to the AsyncAPI reader", () => {
    const result = indexOf({ specs: [specFile("events/asyncapi.json", ASYNCAPI_JSON)] });
    expect(result.nodes.map((node) => node.kind)).toEqual(["EventContract"]);
  });

  it("still ignores ordinary JSON such as package.json", () => {
    expect(looksLikeContractSpec("package.json", '{ "name": "demo", "version": "1.0.0" }')).toBe(false);
    expect(looksLikeContractSpec("tsconfig.json", '{ "compilerOptions": { "strict": true } }')).toBe(false);
  });
});

describe("contract identity is bounded and printable (C7, SEC-3)", () => {
  it("skips a contract whose qualified name is longer than 512 characters, with a note, and keeps the others", () => {
    const longName = "a".repeat(600);
    const specs = [
      specFile("api/long.yaml", openapiWithOperationId(longName)),
      specFile("api/ok.yaml", openapiWithOperationId("shortName")),
    ];
    const result = indexOf({ specs });
    expect(result.nodes.map((node) => node.qualifiedName)).toEqual(["shortName"]);
    const note = result.notes.find((entry) => entry.code === "contracts/name-too-long");
    expect(note?.relativePath).toBe("api/long.yaml");
    expect(JSON.stringify(result)).not.toContain(longName);
  });

  it("keeps a name of exactly 512 characters", () => {
    const name = "b".repeat(512);
    const result = indexOf({ specs: [specFile("api/edge.yaml", openapiWithOperationId(name))] });
    expect(result.nodes.map((node) => node.qualifiedName)).toEqual([name]);
    expect(result.notes.map((entry) => entry.code)).not.toContain("contracts/name-too-long");
  });

  it("uses the same printable name for the node and for the edge that points to it", () => {
    // YAML double-quoted escapes: a line feed, a NUL and the C1 control U+0085 inside the operationId.
    const spec = openapiWithOperationId('"line1\\nline2\\x00\\x85end"');
    const result = indexOf({
      specs: [specFile("api/ctl.yaml", spec)],
      sources: [sourceFile("src/a.ts", 'function h() { app.get("/x", h); }\n')],
    });
    const expected = "line1�line2��end";
    expect(result.nodes.map((node) => node.qualifiedName)).toEqual([expected]);
    expect(result.edges).toHaveLength(1);
    const node = result.nodes[0];
    expect(result.edges[0]?.to).toEqual({
      kind: node?.kind,
      qualifiedName: expected,
      relativePath: node?.relativePath,
    });
  });

  it("keeps one node per identity when two names of one spec differ only by control characters", () => {
    const spec = [
      "openapi: 3.1.0",
      "info: { title: t, version: '1' }",
      "paths:",
      "  /a:",
      "    get:",
      '      operationId: "same\\x01name"',
      '      responses: { "200": { description: ok } }',
      "  /b:",
      "    get:",
      '      operationId: "same\\x02name"',
      '      responses: { "200": { description: ok } }',
      "",
    ].join("\n");
    const result = indexOf({ specs: [specFile("api/dup.yaml", spec)] });
    expect(result.nodes.map((node) => node.qualifiedName)).toEqual(["same�name"]);
    expect(result.notes.map((entry) => entry.code)).toContain("contracts/name-collision");
  });

  it("gives two spec files the same printable name as two distinct identities (the path is part of it)", () => {
    const result = indexOf({
      specs: [
        specFile("api/a.yaml", openapiWithOperationId('"same\\x01name"')),
        specFile("api/b.yaml", openapiWithOperationId('"same\\x02name"')),
      ],
    });
    expect(result.nodes.map((node) => node.qualifiedName)).toEqual(["same�name", "same�name"]);
    expect(new Set(result.nodes.map((node) => node.relativePath)).size).toBe(2);
    expect(result.notes.map((entry) => entry.code)).not.toContain("contracts/name-collision");
  });

  it("replaceControlCharacters maps C0, DEL, C1 and the Unicode line separators to U+FFFD", () => {
    const separators = `${String.fromCodePoint(0x2028)}${String.fromCodePoint(0x2029)}`;
    expect(replaceControlCharacters(`a\u0000b\u001fc\u007fd\u0085e\u009ff${separators}g`)).toBe(
      "a�b�c�d�e�f��g",
    );
    expect(replaceControlCharacters("plain text with unicode ünï ✓ and \t is also a control")).toBe(
      "plain text with unicode ünï ✓ and � is also a control",
    );
  });
});
