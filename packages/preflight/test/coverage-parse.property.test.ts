import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
  COVERAGE_FORMATS,
  PreflightError,
  parseCoverageReport,
  type CoverageFormat,
  type CoverageReport,
} from "../src/index.js";
import { measureStringWork } from "./string-work.js";

/**
 * Property-based and adversarial tests (fast-check) for the coverage-report parsers.
 * Reports are untrusted workspace files: the parsers must either return a report
 * or throw `PreflightError` (never another error type), finish in linear time and
 * never expand entities. Seed and run counts are fixed so every CI run checks the same inputs.
 */
const RUN = { seed: 0xc0a7e2, numRuns: 300 } as const;

function parseOrInvalid(text: string, format: CoverageFormat): void {
  try {
    parseCoverageReport(text, format);
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as PreflightError).code).toBe("preflight/invalid-input");
  }
}

const xmlFragment = fc.constantFrom(
  "<",
  ">",
  "/",
  "=",
  '"',
  "'",
  "&",
  ";",
  "<?xml",
  "?>",
  "<!--",
  "-->",
  "<![CDATA[",
  "]]>",
  "<!DOCTYPE",
  "[",
  "]",
  "<!ENTITY",
  "&amp;",
  "&#x41;",
  "&#0;",
  "&bogus;",
  " ",
  "\n",
  "coverage",
  "class",
  "line",
  "filename",
  "number",
  "hits",
  "report",
  "package",
  "sourcefile",
  "nr",
  "ci",
  "mi",
);
const noisyXml = fc.array(xmlFragment, { maxLength: 60 }).map((parts) => parts.join(""));
const noisyText = fc.string({ maxLength: 200 });
const lcovFragment = fc.constantFrom(
  "TN:",
  "SF:",
  "DA:",
  "end_of_record",
  "\n",
  "\r\n",
  ",",
  "1",
  "42",
  "-1",
  "x",
  "a.py",
  "..",
  "/",
  "\\",
  "C:",
  "BRDA:",
  "FN:",
);
const noisyLcov = fc.array(lcovFragment, { maxLength: 80 }).map((parts) => parts.join(""));

describe("coverage parsers — never fail with anything but PreflightError", () => {
  for (const format of COVERAGE_FORMATS) {
    it(`${format}: arbitrary text`, () => {
      fc.assert(
        fc.property(noisyText, (text) => {
          parseOrInvalid(text, format);
        }),
        RUN,
      );
    });
  }
  it("XML formats: structure-biased noise", () => {
    fc.assert(
      fc.property(noisyXml, (text) => {
        parseOrInvalid(text, "cobertura");
        parseOrInvalid(text, "jacoco");
      }),
      RUN,
    );
  });
  it("lcov and Go profile: record-biased noise", () => {
    fc.assert(
      fc.property(noisyLcov, (text) => {
        parseOrInvalid(text, "lcov");
        parseOrInvalid(`mode: set\n${text}`, "go-coverprofile");
      }),
      RUN,
    );
  });
  it("coverage.py JSON: arbitrary JSON values", () => {
    fc.assert(
      fc.property(fc.json({ maxDepth: 4 }), (text) => {
        parseOrInvalid(text, "coverage-py-json");
      }),
      RUN,
    );
  });
});

describe("lcov round trip", () => {
  const model = fc.uniqueArray(
    fc.record({
      path: fc.constantFrom("src/a.py", "src/b.py", "lib/c/d.py", "x.go"),
      lines: fc.uniqueArray(fc.record({ line: fc.integer({ min: 1, max: 500 }), hits: fc.integer({ min: 0, max: 9 }) }), {
        selector: (entry) => entry.line,
        maxLength: 20,
      }),
    }),
    { selector: (entry) => entry.path, maxLength: 4 },
  );

  it("parses what a tracefile writer emits, independent of record order", () => {
    fc.assert(
      fc.property(model, fc.boolean(), (files, reverse) => {
        const records = files.map(
          (file) => `SF:${file.path}\n${file.lines.map((l) => `DA:${String(l.line)},${String(l.hits)}`).join("\n")}\nend_of_record`,
        );
        const text = (reverse ? [...records].reverse() : records).join("\n");
        if (files.length === 0) {
          expect(() => parseCoverageReport(text, "lcov")).toThrow(PreflightError);
          return;
        }
        const report = parseCoverageReport(text, "lcov");
        // A section without any DA line carries no line data and is not listed.
        const withLines = files.filter((file) => file.lines.length > 0);
        expect(report.files.map((f) => f.path)).toEqual(withLines.map((f) => f.path).sort());
        for (const file of withLines) {
          const parsed = report.files.find((f) => f.path === file.path);
          const sorted = [...file.lines].sort((a, b) => a.line - b.line);
          expect(parsed?.lines).toEqual(sorted.map((l) => l.line));
          expect(parsed?.hits).toEqual(sorted.map((l) => l.hits));
        }
      }),
      RUN,
    );
  });
});

