import { describe, expect, it } from "vitest";

import {
  classifyTypeChange,
  compareTypes,
  type TypeRelation,
} from "../src/type-compat.js";

function relation(
  sourceKind: Parameters<typeof compareTypes>[0],
  before: string,
  after: string,
): TypeRelation {
  return compareTypes(sourceKind, before, after).relation;
}

describe("classifyTypeChange — one direction-aware mapping for every format", () => {
  it("request direction: widening is backward-safe, narrowing is breaking, incompatible breaking, undecidable unknown", () => {
    expect(classifyTypeChange("equal", "request")).toBe("backward-safe");
    expect(classifyTypeChange("widening", "request")).toBe("backward-safe");
    expect(classifyTypeChange("narrowing", "request")).toBe("breaking_candidate");
    expect(classifyTypeChange("incompatible", "request")).toBe("breaking_candidate");
    expect(classifyTypeChange("undecidable", "request")).toBe("unknown");
  });

  it("response direction is the mirror image: narrowing safe, widening breaking", () => {
    expect(classifyTypeChange("widening", "response")).toBe("breaking_candidate");
    expect(classifyTypeChange("narrowing", "response")).toBe("backward-safe");
    expect(classifyTypeChange("incompatible", "response")).toBe("breaking_candidate");
    expect(classifyTypeChange("undecidable", "response")).toBe("unknown");
  });
});

describe("compareTypes — JSON-schema style types (openapi, asyncapi, json-schema)", () => {
  it("normalises case and surrounding whitespace", () => {
    expect(relation("openapi", "Integer", " integer ")).toBe("equal");
    expect(relation("json-schema", "STRING", "string")).toBe("equal");
  });

  it("integer -> number widens, number -> integer narrows", () => {
    expect(relation("openapi", "integer", "number")).toBe("widening");
    expect(relation("asyncapi", "number", "integer")).toBe("narrowing");
  });

  it("different primitive families are incompatible", () => {
    expect(relation("openapi", "string", "integer")).toBe("incompatible");
    expect(relation("openapi", "array", "object")).toBe("incompatible");
    expect(relation("json-schema", "boolean", "string")).toBe("incompatible");
  });

  it("an unresolved ref/unknown on either side is undecidable, never a verdict", () => {
    expect(relation("openapi", "ref", "string")).toBe("undecidable");
    expect(relation("openapi", "unknown", "object")).toBe("undecidable");
    expect(relation("openapi", "ref", "ref")).toBe("undecidable");
    expect(relation("openapi", "unknown", "unknown")).toBe("undecidable");
    expect(relation("openapi", "$ref:#/$defs/A", "$ref:#/$defs/B")).toBe("undecidable");
    expect(relation("openapi", "$ref:#/$defs/A", "$ref:#/$defs/A")).toBe("undecidable");
  });

  it("every non-equal comparison carries a rationale", () => {
    expect(compareTypes("openapi", "string", "integer").reason.length).toBeGreaterThan(0);
  });
});

