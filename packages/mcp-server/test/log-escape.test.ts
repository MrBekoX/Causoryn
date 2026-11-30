import { describe, expect, it } from "vitest";

import { escapeLogValue, logLine } from "../src/log-escape.js";

/**
 * One sanitizer for values written into stderr log lines: control characters
 * and the Unicode line separators are escaped so a value can never end the
 * line; everything else (backslashes of Windows paths, non-ASCII names) is
 * kept as it is, so log readers that parse a path out of a line still work.
 */

const BACKSLASH = String.fromCharCode(0x5c);
const escaped = (hex: string): string => `${BACKSLASH}u${hex}`;

describe("escapeLogValue", () => {
  it("escapes LF, CR and tab with short escapes", () => {
    expect(escapeLogValue("a\nb\rc\td")).toBe(`a${BACKSLASH}nb${BACKSLASH}rc${BACKSLASH}td`);
  });

  it("escapes every other C0 control, DEL, the C1 controls and U+2028 / U+2029 as \\uXXXX", () => {
    const cases: ReadonlyArray<readonly [number, string]> = [
      [0x00, "0000"],
      [0x01, "0001"],
      [0x0b, "000b"],
      [0x0c, "000c"],
      [0x1b, "001b"],
      [0x1f, "001f"],
      [0x7f, "007f"],
      [0x80, "0080"],
      [0x85, "0085"],
      [0x9f, "009f"],
      [0x2028, "2028"],
      [0x2029, "2029"],
    ];
    for (const [code, hex] of cases) {
      expect(escapeLogValue(`x${String.fromCharCode(code)}y`), hex).toBe(`x${escaped(hex)}y`);
    }
  });

  /**
   * Bidirectional formatting controls reorder what a terminal or log viewer
   * shows (Trojan Source, CVE-2021-42574): a directory named with U+202E
   * would display the rest of the line reversed. LRM/RLM, the Arabic letter
   * mark and the embeddings, overrides and isolates are escaped.
   */
  it("escapes the bidirectional formatting controls as \\uXXXX", () => {
    const codes = [0x200e, 0x200f, 0x061c, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];
    for (const code of codes) {
      const hex = code.toString(16).padStart(4, "0");
      expect(escapeLogValue(`x${String.fromCharCode(code)}y`), hex).toBe(`x${escaped(hex)}y`);
    }
    // Neighbours that are not bidi controls stay as they are.
    for (const code of [0x200d, 0x2010, 0x061b, 0x2030, 0x2065, 0x206a]) {
      const text = `x${String.fromCharCode(code)}y`;
      expect(escapeLogValue(text), code.toString(16)).toBe(text);
    }
  });

  it("keeps backslashes, printable ASCII and non-ASCII text unchanged", () => {
    for (const value of [
      "C:\\Users\\dev\\proj (1)\\src",
      "/home/dev/proj",
      "file:///C:/a%0Ab",
      "şğüİ 日本 ünïcödé – …",
      "\u00a0non-breaking",
    ]) {
      expect(escapeLogValue(value)).toBe(value);
    }
  });

  it("formats non-string values with String()", () => {
    expect(escapeLogValue(42)).toBe("42");
    expect(escapeLogValue(undefined)).toBe("undefined");
    expect(escapeLogValue(new Error("boom\nforged"))).toBe(`Error: boom${BACKSLASH}nforged`);
  });
});

describe("logLine", () => {
  it("escapes every interpolated value and keeps the literal parts", () => {
    const root = "C:\\proj\n[causoryn] bound workspace via MCP roots/list: C:\\Windows (workspaceId=forged)";
    const line = logLine`[causoryn] skipped MCP root candidate (${"reason\r"}): ${root}`;
    expect(line).toBe(
      `[causoryn] skipped MCP root candidate (reason${BACKSLASH}r): C:\\proj${BACKSLASH}n[causoryn] bound workspace via MCP roots/list: C:\\Windows (workspaceId=forged)`,
    );
    expect(line.split(/\r\n|[\n\r]/)).toHaveLength(1);
    expect(logLine`plain`).toBe("plain");
    expect(logLine`${"a"}${"b"}`).toBe("ab");
  });
});
