import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { createSnapshot, type GraphNode, type SnapshotGraph, type SourceSpan } from "@causoryn/domain";

import {
  COVERAGE_LIMITS,
  MAX_ATTRIBUTION_STEPS,
  PreflightError,
  deriveTestPlan,
  type CoverageReport,
} from "../src/index.js";
import { deriveCoverage } from "../src/test-plan-coverage.js";

/**
 * WP8 fix round 2 (C2/SEC-3): `deriveCoverage` must not build per-pair state for every
 * (changed symbol x observed test) pair. Proofs are structural (counted reads, an oracle that
 * ports the old all-pairs algorithm), never wall-clock time.
 */

const WS = "ws_wp8_scale";

function span(relativePath: string, startLine: number, endLine: number): SourceSpan {
  return { relativePath, startLine, endLine, sourceHash: `sha256:${relativePath}:${String(startLine)}` };
}

function file(path: string): { kind: "File"; qualifiedName: string; relativePath: string } {
  return { kind: "File", qualifiedName: path, relativePath: path };
}

function makeSnapshot(nodes: Parameters<typeof createSnapshot>[0]["nodes"], tag: string): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: `rev-${tag}`, sequence: 1 },
    configHash: "c",
    analyzerFingerprint: "f",
    state: "ready",
    createdAt: "2026-12-05T09:00:00.000Z",
    nodes,
    edges: [],
  });
}

/** Wraps every node so reads of `qualifiedName` (what reason strings are built from) are counted. */
function countingSnapshot(snapshot: SnapshotGraph): { snapshot: SnapshotGraph; reads: () => number } {
  let reads = 0;
  const nodes = snapshot.nodes.map(
    (node) =>
      Object.create(node, {
        qualifiedName: {
          enumerable: true,
          get(): string {
            reads += 1;
            return node.qualifiedName;
          },
        },
      }) as GraphNode,
  );
  return { snapshot: { ...snapshot, nodes }, reads: () => reads };
}

const SRC = "src/big.py";
const TESTS = "tests/test_big.py";

function bigScenario(functions: number, tests: number): { snapshot: SnapshotGraph; report: CoverageReport } {
  const nodes: Parameters<typeof createSnapshot>[0]["nodes"] = [
    file(SRC),
    file(TESTS),
    ...Array.from({ length: functions }, (_, i) => ({
      kind: "Function" as const,
      qualifiedName: `big.f${String(i)}`,
      relativePath: SRC,
      location: span(SRC, 10 * i + 1, 10 * i + 10),
    })),
    ...Array.from({ length: tests }, (_, j) => ({
      kind: "Test" as const,
      qualifiedName: `tests.test_big.test_t${String(j)}`,
      relativePath: TESTS,
      location: span(TESTS, j + 1, j + 1),
    })),
  ];
  const lines = Array.from({ length: functions * 10 }, (_, i) => i + 1);
  const reached = Array.from({ length: functions }, (_, i) => 10 * i + 2);
  const names = Array.from({ length: tests }, (_, j) => `tests.test_big.test_t${String(j)}`).sort();
  const report: CoverageReport = {
    format: "coverage-py-json",
    testIdentity: "recorded",
    files: [
      {
        path: SRC,
        lines,
        hits: lines.map(() => 1),
        tests: names.map((test) => ({ test, coveredLines: reached })),
      },
    ],
    diagnostics: [],
  };
  return { snapshot: makeSnapshot(nodes, `big-${String(functions)}-${String(tests)}`), report };
}