describe("compareTypes — SQL", () => {
  it("resolves aliases, case and whitespace to one canonical type", () => {
    expect(relation("sql", "INT", "INTEGER")).toBe("equal");
    expect(relation("sql", "int4", "Integer")).toBe("equal");
    expect(relation("sql", "VARCHAR(3)", "varchar( 3 )")).toBe("equal");
    expect(relation("sql", "CHARACTER VARYING(20)", "VARCHAR(20)")).toBe("equal");
    expect(relation("sql", "BOOL", "BOOLEAN")).toBe("equal");
    expect(relation("sql", "DOUBLE PRECISION", "float8")).toBe("equal");
    expect(relation("sql", "DECIMAL(10, 2)", "NUMERIC(10,2)")).toBe("equal");
    expect(relation("sql", "TIMESTAMP WITHOUT TIME ZONE", "TIMESTAMP")).toBe("equal");
    expect(relation("sql", "INT(11)", "INTEGER")).toBe("equal");
  });

  it("VARCHAR length growth is widening, shrink is narrowing, unbounded/TEXT widens", () => {
    expect(relation("sql", "VARCHAR(3)", "VARCHAR(256)")).toBe("widening");
    expect(relation("sql", "VARCHAR(256)", "VARCHAR(3)")).toBe("narrowing");
    expect(relation("sql", "VARCHAR(20)", "TEXT")).toBe("widening");
    expect(relation("sql", "TEXT", "VARCHAR(20)")).toBe("narrowing");
  });

  it("integer widths and signedness are ordered by value range", () => {
    expect(relation("sql", "SMALLINT", "INTEGER")).toBe("widening");
    expect(relation("sql", "INTEGER", "BIGINT")).toBe("widening");
    expect(relation("sql", "BIGINT", "INT")).toBe("narrowing");
    expect(relation("sql", "INT UNSIGNED", "BIGINT")).toBe("widening");
    expect(relation("sql", "INT", "INT UNSIGNED")).toBe("incompatible");
    expect(relation("sql", "INT UNSIGNED", "INT")).toBe("narrowing");
  });

  it("DECIMAL precision/scale: only containment is widening", () => {
    expect(relation("sql", "DECIMAL(10,2)", "DECIMAL(12,2)")).toBe("widening");
    expect(relation("sql", "DECIMAL(12,2)", "DECIMAL(10,2)")).toBe("narrowing");
    expect(relation("sql", "DECIMAL(10,2)", "DECIMAL(10,4)")).toBe("incompatible");
    expect(relation("sql", "DECIMAL", "DECIMAL(10,2)")).toBe("undecidable");
  });

  it("float widths", () => {
    expect(relation("sql", "REAL", "DOUBLE PRECISION")).toBe("widening");
    expect(relation("sql", "DOUBLE", "REAL")).toBe("narrowing");
  });

  it("different type families are incompatible; unknown custom types are undecidable", () => {
    expect(relation("sql", "INTEGER", "VARCHAR(10)")).toBe("incompatible");
    expect(relation("sql", "TIMESTAMP", "INTEGER")).toBe("incompatible");
    expect(relation("sql", "UUID", "TEXT")).toBe("incompatible");
    expect(relation("sql", "my_enum", "other_enum")).toBe("undecidable");
    expect(relation("sql", "CHAR(3)", "VARCHAR(3)")).toBe("undecidable");
  });

  it("a megabyte of whitespace and parentheses terminates", () => {
    const hostile = "VARCHAR(" + " ".repeat(500_000) + "3" + " ".repeat(500_000) + ")";
    expect(relation("sql", hostile, "VARCHAR(3)")).toBe("equal");
    expect(relation("sql", "(".repeat(200_000), "INTEGER")).toBe("undecidable");
  });

  it("quoted literals are compared verbatim: a case or spacing change inside quotes is never `equal`", () => {
    expect(relation("sql", "ENUM('on','off')", "ENUM('ON','OFF')")).toBe("undecidable");
    expect(relation("sql", "ENUM('a b')", "ENUM('a  b')")).toBe("undecidable");
    expect(relation("sql", 'ENUM("on")', 'ENUM("ON")')).toBe("undecidable");
    expect(relation("sql", "ENUM(`on`)", "ENUM(`ON`)")).toBe("undecidable");
    expect(relation("sql", "ENUM('on','off')", "ENUM('on','off','maybe')")).toBe("undecidable");
  });

  it("outside quotes the normalisation still applies, so an unchanged enum stays equal", () => {
    expect(relation("sql", "enum( 'on' ,  'off' )", "ENUM ('on','off')")).toBe("equal");
  });

  it("an unterminated quote keeps the rest verbatim instead of guessing", () => {
    expect(relation("sql", "ENUM('on", "ENUM('ON")).toBe("undecidable");
  });

  it("a 300 KB many-token type is normalised in linear time", () => {
    const hostile = `a${" a".repeat(150_000)}`;
    const started = Date.now();
    expect(relation("sql", hostile, `${hostile} b`)).toBe("undecidable");
    // Loose safety net: the quadratic scan needed ~40 s for this size, the linear one a few milliseconds.
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("compareTypes — Protobuf", () => {
  it("int32 -> int64 (same varint family, value-preserving) is widening; the reverse narrows", () => {
    expect(relation("protobuf", "int32", "int64")).toBe("widening");
    expect(relation("protobuf", "uint32", "uint64")).toBe("widening");
    expect(relation("protobuf", "sint32", "sint64")).toBe("widening");
    expect(relation("protobuf", "int64", "int32")).toBe("narrowing");
  });

  it("changing wire type is incompatible", () => {
    expect(relation("protobuf", "int32", "string")).toBe("incompatible");
    expect(relation("protobuf", "string", "int64")).toBe("incompatible");
    expect(relation("protobuf", "int32", "sint32")).toBe("incompatible");
    expect(relation("protobuf", "int32", "fixed32")).toBe("incompatible");
    expect(relation("protobuf", "float", "double")).toBe("incompatible");
    expect(relation("protobuf", "double", "bytes")).toBe("incompatible");
  });

  it("wire-compatible but reinterpreting changes are undecidable", () => {
    expect(relation("protobuf", "int32", "uint32")).toBe("undecidable");
    expect(relation("protobuf", "fixed32", "sfixed32")).toBe("undecidable");
    expect(relation("protobuf", "bytes", "string")).toBe("undecidable");
  });

  it("string -> bytes widens (every string is valid bytes)", () => {
    expect(relation("protobuf", "string", "bytes")).toBe("widening");
  });

  it("repeated wrappers: same cardinality compares the element, different cardinality is undecidable", () => {
    expect(relation("protobuf", "repeated  int32", "repeated int64")).toBe("widening");
    expect(relation("protobuf", "string", "repeated string")).toBe("undecidable");
  });

  it("named (enum/message) types: same name equal, rename or scalar swap undecidable, fixed-width vs named incompatible", () => {
    expect(relation("protobuf", ".pkg.Money", "pkg.Money")).toBe("equal");
    expect(relation("protobuf", "Money", "Amount")).toBe("undecidable");
    expect(relation("protobuf", "int32", "Status")).toBe("undecidable");
    expect(relation("protobuf", "double", "Money")).toBe("incompatible");
  });

  it("map fields are never decided here (serializer unknown marker covers them)", () => {
    expect(relation("protobuf", "map<string,string>", "map<string,int32>")).toBe("undecidable");
    expect(relation("protobuf", "map<string,string>", "map<string,string>")).toBe("equal");
  });
});

describe("compareTypes — GraphQL", () => {
  it("normalises whitespace inside list/non-null wrappers", () => {
    expect(relation("graphql", "[ String ! ] !", "[String!]!")).toBe("equal");
  });

  it("dropping non-null widens the value set; adding it narrows", () => {
    expect(relation("graphql", "String!", "String")).toBe("widening");
    expect(relation("graphql", "String", "String!")).toBe("narrowing");
    expect(relation("graphql", "[String!]!", "[String]!")).toBe("widening");
    expect(relation("graphql", "[String]", "[String!]")).toBe("narrowing");
  });

  it("mixed widening and narrowing is incompatible", () => {
    expect(relation("graphql", "[String!]", "[String]!")).toBe("incompatible");
  });

  it("list vs non-list and named-type changes are incompatible", () => {
    expect(relation("graphql", "[String]", "String")).toBe("incompatible");
    expect(relation("graphql", "Int", "Float")).toBe("incompatible");
    expect(relation("graphql", "User", "Account!")).toBe("incompatible");
  });

  it("a hostile 100k-deep wrapper string terminates without recursion", () => {
    const deep = "[".repeat(100_000) + "String" + "]".repeat(100_000);
    expect(relation("graphql", deep, deep)).toBe("equal");
    expect(relation("graphql", deep, "[".repeat(99_999) + "String" + "]".repeat(99_999))).toBe("incompatible");
  });
});
