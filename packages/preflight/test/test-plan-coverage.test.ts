import { describe, expect, it } from "vitest";

import {
  createSnapshot,
  nodeId,
  type SnapshotGraph,
  type SourceSpan,
} from "@causoryn/domain";

import {
  PreflightError,
  deriveTestPlan,
  parseCoverageReport,
  type CoverageReport,
  type DeriveTestPlanInput,
  type TestPlanResult,
} from "../src/index.js";

/**
 * WP8: test-plan signals — new naming conventions (A5/G6) and coverage-report ingestion (D21)
 * through `deriveTestPlan`. Coverage is an external runtime observation: labels stay honest
 * (`observed`, heuristic, no evidence ids, no pass/run claims) and test identities come only
 * from graph nodes.
 */

const WS = "ws_wp8";
const CREATED_AT = "2026-12-05T09:00:00.000Z";

type Kind = Parameters<typeof nodeId>[0]["kind"];

function span(relativePath: string, startLine: number, endLine: number): SourceSpan {
  return { relativePath, startLine, endLine, sourceHash: `sha256:${relativePath}:${String(startLine)}` };
}

function nid(kind: Kind, qualifiedName: string, relativePath: string): string {
  return nodeId({ workspaceId: WS, kind, qualifiedName, relativePath });
}

const ORDERS = "src/orders.py";
const CREATE = "orders.create_order";
const HELPER = "orders.helper";
const TEST_ORDERS = "tests/test_orders.py";
const T_CREATE = "tests.test_orders.test_create";
const T_CANCEL = "tests.test_orders.test_cancel";
const AUDIT = "src/audit.py";
const AUDIT_LOG = "audit.log";
const LONELY = "src/lonely.py";
const LONELY_RUN = "lonely.run";
const BILLING = "src/billing.py";
const MAKE_INVOICE = "billing.make_invoice";
const SVC = "src/svc.py";
const ORDERS_SERVICE = "svc.OrdersService";
const LEDGER = "pkg/ledger.go";
const LEDGER_POST = "ledger.Post";
const VAULT = "src/vault.rs";

function file(path: string): { kind: "File"; qualifiedName: string; relativePath: string } {
  return { kind: "File", qualifiedName: path, relativePath: path };
}

function buildSnapshot(): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg-wp8",
    analyzerFingerprint: "fp-wp8",
    state: "ready",
    createdAt: CREATED_AT,
    nodes: [
      file(ORDERS),
      file(TEST_ORDERS),
      file(AUDIT),
      file(LONELY),
      file(BILLING),
      file("tests/test_billing.py"),
      file(SVC),
      file("tests/test_orders_service.py"),
      file(LEDGER),
      file("pkg/ledger_test.go"),
      file(VAULT),
      file("tests/vault.rs"),
      file("src/latest.py"),
      { kind: "Function", qualifiedName: CREATE, relativePath: ORDERS, location: span(ORDERS, 10, 20) },
      { kind: "Function", qualifiedName: HELPER, relativePath: ORDERS, location: span(ORDERS, 30, 35) },
      { kind: "Test", qualifiedName: T_CREATE, relativePath: TEST_ORDERS, location: span(TEST_ORDERS, 3, 9) },
      { kind: "Test", qualifiedName: T_CANCEL, relativePath: TEST_ORDERS, location: span(TEST_ORDERS, 11, 15) },
      { kind: "Function", qualifiedName: AUDIT_LOG, relativePath: AUDIT, location: span(AUDIT, 2, 6) },
      { kind: "Function", qualifiedName: LONELY_RUN, relativePath: LONELY, location: span(LONELY, 1, 4) },
      { kind: "Function", qualifiedName: MAKE_INVOICE, relativePath: BILLING, location: span(BILLING, 1, 8) },
      { kind: "Class", qualifiedName: ORDERS_SERVICE, relativePath: SVC, location: span(SVC, 1, 9) },
      { kind: "Function", qualifiedName: LEDGER_POST, relativePath: LEDGER, location: span(LEDGER, 3, 9) },
    ],
    edges: [],
  });
}

