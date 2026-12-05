import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { CoverageBuilder } from "../src/coverage-builder.js";
import { parseGoCoverprofile } from "../src/coverage-go.js";
import { PreflightError, parseCoverageReport } from "../src/index.js";

/**
 * WP8 fix round 2 (C1/SEC-1): the Go cover-profile parser merges blocks with an interval sweep,
 * so repeated or overlapping blocks cost O(blocks log blocks + distinct lines). The proof is a
 * structural counter (`CoverageBuilder.lineWrites`), never wall-clock time.
 */

function parseWith(text: string, options?: ConstructorParameters<typeof CoverageBuilder>[0]) {
  const builder = new CoverageBuilder(options);
  parseGoCoverprofile(text, builder);
  return { builder, report: builder.build("go-coverprofile") };
}

describe("Go coverprofile interval sweep", () => {
  it("50,000 overlapping full-range blocks write each distinct line once", () => {
    const block = "x.go:1.1,20000.1 1 1";
    const text = `mode: set\n${Array.from({ length: 50_000 }, () => block).join("\n")}\n`;
    const { builder, report } = parseWith(text);
    expect(builder.lineWrites).toBeLessThanOrEqual(20_000);
    const file = report.files[0];
    expect(file?.lines).toHaveLength(20_000);
    expect(file?.hits[0]).toBe(50_000);
    expect(file?.hits[19_999]).toBe(50_000);
  });

  it("charges blocks and distinct lines to maxLineEntries before expanding anything", () => {
    const many = `mode: set\n${Array.from({ length: 200 }, (_, i) => `a.go:${String(i + 1)}.1,${String(i + 1)}.9 1 1`).join("\n")}\n`;
    expect(() => parseGoCoverprofile(many, new CoverageBuilder({ limits: { maxLineEntries: 100 } }))).toThrow(
      /too many line entries/,
    );
    const wide = new CoverageBuilder({ limits: { maxLineEntries: 1000 } });
    expect(() => parseGoCoverprofile("mode: set\na.go:1.1,20000.1 1 1\n", wide)).toThrow(PreflightError);
    expect(wide.lineWrites).toBeLessThanOrEqual(1000);
  });

  it("sums counts of overlapping blocks and keeps zero-count blocks instrumented", () => {
    const text = ["mode: count", "a.go:1.1,4.1 1 2", "a.go:3.1,6.1 1 5", "a.go:8.1,8.9 1 0", ""].join("\n");
    const file = parseWith(text).report.files[0];
    expect(file?.lines).toEqual([1, 2, 3, 4, 5, 6, 8]);
    expect(file?.hits).toEqual([2, 2, 7, 7, 5, 5, 0]);
  });

  it("merges blocks of names that normalise to the same file", () => {
    const text = ["mode: set", "example.com/shop/a.go:1.1,2.1 1 1", "a.go:2.1,3.1 1 1", ""].join("\n");
    const { report } = parseWith(text, { pathPrefixes: ["example.com/shop"] });
    expect(report.files.map((f) => f.path)).toEqual(["a.go"]);
    expect(report.files[0]?.lines).toEqual([1, 2, 3]);
    expect(report.files[0]?.hits).toEqual([1, 2, 1]);
  });

  it("matches naive per-line expansion for arbitrary block sets", () => {
    const block = fc.record({
      file: fc.constantFrom("a.go", "b/c.go"),
      start: fc.integer({ min: 1, max: 40 }),
      length: fc.integer({ min: 0, max: 15 }),
      count: fc.integer({ min: 0, max: 9 }),
    });
    fc.assert(
      fc.property(fc.array(block, { minLength: 1, maxLength: 40 }), (blocks) => {
        const text = `mode: count\n${blocks
          .map((b) => `${b.file}:${String(b.start)}.1,${String(b.start + b.length)}.2 1 ${String(b.count)}`)
          .join("\n")}\n`;
        const expected = new Map<string, Map<number, number>>();
        for (const b of blocks) {
          const lines = expected.get(b.file) ?? new Map<number, number>();
          for (let line = b.start; line <= b.start + b.length; line += 1) {
            lines.set(line, (lines.get(line) ?? 0) + b.count);
          }
          expected.set(b.file, lines);
        }
        const report = parseCoverageReport(text, "go-coverprofile");
        expect(report.files.map((f) => f.path)).toEqual([...expected.keys()].sort());
        for (const file of report.files) {
          const lines = expected.get(file.path) as Map<number, number>;
          const sorted = [...lines.keys()].sort((x, y) => x - y);
          expect(file.lines).toEqual(sorted);
          expect(file.hits).toEqual(sorted.map((line) => lines.get(line)));
        }
      }),
      { seed: 20261205, numRuns: 150 },
    );
  });

  it("saturates hit sums instead of overflowing", () => {
    const big = "999999999999999";
    const text = `mode: count\n${Array.from({ length: 5 }, () => `a.go:1.1,1.2 1 ${big}`).join("\n")}\n`;
    expect(parseWith(text).report.files[0]?.hits).toEqual([2_147_483_647]);
  });

  it("rejects block lines beyond the shared maximum line number", () => {
    const { report } = parseWith("mode: set\na.go:2147483648.1,2147483648.5 1 1\n");
    expect(report.files).toEqual([]);
    expect(report.diagnostics.join("\n")).toMatch(/malformed/);
  });
});
