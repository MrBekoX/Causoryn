import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { contractIndexingPort } from "../src/index.js";
import type {
  ContractIndexInput,
  ContractIndexResult,
  ContractIndexSourceFile,
  ContractIndexSpecFile,
  ContractIndexSymbol,
} from "@causoryn/domain/ports";

import { hashOf } from "./helpers/index-inputs.js";

/**
 * Index-time contract discovery (WP7b, CD3): the pure port implementation that the
 * indexing pipeline calls with inventory text. Evidence: TŞ v2.1 §11 (verified only for an
 * exact route, topic identity or table name; similarity stays heuristic), §8 (determinism,
 * every verified edge carries evidence).
 */

const FIXTURE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "examples",
  "fixture-contract-drift",
);

/** User-profile-looking paths a hostile spec may embed; built at runtime so the sources carry no such literal. */
const WINDOWS_PROFILE_PATH = ["C:", "Users", "victim", "secret"].join("\\");
const POSIX_PROFILE_PATH = ["", "home", "victim", "work"].join("/");

function readFixture(relativePath: string): string {
  return readFileSync(path.join(FIXTURE_ROOT, relativePath), "utf8");
}

function spec(relativePath: string, text = readFixture(relativePath)): ContractIndexSpecFile {
  return { relativePath, text, contentHash: hashOf(relativePath) };
}

function source(relativePath: string, text = readFixture(relativePath)): ContractIndexSourceFile {
  return { relativePath, text, contentHash: hashOf(relativePath) };
}

/** Span of the declaration that starts at the line containing `needle` and ends at the next column-0 `}`. */
function symbolIn(
  kind: "Function" | "Method" | "Handler" | "File",
  qualifiedName: string,
  relativePath: string,
  text: string,
  needle?: string,
): ContractIndexSymbol {
  const lines = text.split(/\r?\n/);
  if (needle === undefined) {
    return { ref: { kind, qualifiedName, relativePath }, startLine: 1, endLine: lines.length };
  }
  const start = lines.findIndex((line) => line.includes(needle));
  if (start === -1) throw new Error(`needle not found: ${needle}`);
  let end = start;
  while (end < lines.length && !/^\s{0,2}\}/u.test(lines[end] ?? "")) end += 1;
  return { ref: { kind, qualifiedName, relativePath }, startLine: start + 1, endLine: end + 1 };
}

const ORDERS_SERVICE = "src/services/orders-service.ts";
const BILLING_SERVICE = "src/services/billing-service.ts";
const ORDER_REPOSITORY = "src/repositories/order-repository.ts";

const GRAPHQL_SDL = [
  "type Query {",
  "  order(id: ID!): Order",
  "}",
  "type Order {",
  "  id: ID!",
  "}",
  "",
].join("\n");

function fixtureInput(overrides: Partial<ContractIndexInput> = {}): ContractIndexInput {
  const ordersText = readFixture(ORDERS_SERVICE);
  const repoText = readFixture(ORDER_REPOSITORY);
  const billingText = readFixture(BILLING_SERVICE);
  return {
    workspaceId: "ws-contracts",
    specFiles: [
      spec("openapi.yaml"),
      spec("asyncapi.yaml"),
      spec("db/001_create_orders.sql"),
      spec("schemas/order-created.schema.json"),
      spec("contracts/order-created.proto"),
      spec("api/schema.graphql", GRAPHQL_SDL),
    ],
    sourceFiles: [source(ORDERS_SERVICE, ordersText), source(ORDER_REPOSITORY, repoText), source(BILLING_SERVICE, billingText)],
    symbols: [
      symbolIn("File", ORDERS_SERVICE, ORDERS_SERVICE, ordersText),
      symbolIn("Function", "registerOrdersApi", ORDERS_SERVICE, ordersText, "export function registerOrdersApi"),
      symbolIn("File", ORDER_REPOSITORY, ORDER_REPOSITORY, repoText),
      symbolIn("Method", "OrderRepository.insert", ORDER_REPOSITORY, repoText, "  insert("),
      symbolIn("File", BILLING_SERVICE, BILLING_SERVICE, billingText),
      symbolIn("Method", "BillingService.totalFor", BILLING_SERVICE, billingText, "  totalFor("),
    ],
    ...overrides,
  };
}

