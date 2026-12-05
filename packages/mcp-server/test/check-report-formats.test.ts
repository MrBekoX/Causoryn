import { describe, expect, it } from "vitest";

import { exitCodeForReport } from "../src/check/fail-on.js";
import { countFindings } from "../src/check/findings-cap.js";
import { formatJsonReport } from "../src/check/report-json.js";
import { formatTextReport } from "../src/check/report-text.js";
import type { CheckFinding, CheckReport, FindingLevel } from "../src/check/check-types.js";

/** Text and JSON report formats plus the `--fail-on` threshold table (exit code 0 versus 1). */

function finding(
  level: FindingLevel,
  overrides: Partial<CheckFinding> = {},
): CheckFinding {
  return {
    ruleId: `causoryn/insights/${level}-rule`,
    ruleDescription: "A rule.",
    level,
    message: `A ${level} finding.`,
    subject: `subject-${level}`,
    suppressed: false,
    ...overrides,
  };
}

function report(findings: readonly CheckFinding[], extra: Partial<CheckReport> = {}): CheckReport {
  return {
    toolName: "causoryn",
    toolVersion: "9.8.7",
    findings,
    totals: countFindings(findings),
    notifications: [],
    checks: [{ name: "architecture", status: "evaluated" }],
    ...extra,
  };
}

describe("formatTextReport", () => {
  const sample = report(
    [
      finding("error", {
        ruleId: "causoryn/architecture/ui-no-db",
        message: "Forbidden dependency.",
        location: { path: "src/ui/view.ts", startLine: 3 },
      }),
      finding("warning", { message: "A contract risk.", location: { path: "api/openapi.yaml" } }),
      finding("note", { message: "Nothing uses this." }),
      finding("error", {
        message: "Old violation.",
        location: { path: "src/ui/old.ts", startLine: 1 },
        suppressed: true,
        subject: "old",
      }),
    ],
    {
      notifications: [
        { code: "rules-untrusted-working-tree", level: "warning", message: "Rules came from the working tree." },
      ],
    },
  );

  it("prints one line per finding, the notifications and a machine-greppable summary", () => {
    const lines = formatTextReport(sample).split("\n");
    expect(lines).toContain("error causoryn/architecture/ui-no-db src/ui/view.ts:3 Forbidden dependency.");
    expect(lines).toContain("warning causoryn/insights/warning-rule api/openapi.yaml A contract risk.");
    expect(lines).toContain("note causoryn/insights/note-rule - Nothing uses this.");
    expect(lines).toContain("error causoryn/insights/error-rule src/ui/old.ts:1 Old violation. [suppressed]");
    expect(lines).toContain("[warning] rules-untrusted-working-tree: Rules came from the working tree.");
    expect(lines).toContain("Summary: findings=3 errors=1 warnings=1 notes=1 suppressed=1");
  });

  it("is deterministic for any input order and ends with exactly one newline", () => {
    const shuffled = report([...sample.findings].reverse(), { notifications: sample.notifications });
    expect(formatTextReport(shuffled)).toBe(formatTextReport(sample));
    expect(formatTextReport(sample).endsWith("\n")).toBe(true);
    expect(formatTextReport(sample).endsWith("\n\n")).toBe(false);
  });

  it("strips control characters and ANSI escapes from every field", () => {
    const text = formatTextReport(
      report([finding("error", { message: "x\u001b[31mred\u001b[0m\u0007\u0000y", location: { path: "a/b.ts", startLine: 2 } })]),
    );
    expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
    expect(text).toContain("xredy");
  });

  it("reports a clean run explicitly", () => {
    expect(formatTextReport(report([]))).toBe("Summary: findings=0 errors=0 warnings=0 notes=0 suppressed=0\n");
  });
});

