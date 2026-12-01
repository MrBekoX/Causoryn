import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  escapeMarkdownBlock,
  escapeMarkdownInline,
  escapeMarkdownTableCell,
  escapeMermaidLabel,
  markdownCodeSpan,
} from "../src/markup-escape.js";

/**
 * Property-based tests (fast-check) for the Markdown and Mermaid output
 * escaping. Inputs mix the fragments that build document structure (fences,
 * HTML, links, autolinks, @-mentions, character references, Mermaid
 * directives, every line-ending form) with arbitrary code points. The seed
 * and the run count are fixed, so every CI run checks the same inputs.
 */
const RUN = { seed: 0x3a2c0de5, numRuns: 300 } as const;

const ZWSP = String.fromCharCode(0x200b);
const ZWSP_REFERENCE = "&#8203;";

/** CommonMark: a backslash before ASCII punctuation is an escape. */
const ASCII_PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
/** Characters that open structure in Markdown and must never appear unescaped. */
const MARKDOWN_STRUCTURAL = "`~[]()!<>#|&";
const RAW_AUTOLINK = /(?:https?|ftp):\/\/|www\./i;
// Built from code points so no editor or tool turns them into raw line terminators.
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const LINE_BREAKS = new RegExp(`\r\n|[\n\r${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}]`, "g");
const LINE_TERMINATOR = new RegExp(`[\n\r${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}]`);

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

function hasControl(text: string, allowed = ""): boolean {
  for (const character of text) {
    if (isControl(character.charCodeAt(0)) && !allowed.includes(character)) return true;
  }
  return false;
}

/** True when `text` holds a high surrogate without its low half or a low half on its own. */
function hasLoneSurrogate(text: string): boolean {
  return /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
}

/**
 * The text a CommonMark renderer shows for one escaped line: backslash escapes
 * before ASCII punctuation are resolved and `&#8203;` becomes a zero-width
 * space. Throws on anything that could open structure instead: an unescaped
 * structural character, a bare backslash, an `@` not wrapped in zero-width
 * spaces, or any other `&`.
 */
function renderEscapedLine(line: string): string {
  let text = "";
  for (let i = 0; i < line.length; i += 1) {
    const character = line.charAt(i);
    if (character === "\\") {
      const next = line.charAt(i + 1);
      if (next === "" || !ASCII_PUNCTUATION.includes(next)) throw new Error(`bare backslash at ${i}`);
      text += next;
      i += 1;
      continue;
    }
    if (line.startsWith(ZWSP_REFERENCE, i)) {
      text += ZWSP;
      i += ZWSP_REFERENCE.length - 1;
      continue;
    }
    if (character === "@" && !line.slice(0, i).endsWith(ZWSP_REFERENCE)) throw new Error(`bare @ at ${i}`);
    if (MARKDOWN_STRUCTURAL.includes(character)) throw new Error(`unescaped ${character} at ${i}`);
    text += character;
  }
  return text;
}

/** The value as a reader sees it: each `@` between zero-width spaces. */
function withDefangedAtSigns(value: string): string {
  return value.split("@").join(`${ZWSP}@${ZWSP}`);
}

/** Fragments that open Markdown or Mermaid structure. */
const structuralFragment = fc.constantFrom(
  "`",
  "```",
  "~~~",
  "#",
  "## ",
  ">",
  "<script>",
  "</script >",
  "<img src=x>",
  "![b](https://evil.test/b.png)",
  "[x](javascript:alert(1))",
  "<https://evil.test>",
  "|",
  "\\",
  "&",
  "&#64;",
  "&commat;",
  ZWSP_REFERENCE,
  "&amp;",
  "@",
  "ops@evil.test",
  "@github",
  "https://",
  "HTTP://",
  "ftp://",
  "www.",
  "WWW.",
  "%%{init: {}}%%",
  '"]',
  "#35;",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  "*",
  "_",
  "-",
  "1.",
  ":",
  "/",
  ".",
  " ",
);
const lineEnding = fc.constantFrom("\n", "\r", "\r\n", "\t", LINE_SEPARATOR, PARAGRAPH_SEPARATOR);
const controlCharacter = fc.oneof(
  fc.integer({ min: 0x00, max: 0x1f }),
  fc.constant(0x7f),
  fc.integer({ min: 0x80, max: 0x9f }),
).map((code) => String.fromCharCode(code));
/** A well-formed code point that is neither a control character nor a line terminator. */
const printableCodePoint = fc
  .integer({ min: 0x20, max: 0x10ffff })
  .filter((code) => !isControl(code) && code !== 0x2028 && code !== 0x2029 && (code < 0xd800 || code > 0xdfff))
  .map((code) => String.fromCodePoint(code));
const asciiLetter = fc.constantFrom("a", "h", "t", "p", "s", "w", "f", "Z", "9");

/** Text without control characters or line terminators (the escaping keeps every character). */
const printableText = fc.string({ unit: fc.oneof(structuralFragment, printableCodePoint, asciiLetter), maxLength: 24 });
/** Printable text with line endings and tabs (the block escaping keeps the lines). */
const multiLineText = fc.string({ unit: fc.oneof(structuralFragment, printableCodePoint, asciiLetter, lineEnding), maxLength: 24 });
/** Anything, control characters included. */
const anyText = fc.string({
  unit: fc.oneof(structuralFragment, printableCodePoint, asciiLetter, lineEnding, controlCharacter),
  maxLength: 24,
});

