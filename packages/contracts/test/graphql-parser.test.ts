import { describe, expect, it } from "vitest";

import { ContractDiscoveryError, MAX_SPEC_BYTES, MAX_TEXT_NESTING } from "../src/index.js";
import { parseGraphqlSdl, type GraphqlDefinitionNode } from "../src/graphql-parser.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function rejected(text: string): ContractDiscoveryError {
  try {
    parseGraphqlSdl(text);
  } catch (error) {
    expect(error).toBeInstanceOf(ContractDiscoveryError);
    return error as ContractDiscoveryError;
  }
  throw new Error("expected the SDL to be rejected, but it parsed");
}

/** The node type whose `kind` union contains K (the object node covers "object" and "interface"). */
type NodeOfKind<K extends GraphqlDefinitionNode["kind"]> =
  GraphqlDefinitionNode extends infer N ? (N extends { readonly kind: infer NK } ? (K extends NK ? N : never) : never) : never;

function definition<K extends GraphqlDefinitionNode["kind"]>(text: string, index: number, kind: K): NodeOfKind<K> {
  const found = parseGraphqlSdl(text).definitions[index];
  expect(found?.kind).toBe(kind);
  return found as unknown as NodeOfKind<K>;
}

const SOURCE_MARKER = "ZZSOURCEMARKERZZ";

/* ------------------------------------------------------------------ */
/* Grammar                                                             */
/* ------------------------------------------------------------------ */

describe("parseGraphqlSdl — type system definitions", () => {
  it("reads an object type: description, implements, directives, fields, arguments, defaults", () => {
    const text = [
      '"""A user"""',
      'type User implements Node & Entity @key(fields: "id") {',
      '  "the id"',
      "  id: ID!",
      '  posts(first: Int = 10, after: String): [Post!]! @deprecated(reason: "x")',
      "}",
    ].join("\n");
    const user = definition(text, 0, "object");
    expect(user).toMatchObject({
      name: "User",
      extension: false,
      interfaces: ["Node", "Entity"],
      line: 2,
      endLine: 6,
    });
    expect(user.fields).toMatchObject([
      { name: "id", type: "ID!", args: [], line: 4 },
      {
        name: "posts",
        type: "[Post!]!",
        line: 5,
        args: [
          { name: "first", type: "Int", hasDefault: true },
          { name: "after", type: "String", hasDefault: false },
        ],
      },
    ]);
  });

  it("reads interface, input, enum, union, scalar, schema and directive definitions", () => {
    const text = [
      "interface Node implements Base { id: ID! }",
      'input Filter @tag { name: String = "x", limit: Int! }',
      "enum Role { ADMIN, USER @deprecated }",
      "union Result = | A | B | C",
      'scalar DateTime @specifiedBy(url: "https://example.test/date")',
      "schema { query: RootQuery mutation: RootMutation }",
      "directive @tag(name: String) repeatable on | FIELD_DEFINITION | OBJECT",
    ].join("\n");
    const document = parseGraphqlSdl(text);
    expect(document.definitions.map((entry) => entry.kind)).toEqual([
      "interface",
      "input",
      "enum",
      "union",
      "scalar",
      "schema",
      "directive",
    ]);
    expect(document.definitions[0]).toMatchObject({ name: "Node", interfaces: ["Base"] });
    expect(document.definitions[1]).toMatchObject({
      name: "Filter",
      fields: [
        { name: "name", type: "String", hasDefault: true },
        { name: "limit", type: "Int!", hasDefault: false },
      ],
    });
    expect(document.definitions[2]).toMatchObject({ name: "Role", values: ["ADMIN", "USER"] });
    expect(document.definitions[3]).toMatchObject({ name: "Result", members: ["A", "B", "C"] });
    expect(document.definitions[4]).toMatchObject({ name: "DateTime" });
    expect(document.definitions[5]).toMatchObject({
      extension: false,
      operations: [
        { operation: "query", typeName: "RootQuery" },
        { operation: "mutation", typeName: "RootMutation" },
      ],
    });
    expect(document.definitions[6]).toMatchObject({ name: "tag" });
  });

  it("reads extensions, including field-less ones that only carry directives", () => {
    const text = [
      "extend type User { nickname: String }",
      "extend type User @tag",
      "extend interface Node { extra: Int }",
      "extend enum Role { GUEST }",
      "extend union Result = D",
      "extend input Filter { more: Int }",
      "extend scalar DateTime @tag",
      "extend schema { subscription: Sub }",
    ].join("\n");
    const document = parseGraphqlSdl(text);
    expect(document.definitions.map((entry) => [entry.kind, "extension" in entry && entry.extension])).toEqual([
      ["object", true],
      ["object", true],
      ["interface", true],
      ["enum", true],
      ["union", true],
      ["input", true],
      ["scalar", true],
      ["schema", true],
    ]);
    expect(document.definitions[1]).toMatchObject({ fields: [] });
    expect(document.definitions[7]).toMatchObject({ operations: [{ operation: "subscription", typeName: "Sub" }] });
  });

  it("keywords are ordinary names inside bodies", () => {
    const text = "type Query { type: String, query: Int, extend: Boolean, on: Int, schema(input: String): Int }";
    const query = definition(text, 0, "object");
    expect(query.fields.map((field) => field.name)).toEqual(["type", "query", "extend", "on", "schema"]);
  });

  it("allows an empty document and a document of only comments", () => {
    expect(parseGraphqlSdl("")).toEqual({ definitions: [], executableSkipped: 0 });
    expect(parseGraphqlSdl("# nothing here\n   \n,,,")).toEqual({ definitions: [], executableSkipped: 0 });
  });

  it("union without members and enum/input/type without bodies are syntactically valid", () => {
    const document = parseGraphqlSdl("union U\nenum E\ninput I\ntype T");
    expect(document.definitions.map((entry) => entry.kind)).toEqual(["union", "enum", "input", "object"]);
  });
});

