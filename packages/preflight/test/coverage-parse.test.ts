import { describe, expect, it } from "vitest";

import {
  COVERAGE_FORMATS,
  COVERAGE_LIMITS,
  PreflightError,
  detectCoverageFormat,
  parseCoverageReport,
  type CoverageFile,
  type CoverageReport,
} from "../src/index.js";
import { measureStringWork } from "./string-work.js";

/**
 * WP8 / D21: coverage-report parsers (lcov, Cobertura, coverage.py JSON, Go coverprofile, JaCoCo).
 * Pure functions over text: no file reads. Formats follow the official references in the WP8 plan.
 */

function fileOf(report: CoverageReport, path: string): CoverageFile {
  const found = report.files.find((file) => file.path === path);
  if (found === undefined) {
    throw new Error(`file not in report: ${path}; have: ${report.files.map((f) => f.path).join(", ")}`);
  }
  return found;
}

function expectInvalid(run: () => unknown, messagePart?: string): PreflightError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as PreflightError).code).toBe("preflight/invalid-input");
    if (messagePart !== undefined) expect((error as PreflightError).message).toContain(messagePart);
    return error as PreflightError;
  }
  throw new Error("expected PreflightError(preflight/invalid-input)");
}

const LCOV = [
  "TN:test_orders",
  "SF:src/orders.py",
  "FN:1,create_order",
  "FNDA:2,create_order",
  "FNF:1",
  "FNH:1",
  "DA:1,1",
  "DA:2,2",
  "DA:3,0",
  "BRDA:2,0,0,1",
  "LF:3",
  "LH:2",
  "end_of_record",
  "TN:test_billing",
  "SF:src/orders.py",
  "DA:2,1",
  "DA:3,1",
  "end_of_record",
  "TN:",
  "SF:src/billing.py",
  "DA:10,4,3a1f0c",
  "end_of_record",
  "",
].join("\n");

describe("parseCoverageReport — lcov", () => {
  it("reads SF/DA, merges repeated sections and keeps per-TN covered lines", () => {
    const report = parseCoverageReport(LCOV, "lcov");
    expect(report.format).toBe("lcov");
    expect(report.testIdentity).toBe("recorded");
    expect(report.files.map((f) => f.path)).toEqual(["src/billing.py", "src/orders.py"]);

    const orders = fileOf(report, "src/orders.py");
    expect(orders.lines).toEqual([1, 2, 3]);
    expect(orders.hits).toEqual([1, 3, 1]);
    expect(orders.tests).toEqual([
      { test: "test_billing", coveredLines: [2, 3] },
      { test: "test_orders", coveredLines: [1, 2] },
    ]);

    const billing = fileOf(report, "src/billing.py");
    expect(billing.lines).toEqual([10]);
    expect(billing.hits).toEqual([4]);
    expect(billing.tests).toEqual([]);
  });

  it("accepts CRLF input, KF: as SF: synonym and ignores unknown records", () => {
    const text = "TN:\r\nKF:a.go\r\nWEIRD:1\r\nDA:1,1\r\nend_of_record\r\n";
    const report = parseCoverageReport(text, "lcov");
    expect(fileOf(report, "a.go").lines).toEqual([1]);
    expect(report.testIdentity).toBe("none");
  });

  it("counts malformed DA entries in diagnostics instead of failing", () => {
    const text = "SF:a.py\nDA:x,1\nDA:3\nDA:0,1\nDA:4,-1\nDA:5,2\nend_of_record\n";
    const report = parseCoverageReport(text, "lcov");
    expect(fileOf(report, "a.py").lines).toEqual([5]);
    expect(report.diagnostics.join("\n")).toMatch(/4 malformed/);
  });

  it("fails closed when no SF record exists (wrong format declared must not read as zero coverage)", () => {
    expectInvalid(() => parseCoverageReport("<coverage></coverage>", "lcov"), "lcov");
    expectInvalid(() => parseCoverageReport("", "lcov"), "lcov");
    expectInvalid(() => parseCoverageReport("DA:1,1\nend_of_record\n", "lcov"), "lcov");
  });
});

