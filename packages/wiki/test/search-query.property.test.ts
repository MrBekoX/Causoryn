import { Buffer } from "node:buffer";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { decodeWikiSearchCursor, encodeWikiSearchCursor } from "../src/search-cursor.js";
import { buildWikiMatchExpression, normalizeWikiSearchQuery } from "../src/search-query.js";

/**
 * Property-based tests (fast-check) for the wiki search input path: query
 * normalisation, the FTS5 phrase expression built from it, and the opaque
 * search cursor. All three take text that comes from an MCP client. The seed
 * and the run count are fixed, so every CI run checks the same inputs.
 */
const RUN = { seed: 0x5ea2c4, numRuns: 400 } as const;

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

const controlCharacter = fc.oneof(
  fc.integer({ min: 0x00, max: 0x1f }),
  fc.constant(0x7f),
  fc.integer({ min: 0x80, max: 0x9f }),
).map((code) => String.fromCharCode(code));
/** FTS5 query syntax: phrase quotes, grouping, prefix, column filter, boolean and NEAR operators. */
const ftsSyntax = fc.constantFrom('"', '""', "(", ")", "*", ":", "^", "+", "-", "AND", "OR", "NOT", "NEAR", "NEAR(", "title:");
// Built from code points so no editor or tool turns them into raw invisible characters.
const unicodeSpaces = [0x00a0, 0x3000, 0xfeff].map((code) => String.fromCharCode(code));
const whitespace = fc.constantFrom(" ", "  ", "\t", "\n", "\r\n", ...unicodeSpaces);
const queryText = fc.string({
  unit: fc.oneof(ftsSyntax, whitespace, controlCharacter, fc.string({ unit: "binary", minLength: 1, maxLength: 1 })),
  maxLength: 32,
});

/**
 * Reads `expression` as one FTS5 string ("..." with "" for an embedded
 * quote) and returns its text; throws when anything is left after the
 * closing quote, so the expression could hold a second token or an operator.
 */
function readFtsString(expression: string): string {
  if (!expression.startsWith('"')) throw new Error("does not open with a quote");
  let text = "";
  for (let i = 1; i < expression.length; i += 1) {
    const character = expression.charAt(i);
    if (character !== '"') {
      text += character;
      continue;
    }
    if (expression.charAt(i + 1) === '"') {
      text += '"';
      i += 1;
      continue;
    }
    if (i !== expression.length - 1) throw new Error(`text after the closing quote at ${i}`);
    return text;
  }
  throw new Error("unterminated string");
}

describe("normalizeWikiSearchQuery (property-based)", () => {
  it("is idempotent", () => {
    fc.assert(
      fc.property(queryText, (raw) => {
        const normalized = normalizeWikiSearchQuery(raw);
        expect(normalizeWikiSearchQuery(normalized)).toBe(normalized);
      }),
      RUN,
    );
  });

  it("leaves no control character, no edge whitespace and only single plain spaces", () => {
    fc.assert(
      fc.property(queryText, (raw) => {
        const normalized = normalizeWikiSearchQuery(raw);
        for (const character of normalized) expect(isControl(character.charCodeAt(0))).toBe(false);
        expect(normalized).toBe(normalized.trim());
        expect(normalized).not.toMatch(/ {2}|[^\S ]/u);
      }),
      RUN,
    );
  });

  it("keeps every other character, in order", () => {
    fc.assert(
      fc.property(queryText, (raw) => {
        const kept = [...raw].filter((character) => !isControl(character.charCodeAt(0)) && !/\s/u.test(character));
        expect(normalizeWikiSearchQuery(raw).replaceAll(" ", "")).toBe(kept.join(""));
      }),
      RUN,
    );
  });
});

describe("buildWikiMatchExpression (property-based)", () => {
  it("is a single FTS5 string whose text is the query, so no query character acts as an operator", () => {
    fc.assert(
      fc.property(queryText, (raw) => {
        const query = normalizeWikiSearchQuery(raw);
        const expression = buildWikiMatchExpression(query);
        expect(readFtsString(expression)).toBe(query);
        // FTS5 reads the expression as a C string: a NUL would end it early.
        expect(expression).not.toContain("\u0000");
      }),
      RUN,
    );
  });
});

describe("wiki search cursor (property-based)", () => {
  it("decodes every encoded offset back to it", () => {
    fc.assert(
      fc.property(fc.nat({ max: Number.MAX_SAFE_INTEGER }), (offset) => {
        expect(decodeWikiSearchCursor(encodeWikiSearchCursor(offset))).toBe(offset);
      }),
      RUN,
    );
  });

  it("returns null or a non-negative integer for any string or encoded JSON value, and never throws", () => {
    const encodedJson = fc
      .oneof(fc.jsonValue(), fc.record({ v: fc.oneof(fc.constant(1), fc.jsonValue()), o: fc.oneof(fc.integer(), fc.double()) }))
      .map((value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url"));
    fc.assert(
      fc.property(fc.oneof(encodedJson, fc.string({ unit: "binary", maxLength: 64 })), (cursor) => {
        const decoded = decodeWikiSearchCursor(cursor);
        expect(decoded === null || (Number.isInteger(decoded) && decoded >= 0)).toBe(true);
      }),
      RUN,
    );
  });
});