/* ------------------------------------------------------------------ */
/* Lexical rules                                                       */
/* ------------------------------------------------------------------ */

describe("parseGraphqlSdl — ignored tokens, strings and line endings", () => {
  const base = ["# a comment", "type A {", "  # inside", "  a: Int, b: [Int!]!", "}", "", "type B { c: String }"];

  it("produces the same tree and the same line numbers for LF, CRLF and CR line endings", () => {
    const lf = parseGraphqlSdl(base.join("\n"));
    expect(parseGraphqlSdl(base.join("\r\n"))).toEqual(lf);
    expect(parseGraphqlSdl(base.join("\r"))).toEqual(lf);
    expect(lf.definitions.map((entry) => ("name" in entry ? entry.line : 0))).toEqual([2, 7]);
  });

  it("ignores a BOM, commas and braces/keywords inside comments", () => {
    const text = "\uFEFF# type Ghost { x: Int }\n,, type Real { y: Int }, ,";
    const document = parseGraphqlSdl(text);
    expect(document.definitions).toHaveLength(1);
    expect(document.definitions[0]).toMatchObject({ name: "Real", line: 2 });
  });

  it("braces, hashes and keywords inside strings and block strings do not affect the structure", () => {
    const text = [
      'type A { "} type Ghost {" a: Int }',
      '"""',
      "type Ghost2 { # not a comment }",
      '  with a "quoted" word, an escaped \\""" triple and a } brace',
      '"""',
      'type B { b(x: String = "a # b } c"): Int }',
    ].join("\n");
    const document = parseGraphqlSdl(text);
    expect(document.definitions.map((entry) => ("name" in entry ? entry.name : ""))).toEqual(["A", "B"]);
    expect(document.definitions[1]).toMatchObject({ line: 6 });
  });

  it("line numbers stay exact after multi-line block strings", () => {
    const text = ['"""', "line one", "line two", '"""', "type A { a: Int }"].join("\r\n");
    expect(parseGraphqlSdl(text).definitions[0]).toMatchObject({ line: 5 });
  });

  it("reads default and directive values: lists, objects, enums, null, numbers, variables", () => {
    const text = [
      "type A {",
      '  a(x: [Int] = [1, -2, 3.5, 1e10, 2.5E-3], y: Filter = {a: ENUM, b: null, c: {d: [true, false]}}): Int',
      '  b(z: String = """block "default" """): Int @dir(v: $var, s: "s")',
      "}",
    ].join("\n");
    const a = definition(text, 0, "object");
    expect(a.fields[0]?.args.map((arg) => [arg.name, arg.hasDefault])).toEqual([
      ["x", true],
      ["y", true],
    ]);
    expect(a.fields[1]?.args[0]).toMatchObject({ name: "z", hasDefault: true });
  });

  it("accepts unicode escapes in strings", () => {
    const text = 'type A { "caf\\u00e9 \\u{1F600} \\n \\t \\/ \\\\ \\" " a: Int }';
    expect(definition(text, 0, "object").fields).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* Executable documents                                                */
/* ------------------------------------------------------------------ */

describe("parseGraphqlSdl — executable definitions are skipped, not parsed", () => {
  it("skips operations and fragments (balanced) and keeps the surrounding definitions", () => {
    const text = [
      "type A { a: Int }",
      "query Q($a: Int = 1, $b: [String!] = [\"}\"]) @dir { user(id: $a, f: {x: [1]}) { id ... on User { name } } }",
      "{ anonymous { field } }",
      "fragment F on User { id }",
      "mutation { m }",
      "type B { b: Int }",
    ].join("\n");
    const document = parseGraphqlSdl(text);
    expect(document.definitions.map((entry) => ("name" in entry ? entry.name : ""))).toEqual(["A", "B"]);
    expect(document.executableSkipped).toBe(4);
  });

  it("an unbalanced executable definition is a syntax error", () => {
    expect(rejected("query { a { b }").code).toBe("contracts/spec-invalid");
    expect(rejected("query { a } }").code).toBe("contracts/spec-invalid");
  });
});

/* ------------------------------------------------------------------ */
/* Malformed input                                                     */
/* ------------------------------------------------------------------ */

describe("parseGraphqlSdl — malformed input is rejected cleanly", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["a missing field type", `type ${SOURCE_MARKER} { b: }`],
    ["a type without a name", "type { a: Int }"],
    ["an empty field block", `type ${SOURCE_MARKER} { }`],
    ["a stray top-level token", `${SOURCE_MARKER} foo`],
    ["an unterminated string", `type A { "${SOURCE_MARKER} a: Int }`],
    ["an unterminated block string", `"""${SOURCE_MARKER} type A { a: Int }`],
    ["an invalid character", `type A { a: Int } %${SOURCE_MARKER}`],
    ["an invalid escape", `type A { "\\q${SOURCE_MARKER}" a: Int }`],
    ["a short unicode escape", `type A { "\\u12${SOURCE_MARKER}" a: Int }`],
    ["a bad braced unicode escape", `type A { "\\u{110000}${SOURCE_MARKER}" a: Int }`],
    ["a control character inside a string", `type A { "${SOURCE_MARKER}\u0001" a: Int }`],
    ["a number with a trailing dot", `type A { a(x: Int = 1.) : Int } ${SOURCE_MARKER}`],
    ["a number with a leading zero", `type A { a(x: Int = 01): Int } ${SOURCE_MARKER}`],
    ["a number glued to a name", `type A { a(x: Int = 1abc): Int } ${SOURCE_MARKER}`],
    ["a lone dot", `type A { a: Int } . ${SOURCE_MARKER}`],
    ["a description before extend", `"d" extend type ${SOURCE_MARKER} { a: Int }`],
    ["the legacy comma form of implements", `type ${SOURCE_MARKER} implements A, B { a: Int }`],
    ["an enum value named true", `enum ${SOURCE_MARKER} { true }`],
    ["an unknown extend target", `extend ${SOURCE_MARKER} X`],
    ["a directive definition without on", `directive @${SOURCE_MARKER}`],
    ["an unclosed field block", `type ${SOURCE_MARKER} { a: Int`],
    ["an unclosed list type", `type ${SOURCE_MARKER} { a: [Int }`],
    ["a bad schema operation", `schema { ${SOURCE_MARKER}: X }`],
  ];

  for (const [label, text] of cases) {
    it(`${label}: contracts/spec-invalid with a located message and no source text`, () => {
      const error = rejected(text);
      expect(error.code).toBe("contracts/spec-invalid");
      expect(error.message).toMatch(/line \d+, column \d+/u);
      expect(error.message).not.toContain(SOURCE_MARKER);
    });
  }

  it("reports the line and column of the offending token", () => {
    const error = rejected("type A {\n  a: Int\n  b:\n}");
    expect(error.message).toContain("line 4, column 1");
  });
});

/* ------------------------------------------------------------------ */
/* Limits and hostile input                                            */
/* ------------------------------------------------------------------ */

describe("parseGraphqlSdl — limits (no recursion bombs, bounded size, linear scanning)", () => {
  const deep = MAX_TEXT_NESTING * 1000;

  it("a deeply nested list type is contracts/depth-exceeded, not a stack overflow", () => {
    const text = `type A { a: ${"[".repeat(deep)}Int${"]".repeat(deep)} }`;
    expect(rejected(text).code).toBe("contracts/depth-exceeded");
  });

  it("deeply nested default values and directive arguments are contracts/depth-exceeded", () => {
    expect(rejected(`type A { a(x: Int = ${"[".repeat(deep)}${"]".repeat(deep)}): Int }`).code).toBe(
      "contracts/depth-exceeded",
    );
    expect(rejected(`type A { a: Int @d(v: ${"{a:".repeat(deep)}1${"}".repeat(deep)}) }`).code).toBe(
      "contracts/depth-exceeded",
    );
  });

  it("deeply nested executable selection sets are contracts/depth-exceeded", () => {
    expect(rejected(`query ${"{ a ".repeat(deep)}${"}".repeat(deep)}`).code).toBe("contracts/depth-exceeded");
  });

  it("nesting exactly at the limit is accepted", () => {
    const depth = MAX_TEXT_NESTING;
    const text = `type A { a: ${"[".repeat(depth)}Int${"]".repeat(depth)} }`;
    expect(definition(text, 0, "object").fields[0]?.type.length).toBe(2 * depth + 3);
  });

  it("input above MAX_SPEC_BYTES is contracts/limit-exceeded", () => {
    const text = `# ${"x".repeat(MAX_SPEC_BYTES)}\ntype A { a: Int }`;
    expect(rejected(text).code).toBe("contracts/limit-exceeded");
  });

  it("multi-byte text is measured in UTF-8 bytes, like the other formats", () => {
    const text = `# ${"é".repeat(MAX_SPEC_BYTES / 2)}\ntype A { a: Int }`;
    expect(text.length).toBeLessThan(MAX_SPEC_BYTES);
    expect(rejected(text).code).toBe("contracts/limit-exceeded");
  });

  it("a large valid document parses in linear time (loose wall-clock safety net)", () => {
    const chunk = Array.from(
      { length: 50 },
      (_, index) => `type T${String(index)} { a: Int, b(x: [String!]! = ["v"]): ID! }`,
    ).join("\n");
    const text = Array.from({ length: 280 }, () => chunk).join("\n");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(MAX_SPEC_BYTES);
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(MAX_SPEC_BYTES / 2);
    const started = Date.now();
    const document = parseGraphqlSdl(text);
    expect(document.definitions.length).toBeGreaterThan(5_000);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("pathological quote and backslash runs stay linear and are classified, not hung", () => {
    const started = Date.now();
    // Unterminated block string made of near-miss terminators: `""` + `\"""` + `"`.
    const nearMiss = `"""${'"" \\""" " '.repeat(60_000)}`;
    expect(rejected(nearMiss).code).toBe("contracts/spec-invalid");
    // The same payload properly terminated is one description.
    expect(parseGraphqlSdl(`${nearMiss}"""\ntype A { a: Int }`).definitions).toHaveLength(1);
    // A megabyte-class single-line comment and a long name.
    expect(parseGraphqlSdl(`#${"#".repeat(900_000)}\ntype ${"N".repeat(50_000)} { a: Int }`).definitions).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("is deterministic: the same text yields byte-identical JSON", () => {
    const text = "type A { a(x: Int = 1): [B!]! }\nunion U = A | B\nenum E { X Y }";
    expect(JSON.stringify(parseGraphqlSdl(text))).toBe(JSON.stringify(parseGraphqlSdl(text)));
  });
});