/**
 * "Linear time" is proved with structural counters, never with timers (CI runs on three
 * operating systems with slow runners): `measureStringWork` counts the characters the string
 * scanning primitives touch, `Map.prototype.set` calls stand for per-line writes. A quadratic
 * parser needs work >> length; a linear one stays within a small constant factor.
 */
describe("adversarial inputs finish in linear work (bounded, no expansion)", () => {
  /** Generous: linear parsers measure well below this per input character (see each case). */
  const WORK_PER_CHAR = 40;

  interface Attempt {
    readonly report?: CoverageReport;
    readonly error?: unknown;
  }

  function measured(text: string, format: CoverageFormat): { attempt: Attempt; work: number } {
    const { value, work } = measureStringWork((): Attempt => {
      try {
        return { report: parseCoverageReport(text, format) };
      } catch (error) {
        return { error };
      }
    });
    return { attempt: value, work };
  }

  function expectLinear(work: number, length: number): void {
    expect(work).toBeLessThan(WORK_PER_CHAR * length);
  }

  /** Counts `Map.prototype.set` calls (the builder writes one per recorded line) while `run` executes. */
  function countMapSets<T>(run: () => T): { value: T; sets: number } {
    const spy = vi.spyOn(Map.prototype, "set");
    try {
      const value = run();
      return { value, sets: spy.mock.calls.length };
    } finally {
      spy.mockRestore();
    }
  }

  it("XML: unterminated constructs fail fast", () => {
    const cases = [
      `<coverage>${"<!--".repeat(20_000)}`,
      `<coverage>${"<?".repeat(20_000)}`,
      `<coverage>${"<![CDATA[".repeat(20_000)}`,
      `<coverage ${"a='".repeat(20_000)}`,
      `${"<a ".repeat(20_000)}`,
      `<!DOCTYPE ${"x ".repeat(50_000)}`,
    ];
    for (const text of cases) {
      const { attempt, work } = measured(text, "cobertura");
      expect(attempt.error).toBeInstanceOf(PreflightError);
      expectLinear(work, text.length);
    }
  });

  it("XML: huge attribute lists and long entity runs stay bounded", () => {
    const attrs = Array.from({ length: 5000 }, (_, i) => `a${String(i)}="v"`).join(" ");
    const attributes = `<coverage ${attrs}/>`;
    const first = measured(attributes, "cobertura");
    expect(first.attempt.error).toBeInstanceOf(PreflightError);
    expectLinear(first.work, attributes.length);

    const entities = `<coverage x="${"&amp;".repeat(200_000)}"/>`;
    const second = measured(entities, "cobertura");
    if (second.attempt.error !== undefined) expect(second.attempt.error).toBeInstanceOf(PreflightError);
    expectLinear(second.work, entities.length);
  });

  it("lcov: very long lines and many records scale linearly", () => {
    const longPath = `SF:${"a/".repeat(200_000)}x.py\nDA:1,1\nend_of_record\n`;
    const first = measured(longPath, "lcov");
    if (first.attempt.error !== undefined) expect(first.attempt.error).toBeInstanceOf(PreflightError);
    expectLinear(first.work, longPath.length);

    const records = Array.from({ length: 20_000 }, (_, i) => `SF:f${String(i)}.py\nDA:1,1\nend_of_record`).join("\n");
    const second = measured(records, "lcov");
    expect(second.attempt.report?.files).toHaveLength(20_000);
    expectLinear(second.work, records.length);
  });

  it("Go profile: block ranges are capped instead of expanded", () => {
    const text = `mode: set\n${Array.from({ length: 2000 }, (_, i) => `a.go:${String(i + 1)}.1,99999999.2 1 1`).join("\n")}\n`;
    const { value, sets } = countMapSets(() => parseCoverageReport(text, "go-coverprofile"));
    expect(value.files).toEqual([]);
    // One write per recorded line would be 2000 blocks x 99,999,999 lines; capped blocks write none.
    expect(sets).toBeLessThan(2000);
  });

  it("JSON: deep nesting and huge arrays are handled without stack or memory blowups", () => {
    const deep = `{"files":{"a.py":{"executed_lines":[1],"x":${"[".repeat(5000)}${"]".repeat(5000)}}}}`;
    parseOrInvalid(deep, "coverage-py-json");
    const many = `{"files":{"a.py":{"executed_lines":[${Array.from({ length: 50_000 }, (_, i) => String(i + 1)).join(",")}]}}}`;
    const { value, sets } = countMapSets(() => parseCoverageReport(many, "coverage-py-json"));
    expect(value.files[0]?.lines).toHaveLength(50_000);
    // One line write per executed line plus a bounded amount of bookkeeping: linear, not N^2.
    expect(sets).toBeLessThan(3 * 50_000);
  });
});