const createId = nid("Function", CREATE, ORDERS);
const helperId = nid("Function", HELPER, ORDERS);
const tCreateId = nid("Test", T_CREATE, TEST_ORDERS);
const tCancelId = nid("Test", T_CANCEL, TEST_ORDERS);
const auditId = nid("Function", AUDIT_LOG, AUDIT);
const lonelyId = nid("Function", LONELY_RUN, LONELY);
const invoiceId = nid("Function", MAKE_INVOICE, BILLING);

function plan(input: DeriveTestPlanInput): TestPlanResult {
  return deriveTestPlan(buildSnapshot(), input);
}

describe("naming conventions through deriveTestPlan (A5/G6)", () => {
  it("Python test_<name>.py matches the changed file and yields the Test nodes of that file", () => {
    const result = plan({ changedFiles: [ORDERS] });
    expect(result.candidates.map((c) => c.testQualifiedName).sort()).toEqual([T_CANCEL, T_CREATE]);
    for (const candidate of result.candidates) {
      expect(candidate.matchLevel).toBe("naming");
      expect(candidate.resolution).toBe("heuristic");
      expect(candidate.evidenceIds).toEqual([]);
    }
  });

  it("matches case/separator-insensitively: OrdersService class <-> tests/test_orders_service.py", () => {
    const result = plan({ changedSymbols: [nid("Class", ORDERS_SERVICE, SVC)] });
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.testQualifiedName).toBe("tests/test_orders_service.py");
    expect(result.candidates[0]?.matchLevel).toBe("naming");
  });

  it("Go x_test.go and Rust tests/x.rs are recognised; latest.py is not a test of anything", () => {
    const go = plan({ changedFiles: [LEDGER] });
    expect(go.candidates.map((c) => c.testQualifiedName)).toEqual(["pkg/ledger_test.go"]);
    const rust = plan({ changedFiles: [VAULT] });
    expect(rust.candidates.map((c) => c.testQualifiedName)).toEqual(["tests/vault.rs"]);
    const latest = plan({ changedFiles: ["src/latest.py"] });
    expect(latest.candidates).toEqual([]);
  });
});

function lcovFor(entries: ReadonlyArray<readonly [string, string, ReadonlyArray<readonly [number, number]>]>): string {
  return entries
    .map(
      ([test, path, lines]) =>
        `TN:${test}\nSF:${path}\n${lines.map(([line, hits]) => `DA:${String(line)},${String(hits)}`).join("\n")}\nend_of_record`,
    )
    .join("\n");
}