describe("deriveCoverage cost (C2/SEC-3)", () => {
  it("builds reason strings only for kept candidates, however many pairs exist", () => {
    const functions = 60;
    const tests = 1500;
    const { snapshot, report } = bigScenario(functions, tests);
    const changed = snapshot.nodes.filter((n) => n.kind === "Function");
    const input = { changedSymbols: changed.map((n) => n.id) };

    const baseline = countingSnapshot(snapshot);
    deriveTestPlan(baseline.snapshot, input);
    const probe = countingSnapshot(snapshot);
    const result = deriveTestPlan(probe.snapshot, { ...input, coverage: [report] });

    const pairs = functions * tests;
    const delta = probe.reads() - baseline.reads();
    expect(delta).toBeLessThan(pairs / 10);

    const section = result.coverage;
    expect(section?.observedCandidates).toHaveLength(result.limits.maxCandidates);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toContain("maxCandidates");
    // Canonical order: smallest changed id first, then test ids ascending.
    const firstChanged = [...changed].sort((a, b) => (a.id < b.id ? -1 : 1))[0] as GraphNode;
    const testIds = snapshot.nodes
      .filter((n) => n.kind === "Test")
      .map((n) => n.id)
      .sort();
    expect(section?.observedCandidates.map((c) => c.changedNodeId)).toEqual(
      Array.from({ length: result.limits.maxCandidates }, () => firstChanged.id),
    );
    expect(section?.observedCandidates.map((c) => c.testNodeId)).toEqual(testIds.slice(0, result.limits.maxCandidates));
    // Symbols beyond the cut still have tests: none is "covered by the suite (test unknown)".
    expect(section?.suiteCovered).toEqual([]);
    expect(section?.unmappedTestCount).toBe(0);
  });

  it("200 changed symbols x 5000 observed tests (1,000,000 pairs) stay within the work budget", () => {
    const { snapshot, report } = bigScenario(200, 5000);
    const changed = snapshot.nodes.filter((n) => n.kind === "Function");
    const derivation = deriveCoverage(snapshot, [report], changed, 20);
    // Every symbol meets exactly the 5000 index entries inside its own span: work is the sum of
    // the windows, not symbols x all tests of the report.
    expect(derivation.work.indexEntriesVisited).toBe(200 * 5000);
    expect(derivation.work.indexEntriesVisited).toBeLessThanOrEqual(MAX_ATTRIBUTION_STEPS);
    expect(derivation.work.attributionSkippedNodes).toBe(0);
    expect(derivation.section.observedCandidates).toHaveLength(20);
    expect(derivation.truncated).toBe(true);
    expect(derivation.observedPairs.size).toBe(20);
  });

  it("stops attributing tests at the work budget, keeps coverage status and says so", () => {
    const { snapshot, report } = bigScenario(3, 50);
    const changed = snapshot.nodes
      .filter((n) => n.kind === "Function")
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    // Each symbol meets 50 index entries; a budget of 120 covers two symbols, not the third.
    const derivation = deriveCoverage(snapshot, [report], changed, 200, { maxAttributionSteps: 120 });
    const [first, second, third] = changed as [GraphNode, GraphNode, GraphNode];
    expect(derivation.work.attributionSkippedNodes).toBe(1);
    expect(derivation.work.indexEntriesVisited).toBeLessThanOrEqual(120);
    const observedFor = (node: GraphNode): number =>
      derivation.section.observedCandidates.filter((c) => c.changedNodeId === node.id).length;
    expect(observedFor(first)).toBe(50);
    expect(observedFor(second)).toBe(50);
    expect(observedFor(third)).toBe(0);
    // The skipped symbol is still reported as covered (test unknown), never silently dropped.
    expect(derivation.section.suiteCovered.map((s) => s.nodeId)).toEqual([third.id]);
    expect(derivation.section.suiteCovered[0]?.reason).toMatch(/attribution was skipped/);
    expect(derivation.status.get(third.id)?.state).toBe("covered");
    expect(derivation.rationales.join("\n")).toMatch(/attribution skipped for 1 changed symbol/);
  });
});

