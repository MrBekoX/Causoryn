import { describe, expect, it } from "vitest";

import { MAX_COVERAGE_REPORTS, MAX_UNMAPPED_LISTED } from "@causoryn/preflight";

import { TestPlanDataSchema, testPlanDataOf, testPlanIdOf } from "../src/tools/preflight/derive-test-plan.js";
import { FIXTURE_COVERAGE, PRE_CHANGE_PLAN, planWithCoverage } from "./coverage-wiring-fixtures.js";

/**
 * WP8 wiring: the content-addressed `planId` of a plan WITHOUT coverage must stay exactly what it
 * was before the coverage fields existed, while a coverage-backed plan binds the report content.
 */

/** testPlanIdOf(PRE_CHANGE_PLAN) computed on the code as it was BEFORE the coverage wiring. */
const GOLDEN_PRE_CHANGE_PLAN_ID =
  "testplan:879b3230b6d97ab3b55c9f43e11b43136582833a9d89cac11dc6e7e71aeac136";

describe("planId without coverage (pinned against the pre-change computation)", () => {
  it("is byte-identical to the id computed before the wiring", () => {
    expect(testPlanIdOf(PRE_CHANGE_PLAN)).toBe(GOLDEN_PRE_CHANGE_PLAN_ID);
  });

  it("the data view carries the golden id and none of the coverage fields", () => {
    const data = testPlanDataOf(PRE_CHANGE_PLAN);
    expect(data.planId).toBe(GOLDEN_PRE_CHANGE_PLAN_ID);
    expect(Object.keys(data)).not.toContain("coverage");
    expect(Object.keys(data.summary)).not.toContain("observed");
    expect(TestPlanDataSchema.safeParse(data).success).toBe(true);
  });
});

describe("planId with coverage", () => {
  it("differs from the coverage-free id and is stable", () => {
    const first = testPlanIdOf(planWithCoverage());
    expect(first).not.toBe(GOLDEN_PRE_CHANGE_PLAN_ID);
    expect(first).toMatch(/^testplan:[0-9a-f]{64}$/);
    expect(testPlanIdOf(planWithCoverage())).toBe(first);
  });

  it("binds the report content: a different observation is a different plan", () => {
    const changed = planWithCoverage({
      ...FIXTURE_COVERAGE,
      observedCandidates: FIXTURE_COVERAGE.observedCandidates.map((candidate) => ({
        ...candidate,
        coveredLines: candidate.coveredLines - 1,
      })),
    });
    expect(testPlanIdOf(changed)).not.toBe(testPlanIdOf(planWithCoverage()));
    const otherDiagnostics = planWithCoverage({ ...FIXTURE_COVERAGE, diagnostics: ["1 malformed record ignored"] });
    expect(testPlanIdOf(otherDiagnostics)).not.toBe(testPlanIdOf(planWithCoverage()));
  });

  it("does not depend on the key order of the coverage section", () => {
    const reversed = Object.fromEntries(Object.entries(FIXTURE_COVERAGE).reverse()) as typeof FIXTURE_COVERAGE;
    expect(testPlanIdOf(planWithCoverage(reversed))).toBe(testPlanIdOf(planWithCoverage()));
  });

  it("the data view is schema-valid, carries summary.observed and a deep copy of the section", () => {
    const plan = planWithCoverage();
    const data = testPlanDataOf(plan);
    const parsed = TestPlanDataSchema.safeParse(data);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(data.summary.observed).toBe(1);
    expect(data.coverage).toEqual(FIXTURE_COVERAGE);
    expect(data.coverage).not.toBe(plan.coverage);
    expect(data.planId).toBe(testPlanIdOf(plan));
  });

  it("labels observed signals as observed + heuristic with no evidence ids", () => {
    const data = testPlanDataOf(planWithCoverage());
    for (const candidate of data.coverage?.observedCandidates ?? []) {
      expect(candidate.matchLevel).toBe("observed");
      expect(candidate.resolution).toBe("heuristic");
      expect(candidate.evidenceIds).toEqual([]);
    }
    for (const candidate of data.candidates) {
      expect(["direct", "naming", "call-site"]).toContain(candidate.matchLevel);
    }
  });

  it("the output schema ceilings equal the library ceilings", () => {
    const withMany = (count: number, unmapped: number) =>
      testPlanDataOf(
        planWithCoverage({
          ...FIXTURE_COVERAGE,
          reports: Array.from({ length: count }, (_, i) => ({ ...FIXTURE_COVERAGE.reports[0]!, index: i + 1 })),
          unmappedTests: Array.from({ length: unmapped }, (_, i) => `t${String(i)}`),
          unmappedTestCount: unmapped,
        }),
      );
    expect(TestPlanDataSchema.safeParse(withMany(MAX_COVERAGE_REPORTS, MAX_UNMAPPED_LISTED)).success).toBe(true);
    expect(TestPlanDataSchema.safeParse(withMany(MAX_COVERAGE_REPORTS + 1, 0)).success).toBe(false);
    expect(TestPlanDataSchema.safeParse(withMany(1, MAX_UNMAPPED_LISTED + 1)).success).toBe(false);
  });
});