describe("coverage input — observed candidates", () => {
  const lcov = lcovFor([
    [T_CREATE, ORDERS, [[10, 1], [11, 1], [12, 0]]],
    [T_CANCEL, ORDERS, [[10, 1], [30, 1]]],
  ]);
  const coverage = (): CoverageReport[] => [parseCoverageReport(lcov, "lcov")];

  it("maps TN to an exact Test node qualifiedName and labels the signal honestly", () => {
    const result = plan({ changedSymbols: [createId], coverage: coverage() });
    const section = result.coverage;
    expect(section).toBeDefined();
    expect(section?.observedCandidates).toHaveLength(1);
    const observed = section?.observedCandidates[0];
    expect(observed).toMatchObject({
      candidateId: "testplan:observed:0001",
      testNodeId: tCreateId,
      testQualifiedName: T_CREATE,
      testKind: "Test",
      changedNodeId: createId,
      changedQualifiedName: CREATE,
      matchLevel: "observed",
      resolution: "heuristic",
      observedTestName: T_CREATE,
      coveredLines: 1,
      executableLines: 2,
      evidenceIds: [],
      source: { reportIndex: 1, format: "lcov", file: ORDERS },
    });
    expect(observed?.reason).toContain("observed");
    expect(observed?.reason).toContain("lcov coverage report #1");
    expect(observed?.reason).toMatch(/not verified/);
    expect(result.summary.observed).toBe(1);
    expect(result.summary.totalCandidates).toBe(result.candidates.length);
  });

  it("ignores the declaration line of multi-line symbols (import-time def/class lines are not evidence)", () => {
    const result = plan({ changedSymbols: [createId], coverage: coverage() });
    // T_CANCEL reached only line 10 (def line) and 30 (another symbol).
    expect(result.coverage?.observedCandidates.map((c) => c.testQualifiedName)).toEqual([T_CREATE]);
    const helper = plan({ changedSymbols: [helperId], coverage: coverage() });
    expect(helper.coverage?.observedCandidates.map((c) => c.testQualifiedName)).toEqual([]);
  });

  it("covered symbols leave missingCoverageCandidates; the covering test is the observed candidate", () => {
    const without = plan({ changedSymbols: [createId] });
    expect(without.missingCoverageCandidates.map((m) => m.nodeId)).toEqual([createId]);
    const withCoverage = plan({ changedSymbols: [createId], coverage: coverage() });
    expect(withCoverage.missingCoverageCandidates).toEqual([]);
    expect(withCoverage.summary.missingCoverageCandidates).toBe(0);
  });

  it("observed supersedes the naming candidate of the same (changed, test) pair", () => {
    const baseline = plan({ changedFiles: [ORDERS] });
    expect(baseline.candidates.map((c) => c.testNodeId).sort()).toEqual([tCancelId, tCreateId].sort());
    const result = plan({ changedFiles: [ORDERS], coverage: coverage() });
    // T_CREATE reached lines of the file (observed); T_CANCEL too (line 10/30 are inside the file).
    expect(result.coverage?.observedCandidates.map((c) => c.testNodeId).sort()).toEqual([tCancelId, tCreateId].sort());
    expect(result.candidates).toEqual([]);
    expect(result.summary.naming).toBe(0);
    expect(result.summary.observed).toBe(2);
  });

  it("keeps the naming candidate for tests that coverage does not mention", () => {
    const only = lcovFor([[T_CREATE, ORDERS, [[11, 1]]]]);
    const result = plan({ changedFiles: [ORDERS], coverage: [parseCoverageReport(only, "lcov")] });
    expect(result.coverage?.observedCandidates.map((c) => c.testNodeId)).toEqual([tCreateId]);
    expect(result.candidates.map((c) => [c.matchLevel, c.testNodeId])).toEqual([["naming", tCancelId]]);
  });

  it("maps coverage.py pytest contexts to Test nodes, falls back to the test file, never invents nodes", () => {
    const json = JSON.stringify({
      meta: { format: 3, show_contexts: true },
      files: {
        [ORDERS]: {
          executed_lines: [11, 12],
          missing_lines: [],
          contexts: {
            "11": ["tests/test_orders.py::test_create|run", "tests/test_orders.py::test_unknown_fn|run", "tests/test_ghost.py::test_x|run"],
            "12": ["tests/test_orders.py::test_create|run", "weird context", ""],
          },
        },
      },
    });
    const result = plan({ changedSymbols: [createId], coverage: [parseCoverageReport(json, "coverage-py-json")] });
    const section = result.coverage;
    expect(section?.observedCandidates).toHaveLength(2);
    const byName = (name: string) => section?.observedCandidates.find((c) => c.testQualifiedName === name);
    expect(byName(T_CREATE)).toMatchObject({
      testKind: "Test",
      observedTestName: "tests/test_orders.py::test_create|run",
      coveredLines: 2,
    });
    expect(byName(TEST_ORDERS)).toMatchObject({
      testKind: "File",
      observedTestName: "tests/test_orders.py::test_unknown_fn|run",
      coveredLines: 1,
    });
    expect(section?.unmappedTestCount).toBe(2);
    expect(section?.unmappedTests).toEqual(["tests/test_ghost.py::test_x|run", "weird context"]);
  });
});