describe("parseCoverageReport — Go coverprofile", () => {
  const profile = [
    "mode: set",
    "github.com/acme/shop/orders/service.go:10.30,12.2 1 1",
    "github.com/acme/shop/orders/service.go:14.10,16.2 2 0",
    "github.com/acme/shop/billing/invoice.go:3.1,3.20 1 1",
    "",
  ].join("\n");

  it("expands blocks into per-line hits and sorts files", () => {
    const report = parseCoverageReport(profile, "go-coverprofile");
    expect(report.testIdentity).toBe("none");
    expect(report.files.map((f) => f.path)).toEqual([
      "github.com/acme/shop/billing/invoice.go",
      "github.com/acme/shop/orders/service.go",
    ]);
    const service = fileOf(report, "github.com/acme/shop/orders/service.go");
    expect(service.lines).toEqual([10, 11, 12, 14, 15, 16]);
    expect(service.hits).toEqual([1, 1, 1, 0, 0, 0]);
  });

  it("strips configured path prefixes (module path) before mapping", () => {
    const report = parseCoverageReport(profile, "go-coverprofile", {
      pathPrefixes: ["github.com/acme/shop"],
    });
    expect(report.files.map((f) => f.path)).toEqual(["billing/invoice.go", "orders/service.go"]);
  });

  it("supports count/atomic modes and Windows drive paths containing ':'", () => {
    const text = "mode: atomic\nC:\\repo\\orders\\service.go:5.1,6.2 1 7\n";
    const report = parseCoverageReport(text, "go-coverprofile", { workspaceRoot: "C:\\repo" });
    const file = fileOf(report, "orders/service.go");
    expect(file.lines).toEqual([5, 6]);
    expect(file.hits).toEqual([7, 7]);
  });

  it("requires the mode header and rejects oversized blocks", () => {
    expectInvalid(() => parseCoverageReport("a.go:1.1,2.2 1 1\n", "go-coverprofile"), "go-coverprofile");
    const huge = "mode: set\na.go:1.1,900000000.2 1 1\n";
    const report = parseCoverageReport(huge, "go-coverprofile");
    expect(report.files).toEqual([]);
    expect(report.diagnostics.join("\n")).toMatch(/malformed/);
  });
});

const COBERTURA = `<?xml version="1.0" ?>
<!DOCTYPE coverage SYSTEM "http://cobertura.sourceforge.net/xml/coverage-04.dtd">
<coverage line-rate="0.5" branch-rate="0" version="7.6" timestamp="1">
  <sources><source>/ci/build/shop</source></sources>
  <packages>
    <package name="orders" line-rate="0.5" branch-rate="0" complexity="0">
      <classes>
        <class name="service.py" filename="src/orders/service.py" line-rate="0.5" branch-rate="0" complexity="0">
          <methods>
            <method name="create" signature="()" line-rate="1" branch-rate="0">
              <lines><line number="3" hits="2"/></lines>
            </method>
          </methods>
          <lines>
            <line number="3" hits="2"/>
            <line number="4" hits="0" branch="true" condition-coverage="50% (1/2)">
              <conditions><condition number="0" type="jump" coverage="50%"/></conditions>
            </line>
          </lines>
        </class>
        <class name="a&amp;b.py" filename="src/a&amp;b.py"><methods/><lines><line number="1" hits="1"/></lines></class>
      </classes>
    </package>
  </packages>
</coverage>`;

