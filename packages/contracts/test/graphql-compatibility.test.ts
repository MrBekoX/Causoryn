import { describe, expect, it } from "vitest";

import {
  checkContractCompatibility,
  detectContractDrift,
  discoverGraphqlContracts,
  type ContractCompatibilityClassification,
  type ContractCompatibilityReport,
  type ContractPairEvaluation,
} from "../src/index.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function compare(baseSdl: string, targetSdl: string): ContractCompatibilityReport {
  return checkContractCompatibility(
    discoverGraphqlContracts("ws", "schema/v1.graphql", baseSdl),
    discoverGraphqlContracts("ws", "schema/v2.graphql", targetSdl),
  );
}

function evaluation(report: ContractCompatibilityReport, matchKey: string): ContractPairEvaluation {
  const found = report.evaluations.find((entry) => entry.matchKey === matchKey);
  expect(found, matchKey).toBeDefined();
  return found as ContractPairEvaluation;
}

/** `[ruleId, classification, property]` triples without the structural no-ops. */
function rules(entry: ContractPairEvaluation): Array<[string, ContractCompatibilityClassification, string | undefined]> {
  return entry.findings.map((finding) => [finding.ruleId, finding.classification, finding.property]);
}

const USER_KEY = "graphql SchemaContract User";

function userType(body: string, header = "type User"): string {
  return `${header} { ${body} }`;
}

/* ------------------------------------------------------------------ */
/* Output types (objects and interfaces)                               */
/* ------------------------------------------------------------------ */

describe("GraphQL compatibility — object type fields (output side)", () => {
  const base = userType("id: ID!, name: String, email: String!");

  it("a removed field breaks queries that select it", () => {
    const entry = evaluation(compare(base, userType("id: ID!, name: String")), USER_KEY);
    expect(rules(entry)).toEqual([["graphql-field-removed", "breaking_candidate", "User.email"]]);
    expect(entry.classification).toBe("breaking_candidate");
    expect(entry.findings[0]?.summary).toContain('"User.email"');
    expect(entry.findings[0]?.evidence.map((span) => span.relativePath)).toEqual(["schema/v1.graphql", "schema/v2.graphql"]);
  });

  it("an added field is backward-safe, an optional or required one alike", () => {
    const entry = evaluation(compare(base, userType("id: ID!, name: String, email: String!, nick: String, age: Int!")), USER_KEY);
    expect(rules(entry)).toEqual([
      ["graphql-field-added", "backward-safe", "User.age"],
      ["graphql-field-added", "backward-safe", "User.nick"],
    ]);
    expect(entry.classification).toBe("backward-safe");
  });

  it("output nullability is directional: nullable -> non-null is safe, non-null -> nullable breaks", () => {
    const safe = evaluation(compare(base, userType("id: ID!, name: String!, email: String!")), USER_KEY);
    expect(rules(safe)).toEqual([["graphql-field-type-changed", "backward-safe", "User.name"]]);
    const broken = evaluation(compare(base, userType("id: ID!, name: String, email: String")), USER_KEY);
    expect(rules(broken)).toEqual([["graphql-field-type-changed", "breaking_candidate", "User.email"]]);
  });

  it("a different named type or a list <-> scalar change breaks", () => {
    const named = evaluation(compare(base, userType("id: Int!, name: String, email: String!")), USER_KEY);
    expect(rules(named)).toEqual([["graphql-field-type-changed", "breaking_candidate", "User.id"]]);
    const listed = evaluation(compare(userType("tags: String"), userType("tags: [String]")), USER_KEY);
    expect(rules(listed)).toEqual([["graphql-field-type-changed", "breaking_candidate", "User.tags"]]);
  });

  it("list element nullability follows the same output direction", () => {
    const tightened = evaluation(compare(userType("tags: [String]"), userType("tags: [String!]")), USER_KEY);
    expect(rules(tightened)).toEqual([["graphql-field-type-changed", "backward-safe", "User.tags"]]);
    const loosened = evaluation(compare(userType("tags: [String!]!"), userType("tags: [String!]")), USER_KEY);
    expect(rules(loosened)).toEqual([["graphql-field-type-changed", "breaking_candidate", "User.tags"]]);
    const mixed = evaluation(compare(userType("tags: [String]!"), userType("tags: [String!]")), USER_KEY);
    expect(rules(mixed)[0]?.[1]).toBe("breaking_candidate");
  });

  it("interfaces follow the same output rules", () => {
    const entry = evaluation(
      compare("interface Node { id: ID!, rev: Int }", "interface Node { id: ID! }"),
      "graphql SchemaContract Node",
    );
    expect(rules(entry)).toEqual([["graphql-field-removed", "breaking_candidate", "Node.rev"]]);
  });

  it("descriptions, comments, directives and spelling changes are not a change", () => {
    const decorated = [
      "# comment",
      '"""A user"""',
      "type User @key(fields: \"id\") {",
      '  "identifier" id: ID! @deprecated, name:  String  # trailing',
      "  email : String!",
      "}",
    ].join("\n");
    const entry = evaluation(compare(base, decorated), USER_KEY);
    expect(rules(entry)).toEqual([["no-change-detected", "backward-safe", undefined]]);
    expect(entry.changeKind).toBe("unchanged");
  });
});