describe("coverage input — suite coverage without test identity", () => {
  it("marks symbols as covered by the suite (test unknown) when the format records no tests", () => {
    const cobertura = `<coverage><packages><package><classes>
      <class filename="${LONELY}"><lines><line number="1" hits="3"/><line number="2" hits="3"/><line number="3" hits="0"/></lines></class>
      </classes></package></packages></coverage>`;
    const result = plan({ changedSymbols: [lonelyId], coverage: [parseCoverageReport(cobertura, "cobertura")] });
    expect(result.coverage?.observedCandidates).toEqual([]);
    expect(result.coverage?.suiteCovered).toHaveLength(1);
    expect(result.coverage?.suiteCovered[0]).toMatchObject({
      nodeId: lonelyId,
      qualifiedName: LONELY_RUN,
      testIdentity: "unknown",
      coveredLines: 1,
      executableLines: 2,
      source: { reportIndex: 1, format: "cobertura", file: LONELY },
    });
    expect(result.coverage?.suiteCovered[0]?.reason).toContain("covered by the suite (test unknown)");
    expect(result.candidates).toEqual([]);
    expect(result.missingCoverageCandidates).toEqual([]);
  });

  it("reports unmapped test names as such (identity unmapped, never a fabricated test node)", () => {
    const lcov = lcovFor([["legacy_suite", LONELY, [[1, 1], [2, 1]]]]);
    const result = plan({ changedSymbols: [lonelyId], coverage: [parseCoverageReport(lcov, "lcov")] });
    expect(result.coverage?.observedCandidates).toEqual([]);
    expect(result.coverage?.suiteCovered[0]?.testIdentity).toBe("unmapped");
    expect(result.coverage?.unmappedTests).toEqual(["legacy_suite"]);
    expect(result.coverage?.unmappedTestCount).toBe(1);
  });
});

describe("coverage input — gaps stay visible", () => {
  it("keeps symbols with executable lines and zero hits as observed-uncovered gaps", () => {
    const go = "mode: set\nsrc/audit.py:3.1,5.2 1 0\n";
    const result = plan({ changedSymbols: [auditId], coverage: [parseCoverageReport(go, "go-coverprofile")] });
    expect(result.missingCoverageCandidates).toHaveLength(1);
    const reason = result.missingCoverageCandidates[0]?.reason ?? "";
    expect(reason).toContain("no TESTS edge");
    expect(reason).toContain("observed uncovered");
    expect(reason).toContain("0 of 3");
    expect(result.coverage?.suiteCovered).toEqual([]);
  });

  it("says so when the report holds no line data for the symbol", () => {
    const lcov = lcovFor([[T_CREATE, ORDERS, [[11, 1]]]]);
    const result = plan({ changedSymbols: [invoiceId], coverage: [parseCoverageReport(lcov, "lcov")] });
    expect(result.missingCoverageCandidates).toHaveLength(1);
    expect(result.missingCoverageCandidates[0]?.reason).toContain("no line data");
  });
});

