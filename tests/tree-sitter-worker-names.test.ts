/**
 * Names that are built from source text (UnknownExternal names, rendered callees, route paths):
 * control characters are removed, Unicode format characters are rejected, long text is cut and
 * suffixed with a digest so distinct texts stay distinct and every log or terminal stays safe.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_NAME_CHARS,
  MAX_QUALIFIED_NAME_CHARS,
} from "../adapters/jvm-php/src/worker/limits.js";
import {
  REJECTED_NAME_PREFIX,
  boundedName,
  boundedQualifiedName,
  digest12,
  sanitizeText,
} from "../adapters/jvm-php/src/worker/names.js";

describe("sanitizeText", () => {
  it("removes C0 and C1 controls, DEL and the line and paragraph separators", () => {
    expect(sanitizeText("a\u0000b\u001bc\u007fd\u0085e f g\nh\ti")).toBe("abcdefghi");
  });

  it("returns clean text unchanged, including non-ASCII letters and emoji", () => {
    expect(sanitizeText("Sipariş.getir() \u{1F600}")).toBe("Sipariş.getir() \u{1F600}");
  });

  it("rejects text with a Unicode format character instead of passing it on", () => {
    for (const character of ["​", "‍", "‮", "⁦", "﻿", "؜"]) {
      expect(sanitizeText(`a${character}b`)).toBeUndefined();
    }
  });
});

describe("boundedName", () => {
  it("keeps names up to the limit unchanged", () => {
    const name = "n".repeat(MAX_NAME_CHARS);
    expect(boundedName(name)).toBe(name);
  });

  it("cuts a longer name and suffixes 12 hex digits of the SHA-256 of the whole text", () => {
    const name = `${"a".repeat(MAX_NAME_CHARS)}${"b".repeat(50)}`;
    const digest = createHash("sha256").update(name, "utf8").digest("hex").slice(0, 12);
    expect(boundedName(name)).toBe(`${"a".repeat(MAX_NAME_CHARS)}...#${digest}`);
    expect(digest12(name)).toBe(digest);
  });

  it("keeps two long names that differ only after the cut distinct", () => {
    const head = "x".repeat(MAX_NAME_CHARS);
    expect(boundedName(`${head}1`)).not.toBe(boundedName(`${head}2`));
  });

  it("never cuts a surrogate pair in half", () => {
    const name = `${"a".repeat(MAX_NAME_CHARS - 1)}\u{1F600}tail`;
    const bounded = boundedName(name);
    const cut = bounded.slice(0, bounded.indexOf("...#"));
    // encodeURIComponent throws on a lone surrogate.
    expect(() => encodeURIComponent(cut)).not.toThrow();
  });

  it("removes controls before measuring", () => {
    expect(boundedName(`a${"\u0000".repeat(500)}b`)).toBe("ab");
  });

  it("replaces a name with a format character by a fixed prefix and the digest of the original", () => {
    const original = "evil‮gnp.exe";
    expect(boundedName(original)).toBe(`${REJECTED_NAME_PREFIX}#${digest12(original)}`);
  });

  it("is deterministic", () => {
    const name = "q".repeat(900);
    expect(boundedName(name)).toBe(boundedName(name));
  });
});

describe("boundedQualifiedName", () => {
  it("uses the larger declared-name limit", () => {
    const within = "p".repeat(MAX_QUALIFIED_NAME_CHARS);
    expect(boundedQualifiedName(within)).toBe(within);
    expect(boundedQualifiedName(`${within}z`)).toMatch(new RegExp(`^p{${MAX_QUALIFIED_NAME_CHARS}}\\.\\.\\.#[0-9a-f]{12}$`, "u"));
  });
});