describe("GraphQL compatibility — field arguments (input side)", () => {
  const base = userType("posts(first: Int, after: String): [Int!]!");
  const key = USER_KEY;

  it("a removed argument breaks queries that pass it", () => {
    const entry = evaluation(compare(base, userType("posts(first: Int): [Int!]!")), key);
    expect(rules(entry)).toEqual([["graphql-argument-removed", "breaking_candidate", "User.posts(after)"]]);
  });

  it("a new required argument breaks existing queries; a new optional one does not", () => {
    const required = evaluation(compare(base, userType("posts(first: Int, after: String, tag: String!): [Int!]!")), key);
    expect(rules(required)).toEqual([["graphql-argument-added-required", "breaking_candidate", "User.posts(tag)"]]);
    const defaulted = evaluation(compare(base, userType("posts(first: Int, after: String, tag: String! = \"x\"): [Int!]!")), key);
    expect(rules(defaulted)).toEqual([["graphql-argument-added-optional", "backward-safe", "User.posts(tag)"]]);
    const optional = evaluation(compare(base, userType("posts(first: Int, after: String, tag: String): [Int!]!")), key);
    expect(rules(optional)).toEqual([["graphql-argument-added-optional", "backward-safe", "User.posts(tag)"]]);
  });

  it("input direction: nullable -> non-null breaks, non-null -> nullable is safe", () => {
    const narrowed = evaluation(compare(base, userType("posts(first: Int!, after: String): [Int!]!")), key);
    expect(rules(narrowed)).toEqual([
      ["graphql-argument-made-required", "breaking_candidate", "User.posts(first)"],
      ["graphql-argument-type-changed", "breaking_candidate", "User.posts(first)"],
    ]);
    const widened = evaluation(compare(userType("posts(first: Int!): Int"), userType("posts(first: Int): Int")), key);
    expect(rules(widened)).toEqual([
      ["graphql-argument-made-optional", "backward-safe", "User.posts(first)"],
      ["graphql-argument-type-changed", "backward-safe", "User.posts(first)"],
    ]);
  });

  it("adding or removing a default value changes only the requiredness of a non-null argument", () => {
    const gainedDefault = evaluation(compare(userType("a(n: Int!): Int"), userType("a(n: Int! = 1): Int")), key);
    expect(rules(gainedDefault)).toEqual([["graphql-argument-made-optional", "backward-safe", "User.a(n)"]]);
    const lostDefault = evaluation(compare(userType("a(n: Int! = 1): Int"), userType("a(n: Int!): Int")), key);
    expect(rules(lostDefault)).toEqual([["graphql-argument-made-required", "breaking_candidate", "User.a(n)"]]);
  });

  it("an argument of a field that was removed is not reported separately", () => {
    const entry = evaluation(compare(base, userType("other: Int")), key);
    expect(entry.findings.map((finding) => finding.ruleId).sort()).toEqual(["graphql-field-added", "graphql-field-removed"]);
  });
});

describe("GraphQL compatibility — implemented interfaces, kinds and whole definitions", () => {
  it("removing an implemented interface breaks, adding one is a risk", () => {
    const removed = evaluation(compare("type User implements Node & Entity { id: ID! }", "type User implements Node { id: ID! }"), USER_KEY);
    expect(rules(removed)).toEqual([["graphql-interface-removed", "breaking_candidate", "User.Entity"]]);
    const added = evaluation(compare("type User implements Node { id: ID! }", "type User implements Node & Entity { id: ID! }"), USER_KEY);
    expect(rules(added)).toEqual([["graphql-interface-added", "risk", "User.Entity"]]);
  });

  it("a definition that changes kind breaks and its members are not compared", () => {
    const entry = evaluation(compare("type User { id: ID! }", "interface User { id: Int, other: Int }"), USER_KEY);
    expect(rules(entry)).toEqual([["graphql-kind-changed", "breaking_candidate", undefined]]);
    expect(entry.findings[0]?.summary).toContain("object");
    expect(entry.findings[0]?.summary).toContain("interface");
  });

  it("a removed type is a removed-contract breaking_candidate, an added type is backward-safe", () => {
    const report = compare("type A { a: Int }\ntype B { b: Int }", "type A { a: Int }\ntype C { c: Int }");
    expect(evaluation(report, "graphql SchemaContract B")).toMatchObject({ changeKind: "removed", classification: "breaking_candidate" });
    expect(evaluation(report, "graphql SchemaContract C")).toMatchObject({ changeKind: "added", classification: "backward-safe" });
    expect(evaluation(report, "graphql SchemaContract A").changeKind).toBe("unchanged");
    expect(report.classification).toBe("breaking_candidate");
  });
});

