import { describe, expect, it } from "vitest";

import {
  ContractDiscoveryError,
  discoverContractsFromTexts,
  discoverGraphqlContracts,
  matchContractEdges,
  type ContractCandidate,
} from "../src/index.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const SDL = [
  '"""A user of the system"""',
  "type User implements Node & Entity {",
  "  id: ID!",
  "  name: String",
  "  posts(first: Int = 10, after: String, filter: PostFilter!): [Post!]!",
  "}",
  "",
  "interface Node { id: ID! }",
  "interface Entity { createdAt: DateTime }",
  "input PostFilter { tag: String, minScore: Int! = 0, owner: ID! }",
  "enum Role { ADMIN USER }",
  "union SearchResult = User | Post",
  "scalar DateTime",
  "type Post { id: ID! title: String }",
  "",
  "type Query {",
  "  user(id: ID!): User",
  "  search(text: String!, limit: Int = 20): [SearchResult!]!",
  "}",
  "type Mutation { createPost(title: String!): Post! }",
  "type Subscription { postAdded: Post! }",
].join("\n");

function find(contracts: readonly ContractCandidate[], qualifiedName: string): ContractCandidate {
  const found = contracts.find((candidate) => candidate.qualifiedName === qualifiedName);
  expect(found, qualifiedName).toBeDefined();
  return found as ContractCandidate;
}

function discover(text: string, relativePath = "schema/api.graphql") {
  return discoverGraphqlContracts("ws", relativePath, text);
}

/* ------------------------------------------------------------------ */
/* Candidates                                                          */
/* ------------------------------------------------------------------ */

describe("discoverGraphqlContracts — type candidates", () => {
  const output = discover(SDL);

  it("object types become SchemaContract candidates with typed, sorted fields and argument lists", () => {
    const user = find(output.contracts, "User");
    expect(user).toMatchObject({
      sourceKind: "graphql",
      nodeKind: "SchemaContract",
      name: "User",
      graphqlKind: "object",
      certainty: "full",
      evidence: { relativePath: "schema/api.graphql", startLine: 2, endLine: 6 },
      requiredPropertyNames: ["id", "posts"],
    });
    expect(user.properties.map((property) => property.name)).toEqual(["&Entity", "&Node", "id", "name", "posts"]);
    expect(user.properties.find((property) => property.name === "id")).toEqual({ name: "id", type: "ID!", required: true });
    expect(user.properties.find((property) => property.name === "&Node")).toEqual({
      name: "&Node",
      type: "implements",
      required: true,
    });
    expect(user.properties.find((property) => property.name === "posts")).toEqual({
      name: "posts",
      type: "[Post!]!",
      required: true,
      arguments: [
        { name: "after", type: "String", required: false },
        { name: "filter", type: "PostFilter!", required: true },
        { name: "first", type: "Int", required: false },
      ],
    });
  });

  it("input fields are required only when non-null without a default", () => {
    const filter = find(output.contracts, "PostFilter");
    expect(filter.graphqlKind).toBe("input");
    expect(filter.properties).toEqual([
      { name: "minScore", type: "Int!", required: false },
      { name: "owner", type: "ID!", required: true },
      { name: "tag", type: "String", required: false },
    ]);
    expect(filter.requiredPropertyNames).toEqual(["owner"]);
  });

  it("interfaces, enums, unions and scalars are candidates with their members", () => {
    expect(find(output.contracts, "Node")).toMatchObject({ graphqlKind: "interface" });
    expect(find(output.contracts, "Role")).toMatchObject({
      graphqlKind: "enum",
      properties: [
        { name: "ADMIN", type: "enum-value", required: true },
        { name: "USER", type: "enum-value", required: true },
      ],
    });
    expect(find(output.contracts, "SearchResult")).toMatchObject({
      graphqlKind: "union",
      properties: [
        { name: "Post", type: "union-member", required: true },
        { name: "User", type: "union-member", required: true },
      ],
    });
    expect(find(output.contracts, "DateTime")).toMatchObject({ graphqlKind: "scalar", properties: [] });
  });

  it("root operation types are not also emitted as object candidates", () => {
    const names = output.contracts.map((candidate) => candidate.qualifiedName);
    expect(names).not.toContain("Query");
    expect(names).not.toContain("Mutation");
    expect(names).not.toContain("Subscription");
  });

  it("is deterministic and independent of the definition order in the file", () => {
    const reordered = SDL.split("\n\n").reverse().join("\n\n");
    const a = discover(SDL);
    const b = discover(reordered);
    expect(a.contracts.map((candidate) => candidate.qualifiedName)).toEqual(
      b.contracts.map((candidate) => candidate.qualifiedName),
    );
    expect(JSON.stringify(discover(SDL))).toBe(JSON.stringify(a));
  });
});

