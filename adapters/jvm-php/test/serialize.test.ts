/**
 * The chunked response encoder must write exactly the bytes of `JSON.stringify(response)` plus a
 * newline, whatever the shape: arrays below and above the slice size, empty arrays, keys with an
 * undefined value, non-ASCII text, escaped lone surrogates, and chunk boundaries inside a long line.
 */
import { describe, expect, it } from "vitest";
import { encodeResponseLine, encodeText } from "../src/worker/serialize.js";

function joined(line: { readonly chunks: readonly Uint8Array[] }): Buffer {
  return Buffer.concat(line.chunks);
}

function expectSameBytes(response: object): void {
  const encoded = encodeResponseLine(response);
  const expected = Buffer.from(`${JSON.stringify(response)}\n`, "utf8");
  expect(joined(encoded).equals(expected)).toBe(true);
  expect(encoded.bytes).toBe(expected.length);
}

const item = (index: number): object => ({ kind: "Method", qualifiedName: `p.C${String(index)}.m`, attributes: { cyclomatic: index } });

describe("encodeResponseLine", () => {
  it("equals JSON.stringify for an empty object and for scalar fields only", () => {
    expectSameBytes({});
    expectSameBytes({ id: 7, status: "ready", coverageRatio: 0.5, flag: false, none: null });
  });

  it("equals JSON.stringify for arrays of every size around the slice size", () => {
    for (const count of [0, 1, 255, 256, 257, 512, 513, 1_000]) {
      expectSameBytes({ id: "a", nodes: Array.from({ length: count }, (_, index) => item(index)), tail: "z" });
    }
  });

  it("leaves out keys whose value is undefined, as JSON.stringify does", () => {
    expectSameBytes({ id: 1, abortedPath: undefined, nodes: [item(1)], edges: undefined });
    expectSameBytes({ first: undefined, second: 2 });
  });

  it("turns undefined array elements into null and keeps nested objects and arrays intact", () => {
    expectSameBytes({ list: Array.from({ length: 600 }, (_, index) => (index % 7 === 0 ? undefined : { nested: [index, [index]] })) });
  });

  it("keeps non-ASCII text and escaped lone surrogates byte for byte", () => {
    const text = `ünï code \u{1F600} lone:\uD800 lone2:\uDC00 \u0000 "quote" back\\slash`;
    expectSameBytes({ warnings: [text], nodes: Array.from({ length: 700 }, (_, index) => ({ name: `${text}${String(index)}` })) });
  });

  it("splits a long line into several chunks without splitting a code point", () => {
    const nodes = Array.from({ length: 20_000 }, (_, index) => ({ name: `näme-${String(index)}-\u{1F600}`, pad: "x".repeat(60) }));
    const response = { id: 1, nodes, edges: nodes, evidence: nodes };
    const encoded = encodeResponseLine(response);
    expect(encoded.chunks.length).toBeGreaterThan(3);
    for (const chunk of encoded.chunks) expect(chunk.length).toBeLessThan(4 * 1024 * 1024);
    expectSameBytes(response);
  });

  it("encodes the line the worker sends for a small error as one chunk", () => {
    const line = encodeText('{"id":1}\n');
    expect(line.chunks).toHaveLength(1);
    expect(joined(line).toString("utf8")).toBe('{"id":1}\n');
    expect(line.bytes).toBe(9);
  });
});