function run(input: ContractIndexInput = fixtureInput()): ContractIndexResult {
  return contractIndexingPort.indexContracts(input);
}

function edgeBetween(result: ContractIndexResult, fromName: string, toName: string) {
  const edge = result.edges.find(
    (entry) => entry.from.qualifiedName === fromName && entry.to.qualifiedName === toName,
  );
  expect(edge, `edge ${fromName} -> ${toName}`).toBeDefined();
  return edge as NonNullable<typeof edge>;
}

describe("contract index — discovery over every spec format", () => {
  it("turns OpenAPI, AsyncAPI, SQL, JSON Schema, Protobuf and GraphQL specs into contract nodes", () => {
    const result = run();
    const bySource = new Map<string, number>();
    for (const node of result.nodes) {
      const sourceKind = String(node.attributes?.["sourceKind"]);
      bySource.set(sourceKind, (bySource.get(sourceKind) ?? 0) + 1);
    }
    for (const sourceKind of ["openapi", "asyncapi", "sql", "json-schema", "protobuf", "graphql"]) {
      expect(bySource.get(sourceKind) ?? 0, sourceKind).toBeGreaterThan(0);
    }
    for (const node of result.nodes) {
      expect(["ApiContract", "EventContract", "SchemaContract"]).toContain(node.kind);
      // The node is anchored on its spec file with the inventory hash, never on code.
      expect(node.relativePath).toBeDefined();
      expect(node.location?.relativePath).toBe(node.relativePath);
      expect(node.location?.sourceHash).toBe(hashOf(node.relativePath as string));
      expect(node.location?.startLine).toBeGreaterThanOrEqual(1);
    }
    // Nothing that degrades the snapshot. The fixture proto declares a `map<...>` field the
    // simplified proto parser cannot type: that partial-coverage hint is a NOTE (fixed text, code
    // and line only; it must not demote the whole snapshot to partial), not a diagnostic.
    expect(result.diagnostics).toEqual([]);
    expect(result.notes.map((entry) => `${entry.relativePath}:${entry.code}`)).toEqual([
      "contracts/order-created.proto:contracts/protobuf-unknown-field",
    ]);
    expect(result.notes[0]?.message).not.toContain("metadata");
    expect(result.stats.specFilesParsed).toBe(6);
    expect(result.stats.truncated).toBe(false);
  });

  it("links producer and consumer code to contracts with the request-time labels", () => {
    const result = run();

    // exact route + method -> verified PRODUCES from the enclosing function
    const route = edgeBetween(result, "registerOrdersApi", "createOrder");
    expect(route.kind).toBe("PRODUCES_CONTRACT");
    expect(route.resolution).toBe("verified");
    expect(route.from.kind).toBe("Function");

    // exact topic identity in the right direction -> verified
    const publish = edgeBetween(result, "registerOrdersApi", "order-created-v1#publish");
    expect(publish.kind).toBe("PRODUCES_CONTRACT");
    expect(publish.resolution).toBe("verified");
    const subscribe = edgeBetween(result, "registerOrdersApi", "billing.invoice-created#subscribe");
    expect(subscribe.kind).toBe("CONSUMES_CONTRACT");
    expect(subscribe.resolution).toBe("verified");

    // exact table name -> verified CONSUMES; upper-case spelling stays heuristic
    const insert = edgeBetween(result, "OrderRepository.insert", "table:orders");
    expect(insert.kind).toBe("CONSUMES_CONTRACT");
    expect(insert.resolution).toBe("verified");
    const select = edgeBetween(result, "BillingService.totalFor", "table:orders");
    expect(select.kind).toBe("CONSUMES_CONTRACT");
    expect(select.resolution).toBe("heuristic");
  });

  it("carries code and spec evidence on every edge, with inventory hashes and relative paths only", () => {
    const result = run();
    expect(result.edges.length).toBeGreaterThan(0);
    for (const edge of result.edges) {
      const evidence = edge.evidence ?? [];
      expect(evidence.length, `${edge.kind} ${edge.from.qualifiedName}`).toBe(2);
      for (const item of evidence) {
        expect(item.kind).toBe("contract-match");
        expect(item.span?.sourceHash).toBe(hashOf(item.span?.relativePath as string));
        expect(item.analyzerId).toBe(contractIndexingPort.analyzerId);
        expect(item.rationale.length).toBeGreaterThan(0);
      }
      expect(evidence[0]?.span?.relativePath).toBe(edge.from.relativePath);
      expect(evidence[1]?.span?.relativePath).toBe(edge.to.relativePath);
    }
  });

  it("falls back to the file node when no enclosing symbol covers the anchor line", () => {
    const ordersText = readFixture(ORDERS_SERVICE);
    const result = run(
      fixtureInput({
        symbols: [symbolIn("File", ORDERS_SERVICE, ORDERS_SERVICE, ordersText)],
      }),
    );
    const edge = edgeBetween(result, ORDERS_SERVICE, "createOrder");
    expect(edge.from.kind).toBe("File");
    expect(edge.resolution).toBe("verified");
  });
});

