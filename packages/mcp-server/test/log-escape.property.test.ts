import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { escapeLogValue, logLine } from "../src/log-escape.js";

/**
 * Property-based tests (fast-check) for the stderr log sanitizer.
 *
 * The unsafe set is written from the module contract, not copied from its
 * regular expression: C0 controls, DEL, C1 controls (NEL included), U+2028 /
 * U+2029 and the bidirectional formatting controls. The seed and the run
 * count are fixed, so every CI run checks the same inputs.
 */
const RUN = { seed: 0x10e5ca9e, numRuns: 400 } as const;

function codePointRange(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_unused, index) => from + index);
}

const UNSAFE_CODE_POINTS: ReadonlySet<number> = new Set([
  ...codePointRange(0x00, 0x1f),
  0x7f,
  ...codePointRange(0x80, 0x9f),
  0x061c,
  0x200e,
  0x200f,
  0x2028,
  0x2029,
  ...codePointRange(0x202a, 0x202e),
  ...codePointRange(0x2066, 0x2069),
]);

/** Characters that end a line for a terminal, a log viewer or a line-splitting reader. */
const LINE_BREAK = new RegExp("[\\n\\r\\v\\f\\u0085\\u2028\\u2029]");

const BACKSLASH = "\\";

function unsafeCount(text: string): number {
  let count = 0;
  for (const character of text) {
    if (UNSAFE_CODE_POINTS.has(character.codePointAt(0) ?? -1)) count += 1;
  }
  return count;
}

/** Inverse of the escaping, for values that hold no backslash of their own. */
function decodeLogEscapes(text: string): string {
  return text.replace(/\\(?:([nrt])|u([0-9a-f]{4}))/g, (_match, short: string | undefined, hex: string | undefined) => {
    if (short === "n") return "\n";
    if (short === "r") return "\r";
    if (short === "t") return "\t";
    return String.fromCharCode(Number.parseInt(hex ?? "", 16));
  });
}

const unsafeCharacter = fc.constantFrom(...[...UNSAFE_CODE_POINTS].map((code) => String.fromCharCode(code)));
/** Any code point, lone surrogates (0xd800-0xdfff) included. */
const anyCodePoint = fc.integer({ min: 0, max: 0x10ffff }).map((code) => String.fromCodePoint(code));
const printableAscii = fc.integer({ min: 0x20, max: 0x7e }).map((code) => String.fromCharCode(code));
const safeCodePoint = anyCodePoint.filter((character) => unsafeCount(character) === 0);

/** Arbitrary text, weighted towards the unsafe characters and the characters of an escape. */
const anyText = fc.string({
  unit: fc.oneof(unsafeCharacter, anyCodePoint, printableAscii, fc.constantFrom(BACKSLASH, "u", "n", "0")),
  maxLength: 48,
});
const safeText = fc.string({ unit: fc.oneof(safeCodePoint, printableAscii, fc.constant(BACKSLASH)), maxLength: 48 });
const textWithoutBackslash = fc.string({
  unit: fc.oneof(unsafeCharacter, anyCodePoint, printableAscii).filter((character) => character !== BACKSLASH),
  maxLength: 48,
});

describe("escapeLogValue (property-based)", () => {
  it("leaves no unsafe character, so the value stays on one line", () => {
    fc.assert(
      fc.property(anyText, (value) => {
        const escaped = escapeLogValue(value);
        expect(unsafeCount(escaped)).toBe(0);
        expect(LINE_BREAK.test(escaped)).toBe(false);
      }),
      RUN,
    );
  });

  it("keeps every other character as it is: printable ASCII, backslashes, non-ASCII, lone surrogates", () => {
    fc.assert(
      fc.property(safeText, (value) => {
        expect(escapeLogValue(value)).toBe(value);
      }),
      RUN,
    );
  });

  it("names each escaped character: without a backslash in the value, the escapes decode back to it", () => {
    fc.assert(
      fc.property(textWithoutBackslash, (value) => {
        expect(decodeLogEscapes(escapeLogValue(value))).toBe(value);
      }),
      RUN,
    );
  });

  it("formats non-string values through String() and escapes the result", () => {
    const primitive = fc.oneof(
      fc.integer(),
      fc.double(),
      fc.bigInt(),
      fc.boolean(),
      fc.constant(null),
      fc.constant(undefined),
    );
    fc.assert(
      fc.property(primitive, (value) => {
        expect(escapeLogValue(value)).toBe(String(value));
      }),
      RUN,
    );
  });
});

describe("logLine (property-based)", () => {
  const value = fc.oneof(anyText, fc.integer(), fc.double(), fc.boolean(), fc.constant(null), fc.constant(undefined));

  it("takes every unsafe character of the line from the literal parts, never from a value", () => {
    fc.assert(
      fc.property(anyText, fc.array(fc.tuple(value, anyText), { maxLength: 5 }), (head, rest) => {
        const literals = [head, ...rest.map(([, literal]) => literal)];
        const strings: TemplateStringsArray = Object.assign([...literals], { raw: [...literals] });
        const line = logLine(strings, ...rest.map(([interpolated]) => interpolated));
        const literalUnsafe = literals.reduce((sum, literal) => sum + unsafeCount(literal), 0);
        expect(unsafeCount(line)).toBe(literalUnsafe);
        expect(line.startsWith(head)).toBe(true);
        expect(line.endsWith(literals.at(-1) ?? "")).toBe(true);
      }),
      RUN,
    );
  });
});
