import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ContractDiscoveryError,
  discoverAsyncApiContracts,
  discoverContractsFromTexts,
  discoverJsonSchemaContracts,
  discoverOpenApiContracts,
  parseStructuredSpec,
  parseYamlDocument,
} from "../src/index.js";
import { convertSpecDocument } from "../src/parse-safety.js";
import { compareContractCandidates } from "../src/order.js";

/** Counts every YAML/JSON parse the discovery makes (the real parser still runs). */
const parses = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/yaml-document.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/yaml-document.js")>();
  return {
    ...actual,
    parseYamlDocument: (text: string) => {
      parses.count += 1;
      return actual.parseYamlDocument(text);
    },
  };
});

/**
 * WP7b review R2-SEC-2: the discovery sniff parses a YAML/JSON spec to find its root key, and the
 * reader it picks used to parse the same text a second time. The sniff now hands its parse on
 * (`prepared`), so each spec file is parsed once. The output must not change.
 */

const OPENAPI = [
  "openapi: 3.1.0",
  "paths:",
  "  /orders/{id}:",
  "    get: { operationId: getOrder, responses: { '200': { description: ok } } }",
  "",
].join("\n");

const ASYNCAPI = [
  "asyncapi: 2.6.0",
  "info: { title: Orders, version: '1.0.0' }",
  "channels:",
  "  order-created-v1:",
  "    publish:",
  "      operationId: orderCreated",
  "      message:",
  "        payload: { type: object, properties: { id: { type: string } } }",
  "",
].join("\n");

const JSON_SCHEMA_YAML = [
  "$schema: https://json-schema.org/draft/2020-12/schema",
  "title: Order",
  "type: object",
  "properties:",
  "  id: { type: string }",
  "",
].join("\n");

const OPENAPI_JSON = JSON.stringify({
  openapi: "3.1.0",
  paths: { "/orders": { post: { operationId: "createOrder", responses: { "201": { description: "ok" } } } } },
});

const ASYNCAPI_JSON = JSON.stringify({
  asyncapi: "2.6.0",
  info: { title: "t", version: "1" },
  channels: { "t.1": { subscribe: { operationId: "onT", message: { payload: { type: "object" } } } } },
});

const SCHEMA_JSON = JSON.stringify({ $schema: "http://json-schema.org/draft-07/schema#", title: "Thing", type: "object" });

function canonical<T extends { contractId: string }>(contracts: readonly T[]): string {
  return JSON.stringify([...contracts].sort((a, b) => a.contractId.localeCompare(b.contractId)));
}

describe("a spec file is parsed once by the discovery (R2-SEC-2)", () => {
  it("gives the same contracts as the reader that parses the text itself", () => {
    const cases: Array<{ path: string; text: string; direct: () => { contracts: readonly { contractId: string }[] } }> = [
      { path: "api/openapi.yaml", text: OPENAPI, direct: () => discoverOpenApiContracts("ws", "api/openapi.yaml", OPENAPI) },
      { path: "api/events.yml", text: ASYNCAPI, direct: () => discoverAsyncApiContracts("ws", "api/events.yml", ASYNCAPI) },
      { path: "api/order.yaml", text: JSON_SCHEMA_YAML, direct: () => discoverJsonSchemaContracts("ws", "api/order.yaml", JSON_SCHEMA_YAML) },
      { path: "api/openapi.json", text: OPENAPI_JSON, direct: () => discoverOpenApiContracts("ws", "api/openapi.json", OPENAPI_JSON) },
      { path: "api/events.json", text: ASYNCAPI_JSON, direct: () => discoverAsyncApiContracts("ws", "api/events.json", ASYNCAPI_JSON) },
    ];
    for (const entry of cases) {
      const shared = discoverContractsFromTexts("ws", [{ relativePath: entry.path, text: entry.text }]);
      const direct = entry.direct();
      expect(shared.contracts.length, entry.path).toBeGreaterThan(0);
      expect(canonical(shared.contracts), entry.path).toBe(canonical(direct.contracts));
    }
    // A plain JSON Schema file is not sniffed (no openapi/asyncapi marker): the reader parses it.
    const plain = discoverContractsFromTexts("ws", [{ relativePath: "api/thing.schema.json", text: SCHEMA_JSON }]);
    expect(canonical(plain.contracts)).toBe(canonical(discoverJsonSchemaContracts("ws", "api/thing.schema.json", SCHEMA_JSON).contracts));
    // Candidates of several files stay in the canonical order.
    const many = discoverContractsFromTexts("ws", [
      { relativePath: "b/events.yml", text: ASYNCAPI },
      { relativePath: "a/openapi.yaml", text: OPENAPI },
    ]).contracts;
    expect(JSON.stringify(many)).toBe(JSON.stringify([...many].sort(compareContractCandidates)));
  });

  it("does not parse again when it is handed the parse of the same text", () => {
    const document = parseYamlDocument(OPENAPI);
    const marker = { openapi: "3.1.0", paths: {}, marker: "from-the-prepared-parse" };
    const spec = parseStructuredSpec("api/openapi.yaml", OPENAPI, { prepared: { text: OPENAPI, document, root: marker } });
    expect(spec.root).toBe(marker);
    // The same options with ANOTHER text are ignored: that text is parsed for real.
    const other = parseStructuredSpec("api/other.yaml", "openapi: 3.0.0\npaths: {}\n", {
      prepared: { text: OPENAPI, document, root: marker },
    });
    expect(other.root["openapi"]).toBe("3.0.0");
    expect(other.root).not.toBe(marker);
    // And the prepared root is the one a real parse of that text produces.
    expect(JSON.stringify(convertSpecDocument(document))).toBe(JSON.stringify(parseStructuredSpec("x.yaml", OPENAPI).root));
  });

  it("still rejects a broken spec with the same error code", () => {
    const broken = "openapi: 3.1.0\npaths:\n  /a: [unclosed\n";
    expect(() => discoverContractsFromTexts("ws", [{ relativePath: "api/broken.yaml", text: broken }])).toThrow(
      ContractDiscoveryError,
    );
    try {
      discoverContractsFromTexts("ws", [{ relativePath: "api/broken.yaml", text: broken }]);
    } catch (error) {
      expect((error as ContractDiscoveryError).code).toBe("contracts/spec-yaml-invalid");
    }
  });
});

