import path from "node:path";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { findWindowsUnsafePathSegment, isUncOrDevicePath } from "../src/path-safety.js";

/**
 * Property-based tests (fast-check) for the lexical Windows path guards that
 * run before any filesystem call (UNC / device prefixes, unstable segment
 * names). Pure string functions: the properties run on every platform. The
 * seed and the run count are fixed, so every CI run checks the same inputs.
 */
const RUN = { seed: 0x0bad_9a7e, numRuns: 400 } as const;

const BACKSLASH = "\\";
const separator = fc.constantFrom(BACKSLASH, "/");
const pathText = fc.string({
  unit: fc.oneof(
    separator,
    fc.constantFrom("?", "??", ".", "..", ":", " ", "a", "C", "UNC", "pipe", "server", "share"),
    fc.string({ unit: "grapheme", minLength: 1, maxLength: 1 }),
  ),
  maxLength: 12,
});

describe("isUncOrDevicePath (property-based)", () => {
  it("refuses every path that Windows path resolution roots at a UNC share or a device namespace", () => {
    fc.assert(
      fc.property(pathText, (rawPath) => {
        const resolved = path.win32.resolve(`C:${BACKSLASH}cwd`, rawPath);
        if (resolved.startsWith(`${BACKSLASH}${BACKSLASH}`)) {
          expect(isUncOrDevicePath(rawPath)).toBe(true);
        }
      }),
      RUN,
    );
  });

  it("refuses any two leading separators (UNC, \\\\?\\ and \\\\.\\ prefixes, mixed slashes)", () => {
    fc.assert(
      fc.property(separator, separator, pathText, (first, second, rest) => {
        expect(isUncOrDevicePath(`${first}${second}${rest}`)).toBe(true);
      }),
      RUN,
    );
  });

  it("refuses the NT object-manager prefix \\??\\ with either slash", () => {
    fc.assert(
      fc.property(separator, separator, pathText, (first, second, rest) => {
        expect(isUncOrDevicePath(`${first}??${second}${rest}`)).toBe(true);
      }),
      RUN,
    );
  });

  it("accepts drive-absolute paths and paths that do not start with a separator", () => {
    const driveLetter = fc.constantFrom(..."ACZacz");
    fc.assert(
      fc.property(driveLetter, separator, pathText, (letter, slash, rest) => {
        expect(isUncOrDevicePath(`${letter}:${slash}${rest}`)).toBe(false);
      }),
      RUN,
    );
    fc.assert(
      fc.property(pathText, (rawPath) => {
        fc.pre(!rawPath.startsWith(BACKSLASH) && !rawPath.startsWith("/"));
        expect(isUncOrDevicePath(rawPath)).toBe(false);
      }),
      RUN,
    );
  });

  it("is decided by the first four characters only", () => {
    fc.assert(
      fc.property(pathText, pathText, (head, tail) => {
        fc.pre(head.length >= 4);
        expect(isUncOrDevicePath(head + tail)).toBe(isUncOrDevicePath(head.slice(0, 4)));
      }),
      RUN,
    );
  });
});

/** Reserved device names from the module contract (Microsoft Learn, "Naming Files, Paths, and Namespaces"). */
const RESERVED_NAMES = [
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "CONIN$",
  "CONOUT$",
  ...["1", "2", "3", "4", "5", "6", "7", "8", "9", "\u00b9", "\u00b2", "\u00b3"].flatMap((digit) => [
    `COM${digit}`,
    `LPT${digit}`,
  ]),
];

/** A segment name of letters, digits, `_` and `-` that is not a reserved device name. */
const plainSegment = fc
  .string({ unit: fc.constantFrom(..."abcilmnoprtux0123456789_-"), minLength: 1, maxLength: 8 })
  .filter((segment) => !RESERVED_NAMES.includes(segment.toUpperCase()));
const plainSegments = fc.array(plainSegment, { maxLength: 5 });

function joinSegments(segments: readonly string[], slashes: readonly string[]): string {
  return segments.map((segment, index) => (index === 0 ? segment : `${slashes[index % slashes.length] ?? "/"}${segment}`)).join("");
}

const slashes = fc.array(separator, { minLength: 1, maxLength: 4 });
const drivePrefix = fc.constantFrom("", `C:${BACKSLASH}`, "c:/", "./", "../");

describe("findWindowsUnsafePathSegment (property-based)", () => {
  it("accepts paths built from plain names, with or without a drive prefix", () => {
    fc.assert(
      fc.property(drivePrefix, plainSegments, slashes, (prefix, segments, separators) => {
        expect(findWindowsUnsafePathSegment(prefix + joinSegments(segments, separators))).toBeUndefined();
      }),
      RUN,
    );
  });

  it("finds a reserved device name at any depth, in any letter case, with or without an extension", () => {
    const reserved = fc
      .tuple(fc.constantFrom(...RESERVED_NAMES), fc.array(fc.boolean(), { minLength: 7, maxLength: 7 }))
      .map(([name, upper]) => [...name].map((ch, i) => (upper[i] === true ? ch.toUpperCase() : ch.toLowerCase())).join(""));
    const extension = fc.constantFrom("", ".txt", ".tar.gz", " .log", ".");
    fc.assert(
      fc.property(drivePrefix, plainSegments, reserved, extension, plainSegments, slashes, (prefix, before, name, ext, after, separators) => {
        const finding = findWindowsUnsafePathSegment(prefix + joinSegments([...before, name + ext, ...after], separators));
        expect(finding?.segment).toBe(name + ext);
      }),
      RUN,
    );
  });

  it("finds a colon or a trailing dot or space in any segment after the drive prefix", () => {
    const unstable = fc.oneof(
      fc.tuple(plainSegment, plainSegment).map(([a, b]) => ({ segment: `${a}:${b}`, issue: "colon" as const })),
      fc.tuple(plainSegment, fc.constantFrom(".", " ", "..", " .")).map(([a, end]) => ({
        segment: a + end,
        issue: "trailing-dot-or-space" as const,
      })),
    );
    fc.assert(
      fc.property(drivePrefix, plainSegments, unstable, plainSegments, slashes, (prefix, before, bad, after, separators) => {
        const finding = findWindowsUnsafePathSegment(prefix + joinSegments([...before, bad.segment, ...after], separators));
        expect(finding).toEqual({ segment: bad.segment, issue: bad.issue });
      }),
      RUN,
    );
  });

  it("reports only a segment of the input", () => {
    fc.assert(
      fc.property(pathText, (rawPath) => {
        const finding = findWindowsUnsafePathSegment(rawPath);
        if (finding !== undefined) {
          expect(rawPath.split(/[\\/]/)).toContain(finding.segment);
        }
      }),
      RUN,
    );
  });
});