describe("discoverGraphqlContracts — operations", () => {
  const output = discover(SDL);

  it("each root field is an ApiContract with method, route, arguments and result", () => {
    const user = find(output.contracts, "Query.user");
    expect(user).toMatchObject({
      sourceKind: "graphql",
      nodeKind: "ApiContract",
      method: "QUERY",
      route: "user",
      graphqlKind: "operation",
      responseSchemaIds: ["User"],
      responses: [{ status: "data", schemaId: "User", bodyType: "User", resolved: true, properties: [] }],
      properties: [{ name: "id", type: "ID!", required: true }],
      requiredPropertyNames: ["id"],
      evidence: { relativePath: "schema/api.graphql", startLine: 17, endLine: 17 },
    });
    expect(find(output.contracts, "Query.search")).toMatchObject({
      method: "QUERY",
      responses: [{ bodyType: "[SearchResult!]!", schemaId: "SearchResult" }],
      properties: [
        { name: "limit", type: "Int", required: false },
        { name: "text", type: "String!", required: true },
      ],
    });
    expect(find(output.contracts, "Mutation.createPost")).toMatchObject({ method: "MUTATION", route: "createPost" });
    expect(find(output.contracts, "Subscription.postAdded")).toMatchObject({ method: "SUBSCRIPTION", route: "postAdded" });
  });

  it("honours `schema { query: ... }` root type names", () => {
    const text = ["schema { query: RootQuery }", "type RootQuery { a: Int }", "type Query { notARoot: Int }"].join("\n");
    const names = discover(text).contracts.map((candidate) => candidate.qualifiedName);
    expect(names).toEqual(["Query", "RootQuery.a"]);
  });

  it("a multi-line operation field spans its lines", () => {
    const text = ["type Query {", "  items(", "    first: Int", "  ): [Int!]!", "}"].join("\n");
    expect(find(discover(text).contracts, "Query.items").evidence).toMatchObject({ startLine: 2, endLine: 4 });
  });
});

/* ------------------------------------------------------------------ */
/* Extensions, duplicates, diagnostics                                 */
/* ------------------------------------------------------------------ */