describe("every spec file is parsed exactly once per run (R3-SEC-1)", () => {
  beforeEach(() => {
    parses.count = 0;
  });

  const BROKEN_JSON_WITH_MARKER = '{"openapi": "3.0.0", "paths": {}, "late": [1, 2, 3';
  const ARRAY_ROOT_WITH_MARKER = JSON.stringify([{ openapi: "3.0.0" }, { openapi: "3.1.0" }]);

  function outcome(relativePath: string, text: string): string {
    try {
      const result = discoverContractsFromTexts("ws", [{ relativePath, text }]);
      return `ok:${String(result.contracts.length)}`;
    } catch (error) {
      if (error instanceof ContractDiscoveryError) return error.code;
      throw error;
    }
  }

  const ROUTES: Array<{ name: string; path: string; text: string; outcome: string }> = [
      { name: "yaml openapi", path: "a/openapi.yaml", text: OPENAPI, outcome: "ok:1" },
      { name: "yaml asyncapi", path: "a/events.yml", text: ASYNCAPI, outcome: "ok:1" },
      { name: "yaml json-schema", path: "a/order.yaml", text: JSON_SCHEMA_YAML, outcome: "ok:1" },
      { name: "yaml without a spec marker", path: "a/other.yaml", text: "openapiish: 1\nname: x\n", outcome: "ok:0" },
      { name: "yaml syntax error", path: "a/broken.yaml", text: "openapi: 3.1.0\npaths:\n  /a: [unclosed\n", outcome: "contracts/spec-yaml-invalid" },
      { name: "json openapi", path: "a/openapi.json", text: OPENAPI_JSON, outcome: "ok:1" },
      { name: "json asyncapi", path: "a/events.json", text: ASYNCAPI_JSON, outcome: "ok:1" },
      { name: "json schema without a marker", path: "a/thing.schema.json", text: SCHEMA_JSON, outcome: "ok:1" },
      { name: "json with an openapi marker and a syntax error", path: "a/broken.json", text: BROKEN_JSON_WITH_MARKER, outcome: "contracts/spec-json-invalid" },
      { name: "json array root that contains an openapi marker", path: "a/list.json", text: ARRAY_ROOT_WITH_MARKER, outcome: "contracts/spec-invalid" },
  ];

  it.each(ROUTES)("parses once, accepted or rejected: $name", (entry) => {
    expect(outcome(entry.path, entry.text)).toBe(entry.outcome);
    expect(parses.count).toBe(1);
  });

  it("reports a rejected .json file with the code and message its reader gives (byte-identical)", () => {
    const tooDeep = '{"openapi": "3.0.0", "x": ' + "[".repeat(300) + "]".repeat(300) + "}";
    const rejection = (run: () => unknown): ContractDiscoveryError => {
      try {
        run();
      } catch (error) {
        if (error instanceof ContractDiscoveryError) return error;
        throw error;
      }
      throw new Error("expected a rejection");
    };
    for (const [relativePath, text] of [
      ["a/broken.json", BROKEN_JSON_WITH_MARKER],
      ["a/list.json", ARRAY_ROOT_WITH_MARKER],
      ["a/deep.json", tooDeep],
    ] as const) {
      const viaDiscovery = rejection(() => discoverContractsFromTexts("ws", [{ relativePath, text }]));
      const viaReader = rejection(() => discoverJsonSchemaContracts("ws", relativePath, text));
      expect(viaDiscovery.code, relativePath).toBe(viaReader.code);
      expect(viaDiscovery.message, relativePath).toBe(viaReader.message);
    }
  });

  it("parses once per file when several files are discovered together", () => {
    discoverContractsFromTexts("ws", [
      { relativePath: "a/openapi.yaml", text: OPENAPI },
      { relativePath: "b/events.yml", text: ASYNCAPI },
      { relativePath: "c/openapi.json", text: OPENAPI_JSON },
      { relativePath: "d/thing.schema.json", text: SCHEMA_JSON },
    ]);
    expect(parses.count).toBe(4);
  });
});
