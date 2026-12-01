import { Buffer } from "node:buffer";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { decodeCursor, encodeCursor } from "../src/cursor.js";

/**
 * Property-based tests (fast-check) for the opaque pagination cursor. A
 * cursor comes back from the MCP client, so decoding is a parser of untrusted
 * input: it returns a non-negative integer offset or null, and never throws.
 * The seed and the run count are fixed, so every CI run checks the same inputs.
 */
const RUN = { seed: 0x0c0450e5, numRuns: 400 } as const;

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value) ?? "", "utf8").toString("base64url");
}

/** The cursor contract: a `{ v: 1, o: <non-negative integer> }` record. */
function expectedOffset(json: unknown): number | null {
  if (json === null || typeof json !== "object") return null;
  const record = json as { v?: unknown; o?: unknown };
  if (record.v !== 1) return null;
  return typeof record.o === "number" && Number.isInteger(record.o) && record.o >= 0 ? record.o : null;
}

function isOffsetOrNull(decoded: number | null): boolean {
  return decoded === null || (Number.isInteger(decoded) && decoded >= 0);
}

describe("cursor codec (property-based)", () => {
  it("decodes every encoded offset back to it", () => {
    fc.assert(
      fc.property(fc.nat({ max: Number.MAX_SAFE_INTEGER }), (offset) => {
        expect(decodeCursor(encodeCursor(offset))).toBe(offset);
      }),
      RUN,
    );
  });

  it("encodes to unpadded URL-safe base64", () => {
    fc.assert(
      fc.property(fc.nat({ max: Number.MAX_SAFE_INTEGER }), (offset) => {
        expect(encodeCursor(offset)).toMatch(/^[A-Za-z0-9_-]+$/);
      }),
      RUN,
    );
  });

  it("returns null or a non-negative integer for any string, and never throws", () => {
    const base64urlText = fc.string({ unit: fc.constantFrom(...BASE64URL_ALPHABET), maxLength: 64 });
    fc.assert(
      fc.property(fc.oneof(base64urlText, fc.string({ unit: "binary", maxLength: 64 })), (cursor) => {
        expect(isOffsetOrNull(decodeCursor(cursor))).toBe(true);
      }),
      RUN,
    );
  });

  it("accepts an encoded JSON value only when it is a version-1 record with a non-negative integer offset", () => {
    const field = fc.oneof(fc.constant(1), fc.integer(), fc.double(), fc.jsonValue());
    const json = fc.oneof(
      fc.record({ v: field, o: field }, { requiredKeys: [] }),
      fc.record({ v: fc.constant(1), o: fc.oneof(fc.integer(), fc.double()) }),
      fc.jsonValue(),
    );
    fc.assert(
      fc.property(json, (value) => {
        const cursor = encodeJson(value);
        // What the decoder sees after the JSON round trip (-0 becomes 0, NaN becomes null).
        const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8") || "null");
        expect(decodeCursor(cursor)).toBe(expectedOffset(parsed));
      }),
      RUN,
    );
  });
});