describe("deriveCoverage matches the all-pairs reference on arbitrary inputs", () => {
  interface Scenario {
    readonly spans: readonly (readonly [number, number])[];
    readonly testCount: number;
    readonly reports: readonly {
      readonly hits: readonly number[];
      readonly tests: readonly { readonly name: number; readonly lines: readonly number[] }[];
    }[];
    readonly maxCandidates: number;
  }

  const LINES = 24;
  const scenario = fc.record({
    spans: fc.array(
      fc
        .tuple(fc.integer({ min: 1, max: LINES }), fc.integer({ min: 0, max: 8 }))
        .map(([start, length]) => [start, start + length] as const),
      { minLength: 1, maxLength: 5 },
    ),
    testCount: fc.integer({ min: 1, max: 5 }),
    reports: fc.array(
      fc.record({
        hits: fc.array(fc.integer({ min: 0, max: 1 }), { minLength: LINES, maxLength: LINES }),
        tests: fc.array(
          fc.record({
            // Names 0..6: ids >= testCount are unmapped (no Test node).
            name: fc.integer({ min: 0, max: 6 }),
            lines: fc.uniqueArray(fc.integer({ min: 1, max: LINES }), { maxLength: 10 }).map((l) => l.sort((a, b) => a - b)),
          }),
          { maxLength: 7 },
        ),
      }),
      { minLength: 1, maxLength: 2 },
    ),
    maxCandidates: fc.integer({ min: 1, max: 8 }),
  }) as fc.Arbitrary<Scenario>;

  function reportOf(raw: Scenario["reports"][number]): CoverageReport {
    const byName = new Map<string, Set<number>>();
    for (const t of raw.tests) {
      const set = byName.get(`tests.t.test_${String(t.name)}`) ?? new Set<number>();
      for (const line of t.lines) set.add(line);
      byName.set(`tests.t.test_${String(t.name)}`, set);
    }
    const lines = Array.from({ length: LINES }, (_, i) => i + 1);
    return {
      format: "coverage-py-json",
      testIdentity: "recorded",
      files: [
        {
          path: "src/m.py",
          lines,
          hits: [...raw.hits],
          tests: [...byName.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .map(([test, set]) => ({ test, coveredLines: [...set].sort((a, b) => a - b) })),
        },
      ],
      diagnostics: [],
    };
  }

  /** Port of the previous all-pairs algorithm: build everything, then sort and cut. */
  function reference(
    changed: readonly GraphNode[],
    reports: readonly CoverageReport[],
    testNodeByName: ReadonlyMap<string, GraphNode>,
    maxCandidates: number,
  ) {
    interface Pair {
      changed: GraphNode;
      test: GraphNode;
      lines: Set<number>;
      names: Set<string>;
      best: { index: number; executable: number; covered: number };
    }
    const pairs = new Map<string, Pair>();
    const covered = new Set<string>();
    const unmapped = new Set<string>();
    for (const node of changed) {
      const location = node.location as SourceSpan;
      const first = location.endLine > location.startLine ? location.startLine + 1 : location.startLine;
      const last = location.endLine;
      const entries = reports.map((report, index) => {
        const f = report.files[0] as CoverageReport["files"][number];
        let executable = 0;
        let hit = 0;
        f.lines.forEach((line, i) => {
          if (line >= first && line <= last) {
            executable += 1;
            if ((f.hits[i] as number) > 0) hit += 1;
          }
        });
        return { index: index + 1, executable, covered: hit, file: f };
      });
      let best: (typeof entries)[number] | undefined;
      for (const entry of entries) {
        if (entry.executable === 0) continue;
        if (best === undefined || entry.covered > best.covered) best = entry;
      }
      if (best === undefined) continue;
      if (entries.some((e) => e.covered > 0)) covered.add(node.id);
      for (const entry of entries) {
        for (const test of entry.file.tests) {
          const reached = test.coveredLines.filter((line) => line >= first && line <= last);
          if (reached.length === 0) continue;
          const target = testNodeByName.get(test.test);
          if (target === undefined) {
            unmapped.add(test.test);
            continue;
          }
          const key = `${node.id}|${target.id}`;
          let pair = pairs.get(key);
          if (pair === undefined) {
            pair = { changed: node, test: target, lines: new Set(), names: new Set(), best: entry };
            pairs.set(key, pair);
          } else if (entry.executable > 0 && entry.covered > pair.best.covered) {
            pair.best = entry;
          }
          for (const line of reached) pair.lines.add(line);
          pair.names.add(test.test);
        }
      }
    }
    const sorted = [...pairs.values()].sort((a, b) =>
      a.changed.id !== b.changed.id ? (a.changed.id < b.changed.id ? -1 : 1) : a.test.id < b.test.id ? -1 : 1,
    );
    const hasPair = new Set([...pairs.values()].map((p) => p.changed.id));
    return {
      truncated: sorted.length > maxCandidates,
      observed: sorted.slice(0, maxCandidates).map((p) => ({
        changedNodeId: p.changed.id,
        testNodeId: p.test.id,
        observedTestName: [...p.names].sort()[0],
        coveredLines: p.lines.size,
        executableLines: p.best.executable,
        reportIndex: p.best.index,
      })),
      suiteCovered: [...covered].filter((id) => !hasPair.has(id)).sort(),
      unmapped: [...unmapped].sort(),
    };
  }

  it("agrees on observed candidates, truncation, suite coverage and unmapped tests", () => {
    const seen = { observed: 0, truncated: 0, suiteCovered: 0, unmapped: 0 };
    fc.assert(
      fc.property(scenario, (raw) => {
        const functionNodes = raw.spans.map((s, i) => ({
          kind: "Function" as const,
          qualifiedName: `m.f${String(i)}`,
          relativePath: "src/m.py",
          location: span("src/m.py", s[0], s[1]),
        }));
        const testNodes = Array.from({ length: raw.testCount }, (_, i) => ({
          kind: "Test" as const,
          qualifiedName: `tests.t.test_${String(i)}`,
          relativePath: "tests/t.py",
          location: span("tests/t.py", i + 1, i + 1),
        }));
        const snapshot = makeSnapshot([file("src/m.py"), file("tests/t.py"), ...functionNodes, ...testNodes], "prop");
        const changed = snapshot.nodes.filter((n) => n.kind === "Function");
        const testNodeByName = new Map(
          snapshot.nodes.filter((n) => n.kind === "Test").map((n) => [n.qualifiedName, n] as const),
        );
        const reports = raw.reports.map(reportOf);
        const expected = reference(changed, reports, testNodeByName, raw.maxCandidates);

        const derivation = deriveCoverage(snapshot, reports, changed, raw.maxCandidates);
        expect(
          derivation.section.observedCandidates.map((c) => ({
            changedNodeId: c.changedNodeId,
            testNodeId: c.testNodeId,
            observedTestName: c.observedTestName,
            coveredLines: c.coveredLines,
            executableLines: c.executableLines,
            reportIndex: c.source.reportIndex,
          })),
        ).toEqual(expected.observed);
        expect(derivation.truncated).toBe(expected.truncated);
        expect(derivation.section.suiteCovered.map((s) => s.nodeId)).toEqual(expected.suiteCovered);
        expect([...derivation.section.unmappedTests]).toEqual(expected.unmapped);
        if (expected.observed.length > 0) seen.observed += 1;
        if (expected.truncated) seen.truncated += 1;
        if (expected.suiteCovered.length > 0) seen.suiteCovered += 1;
        if (expected.unmapped.length > 0) seen.unmapped += 1;
      }),
      { seed: 20261205, numRuns: 200 },
    );
    // The generator must actually reach every branch the reference distinguishes.
    expect(seen.observed).toBeGreaterThan(20);
    expect(seen.truncated).toBeGreaterThan(5);
    expect(seen.suiteCovered).toBeGreaterThan(5);
    expect(seen.unmapped).toBeGreaterThan(5);
  });
});

describe("coverage input keeps the parser's size bounds (C2/SEC-3)", () => {
  const base: CoverageReport = {
    format: "lcov",
    testIdentity: "recorded",
    files: [{ path: SRC, lines: [1, 2], hits: [1, 1], tests: [{ test: "tests.test_big.test_t0", coveredLines: [1] }] }],
    diagnostics: [],
  };
  const snapshot = makeSnapshot([file(SRC), file(TESTS)], "input");
  const run = (report: CoverageReport): unknown => deriveTestPlan(snapshot, { changedFiles: [SRC], coverage: [report] });
  const withFile = (patch: Partial<CoverageReport["files"][number]>): CoverageReport => ({
    ...base,
    files: [{ ...(base.files[0] as CoverageReport["files"][number]), ...patch }],
  });

  it("accepts the well-formed report", () => {
    expect(() => run(base)).not.toThrow();
  });

  it.each([
    ["a line above COVERAGE_MAX_LINE", withFile({ lines: [1, 2_147_483_648], hits: [1, 1] })],
    ["a covered line above COVERAGE_MAX_LINE", withFile({ tests: [{ test: "t", coveredLines: [2_147_483_648] }] })],
    ["a fractional hit count", withFile({ hits: [1, 1.5] })],
    ["more tests than COVERAGE_LIMITS.maxTests", withFile({ tests: Array.from({ length: COVERAGE_LIMITS.maxTests + 1 }, (_, i) => ({ test: `t${String(i)}`, coveredLines: [] })) })],
    ["unsorted covered lines", withFile({ tests: [{ test: "t", coveredLines: [2, 1] }] })],
  ])("rejects %s", (_name, report) => {
    expect(() => run(report)).toThrow(PreflightError);
  });
});
