import {
  EQUAL_TYPES,
  incompatible,
  narrowing,
  undecidable,
  widening,
  type TypeComparison,
} from "./type-relation.js";

/**
 * SQL column type comparison with deterministic normalisation: upper case,
 * collapsed whitespace, no blanks around `(`, `)` and `,`, dialect aliases
 * (INT/INTEGER/INT4, CHARACTER VARYING/VARCHAR, NUMERIC/DECIMAL, DOUBLE
 * PRECISION/FLOAT8, TIMESTAMP WITH(OUT) TIME ZONE, ...) and MySQL integer
 * display widths (`INT(11)`) are folded away.
 *
 * Hand-written scanning (one pass in `compactSql`, indexOf + anchored digit
 * checks) keeps hostile input linear; nothing here backtracks. Quoted literals
 * are never case-folded or collapsed. The canonical forms in the reasons can be
 * as long as the input; consumers clip a reason before it enters a summary.
 */

type Family =
  | "integer"
  | "decimal"
  | "float"
  | "string"
  | "temporal"
  | "boolean"
  | "uuid"
  | "json"
  | "binary"
  | "other";

const TYPE_FAMILY: ReadonlyMap<string, Family> = new Map([
  ["TINYINT", "integer"], ["SMALLINT", "integer"], ["MEDIUMINT", "integer"], ["INTEGER", "integer"], ["BIGINT", "integer"],
  ["DECIMAL", "decimal"],
  ["REAL", "float"], ["DOUBLE", "float"], ["FLOAT", "float"],
  ["CHAR", "string"], ["VARCHAR", "string"], ["TEXT", "string"],
  ["DATE", "temporal"], ["TIME", "temporal"], ["TIMETZ", "temporal"], ["TIMESTAMP", "temporal"],
  ["TIMESTAMPTZ", "temporal"], ["DATETIME", "temporal"],
  ["BOOLEAN", "boolean"],
  ["UUID", "uuid"],
  ["JSON", "json"], ["JSONB", "json"],
  ["BYTEA", "binary"], ["BLOB", "binary"], ["BINARY", "binary"], ["VARBINARY", "binary"],
]);

const ALIASES: ReadonlyMap<string, string> = new Map([
  ["INT", "INTEGER"], ["INT4", "INTEGER"], ["SERIAL", "INTEGER"],
  ["INT2", "SMALLINT"], ["SMALLSERIAL", "SMALLINT"],
  ["INT8", "BIGINT"], ["BIGSERIAL", "BIGINT"],
  ["BOOL", "BOOLEAN"],
  ["CHARACTER VARYING", "VARCHAR"], ["CHAR VARYING", "VARCHAR"],
  ["CHARACTER", "CHAR"], ["BPCHAR", "CHAR"],
  ["NUMERIC", "DECIMAL"], ["DEC", "DECIMAL"],
  ["FLOAT4", "REAL"],
  ["FLOAT8", "DOUBLE"], ["DOUBLE PRECISION", "DOUBLE"],
  ["TIMESTAMP WITHOUT TIME ZONE", "TIMESTAMP"], ["TIMESTAMP WITH TIME ZONE", "TIMESTAMPTZ"],
  ["TIME WITHOUT TIME ZONE", "TIME"], ["TIME WITH TIME ZONE", "TIMETZ"],
]);

const INTEGER_BITS: ReadonlyMap<string, number> = new Map([
  ["TINYINT", 8], ["SMALLINT", 16], ["MEDIUMINT", 24], ["INTEGER", 32], ["BIGINT", 64],
]);

const FLOAT_RANK: ReadonlyMap<string, number> = new Map([["REAL", 1], ["DOUBLE", 2]]);

interface SqlType {
  readonly name: string;
  readonly family: Family;
  /** Numeric parameters in parentheses; undefined when none, `[]` marker never used. */
  readonly params: readonly number[] | undefined;
  readonly unsigned: boolean;
  /** Canonical spelling; equal canonical text means equal types. */
  readonly canonical: string;
}

const BLANK = /\s/u;

/**
 * Upper-case, collapse blanks and drop blanks adjacent to `(`, `)` and `,`, in
 * ONE pass over the code points. Text inside quotes ('…', "…", `…`) is copied
 * verbatim: case and spacing are part of a literal's value (ENUM('on') and
 * ENUM('ON') differ), and an unterminated quote keeps the rest verbatim instead
 * of guessing. The last emitted character is tracked in a variable and chunks
 * are joined once at the end, so a hostile megabyte of tokens stays linear
 * (reading the tail of a growing string flattens it again on every blank).
 */