describe("parseCoverageReport — Cobertura XML", () => {
  it("reads class-level lines once (method-level lines are duplicates) and tolerates an external DOCTYPE", () => {
    const report = parseCoverageReport(COBERTURA, "cobertura");
    expect(report.testIdentity).toBe("none");
    const service = fileOf(report, "src/orders/service.py");
    expect(service.lines).toEqual([3, 4]);
    expect(service.hits).toEqual([2, 0]);
  });

  it("decodes predefined entities only", () => {
    const report = parseCoverageReport(COBERTURA, "cobertura");
    expect(fileOf(report, "src/a&b.py").lines).toEqual([1]);
    const text =
      '<coverage><packages><package><classes><class filename="x&unknown;.py"><lines><line number="1" hits="1"/></lines></class></classes></package></packages></coverage>';
    expect(fileOf(parseCoverageReport(text, "cobertura"), "x&unknown;.py").lines).toEqual([1]);
  });

  it("prefixes the sole <source> when it lies under the workspace root", () => {
    const text = `<coverage><sources><source>/repo/src</source></sources><packages><package><classes>
      <class filename="orders/service.py"><lines><line number="2" hits="1"/></lines></class>
      </classes></package></packages></coverage>`;
    const report = parseCoverageReport(text, "cobertura", { workspaceRoot: "/repo" });
    expect(report.files.map((f) => f.path)).toEqual(["src/orders/service.py"]);
  });

  describe("<source> placement relative to the workspace root (SEC-4)", () => {
    function withSources(sources: readonly string[], filename: string): string {
      const list = sources.map((source) => `<source>${source}</source>`).join("");
      return `<coverage><sources>${list}</sources><packages><package><classes>
        <class filename="${filename}"><lines><line number="2" hits="1"/></lines></class>
        </classes></package></packages></coverage>`;
    }

    it("ignores the classes when the only <source> lies outside the workspace root", () => {
      const report = parseCoverageReport(withSources(["/other/src"], "orders/service.py"), "cobertura", {
        workspaceRoot: "/repo",
      });
      expect(report.files).toEqual([]);
      expect(report.diagnostics.join("\n")).toMatch(/1 report file entry outside the workspace ignored/);
      expect(report.diagnostics.join("\n")).not.toContain("/other/src");
    });

    it("ignores the classes when every <source> lies outside; keeps suffix mapping otherwise", () => {
      const options = { workspaceRoot: "/repo" };
      const allOutside = parseCoverageReport(withSources(["/a/src", "/b/src"], "orders/service.py"), "cobertura", options);
      expect(allOutside.files).toEqual([]);
      const mixed = parseCoverageReport(withSources(["/a/src", "/repo/src"], "orders/service.py"), "cobertura", options);
      expect(mixed.files.map((f) => f.path)).toEqual(["orders/service.py"]);
    });

    it("falls back to suffix mapping when the <source> cannot be resolved (no workspace root)", () => {
      const report = parseCoverageReport(withSources(["/ci/build/shop"], "src/orders/service.py"), "cobertura");
      expect(report.files.map((f) => f.path)).toEqual(["src/orders/service.py"]);
    });

    it("treats an absolute class filename as an absolute path through the root check", () => {
      const options = { workspaceRoot: "/repo" };
      const inside = parseCoverageReport(withSources(["/repo/src"], "/repo/lib/a.py"), "cobertura", options);
      expect(inside.files.map((f) => f.path)).toEqual(["lib/a.py"]);
      const outside = parseCoverageReport(withSources(["/repo/src"], "/elsewhere/a.py"), "cobertura", options);
      expect(outside.files).toEqual([]);
      expect(outside.diagnostics.join("\n")).toMatch(/outside the workspace/);
      const windows = parseCoverageReport(withSources(["C:\\repo\\src"], "C:\\repo\\lib\\a.py"), "cobertura", {
        workspaceRoot: "C:\\repo",
      });
      expect(windows.files.map((f) => f.path)).toEqual(["lib/a.py"]);
    });
  });

  describe("line numbers share one maximum across parsers (CC-4)", () => {
    const TOO_BIG = "2147483648";

    it("ignores out-of-range lines in Cobertura, JaCoCo and Go reports like in lcov and coverage.py", () => {
      const cobertura = parseCoverageReport(
        `<coverage><packages><package><classes><class filename="a.py"><lines><line number="1" hits="1"/><line number="${TOO_BIG}" hits="1"/></lines></class></classes></package></packages></coverage>`,
        "cobertura",
      );
      expect(cobertura.files[0]?.lines).toEqual([1]);
      expect(cobertura.diagnostics.join("\n")).toMatch(/malformed/);
      const jacoco = parseCoverageReport(
        `<report name="r"><package name="p"><sourcefile name="A.java"><line nr="1" mi="0" ci="1"/><line nr="${TOO_BIG}" mi="0" ci="1"/></sourcefile></package></report>`,
        "jacoco",
      );
      expect(jacoco.files[0]?.lines).toEqual([1]);
      expect(jacoco.diagnostics.join("\n")).toMatch(/malformed/);
      const lcov = parseCoverageReport(`SF:a.py\nDA:1,1\nDA:${TOO_BIG},1\nend_of_record\n`, "lcov");
      expect(lcov.files[0]?.lines).toEqual([1]);
      const python = parseCoverageReport(`{"files":{"a.py":{"executed_lines":[1,${TOO_BIG}]}}}`, "coverage-py-json");
      expect(python.files[0]?.lines).toEqual([1]);
      expect(lcov.diagnostics.join("\n")).toMatch(/malformed/);
      expect(python.diagnostics.join("\n")).toMatch(/malformed/);
    });
  });

  it("rejects DOCTYPE internal subsets, entity bombs and XXE without expanding anything", () => {
    const bomb = `<?xml version="1.0"?>
<!DOCTYPE lolz [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
  <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
]>
<coverage><packages><package><classes><class filename="&lol3;.py"/></classes></package></packages></coverage>`;
    const xxe = `<!DOCTYPE c [<!ENTITY x SYSTEM "file:///etc/passwd">]><coverage>&x;</coverage>`;
    // Structural proof that nothing is expanded: the work stays proportional to the input size
    // (an expanded `&lol3;` would touch 1000 x 3 characters per reference; the DOCTYPE is
    // rejected before the body is even scanned).
    const { value: rejected, work } = measureStringWork(() => {
      const errors: unknown[] = [];
      for (const text of [bomb, xxe]) {
        try {
          parseCoverageReport(text, "cobertura");
        } catch (error) {
          errors.push(error);
        }
      }
      return errors;
    });
    expect(rejected).toHaveLength(2);
    expect(work).toBeLessThan(40 * (bomb.length + xxe.length));
    expectInvalid(() => parseCoverageReport(bomb, "cobertura"), "DOCTYPE");
    expectInvalid(() => parseCoverageReport(xxe, "cobertura"), "DOCTYPE");
  });

  it("rejects malformed structure with a bounded message", () => {
    expectInvalid(() => parseCoverageReport("<coverage><packages></coverage>", "cobertura"), "XML");
    expectInvalid(() => parseCoverageReport("<coverage>", "cobertura"), "XML");
    expectInvalid(() => parseCoverageReport("<!-- never closed <coverage/>", "cobertura"), "XML");
    expectInvalid(() => parseCoverageReport('<coverage a="1', "cobertura"), "XML");
    expectInvalid(() => parseCoverageReport("not xml at all", "cobertura"), "XML");
    expectInvalid(() => parseCoverageReport("<report></report>", "cobertura"), "cobertura");
  });

  it("enforces depth and element caps", () => {
    const deep = `${"<a>".repeat(30)}${"</a>".repeat(30)}`;
    expectInvalid(
      () => parseCoverageReport(`<coverage>${deep}</coverage>`, "cobertura", { limits: { maxXmlDepth: 10 } }),
      "depth",
    );
    const wide = `<coverage>${"<a/>".repeat(50)}</coverage>`;
    expectInvalid(
      () => parseCoverageReport(wide, "cobertura", { limits: { maxXmlElements: 20 } }),
      "elements",
    );
  });
});