describe("formatJsonReport", () => {
  it("emits stable, parseable JSON without internal fields or timestamps", () => {
    const input = report(
      [
        finding("error", { location: { path: "src/a.ts", startLine: 4, endLine: 6 } }),
        finding("note", { suppressed: false }),
      ],
      { notifications: [{ code: "x-code", level: "note", message: "A note." }] },
    );
    const text = formatJsonReport(input);
    expect(text.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["tool", "summary", "checks", "findings", "notifications"]);
    expect(parsed["tool"]).toEqual({ name: "causoryn", version: "9.8.7" });
    expect(parsed["summary"]).toEqual({ findings: 2, errors: 1, warnings: 0, notes: 1, suppressed: 0 });
    const findings = parsed["findings"] as readonly Record<string, unknown>[];
    expect(findings.map((entry) => entry["level"])).toEqual(["note", "error"]);
    expect(findings.find((entry) => entry["level"] === "error")).toEqual({
      ruleId: "causoryn/insights/error-rule",
      level: "error",
      message: "A error finding.",
      location: { path: "src/a.ts", startLine: 4, endLine: 6 },
      suppressed: false,
    });
    expect(text).not.toContain("subject");
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    expect(formatJsonReport(report([...input.findings].reverse(), { notifications: input.notifications }))).toBe(text);
  });
});

describe("exitCodeForReport (--fail-on threshold)", () => {
  const cases: readonly {
    readonly failOn: "error" | "warning" | "note" | "none";
    readonly levels: readonly FindingLevel[];
    readonly expected: 0 | 1;
  }[] = [
    { failOn: "error", levels: [], expected: 0 },
    { failOn: "error", levels: ["note", "warning"], expected: 0 },
    { failOn: "error", levels: ["error"], expected: 1 },
    { failOn: "warning", levels: ["note"], expected: 0 },
    { failOn: "warning", levels: ["warning"], expected: 1 },
    { failOn: "warning", levels: ["error"], expected: 1 },
    { failOn: "note", levels: ["note"], expected: 1 },
    { failOn: "note", levels: [], expected: 0 },
    { failOn: "none", levels: ["error", "warning", "note"], expected: 0 },
  ];
  for (const { failOn, levels, expected } of cases) {
    it(`--fail-on ${failOn} with [${levels.join(",")}] exits ${String(expected)}`, () => {
      expect(exitCodeForReport(report(levels.map((level) => finding(level))), failOn)).toBe(expected);
    });
  }

  it("ignores baseline-suppressed findings", () => {
    expect(exitCodeForReport(report([finding("error", { suppressed: true })]), "note")).toBe(0);
  });

  it("decides from the totals of the full finding list, not from the findings that were written (C1)", () => {
    const capped = report([finding("warning")], {
      totals: { errors: 1, warnings: 1050, notes: 0, suppressed: 0 },
    });
    expect(exitCodeForReport(capped, "error")).toBe(1);
    expect(exitCodeForReport(capped, "warning")).toBe(1);
    const onlyNotesWritten = report([finding("note")], { totals: { errors: 0, warnings: 3, notes: 1, suppressed: 0 } });
    expect(exitCodeForReport(onlyNotesWritten, "warning")).toBe(1);
    expect(exitCodeForReport(onlyNotesWritten, "error")).toBe(0);
  });
});

describe("summaries of a capped report (C1)", () => {
  const capped = report([finding("warning", { location: { path: "src/a.ts", startLine: 1 } })], {
    totals: { errors: 1, warnings: 1050, notes: 2, suppressed: 4 },
  });

  it("prints the totals of the full list in the text summary", () => {
    expect(formatTextReport(capped)).toContain("Summary: findings=1053 errors=1 warnings=1050 notes=2 suppressed=4");
  });

  it("reports the totals of the full list in the JSON summary", () => {
    const parsed = JSON.parse(formatJsonReport(capped)) as { summary: unknown; findings: unknown[] };
    expect(parsed.summary).toEqual({ findings: 1053, errors: 1, warnings: 1050, notes: 2, suppressed: 4 });
    expect(parsed.findings).toHaveLength(1);
  });
});