function compactSql(raw: string): string {
  const out: string[] = [];
  let prev = "";
  let pendingBlank = false;
  let quote = "";
  for (const ch of raw) {
    if (quote !== "") {
      out.push(ch);
      prev = ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (BLANK.test(ch)) {
      pendingBlank = prev !== "";
      continue;
    }
    if (pendingBlank) {
      pendingBlank = false;
      if (prev !== "(" && prev !== "," && ch !== ")" && ch !== "," && ch !== "(") out.push(" ");
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out.push(ch);
      prev = ch;
      continue;
    }
    const upper = ch.toUpperCase();
    out.push(upper);
    prev = upper.slice(-1);
  }
  return out.join("");
}

function isDigits(text: string): boolean {
  if (text.length === 0 || text.length > 9) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function parseSqlType(raw: string): SqlType {
  const text = compactSql(raw);
  const open = text.indexOf("(");
  let head = text;
  let tail = "";
  let params: number[] | undefined;
  if (open !== -1) {
    const close = text.indexOf(")", open);
    if (close === -1) return { name: text, family: "other", params: undefined, unsigned: false, canonical: text };
    const parts = text.slice(open + 1, close).split(",");
    if (!parts.every(isDigits)) {
      return { name: text, family: "other", params: undefined, unsigned: false, canonical: text };
    }
    params = parts.map(Number);
    head = text.slice(0, open);
    tail = text.slice(close + 1).trim();
  }
  const words = [...head.split(" "), ...(tail.length === 0 ? [] : tail.split(" "))].filter((word) => word.length > 0);
  const unsigned = words.includes("UNSIGNED");
  const nameWords = words.filter((word) => word !== "UNSIGNED" && word !== "SIGNED" && word !== "ZEROFILL");
  const joined = nameWords.join(" ");
  const name = ALIASES.get(joined) ?? joined;
  const family = TYPE_FAMILY.get(name) ?? "other";
  // MySQL integer display width (INT(11)) carries no value-set meaning.
  const keptParams = family === "integer" ? undefined : params;
  const canonical =
    name + (keptParams === undefined ? "" : `(${keptParams.join(",")})`) + (unsigned ? " UNSIGNED" : "");
  return { name, family, params: keptParams, unsigned, canonical };
}

function groupOf(family: Family): string {
  return family === "integer" || family === "decimal" || family === "float" ? "numeric" : family;
}

function compareIntegers(a: SqlType, b: SqlType): TypeComparison {
  const bitsA = INTEGER_BITS.get(a.name) ?? 0;
  const bitsB = INTEGER_BITS.get(b.name) ?? 0;
  if (!a.unsigned && b.unsigned) {
    return incompatible(`${a.canonical} -> ${b.canonical}: negative values are no longer representable`);
  }
  const fits = a.unsigned && !b.unsigned ? bitsB > bitsA : bitsB >= bitsA;
  return fits
    ? widening(`${a.canonical} -> ${b.canonical}: every old integer value still fits`)
    : narrowing(`${a.canonical} -> ${b.canonical}: old values may no longer fit`);
}

function compareSqlStringTypes(a: SqlType, b: SqlType): TypeComparison {
  if (a.name === "CHAR" || b.name === "CHAR") {
    return undecidable("CHAR padding semantics differ by dialect, so a CHAR change cannot be judged");
  }
  const lengthOf = (type: SqlType): number =>
    type.name === "TEXT" ? Number.POSITIVE_INFINITY : (type.params?.[0] ?? Number.POSITIVE_INFINITY);
  const lenA = lengthOf(a);
  const lenB = lengthOf(b);
  if (lenA === lenB) {
    return undecidable("VARCHAR without length vs TEXT: both unbounded; equivalence is dialect-dependent");
  }
  return lenB > lenA
    ? widening(`${a.canonical} -> ${b.canonical}: maximum length grew (old values still fit)`)
    : narrowing(`${a.canonical} -> ${b.canonical}: maximum length shrank (old values may not fit)`);
}

function compareDecimals(a: SqlType, b: SqlType): TypeComparison {
  if (a.params === undefined || b.params === undefined) {
    return undecidable("DECIMAL without explicit precision/scale has a dialect-dependent default");
  }
  const scaleA = a.params[1] ?? 0;
  const scaleB = b.params[1] ?? 0;
  const intA = (a.params[0] ?? 0) - scaleA;
  const intB = (b.params[0] ?? 0) - scaleB;
  if (scaleB >= scaleA && intB >= intA) {
    return widening(`${a.canonical} -> ${b.canonical}: scale and integer digits did not shrink`);
  }
  if (scaleB <= scaleA && intB <= intA) {
    return narrowing(`${a.canonical} -> ${b.canonical}: scale or integer digits shrank`);
  }
  return incompatible(`${a.canonical} -> ${b.canonical}: scale and integer digits moved in opposite directions`);
}

export function compareSqlTypes(before: string, after: string): TypeComparison {
  const a = parseSqlType(before);
  const b = parseSqlType(after);
  if (a.canonical === b.canonical) return EQUAL_TYPES;
  if (a.family === "other" || b.family === "other") {
    return undecidable(`${a.canonical} -> ${b.canonical}: a type is not in the known SQL type table`);
  }
  if (groupOf(a.family) !== groupOf(b.family)) {
    return incompatible(`${a.canonical} -> ${b.canonical}: the type family changed (${a.family} -> ${b.family})`);
  }
  if (a.family !== b.family) {
    return undecidable(`${a.canonical} -> ${b.canonical}: a numeric family change depends on the value range`);
  }
  switch (a.family) {
    case "integer":
      return compareIntegers(a, b);
    case "string":
      return compareSqlStringTypes(a, b);
    case "decimal":
      return compareDecimals(a, b);
    case "float": {
      const rankA = FLOAT_RANK.get(a.name);
      const rankB = FLOAT_RANK.get(b.name);
      if (rankA === undefined || rankB === undefined) {
        return undecidable("FLOAT precision is dialect-dependent");
      }
      return rankB > rankA
        ? widening(`${a.canonical} -> ${b.canonical}: wider floating point type`)
        : narrowing(`${a.canonical} -> ${b.canonical}: narrower floating point type (precision loss)`);
    }
    case "temporal": {
      const precisionA = a.params?.[0];
      const precisionB = b.params?.[0];
      if (a.name === b.name && precisionA !== undefined && precisionB !== undefined) {
        return precisionB > precisionA
          ? widening(`${a.canonical} -> ${b.canonical}: fractional-second precision grew`)
          : narrowing(`${a.canonical} -> ${b.canonical}: fractional-second precision shrank`);
      }
      return undecidable(`${a.canonical} -> ${b.canonical}: temporal type semantics (zone, precision) differ`);
    }
    default:
      return undecidable(`${a.canonical} -> ${b.canonical}: a change inside the ${a.family} family is not judged`);
  }
}
