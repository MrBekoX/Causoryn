import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { defangHttpUrls, escapeSvgText } from "../src/architecture-layout.js";

/**
 * Property-based tests (fast-check) for the text escaping of the SVG and
 * HTML architecture exports: repository names and host annotations become
 * element text and attribute values there. The seed and the run count are
 * fixed, so every CI run checks the same inputs.
 */
const RUN = { seed: 0x5a6e5c, numRuns: 400 } as const;

const markupFragment = fc.constantFrom(
  "<",
  ">",
  "&",
  '"',
  "'",
  "<script>",
  "</svg>",
  '" onload="',
  "&amp;",
  "&lt;",
  "&#39;",
  "&#58;",
  "http://",
  "HTTPS://",
  "https:",
  "//",
  "h",
  "t",
  "p",
  "s",
  ":",
  "/",
);
const markupText = fc.string({
  unit: fc.oneof(markupFragment, fc.string({ unit: "binary", minLength: 1, maxLength: 1 })),
  maxLength: 32,
});

/** Character references the escaping may emit; the `&amp;` one is decoded last. */
function decodeReferences(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#58;/g, ":")
    .replace(/&amp;/g, "&");
}

describe("escapeSvgText (property-based)", () => {
  it("leaves no tag, quote or bare ampersand, and decodes back to the value", () => {
    fc.assert(
      fc.property(markupText, (value) => {
        const escaped = escapeSvgText(value);
        expect(escaped).not.toMatch(/[<>"']/);
        expect(escaped.replace(/&(?:amp|lt|gt|quot|#39);/g, "")).not.toContain("&");
        expect(decodeReferences(escaped)).toBe(value);
      }),
      RUN,
    );
  });
});

describe("defangHttpUrls (property-based)", () => {
  it("leaves no raw http(s):// in escaped text and still decodes back to the value", () => {
    fc.assert(
      fc.property(markupText, (value) => {
        const defanged = defangHttpUrls(escapeSvgText(value));
        expect(defanged).not.toMatch(/https?:\/\//i);
        expect(defanged).not.toMatch(/[<>"']/);
        expect(decodeReferences(defanged)).toBe(value);
      }),
      RUN,
    );
  });
});