const JACOCO = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "report.dtd">
<report name="shop">
  <sessioninfo id="host-1" start="1" dump="2"/>
  <group name="all">
    <package name="com/acme/orders">
      <class name="com/acme/orders/OrderService" sourcefilename="OrderService.java">
        <method name="create" desc="()V" line="10"><counter type="INSTRUCTION" missed="0" covered="3"/></method>
      </class>
      <sourcefile name="OrderService.java">
        <line nr="10" mi="0" ci="3" mb="0" cb="0"/>
        <line nr="11" mi="4" ci="0" mb="2" cb="0"/>
        <counter type="LINE" missed="1" covered="1"/>
      </sourcefile>
    </package>
  </group>
  <package name="">
    <sourcefile name="Main.java"><line nr="1" mi="0" ci="1"/></sourcefile>
  </package>
</report>`;

describe("parseCoverageReport — JaCoCo XML", () => {
  it("builds package/sourcefile paths and treats covered instructions as hits", () => {
    const report = parseCoverageReport(JACOCO, "jacoco");
    expect(report.testIdentity).toBe("none");
    expect(report.files.map((f) => f.path)).toEqual(["Main.java", "com/acme/orders/OrderService.java"]);
    const service = fileOf(report, "com/acme/orders/OrderService.java");
    expect(service.lines).toEqual([10, 11]);
    expect(service.hits).toEqual([3, 0]);
  });
});

describe("parseCoverageReport — coverage.py JSON", () => {
  const json = JSON.stringify({
    meta: { version: "7.6.0", timestamp: "2026-01-01T00:00:00", branch_coverage: false, show_contexts: true, format: 3 },
    files: {
      "src/orders.py": {
        executed_lines: [1, 2],
        summary: { covered_lines: 2 },
        missing_lines: [3],
        excluded_lines: [9],
        contexts: {
          "1": [""],
          "2": ["tests/test_orders.py::test_create|run", ""],
        },
        functions: { "": { start_line: 1, executed_lines: [1] } },
      },
      "src/billing.py": { executed_lines: [5], missing_lines: [] },
    },
    totals: {},
  });

  it("reads executed/missing lines and per-context covered lines (empty context is not an identity)", () => {
    const report = parseCoverageReport(json, "coverage-py-json");
    expect(report.testIdentity).toBe("recorded");
    const orders = fileOf(report, "src/orders.py");
    expect(orders.lines).toEqual([1, 2, 3]);
    expect(orders.hits).toEqual([1, 1, 0]);
    expect(orders.tests).toEqual([{ test: "tests/test_orders.py::test_create|run", coveredLines: [2] }]);
    expect(fileOf(report, "src/billing.py").tests).toEqual([]);
  });

  it("reports no identity when show_contexts was off", () => {
    const plain = JSON.stringify({ meta: { format: 2 }, files: { "a.py": { executed_lines: [1], missing_lines: [2] } } });
    const report = parseCoverageReport(plain, "coverage-py-json");
    expect(report.testIdentity).toBe("none");
    expect(fileOf(report, "a.py").hits).toEqual([1, 0]);
  });

  it("is not polluted by __proto__ keys and rejects wrong shapes", () => {
    const hostile = '{"files":{"__proto__":{"executed_lines":[1]},"a.py":{"executed_lines":[2]}}}';
    const report = parseCoverageReport(hostile, "coverage-py-json");
    expect(report.files.map((f) => f.path)).toEqual(["__proto__", "a.py"]);
    expect(({} as { executed_lines?: unknown }).executed_lines).toBeUndefined();
    expectInvalid(() => parseCoverageReport("{", "coverage-py-json"), "JSON");
    expectInvalid(() => parseCoverageReport("[]", "coverage-py-json"), "coverage-py-json");
    expectInvalid(() => parseCoverageReport('{"meta":{}}', "coverage-py-json"), "coverage-py-json");
    expectInvalid(() => parseCoverageReport('{"files":[]}', "coverage-py-json"), "coverage-py-json");
  });
});

describe("path normalisation", () => {
  it("relativises Windows and POSIX absolute paths against the workspace root", () => {
    const win = parseCoverageReport("SF:C:\\repo\\src\\a.py\nDA:1,1\nend_of_record\n", "lcov", {
      workspaceRoot: "C:\\repo",
    });
    expect(win.files.map((f) => f.path)).toEqual(["src/a.py"]);
    const winCase = parseCoverageReport("SF:C:\\Repo\\Src\\a.py\nDA:1,1\nend_of_record\n", "lcov", {
      workspaceRoot: "c:/repo/",
    });
    expect(winCase.files.map((f) => f.path)).toEqual(["Src/a.py"]);
    const posix = parseCoverageReport("SF:/ci/work/repo/src/a.py\nDA:1,1\nend_of_record\n", "lcov", {
      workspaceRoot: "/ci/work/repo",
    });
    expect(posix.files.map((f) => f.path)).toEqual(["src/a.py"]);
  });

  it("ignores files outside the workspace with a diagnostic that does not echo their paths", () => {
    const text = [
      "SF:/etc/passwd-like-secret",
      "DA:1,1",
      "end_of_record",
      "SF:../../outside/secret.py",
      "DA:1,1",
      "end_of_record",
      "SF:src/ok.py",
      "DA:1,1",
      "end_of_record",
    ].join("\n");
    const report = parseCoverageReport(text, "lcov", { workspaceRoot: "/ci/work/repo" });
    expect(report.files.map((f) => f.path)).toEqual(["src/ok.py"]);
    const diagnostics = report.diagnostics.join("\n");
    expect(diagnostics).toContain("outside the workspace");
    expect(diagnostics).not.toContain("secret");
    expect(diagnostics).not.toContain("passwd");
  });

  it("maps absolute paths under a workspaceRootAliases spelling and still ignores the rest", () => {
    const text = [
      "SF:/var/w/src/a.py",
      "DA:1,1",
      "end_of_record",
      "SF:/private/var/w/src/b.py",
      "DA:1,1",
      "end_of_record",
      "SF:/srv/other/c.py",
      "DA:1,1",
      "end_of_record",
    ].join("\n");
    const report = parseCoverageReport(text, "lcov", {
      workspaceRoot: "/private/var/w",
      workspaceRootAliases: ["/var/w"],
    });
    expect(report.files.map((f) => f.path)).toEqual(["src/a.py", "src/b.py"]);
    expect(report.diagnostics.join("\n")).toContain("outside the workspace");
    expect(() => parseCoverageReport(text, "lcov", { workspaceRootAliases: ["/var/w"] })).toThrow(PreflightError);
    expect(() => parseCoverageReport(text, "lcov", { workspaceRoot: "/w", workspaceRootAliases: ["w"] })).toThrow(
      /workspaceRootAliases/,
    );
  });

  it("normalises '.' and inner '..' lexically and rejects control characters", () => {
    const report = parseCoverageReport("SF:./src/./sub/../lib/x.py\nDA:1,1\nend_of_record\n", "lcov");
    expect(report.files.map((f) => f.path)).toEqual(["src/lib/x.py"]);
    const bad = parseCoverageReport("SF:src/a\u0000b.py\nDA:1,1\nend_of_record\nSF:ok.py\nDA:1,1\nend_of_record\n", "lcov");
    expect(bad.files.map((f) => f.path)).toEqual(["ok.py"]);
    expect(bad.diagnostics.join("\n")).toMatch(/invalid path/);
  });

  it("keeps absolute paths without a workspace root as suffix-matchable relative paths", () => {
    const report = parseCoverageReport("SF:/ci/work/repo/src/a.py\nDA:1,1\nend_of_record\n", "lcov");
    expect(report.files.map((f) => f.path)).toEqual(["ci/work/repo/src/a.py"]);
  });
});

describe("limits and options validation", () => {
  it("rejects oversized input before parsing", () => {
    expect(COVERAGE_LIMITS.maxInputChars).toBeGreaterThan(1_000_000);
    expectInvalid(() => parseCoverageReport("SF:a\nDA:1,1\nend_of_record\n", "lcov", { limits: { maxInputChars: 8 } }), "too large");
  });

  it("caps files and line entries", () => {
    const many = Array.from({ length: 5 }, (_, i) => `SF:f${String(i)}.py\nDA:1,1\nend_of_record`).join("\n");
    expectInvalid(() => parseCoverageReport(many, "lcov", { limits: { maxFiles: 3 } }), "files");
    const lines = `SF:a.py\n${Array.from({ length: 20 }, (_, i) => `DA:${String(i + 1)},1`).join("\n")}\nend_of_record\n`;
    expectInvalid(() => parseCoverageReport(lines, "lcov", { limits: { maxLineEntries: 10 } }), "line entries");
    const tests = Array.from({ length: 5 }, (_, i) => `TN:t${String(i)}\nSF:a.py\nDA:1,1\nend_of_record`).join("\n");
    expectInvalid(() => parseCoverageReport(tests, "lcov", { limits: { maxTests: 2 } }), "test");
  });

  it("only lets callers tighten limits and validates option values", () => {
    const report = parseCoverageReport("SF:a.py\nDA:1,1\nend_of_record\n", "lcov", {
      limits: { maxFiles: COVERAGE_LIMITS.maxFiles * 10 },
    });
    expect(report.files).toHaveLength(1);
    expectInvalid(() => parseCoverageReport("SF:a\nDA:1,1\nend_of_record\n", "lcov", { limits: { maxFiles: 0 } }), "maxFiles");
    expectInvalid(() => parseCoverageReport("SF:a\nDA:1,1\nend_of_record\n", "lcov", { limits: { maxFiles: 1.5 } }), "maxFiles");
    expectInvalid(() => parseCoverageReport(42 as unknown as string, "lcov"), "text");
    expectInvalid(() => parseCoverageReport("x", "nope" as unknown as "lcov"), "format");
  });
});

describe("format detection and determinism", () => {
  it("detects every supported format from content", () => {
    expect(detectCoverageFormat(LCOV)).toBe("lcov");
    expect(detectCoverageFormat("mode: set\na.go:1.1,2.2 1 1\n")).toBe("go-coverprofile");
    expect(detectCoverageFormat(COBERTURA)).toBe("cobertura");
    expect(detectCoverageFormat(JACOCO)).toBe("jacoco");
    expect(detectCoverageFormat('  {"meta":{},"files":{}}')).toBe("coverage-py-json");
    expect(detectCoverageFormat("hello")).toBeUndefined();
    expect(detectCoverageFormat("")).toBeUndefined();
    expect([...COVERAGE_FORMATS].sort()).toEqual(["cobertura", "coverage-py-json", "go-coverprofile", "jacoco", "lcov"]);
  });

  it("'auto' parses with the detected format and fails closed when undetectable", () => {
    expect(parseCoverageReport(LCOV, "auto").format).toBe("lcov");
    expect(parseCoverageReport(JACOCO, "auto").format).toBe("jacoco");
    expectInvalid(() => parseCoverageReport("hello", "auto"), "detect");
  });

  it("is order-independent and byte-identical across runs", () => {
    const reordered = [
      "SF:src/billing.py\nDA:10,4\nend_of_record",
      "TN:test_billing\nSF:src/orders.py\nDA:3,1\nDA:2,1\nend_of_record",
      "TN:test_orders\nSF:src/orders.py\nDA:3,0\nDA:2,2\nDA:1,1\nend_of_record",
    ].join("\n");
    const canonical = [
      "TN:test_orders\nSF:src/orders.py\nDA:1,1\nDA:2,2\nDA:3,0\nend_of_record",
      "TN:test_billing\nSF:src/orders.py\nDA:2,1\nDA:3,1\nend_of_record",
      "SF:src/billing.py\nDA:10,4\nend_of_record",
    ].join("\n");
    const a = parseCoverageReport(reordered, "lcov");
    const b = parseCoverageReport(canonical, "lcov");
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(parseCoverageReport(canonical, "lcov"))).toBe(JSON.stringify(b));
  });
});
