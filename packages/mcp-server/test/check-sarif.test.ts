import { describe, expect, it } from "vitest";

import type { CheckFinding, CheckReport } from "../src/check/check-types.js";
import { countFindings } from "../src/check/findings-cap.js";
import { SARIF_SCHEMA_URI, SRCROOT_BASE_ID, buildSarifLog, serializeSarif } from "../src/check/sarif.js";
import { parseSarifOrThrow } from "./helpers/sarif-schema.js";

/**
 * SARIF 2.1.0 mapper (raw/context-inject/standards/sarif-oasis-2.1.0.md): rule ids,
 * levels, relative locations with uriBaseId, partialFingerprints, suppressions,
 * invocation notifications and byte-level determinism.
 */

function finding(overrides: Partial<CheckFinding> & Pick<CheckFinding, "ruleId" | "subject">): CheckFinding {
  return {
    ruleDescription: "A rule description.",
    level: "error",
    message: "A finding message.",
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

const ARCH = finding({
  ruleId: "causoryn/architecture/ui-no-db",
  ruleDescription: "UI must not import the database layer.",
  level: "error",
  message: "Forbidden dependency: src/ui/view.ts imports src/db/store.ts.",
  location: { path: "src/ui/view.ts", startLine: 3, endLine: 3 },
  subject: "src/ui/view.ts>src/db/store.ts",
});
const CONTRACT = finding({
  ruleId: "causoryn/contracts/endpoint-removed",
  ruleDescription: "A contract element was removed.",
  level: "warning",
  message: "GET /pets/{id}: endpoint removed.",
  location: { path: "api/openapi.yaml", startLine: 12 },
  subject: "GET /pets/{id}",
});
const INSIGHT = finding({
  ruleId: "causoryn/insights/dead-code",
  ruleDescription: "A symbol or file nothing in the workspace uses.",
  level: "note",
  message: "src/orphan.ts has no incoming usage.",
  subject: "src/orphan.ts",
});
const SUPPRESSED = finding({
  ruleId: "causoryn/architecture/ui-no-db",
  ruleDescription: "UI must not import the database layer.",
  level: "error",
  message: "Forbidden dependency: src/ui/old.ts imports src/db/store.ts.",
  location: { path: "src/ui/old.ts", startLine: 1 },
  subject: "src/ui/old.ts>src/db/store.ts",
  suppressed: true,
});

describe("buildSarifLog", () => {
  it("emits a structurally valid SARIF 2.1.0 log with the tool name and package version", () => {
    const text = serializeSarif(report([ARCH, CONTRACT, INSIGHT, SUPPRESSED]));
    const log = parseSarifOrThrow(text);
    expect(log.version).toBe("2.1.0");
    expect(log.$schema).toBe(SARIF_SCHEMA_URI);
    expect(log.runs).toHaveLength(1);
    const driver = log.runs[0]?.tool.driver;
    expect(driver?.name).toBe("causoryn");
    expect(driver?.version).toBe("9.8.7");
    expect(log.runs[0]?.results).toHaveLength(4);
  });

  it("lists only the rules that produced results, sorted by id, with level and description", () => {
    const log = parseSarifOrThrow(serializeSarif(report([INSIGHT, ARCH, CONTRACT, SUPPRESSED])));
    const rules = log.runs[0]?.tool.driver.rules ?? [];
    expect(rules.map((rule) => rule.id)).toEqual([
      "causoryn/architecture/ui-no-db",
      "causoryn/contracts/endpoint-removed",
      "causoryn/insights/dead-code",
    ]);
    expect(rules[0]?.shortDescription?.text).toBe("UI must not import the database layer.");
    expect(rules[0]?.defaultConfiguration?.level).toBe("error");
    expect(rules[2]?.defaultConfiguration?.level).toBe("note");
  });

  it("maps levels, messages and workspace-relative locations with uriBaseId", () => {
    const log = parseSarifOrThrow(serializeSarif(report([ARCH, INSIGHT])));
    const results = log.runs[0]?.results ?? [];
    const arch = results.find((result) => result.ruleId === ARCH.ruleId);
    expect(arch?.level).toBe("error");
    expect(arch?.message.text).toBe(ARCH.message);
    expect(arch?.locations?.[0]?.physicalLocation).toEqual({
      artifactLocation: { uri: "src/ui/view.ts", uriBaseId: SRCROOT_BASE_ID },
      region: { startLine: 3, endLine: 3 },
    });
    const insight = results.find((result) => result.ruleId === INSIGHT.ruleId);
    expect(insight?.level).toBe("note");
    expect(insight?.locations).toBeUndefined();
  });

  it("declares the source root without a machine path (no uri in originalUriBaseIds)", () => {
    const log = parseSarifOrThrow(serializeSarif(report([ARCH])));
    const base = log.runs[0]?.originalUriBaseIds?.[SRCROOT_BASE_ID];
    expect(base).toBeDefined();
    expect(base?.uri).toBeUndefined();
    expect(base?.description?.text.length).toBeGreaterThan(0);
  });

  it("drops a location whose path is absolute, climbs out, or carries a drive letter", () => {
    // Drive-letter paths are assembled from parts so this file holds no literal profile path.
    const driveParts = ["C:", "Users", "x", "a.ts"];
    const hostile = [
      "/etc/passwd",
      "../../secret.txt",
      driveParts.join("/"),
      driveParts.join("\\"),
      "a/../../b.ts",
      "\\\\host\\share\\a.ts",
      "file:///etc/passwd",
    ];
    for (const path of hostile) {
      const text = serializeSarif(report([finding({ ruleId: "causoryn/insights/dead-code", subject: path, location: { path, startLine: 1 } })]));
      const log = parseSarifOrThrow(text);
      expect(log.runs[0]?.results?.[0]?.locations, path).toBeUndefined();
      expect(text).not.toContain("passwd");
      expect(text).not.toContain("Users");
    }
  });

  it("normalises backslash separators and a leading ./ in relative paths", () => {
    const text = serializeSarif(report([finding({ ruleId: "causoryn/insights/dead-code", subject: "p", location: { path: ".\\src\\a.ts", startLine: 2 } })]));
    const uri = parseSarifOrThrow(text).runs[0]?.results?.[0]?.locations?.[0]?.physicalLocation.artifactLocation.uri;
    expect(uri).toBe("src/a.ts");
  });

  it("percent-encodes every path segment of the artifact uri (RFC 3986) and keeps the slashes", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["src/my dir/a b.ts", "src/my%20dir/a%20b.ts"],
      ["src/a#b/c?d.ts", "src/a%23b/c%3Fd.ts"],
      ["src/100%/x%20y.ts", "src/100%25/x%2520y.ts"],
      ["src/ünï/ç.ts", "src/%C3%BCn%C3%AF/%C3%A7.ts"],
      ["src/a:b.ts", "src/a%3Ab.ts"],
    ];
    for (const [raw, encoded] of cases) {
      const text = serializeSarif(
        report([finding({ ruleId: "causoryn/insights/dead-code", subject: raw, location: { path: raw, startLine: 1 } })]),
      );
      const uri = parseSarifOrThrow(text).runs[0]?.results?.[0]?.locations?.[0]?.physicalLocation.artifactLocation.uri;
      expect(uri, raw).toBe(encoded);
    }
  });

  it("encodes a lone surrogate in a path as U+FFFD instead of throwing", () => {
    const raw = `src/bad\ud800name.ts`;
    const text = serializeSarif(
      report([finding({ ruleId: "causoryn/insights/dead-code", subject: "lone", location: { path: raw, startLine: 1 } })]),
    );
    const uri = parseSarifOrThrow(text).runs[0]?.results?.[0]?.locations?.[0]?.physicalLocation.artifactLocation.uri;
    expect(uri).toBe("src/bad%EF%BF%BDname.ts");
  });

  it("gives a stable fingerprint that ignores line numbers and differs per subject", () => {
    const moved = { ...ARCH, location: { path: "src/ui/view.ts", startLine: 40 } };
    const other = { ...ARCH, subject: "src/ui/view.ts>src/db/other.ts" };
    const fingerprints = (finding: CheckFinding): string | undefined => {
      const log = parseSarifOrThrow(serializeSarif(report([finding])));
      return log.runs[0]?.results?.[0]?.partialFingerprints?.["causorynFinding/v1"];
    };
    expect(fingerprints(ARCH)).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprints(moved)).toBe(fingerprints(ARCH));
    expect(fingerprints(other)).not.toBe(fingerprints(ARCH));
  });

  it("marks baseline-suppressed findings with an accepted external suppression only", () => {
    const log = parseSarifOrThrow(serializeSarif(report([ARCH, SUPPRESSED])));
    const results = log.runs[0]?.results ?? [];
    const suppressed = results.find((result) => result.message.text.includes("old.ts"));
    const active = results.find((result) => result.message.text.includes("view.ts"));
    expect(suppressed?.suppressions).toEqual([{ kind: "external", status: "accepted" }]);
    expect(active?.suppressions).toBeUndefined();
  });

  it("is byte-identical for a different input order and carries no timestamp", () => {
    const first = serializeSarif(report([ARCH, CONTRACT, INSIGHT, SUPPRESSED]));
    const second = serializeSarif(report([SUPPRESSED, INSIGHT, CONTRACT, ARCH]));
    expect(second).toBe(first);
    expect(first).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    expect(first.endsWith("\n")).toBe(true);
    expect(first).not.toContain("\r");
  });

  it("orders results by path, line, rule id and fingerprint", () => {
    const log = parseSarifOrThrow(serializeSarif(report([CONTRACT, ARCH, INSIGHT, SUPPRESSED])));
    const order = (log.runs[0]?.results ?? []).map((result) => result.locations?.[0]?.physicalLocation.artifactLocation.uri ?? "");
    expect(order).toEqual(["", "api/openapi.yaml", "src/ui/old.ts", "src/ui/view.ts"]);
  });

  it("strips control characters and ANSI escapes and caps message length", () => {
    const noisy = finding({
      ruleId: "causoryn/insights/dead-code",
      subject: "n",
      message: `bad \u001b[31mred\u001b[0m\u0007 text\u0000 ${"x".repeat(3000)}`,
    });
    const text = parseSarifOrThrow(serializeSarif(report([noisy]))).runs[0]?.results?.[0]?.message.text ?? "";
    expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
    expect(text).not.toContain("[31m");
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text.startsWith("bad red text ")).toBe(true);
  });

  it("removes bidirectional overrides from messages and drops locations that carry them", () => {
    const tricky = finding({
      ruleId: "causoryn/insights/dead-code",
      subject: "bidi",
      message: "safe‮gnp.exe⁦ name‏",
      location: { path: "src/a‮txt.ts", startLine: 1 },
    });
    const result = parseSarifOrThrow(serializeSarif(report([tricky]))).runs[0]?.results?.[0];
    expect(result?.message.text).toBe("safegnp.exe name");
    expect(result?.locations).toBeUndefined();
  });

  it("stops reading a huge message early but still ends with an ellipsis within the cap", () => {
    const huge = finding({ ruleId: "causoryn/insights/dead-code", subject: "huge", message: "y".repeat(5_000_000) });
    const text = parseSarifOrThrow(serializeSarif(report([huge]))).runs[0]?.results?.[0]?.message.text ?? "";
    expect(text.length).toBe(1000);
    expect(text.endsWith("...")).toBe(true);
  });

  it("reports an invocation with fixed-template notifications and no raw error text", () => {
    const log = parseSarifOrThrow(
      serializeSarif(
        report([], {
          notifications: [
            { code: "rules-untrusted-working-tree", level: "warning", message: "Architecture rules were loaded from the working tree." },
            { code: "graph-diff-not-in-check", level: "note", message: "Graph diff is not part of check." },
          ],
          checks: [{ name: "architecture", status: "evaluated" }],
        }),
      ),
    );
    const invocation = log.runs[0]?.invocations?.[0];
    expect(invocation?.executionSuccessful).toBe(true);
    // Sorted by code, so the output does not depend on the order the checks ran in.
    expect(invocation?.toolExecutionNotifications).toEqual([
      { message: { text: "Graph diff is not part of check." }, level: "note", descriptor: { id: "graph-diff-not-in-check" } },
      { message: { text: "Architecture rules were loaded from the working tree." }, level: "warning", descriptor: { id: "rules-untrusted-working-tree" } },
    ]);
  });

  it("emits a valid log with an empty result list for a clean report", () => {
    const log = parseSarifOrThrow(serializeSarif(report([])));
    expect(log.runs[0]?.results).toEqual([]);
    expect(log.runs[0]?.tool.driver.rules).toEqual([]);
  });

  it("does not mutate the report it receives", () => {
    const input = report([ARCH, CONTRACT]);
    const copy = JSON.stringify(input);
    buildSarifLog(input);
    expect(JSON.stringify(input)).toBe(copy);
  });
});