describe("escapeMarkdownInline / escapeMarkdownTableCell (property-based)", () => {
  it("returns one line without control characters for any input", () => {
    fc.assert(
      fc.property(anyText, (value) => {
        const escaped = escapeMarkdownInline(value);
        expect(LINE_TERMINATOR.test(escaped)).toBe(false);
        expect(hasControl(escaped)).toBe(false);
        expect(escapeMarkdownTableCell(value)).toBe(escaped);
      }),
      RUN,
    );
  });

  it("escapes every structural character, defangs autolinks and @ signs, and renders as the value", () => {
    fc.assert(
      fc.property(printableText, (value) => {
        const escaped = escapeMarkdownInline(value);
        expect(RAW_AUTOLINK.test(escaped)).toBe(false);
        expect(renderEscapedLine(escaped)).toBe(withDefangedAtSigns(value));
      }),
      RUN,
    );
  });
});

describe("escapeMarkdownBlock (property-based)", () => {
  it("keeps one output line per input line and no other line terminator or control character", () => {
    fc.assert(
      fc.property(anyText, (value) => {
        const escaped = escapeMarkdownBlock(value);
        expect(new RegExp(`[\r${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}]`).test(escaped)).toBe(false);
        expect(hasControl(escaped, "\n\t")).toBe(false);
        expect(escaped.split("\n")).toHaveLength((value.match(LINE_BREAKS) ?? []).length + 1);
      }),
      RUN,
    );
  });

  it("escapes every line like inline text, and each line renders as the value's line", () => {
    fc.assert(
      fc.property(multiLineText, (value) => {
        const lines = escapeMarkdownBlock(value).split("\n");
        for (const line of lines) expect(RAW_AUTOLINK.test(line)).toBe(false);
        expect(lines.map(renderEscapedLine).join("\n")).toBe(withDefangedAtSigns(value.replace(LINE_BREAKS, "\n")));
      }),
      RUN,
    );
  });
});

/** Content of a CommonMark code span, or a thrown error when `span` is not exactly one code span. */
function codeSpanContent(span: string): string {
  const fence = /^`+/.exec(span)?.[0] ?? "";
  if (fence === "" || span.length < fence.length * 2 || !span.endsWith(fence)) throw new Error("no closing fence");
  const inner = span.slice(fence.length, span.length - fence.length);
  if (inner.startsWith("`") || inner.endsWith("`")) throw new Error("fence run longer than the opening fence");
  for (const run of inner.match(/`+/g) ?? []) {
    if (run.length === fence.length) throw new Error("the span closes early");
  }
  const strip = inner.startsWith(" ") && inner.endsWith(" ") && inner.trim() !== "";
  return strip ? inner.slice(1, -1) : inner;
}

describe("markdownCodeSpan (property-based)", () => {
  it("is exactly one code span whose content is the value (a single space for an empty value)", () => {
    const codeText = fc.string({ unit: fc.oneof(printableCodePoint, fc.constantFrom("`", "``", " ", "a")), maxLength: 24 });
    fc.assert(
      fc.property(codeText, (value) => {
        const span = markdownCodeSpan(value);
        expect(codeSpanContent(span)).toBe(value === "" ? " " : value);
      }),
      RUN,
    );
  });

  it("returns one line for any input", () => {
    fc.assert(
      fc.property(anyText, (value) => {
        const span = markdownCodeSpan(value);
        expect(LINE_TERMINATOR.test(span)).toBe(false);
        expect(hasControl(span)).toBe(false);
        expect(() => codeSpanContent(span)).not.toThrow();
      }),
      RUN,
    );
  });
});

function decodeMermaidLabel(label: string): string {
  return label
    .replace(/#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

describe("escapeMermaidLabel (property-based)", () => {
  const maxLength = fc.option(fc.integer({ min: 1, max: 40 }), { nil: undefined });

  it("leaves no quote, Mermaid-significant or line-break character, and every # or & starts an entity", () => {
    fc.assert(
      fc.property(anyText, maxLength, (value, limit) => {
        const label = escapeMermaidLabel(value, limit);
        expect(label).not.toMatch(/["`%{}[\]|<>]/);
        expect(LINE_TERMINATOR.test(label)).toBe(false);
        expect(hasControl(label)).toBe(false);
        expect(label.replace(/#\d+;/g, "")).not.toContain("#");
        expect(label.replace(/&(?:amp|lt|gt|quot);/g, "")).not.toContain("&");
      }),
      RUN,
    );
  });

  it("decodes to the whitespace-collapsed value, or to a prefix of it and an ellipsis within maxLength", () => {
    fc.assert(
      fc.property(printableText, maxLength, (value, limit) => {
        const flat = value.replace(/\s{2,}/g, " ").trim();
        const decoded = decodeMermaidLabel(escapeMermaidLabel(value, limit));
        if (limit === undefined || flat.length <= limit) {
          expect(decoded).toBe(flat);
          return;
        }
        expect(decoded.length).toBeLessThanOrEqual(limit);
        expect(decoded.endsWith("…")).toBe(true);
        expect(flat.startsWith(decoded.slice(0, -1))).toBe(true);
      }),
      RUN,
    );
  });

  it("never cuts a surrogate pair when it clips", () => {
    fc.assert(
      fc.property(printableText, maxLength, (value, limit) => {
        expect(hasLoneSurrogate(escapeMermaidLabel(value, limit))).toBe(false);
      }),
      RUN,
    );
  });
});