describe("coverage input — path mapping", () => {
  it("maps absolute CI paths, Go import paths and case differences to snapshot files", () => {
    const abs = `SF:/ci/work/build/${ORDERS}\nDA:11,1\nend_of_record\n`;
    const a = plan({ changedSymbols: [createId], coverage: [parseCoverageReport(abs, "lcov")] });
    expect(a.coverage?.suiteCovered.map((s) => s.nodeId)).toEqual([createId]);

    const go = `mode: set\ngithub.com/acme/shop/${LEDGER}:4.1,6.2 1 2\n`;
    const b = plan({
      changedSymbols: [nid("Function", LEDGER_POST, LEDGER)],
      coverage: [parseCoverageReport(go, "go-coverprofile")],
    });
    expect(b.coverage?.suiteCovered).toHaveLength(1);

    const upper = `SF:SRC/ORDERS.PY\nDA:11,1\nend_of_record\n`;
    const c = plan({ changedSymbols: [createId], coverage: [parseCoverageReport(upper, "lcov")] });
    expect(c.coverage?.suiteCovered).toHaveLength(1);
  });

  it("counts unmatched and ambiguous report files and surfaces them as diagnostics", () => {
    const snapshot = createSnapshot({
      workspaceId: WS,
      revision: { id: "rev-2", sequence: 2 },
      configHash: "c",
      analyzerFingerprint: "f",
      state: "ready",
      createdAt: CREATED_AT,
      nodes: [file("a/util.py"), file("b/util.py"), file("src/x.py"),
        { kind: "Function", qualifiedName: "x.f", relativePath: "src/x.py", location: span("src/x.py", 1, 5) }],
      edges: [],
    });
    const lcov = "SF:util.py\nDA:1,1\nend_of_record\nSF:nowhere/else.py\nDA:1,1\nend_of_record\nSF:src/x.py\nDA:2,1\nend_of_record\n";
    const result = deriveTestPlan(snapshot, {
      changedSymbols: [nid("Function", "x.f", "src/x.py")],
      coverage: [parseCoverageReport(lcov, "lcov")],
    });
    expect(result.coverage?.reports[0]).toEqual({
      index: 1,
      format: "lcov",
      testIdentity: "none",
      files: 3,
      mappedFiles: 1,
      unmatchedFiles: 1,
      ambiguousFiles: 1,
    });
    const diagnostics = result.coverage?.diagnostics.join("\n") ?? "";
    expect(diagnostics).toContain("not in the snapshot");
    expect(diagnostics).toContain("ambiguous");
    expect(diagnostics).not.toContain("nowhere");
    expect(result.rationales.some((r) => r.includes("coverage report #1"))).toBe(true);
  });
});

describe("coverage input — contract", () => {
  it("leaves output without coverage input untouched (no coverage section, no observed summary)", () => {
    const result = plan({ changedFiles: [ORDERS] });
    expect("coverage" in result).toBe(false);
    expect("observed" in result.summary).toBe(false);
  });

  it("is deterministic and independent of changed-symbol input order", () => {
    const lcov = lcovFor([[T_CREATE, ORDERS, [[11, 1]]], [T_CANCEL, ORDERS, [[12, 1]]]]);
    const input = (symbols: readonly string[]): DeriveTestPlanInput => ({
      changedSymbols: symbols,
      coverage: [parseCoverageReport(lcov, "lcov")],
    });
    const a = plan(input([createId, helperId, auditId]));
    const b = plan(input([auditId, createId, helperId]));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(plan(input([createId, helperId, auditId])))).toBe(JSON.stringify(a));
  });

  it("applies maxCandidates to observed candidates and reports the truncation", () => {
    const lcov = lcovFor([[T_CREATE, ORDERS, [[11, 1]]], [T_CANCEL, ORDERS, [[12, 1]]]]);
    const result = plan({ changedSymbols: [createId], coverage: [parseCoverageReport(lcov, "lcov")], maxCandidates: 1 });
    expect(result.coverage?.observedCandidates).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toContain("maxCandidates");
  });

  it("never claims that tests ran or passed", () => {
    const lcov = lcovFor([[T_CREATE, ORDERS, [[11, 1]]]]);
    const result = plan({ changedSymbols: [createId, auditId], coverage: [parseCoverageReport(lcov, "lcov")] });
    expect(JSON.stringify(result)).not.toMatch(/passed|geçti|çalıştırıldı|başarılı|was run|executed|succeeded/i);
  });

  it("validates the coverage argument", () => {
    const report = parseCoverageReport("SF:a.py\nDA:1,1\nend_of_record\n", "lcov");
    const many = Array.from({ length: 17 }, () => report);
    expect(() => plan({ changedFiles: [ORDERS], coverage: many })).toThrow(PreflightError);
    expect(() => plan({ changedFiles: [ORDERS], coverage: [{ nope: true } as unknown as CoverageReport] })).toThrow(PreflightError);
    const broken = { ...report, files: [{ path: "a.py", lines: [1, 2], hits: [1], tests: [] }] } as CoverageReport;
    expect(() => plan({ changedFiles: [ORDERS], coverage: [broken] })).toThrow(PreflightError);
    // An empty list means "no coverage input": identical to omitting it.
    const empty = plan({ changedFiles: [ORDERS], coverage: [] });
    expect("coverage" in empty).toBe(false);
  });
});