describe("discoverGraphqlContracts — extensions and diagnostics", () => {
  it("merges `extend type` into its base definition in the same file", () => {
    const text = ["type User { id: ID! }", "extend type User { nick: String }", "extend type User implements Node"].join("\n");
    const user = find(discover(text).contracts, "User");
    expect(user.certainty).toBe("full");
    expect(user.properties.map((property) => property.name)).toEqual(["&Node", "id", "nick"]);
    expect(user.evidence).toMatchObject({ startLine: 1, endLine: 3 });
  });

  it("an extension without a base is partial and reported", () => {
    const output = discover("extend type User { nick: String }");
    const user = find(output.contracts, "User");
    expect(user.certainty).toBe("partial");
    expect(user.diagnostics.join(" ")).toContain("extension without a base definition");
    expect(output.diagnostics.map((entry) => entry.code)).toContain("contracts/graphql-extension-without-base");
  });

  it("operations declared only by an extension are still operations", () => {
    const output = discover("extend type Query { extra: Int }");
    expect(find(output.contracts, "Query.extra")).toMatchObject({ method: "QUERY", certainty: "full" });
  });

  it("the first of two same-name definitions wins and the duplicate is reported", () => {
    const output = discover("type A { a: Int }\ntype A { b: Int }");
    expect(output.contracts).toHaveLength(1);
    expect(find(output.contracts, "A").properties.map((property) => property.name)).toEqual(["a"]);
    expect(output.diagnostics).toMatchObject([{ code: "contracts/graphql-duplicate-definition", line: 2 }]);
  });

  it("an extension of the wrong kind is ignored and reported", () => {
    const output = discover("enum E { A }\nextend type E { x: Int }");
    expect(find(output.contracts, "E").graphqlKind).toBe("enum");
    expect(output.diagnostics.map((entry) => entry.code)).toContain("contracts/graphql-extension-kind-mismatch");
  });

  it("a repeated member inside one type keeps the first and is reported", () => {
    const output = discover("type A { a: Int, a: String }");
    expect(find(output.contracts, "A").properties).toEqual([{ name: "a", type: "Int", required: false }]);
    expect(output.diagnostics.map((entry) => entry.code)).toContain("contracts/graphql-duplicate-member");
  });

  it("executable definitions are skipped with one diagnostic", () => {
    const output = discover("type A { a: Int }\nquery Q { a }\nfragment F on A { a }");
    expect(output.contracts).toHaveLength(1);
    expect(output.diagnostics).toMatchObject([
      { code: "contracts/graphql-executable-skipped", message: expect.stringContaining("2") },
    ]);
  });

  it("a document without type definitions says so (no silent empty result)", () => {
    expect(discover("# only a comment").diagnostics.map((entry) => entry.code)).toEqual(["contracts/graphql-no-definitions"]);
    expect(discover("query Q { a }").diagnostics.map((entry) => entry.code).sort()).toEqual([
      "contracts/graphql-executable-skipped",
      "contracts/graphql-no-definitions",
    ]);
  });

  it("directive definitions are not contracts and do not produce the no-definitions diagnostic when types exist", () => {
    const output = discover("directive @tag on OBJECT\ntype A { a: Int }");
    expect(output.contracts).toHaveLength(1);
    expect(output.diagnostics).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* Errors and orchestration                                            */
/* ------------------------------------------------------------------ */

describe("discoverGraphqlContracts — errors", () => {
  it("syntax errors are contracts/spec-invalid with the file path and no source text", () => {
    try {
      discover("type A { ZZSECRETZZ: }", "schema/broken.graphql");
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ContractDiscoveryError);
      const failure = error as ContractDiscoveryError;
      expect(failure.code).toBe("contracts/spec-invalid");
      expect(failure.message.startsWith("schema/broken.graphql: ")).toBe(true);
      expect(failure.message).not.toContain("ZZSECRETZZ");
    }
  });

  it("an empty workspaceId is contracts/invalid-input", () => {
    expect(() => discoverGraphqlContracts(" ", "a.graphql", "type A { a: Int }")).toThrowError(
      expect.objectContaining({ code: "contracts/invalid-input" }),
    );
  });

  it("the size and depth limits surface with their own codes", () => {
    expect(() => discover(`# ${"x".repeat(1_048_577)}`)).toThrowError(expect.objectContaining({ code: "contracts/limit-exceeded" }));
    expect(() => discover(`type A { a: ${"[".repeat(1_000)}Int${"]".repeat(1_000)} }`)).toThrowError(
      expect.objectContaining({ code: "contracts/depth-exceeded" }),
    );
  });
});

describe("GraphQL candidates and anchor matching", () => {
  it("never produce PRODUCES/CONSUMES edges, even for anchors with the same name or method/route text", () => {
    const { contracts } = discover(SDL);
    const edges = matchContractEdges(contracts, [
      { anchorKind: "endpoint", symbol: "user-service", method: "QUERY", route: "user", evidence: { relativePath: "src/a.ts", startLine: 1, endLine: 1 } },
      { anchorKind: "endpoint", symbol: "user-service", method: "GET", route: "/user", evidence: { relativePath: "src/a.ts", startLine: 2, endLine: 2 } },
      { anchorKind: "table", symbol: "user-repo", table: "User", evidence: { relativePath: "src/b.ts", startLine: 1, endLine: 1 } },
      { anchorKind: "producer", symbol: "user-events", topic: "User", evidence: { relativePath: "src/c.ts", startLine: 1, endLine: 1 } },
    ]);
    expect(edges).toEqual([]);
  });
});

describe("discoverContractsFromTexts — GraphQL dispatch", () => {
  it("routes .graphql, .graphqls and .gql (any case) to the GraphQL discovery", () => {
    const result = discoverContractsFromTexts("ws", [
      { relativePath: "a/schema.graphql", text: "type A { a: Int }" },
      { relativePath: "b/schema.graphqls", text: "type B { b: Int }" },
      { relativePath: "c/schema.GQL", text: "type C { c: Int }" },
    ]);
    expect(result.contracts.map((candidate) => [candidate.sourceKind, candidate.qualifiedName])).toEqual([
      ["graphql", "A"],
      ["graphql", "B"],
      ["graphql", "C"],
    ]);
    expect(result.diagnostics).toEqual([]);
  });

  it("a GraphQL syntax error fails fast like the other formats", () => {
    expect(() =>
      discoverContractsFromTexts("ws", [{ relativePath: "bad.graphql", text: "type {" }]),
    ).toThrowError(expect.objectContaining({ code: "contracts/spec-invalid" }));
  });
});
