import { describe, expect, it } from "vitest";

import { plainTextViolation } from "../src/tools/wiki/wiki-annotate-limits.js";

/**
 * WP4 fix round 2 — item 4: a note or alias a person approves by reading must
 * not be able to look empty. Besides the Unicode format characters (round 1),
 * the blank-looking characters that are NOT format characters are rejected:
 * the Hangul fillers, the Braille blank and a variation selector that does not
 * follow a base character. A variation selector after a letter or an emoji
 * stays allowed, and so do Turkish text, emoji, NBSP and the ideographic space
 * (the decisions of round 1 are unchanged).
 *
 * Evidence: TŞ v2.1 §16A.6 (AI text stays distinguishable and reviewable).
 */

/** Builds a string from code points so the source holds no invisible characters. */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

describe("plainTextViolation: blank-looking characters (round 2, item 4)", () => {
  const blank: [string, string][] = [
    ["Hangul choseong filler", `note${cp(0x115f)}`],
    ["Hangul jungseong filler", `note${cp(0x1160)}`],
    ["Hangul filler", cp(0x3164)],
    ["halfwidth Hangul filler", `a${cp(0xffa0)}b`],
    ["Braille blank", cp(0x2800)],
    ["only a variation selector", cp(0xfe0f)],
    ["variation selector at the start", `${cp(0xfe0f)}text`],
    ["variation selector after a space", `a ${cp(0xfe0f)}b`],
    ["second variation selector in a row", `a${cp(0xfe0f, 0xfe0f)}`],
    ["variation selector supplement at the start", cp(0xe0100)],
    ["variation selector supplement after a space", `a ${cp(0xe01ef)}`],
    ["variation selector after a no-break space", `a${cp(0xa0, 0xfe0f)}`],
    ["variation selector after an ideographic space", `a${cp(0x3000, 0xfe0f)}`],
  ];

  it.each(blank)("rejects %s", (_label, text) => {
    expect(plainTextViolation(text, true)).toBe("invisible");
    expect(plainTextViolation(text, false)).toBe("invisible");
  });

  it("rejects a variation selector right after a line break in a body", () => {
    expect(plainTextViolation(`a\n${cp(0xfe00)}b`, true)).toBe("invisible");
  });

  const allowed: [string, string][] = [
    ["Turkish text", "Sipariş akışı: ğüşiöç İĞÜŞÖÇ → ✔"],
    ["emoji", cp(0x1f600)],
    ["emoji with a variation selector", `${cp(0x2764, 0xfe0f)} ok`],
    ["a letter with a variation selector", `a${cp(0xfe0f)}`],
    ["a supplementary variation selector after a CJK character", cp(0x6c49, 0xe0100)],
    ["a keycap sequence", `1${cp(0xfe0f, 0x20e3)}`],
    ["no-break space", `a${cp(0xa0)}b`],
    ["ideographic space", `a${cp(0x3000)}b`],
  ];

  it.each(allowed)("still accepts %s", (_label, text) => {
    expect(plainTextViolation(text, true)).toBeUndefined();
  });

  it("keeps the round 1 decisions: joiners and other format characters stay rejected", () => {
    expect(plainTextViolation(`${cp(0x1f468, 0x200d, 0x1f469)}`, true)).toBe("invisible");
    expect(plainTextViolation(`a${cp(0x200b)}b`, true)).toBe("invisible");
    expect(plainTextViolation(`a${cp(0x202e)}b`, true)).toBe("invisible");
    expect(plainTextViolation(`a${cp(0x85)}b`, true)).toBe("control");
  });
});