describe("contract index — precision guards", () => {
  it("does not treat package.json, tsconfig or plain YAML as contract specs", () => {
    const result = run(
      fixtureInput({
        specFiles: [
          spec("package.json", '{ "name": "demo", "type": "module", "version": "1.0.0" }\n'),
          spec("tsconfig.json", '{ "compilerOptions": { "strict": true } }\n'),
          spec("ci/workflow.yml", "name: ci\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n"),
          spec("compose.yaml", "services:\n  db:\n    image: postgres\n"),
        ],
      }),
    );
    expect(result.nodes).toEqual([]);
    expect(result.edges).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(result.notes).toEqual([]);
    expect(result.stats.specFilesParsed).toBe(0);
    // No contract, so the source files are not even scanned for anchors.
    expect(result.stats.anchors).toBe(0);
  });

  it("skips test files as producers and consumers", () => {
    const publishText = 'bus.publish("order-created-v1", {});\n';
    const result = run(
      fixtureInput({
        sourceFiles: [source("src/orders.test.ts", publishText), source("tests/helper.ts", publishText)],
        symbols: [
          symbolIn("File", "src/orders.test.ts", "src/orders.test.ts", publishText),
          symbolIn("File", "tests/helper.ts", "tests/helper.ts", publishText),
        ],
      }),
    );
    expect(result.edges).toEqual([]);
    expect(result.nodes.length).toBeGreaterThan(0);
  });

  it("ignores a Python import line as a table access and keeps prose without a SQL keyword heuristic", () => {
    const pythonText = "from orders import Order\n";
    // A string that mentions the table in prose is code, so it is kept (heuristic); the same words in
    // a comment line are documentation and produce no anchor at all (comment masking, review C2).
    const proseText = 'NOTE = "data comes from orders nightly"\n';
    const commentText = "# data comes from orders nightly\n";
    const result = run(
      fixtureInput({
        sourceFiles: [
          source("app/models.py", pythonText),
          source("app/notes.py", proseText),
          source("app/comment.py", commentText),
        ],
        symbols: [
          symbolIn("File", "app/models.py", "app/models.py", pythonText),
          symbolIn("File", "app/notes.py", "app/notes.py", proseText),
          symbolIn("File", "app/comment.py", "app/comment.py", commentText),
        ],
      }),
    );
    expect(result.edges.some((edge) => edge.from.qualifiedName === "app/models.py")).toBe(false);
    expect(result.edges.some((edge) => edge.from.qualifiedName === "app/comment.py")).toBe(false);
    const prose = result.edges.find((edge) => edge.from.qualifiedName === "app/notes.py");
    expect(prose?.resolution).toBe("heuristic");
  });
});