/* ------------------------------------------------------------------ */
/* Input objects, enums, unions                                        */
/* ------------------------------------------------------------------ */

describe("GraphQL compatibility — input objects", () => {
  const key = "graphql SchemaContract Filter";
  const base = "input Filter { tag: String, limit: Int! = 10, owner: ID! }";

  it("a removed input field breaks clients that send it", () => {
    const entry = evaluation(compare(base, "input Filter { tag: String, limit: Int! = 10 }"), key);
    expect(rules(entry)).toEqual([["graphql-input-field-removed", "breaking_candidate", "Filter.owner"]]);
  });

  it("a new required input field breaks, an optional or defaulted one does not", () => {
    const required = evaluation(compare(base, `${base.slice(0, -2)}, extra: String! }`), key);
    expect(rules(required)).toEqual([["graphql-input-field-added-required", "breaking_candidate", "Filter.extra"]]);
    const optional = evaluation(compare(base, `${base.slice(0, -2)}, extra: String, more: Int! = 1 }`), key);
    expect(rules(optional)).toEqual([
      ["graphql-input-field-added-optional", "backward-safe", "Filter.extra"],
      ["graphql-input-field-added-optional", "backward-safe", "Filter.more"],
    ]);
  });

  it("input direction for types: Int -> Int! breaks, ID! -> ID is safe", () => {
    const narrowed = evaluation(compare(base, "input Filter { tag: String!, limit: Int! = 10, owner: ID! }"), key);
    expect(rules(narrowed).map((entry) => [entry[0], entry[1]])).toContainEqual(["graphql-input-field-type-changed", "breaking_candidate"]);
    const widened = evaluation(compare(base, "input Filter { tag: String, limit: Int! = 10, owner: ID }"), key);
    expect(rules(widened).map((entry) => [entry[0], entry[1]])).toContainEqual(["graphql-input-field-type-changed", "backward-safe"]);
    expect(widened.classification).toBe("backward-safe");
  });
});

describe("GraphQL compatibility — enums and unions", () => {
  it("a removed enum value breaks, an added one is a risk (exhaustive clients)", () => {
    const removed = evaluation(compare("enum Role { A B C }", "enum Role { A B }"), "graphql SchemaContract Role");
    expect(rules(removed)).toEqual([["graphql-enum-value-removed", "breaking_candidate", "Role.C"]]);
    const added = evaluation(compare("enum Role { A B }", "enum Role { A B C }"), "graphql SchemaContract Role");
    expect(rules(added)).toEqual([["graphql-enum-value-added", "risk", "Role.C"]]);
    expect(added.classification).toBe("risk");
  });

  it("a removed union member breaks, an added one is a risk", () => {
    const removed = evaluation(compare("union R = A | B", "union R = A"), "graphql SchemaContract R");
    expect(rules(removed)).toEqual([["graphql-union-member-removed", "breaking_candidate", "R.B"]]);
    const added = evaluation(compare("union R = A", "union R = A | B"), "graphql SchemaContract R");
    expect(rules(added)).toEqual([["graphql-union-member-added", "risk", "R.B"]]);
  });
});

/* ------------------------------------------------------------------ */
/* Operations                                                          */
/* ------------------------------------------------------------------ */

