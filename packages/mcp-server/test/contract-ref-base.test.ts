import { sha256Hex, utf8Encode } from "@causoryn/domain";
import { describe, expect, it } from "vitest";

import { refIsBaseState } from "../src/tools/verify/contract-ref-base.js";

/**
 * Does the text at the git ref equal the state the base snapshot was indexed from? The snapshot keeps only the
 * inventory content hash of the spec file: sha256 over the UTF-8 bytes of the text as read (no line-ending
 * normalisation, BOM kept).
 */

const inventoryHash = (text: string): string => sha256Hex(utf8Encode(text));

const LF = "openapi: 3.1.0\ninfo:\n  title: Orders\n  version: 1.0.0\n";
const CRLF = LF.replaceAll("\n", "\r\n");

describe("refIsBaseState", () => {
  it("is true when the base hash is the hash of the blob (same bytes)", () => {
    expect(refIsBaseState(inventoryHash(LF), LF)).toBe(true);
    expect(refIsBaseState(inventoryHash(CRLF), CRLF)).toBe(true);
  });

  it("is true when the base was indexed from the CRLF checkout of an LF blob", () => {
    expect(refIsBaseState(inventoryHash(CRLF), LF)).toBe(true);
  });

  it("is true for a blob with mixed line endings whose checkout is all CRLF", () => {
    const mixed = "a: 1\r\nb: 2\nc: 3\r\n";
    expect(refIsBaseState(inventoryHash("a: 1\r\nb: 2\r\nc: 3\r\n"), mixed)).toBe(true);
    expect(refIsBaseState(inventoryHash(mixed), mixed)).toBe(true);
  });

  it("is false when the base hash differs: the ref holds another state than the base snapshot", () => {
    expect(refIsBaseState(inventoryHash(LF.replace("Orders", "Payments")), LF)).toBe(false);
    expect(refIsBaseState(inventoryHash(CRLF.replace("Orders", "Payments")), LF)).toBe(false);
  });

  it("is false when the base snapshot has no hash for the spec (undefined): the gate cannot clear it", () => {
    expect(refIsBaseState(undefined, LF)).toBe(false);
  });

  it("a trailing newline or a BOM is a content difference (no normalisation beyond line endings)", () => {
    expect(refIsBaseState(inventoryHash(LF), LF.trimEnd())).toBe(false);
    expect(refIsBaseState(inventoryHash(`\uFEFF${LF}`), LF)).toBe(false);
    expect(refIsBaseState(inventoryHash(`\uFEFF${LF}`), `\uFEFF${LF}`)).toBe(true);
  });

  it("hashes the UTF-8 bytes, so non-ASCII text matches too", () => {
    const text = "title: Siparişler\nnote: 注文\n";
    expect(refIsBaseState(inventoryHash(text), text)).toBe(true);
    expect(refIsBaseState(inventoryHash(text.replaceAll("\n", "\r\n")), text)).toBe(true);
  });

  it("a lone carriage return is not a line ending it converts (it stays a difference)", () => {
    const lone = "a: 1\rb: 2\n";
    expect(refIsBaseState(inventoryHash("a: 1\rb: 2\r\n"), lone)).toBe(true);
    expect(refIsBaseState(inventoryHash("a: 1\r\nb: 2\r\n"), lone)).toBe(false);
  });
});