describe("contract index — malformed specs and diagnostics", () => {
  it("turns a malformed spec into a fixed diagnostic and still indexes the other specs", () => {
    const logged: string[] = [];
    const result = run(
      fixtureInput({
        specFiles: [
          spec("openapi.yaml"),
          spec("broken/openapi.yaml", `openapi: 3.1.0\npaths: [\n  - ${WINDOWS_PROFILE_PATH}\n`),
          spec("broken/bad.json", '{ "$schema": "https://json-schema.org/draft/2020-12/schema", '),
        ],
        logRaw: (message) => logged.push(message),
      }),
    );
    expect(result.nodes.some((node) => node.qualifiedName === "createOrder")).toBe(true);
    const codes = result.diagnostics.map((entry) => `${entry.relativePath}:${entry.code}`).sort();
    expect(codes).toEqual([
      "broken/bad.json:contracts/spec-json-invalid",
      "broken/openapi.yaml:contracts/spec-yaml-invalid",
    ]);
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.line).toBeGreaterThanOrEqual(1);
      expect(diagnostic.message).toMatch(/^The spec file could not be parsed/u);
    }
    // No raw parser text and no path-like payload in the structured output.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("victim");
    expect(serialized).not.toContain("C:\\\\Users");
    // The raw detail only goes to the stderr sink.
    expect(logged.length).toBe(2);
    expect(logged.every((entry) => entry.includes("broken/"))).toBe(true);
  });

  it("never throws for hostile spec content", () => {
    const deep = `${"[".repeat(5000)}${"]".repeat(5000)}`;
    const alias = ["a: &a [x, x, x, x]", "b: &b [*a, *a, *a, *a]", "c: &c [*b, *b, *b, *b]", "d: [*c, *c, *c, *c]"].join("\n");
    const result = run(
      fixtureInput({
        specFiles: [
          spec("hostile/deep.json", `{"$schema":"https://json-schema.org/draft/2020-12/schema","x":${deep}}`),
          spec("hostile/alias.yaml", `openapi: 3.1.0\n${alias}\npaths: {}\n`),
          spec("hostile/empty.proto", ""),
        ],
      }),
    );
    expect(Array.isArray(result.diagnostics)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/[A-Za-z]:\\\\/u);
  });
});