describe("GraphQL compatibility — Query / Mutation / Subscription operations", () => {
  const base = "type Query { orders(first: Int, status: String): [Order!]!\n order(id: ID!): Order }";

  it("a removed operation is removed-endpoint, an added one added-endpoint", () => {
    const report = compare(base, "type Query { orders(first: Int, status: String): [Order!]!\n customer(id: ID!): Customer }");
    expect(evaluation(report, "QUERY order")).toMatchObject({ changeKind: "removed", classification: "breaking_candidate" });
    expect(evaluation(report, "QUERY order").findings[0]?.ruleId).toBe("removed-endpoint");
    expect(evaluation(report, "QUERY customer")).toMatchObject({ changeKind: "added", classification: "backward-safe" });
    expect(evaluation(report, "QUERY orders").changeKind).toBe("unchanged");
  });

  it("moving a field from Query to Mutation is a method change (breaking_candidate)", () => {
    const report = compare("type Query { ping: Int }", "type Mutation { ping: Int }");
    const entry = evaluation(report, "QUERY ping");
    expect(entry.findings[0]?.ruleId).toBe("method-changed");
    expect(entry.classification).toBe("breaking_candidate");
  });

  it("operation arguments follow the input-side rules", () => {
    const entry = evaluation(
      compare(base, "type Query { orders(first: Int!, region: String!): [Order!]!\n order(id: ID!): Order }"),
      "QUERY orders",
    );
    expect(rules(entry)).toEqual([
      ["graphql-argument-added-required", "breaking_candidate", "Query.orders(region)"],
      ["graphql-argument-made-required", "breaking_candidate", "Query.orders(first)"],
      ["graphql-argument-removed", "breaking_candidate", "Query.orders(status)"],
      ["graphql-argument-type-changed", "breaking_candidate", "Query.orders(first)"],
    ]);
  });

  it("the result type follows the output direction", () => {
    const tightened = evaluation(compare(base, base.replace("order(id: ID!): Order", "order(id: ID!): Order!")), "QUERY order");
    expect(tightened.findings.map((finding) => [finding.ruleId, finding.classification])).toEqual([
      ["response-body-type-changed", "backward-safe"],
    ]);
    const loosened = evaluation(compare(base, base.replace("[Order!]!", "[Order!]")), "QUERY orders");
    expect(loosened.findings.map((finding) => [finding.ruleId, finding.classification])).toEqual([
      ["response-body-type-changed", "breaking_candidate"],
    ]);
    const other = evaluation(compare(base, base.replace("): Order }", "): Customer }")), "QUERY order");
    expect(other.classification).toBe("breaking_candidate");
  });

  it("honours custom root type names across versions", () => {
    const report = compare(
      "schema { query: Root } type Root { a: Int! }",
      "schema { query: Root } type Root { a: Int }",
    );
    expect(evaluation(report, "QUERY a").classification).toBe("breaking_candidate");
  });
});

/* ------------------------------------------------------------------ */
/* Honesty: partial candidates, determinism, drift                     */
/* ------------------------------------------------------------------ */

describe("GraphQL compatibility — certainty, determinism and drift", () => {
  it("a partial (extension-only) candidate makes removal claims unknown, not breaking", () => {
    const report = compare("type User { id: ID!, email: String }", "extend type User { id: ID! }");
    const entry = evaluation(report, USER_KEY);
    expect(rules(entry)).toEqual([["discovery-partial", "unknown", undefined]]);
    expect(entry.findings[0]?.summary).toContain("User.email");
    expect(entry.classification).toBe("unknown");
  });

  it("type changes are still judged on a partial candidate (the type is declared on both sides)", () => {
    const report = compare("extend type User { id: ID! }", "extend type User { id: String! }");
    expect(rules(evaluation(report, USER_KEY))).toEqual([["graphql-field-type-changed", "breaking_candidate", "User.id"]]);
  });

  it("is deterministic and independent of the order of the discovered candidates", () => {
    const base = discoverGraphqlContracts("ws", "schema/v1.graphql", "type A { a: Int }\ntype B { b: String }\ntype Query { q: Int }");
    const target = discoverGraphqlContracts("ws", "schema/v2.graphql", "type B { b: Int }\ntype A { a: Int }\ntype Query { r: Int }");
    const first = checkContractCompatibility(base, target);
    const second = checkContractCompatibility(
      { contracts: [...base.contracts].reverse(), diagnostics: base.diagnostics },
      { contracts: [...target.contracts].reverse(), diagnostics: target.diagnostics },
    );
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.classification).toBe("breaking_candidate");
  });

  it("flows through detectContractDrift into breakingCandidates", () => {
    const drift = detectContractDrift({
      base: discoverGraphqlContracts("ws", "schema/v1.graphql", "type User { id: ID!, email: String! }"),
      target: discoverGraphqlContracts("ws", "schema/v2.graphql", "type User { id: ID! }"),
      baseEdges: [],
      targetEdges: [],
    });
    expect(drift.breakingCandidates.map((item) => item.matchKey)).toEqual([USER_KEY]);
    expect(drift.breakingCandidates[0]?.findings.map((finding) => finding.ruleId)).toEqual(["graphql-field-removed"]);
  });
});