describe("contract index — caps and truncation", () => {
  it("keeps verified edges first and reports one truncation diagnostic last", () => {
    const full = run();
    const verified = full.edges.filter((edge) => edge.resolution === "verified").length;
    expect(verified).toBeGreaterThanOrEqual(5);
    expect(full.edges.some((edge) => edge.resolution === "heuristic")).toBe(true);

    const capped = run(fixtureInput({ limits: { maxEdges: verified - 1 } }));
    expect(capped.edges).toHaveLength(verified - 1);
    expect(capped.edges.every((edge) => edge.resolution === "verified")).toBe(true);
    expect(capped.stats.truncated).toBe(true);
    const truncation = capped.diagnostics.filter((entry) => entry.code === "contracts/index-truncated");
    expect(truncation).toHaveLength(1);
    expect(capped.diagnostics.at(-1)?.code).toBe("contracts/index-truncated");
    expect(truncation[0]?.message).toContain("edges");
  });

  it("caps contract nodes deterministically and drops edges to dropped contracts", () => {
    const capped = run(fixtureInput({ limits: { maxContracts: 3 } }));
    expect(capped.nodes).toHaveLength(3);
    const kept = new Set(capped.nodes.map((node) => `${node.kind}|${node.qualifiedName}|${node.relativePath}`));
    for (const edge of capped.edges) {
      expect(kept.has(`${edge.to.kind}|${edge.to.qualifiedName}|${edge.to.relativePath}`)).toBe(true);
    }
    expect(capped.diagnostics.at(-1)?.code).toBe("contracts/index-truncated");
    expect(capped.diagnostics.at(-1)?.message).toContain("contracts");
    // The same cap keeps the same contracts.
    expect(JSON.stringify(run(fixtureInput({ limits: { maxContracts: 3 } })))).toBe(JSON.stringify(capped));
  });

  it("caps the number of parsed spec files, in path order", () => {
    const capped = run(fixtureInput({ limits: { maxSpecFiles: 2 } }));
    expect(capped.stats.specFilesParsed).toBe(2);
    expect(capped.stats.truncated).toBe(true);
    const paths = new Set(capped.nodes.map((node) => node.relativePath));
    expect([...paths].sort()).toEqual(["api/schema.graphql", "asyncapi.yaml"]);
    expect(capped.diagnostics.at(-1)?.code).toBe("contracts/index-truncated");
    expect(capped.diagnostics.at(-1)?.message).toContain("spec files");
  });

  it("caps the total parsed spec bytes", () => {
    const capped = run(fixtureInput({ limits: { maxSpecBytes: 400 } }));
    expect(capped.stats.truncated).toBe(true);
    expect(capped.diagnostics.at(-1)?.code).toBe("contracts/index-truncated");
    expect(capped.diagnostics.at(-1)?.message).toContain("spec bytes");
  });

  it("adds no truncation diagnostic when nothing was cut", () => {
    const result = run();
    expect(result.diagnostics.some((entry) => entry.code === "contracts/index-truncated")).toBe(false);
  });

  it("bounds the length of every string a hostile spec can copy into node attributes", () => {
    const huge = "p".repeat(5000);
    const result = run(
      fixtureInput({
        specFiles: [
          spec(
            "schemas/huge.schema.json",
            JSON.stringify({
              $schema: "https://json-schema.org/draft/2020-12/schema",
              title: "Huge",
              type: "object",
              required: [huge],
              properties: { [huge]: { type: huge } },
            }),
          ),
        ],
      }),
    );
    expect(result.nodes.length).toBeGreaterThan(0);
    const longest = (value: unknown): number => {
      if (typeof value === "string") return value.length;
      if (Array.isArray(value)) return Math.max(0, ...value.map(longest));
      if (value !== null && typeof value === "object") {
        return Math.max(0, ...Object.values(value).map(longest));
      }
      return 0;
    };
    for (const node of result.nodes) {
      expect(longest(node.attributes), `${node.qualifiedName} attributes`).toBeLessThanOrEqual(512);
    }
  });
});

describe("contract index — determinism", () => {
  it("returns byte-identical output for the same input, whatever the input order", () => {
    const base = fixtureInput();
    const reversed: ContractIndexInput = {
      ...base,
      specFiles: [...base.specFiles].reverse(),
      sourceFiles: [...base.sourceFiles].reverse(),
      symbols: [...base.symbols].reverse(),
    };
    const first = JSON.stringify(run(base));
    expect(JSON.stringify(run(base))).toBe(first);
    expect(JSON.stringify(run(reversed))).toBe(first);
  });

  it("never carries an absolute path, even when a spec embeds one", () => {
    const result = run(
      fixtureInput({
        specFiles: [
          spec(
            "openapi.yaml",
            [
              "openapi: 3.1.0",
              "info:",
              `  title: see ${WINDOWS_PROFILE_PATH} and ${POSIX_PROFILE_PATH}`,
              "  version: 1.0.0",
              "paths:",
              "  /orders:",
              "    post:",
              "      operationId: createOrder",
              "      responses:",
              `        "201": { description: "${POSIX_PROFILE_PATH}/created" }`,
              "",
            ].join("\n"),
          ),
        ],
      }),
    );
    expect(result.nodes.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(POSIX_PROFILE_PATH);
    expect(serialized).not.toContain("Users");
  });
});
