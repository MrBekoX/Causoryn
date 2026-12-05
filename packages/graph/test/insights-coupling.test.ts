import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GraphRepositoryError } from "@causoryn/domain/ports";
import { createGitReader } from "@causoryn/workspace/git";

import { COUPLING_CEILINGS, computeChangeCoupling, type CouplingReport } from "../src/insights-coupling.js";
import { readGitHistory } from "../src/insights-git-history.js";
import { ALICE, BOB, createFixtureRepo, lines, type FixtureRepo } from "./insights-git-fixture.js";
import { stubCommit, stubHistory, type StubFile } from "./insights-history-stub.js";

const f = (path: string): StubFile => [path, 1, 0];
const id = (index: number): string => index.toString(16).padStart(40, "0");

/**
 * Newest first. Revisions: A 5, B 5, C 2. Shared: AB 4 (k1,k2,k3,k6), AC 2 (k3,k4), BC 1 (k3).
 * Degree = 100 x shared / mean(revisions): AB 80, AC 57.14, BC 28.57.
 */
function sampleHistory() {
  return stubHistory([
    stubCommit(6, [f("a.ts"), f("b.ts")]),
    stubCommit(5, [f("b.ts")]),
    stubCommit(4, [f("a.ts"), f("c.ts")]),
    stubCommit(3, [f("a.ts"), f("b.ts"), f("c.ts")]),
    stubCommit(2, [f("a.ts"), f("b.ts")]),
    stubCommit(1, [f("a.ts"), f("b.ts")]),
  ]);
}

const LOOSE = { minRevisions: 2, minSharedRevisions: 1, minDegree: 0 } as const;

function pairOf(report: CouplingReport, a: string, b: string) {
  const entry = report.pairs.find((candidate) => candidate.a === a && candidate.b === b);
  if (entry === undefined) throw new Error(`${a} / ${b} is not in the report`);
  return entry;
}

function rejectionCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphRepositoryError);
    return (error as GraphRepositoryError).code;
  }
  throw new Error("expected a GraphRepositoryError");
}

describe("computeChangeCoupling", () => {
  it("computes shared revisions, degree and both confidences like code-maat", () => {
    const report = computeChangeCoupling(sampleHistory(), LOOSE);
    expect(report.pairs.map((pair) => [pair.a, pair.b, pair.sharedRevisions, pair.degree])).toEqual([
      ["a.ts", "b.ts", 4, 80],
      ["a.ts", "c.ts", 2, 57.14],
      ["b.ts", "c.ts", 1, 28.57],
    ]);
    expect(pairOf(report, "a.ts", "b.ts")).toMatchObject({
      revisionsA: 5,
      revisionsB: 5,
      confidenceAtoB: 80,
      confidenceBtoA: 80,
    });
    expect(pairOf(report, "a.ts", "c.ts")).toMatchObject({
      revisionsA: 5,
      revisionsB: 2,
      confidenceAtoB: 40,
      confidenceBtoA: 100,
    });
    expect(pairOf(report, "b.ts", "c.ts")).toMatchObject({ confidenceAtoB: 20, confidenceBtoA: 50 });
    expect(report.totals).toEqual({
      changeSetsConsidered: 6,
      changeSetsIgnored: 0,
      filesConsidered: 3,
      pairsQualifying: 3,
      reported: 3,
    });
  });

  it("applies the minimum shared revisions and the minimum degree", () => {
    const shared = computeChangeCoupling(sampleHistory(), { ...LOOSE, minSharedRevisions: 2 });
    expect(shared.pairs.map((pair) => pair.b)).toEqual(["b.ts", "c.ts"]);
    const degree = computeChangeCoupling(sampleHistory(), { ...LOOSE, minDegree: 60 });
    expect(degree.pairs.map((pair) => [pair.a, pair.b])).toEqual([["a.ts", "b.ts"]]);
    expect(degree.totals.pairsQualifying).toBe(1);
  });

  it("drops files below minRevisions without changing the counts of the others", () => {
    const report = computeChangeCoupling(sampleHistory(), { ...LOOSE, minRevisions: 3 });
    expect(report.pairs.map((pair) => [pair.a, pair.b, pair.sharedRevisions, pair.degree])).toEqual([
      ["a.ts", "b.ts", 4, 80],
    ]);
    expect(report.totals.filesConsidered).toBe(2);
  });

  it("lists the newest shared change sets as evidence, bounded", () => {
    const report = computeChangeCoupling(sampleHistory(), { ...LOOSE, evidenceCommits: 2 });
    expect(pairOf(report, "a.ts", "b.ts").evidenceCommits).toEqual([id(6), id(3)]);
    expect(pairOf(report, "a.ts", "c.ts").evidenceCommits).toEqual([id(4), id(3)]);
    expect(pairOf(report, "b.ts", "c.ts").evidenceCommits).toEqual([id(3)]);
    const none = computeChangeCoupling(sampleHistory(), { ...LOOSE, evidenceCommits: 0 });
    expect(pairOf(none, "a.ts", "b.ts").evidenceCommits).toEqual([]);
  });

  it("removes oversized change sets before counting anything", () => {
    const history = stubHistory([
      stubCommit(7, [f("a.ts"), f("b.ts"), f("c.ts"), f("d.ts"), f("e.ts")]),
      ...sampleHistory().commits,
    ]);
    const capped = computeChangeCoupling(history, { ...LOOSE, maxChangeSetSize: 4 });
    expect(pairOf(capped, "a.ts", "b.ts")).toMatchObject({ sharedRevisions: 4, revisionsA: 5 });
    const everything = computeChangeCoupling(history, { ...LOOSE, minRevisions: 1, maxChangeSetSize: 4 });
    expect(everything.pairs.some((pair) => pair.a === "d.ts" || pair.b === "d.ts")).toBe(false);
    expect(capped.limits.skipped["oversizedChangeSets"]).toBe(1);
    expect(capped.totals).toMatchObject({ changeSetsConsidered: 6, changeSetsIgnored: 1 });
    const open = computeChangeCoupling(history, { ...LOOSE, maxChangeSetSize: 5 });
    expect(pairOf(open, "a.ts", "b.ts")).toMatchObject({ sharedRevisions: 5, revisionsA: 6 });
    expect(open.limits.skipped["oversizedChangeSets"]).toBe(0);
  });

  it("ignores mass changes (no file list) and says how many", () => {
    const history = stubHistory([
      stubCommit(7, [f("a.ts"), f("b.ts"), f("x.ts")], { mass: true }),
      ...sampleHistory().commits,
    ]);
    const report = computeChangeCoupling(history, LOOSE);
    expect(pairOf(report, "a.ts", "b.ts").sharedRevisions).toBe(4);
    expect(report.limits.skipped["massCommits"]).toBe(1);
    expect(report.totals.changeSetsIgnored).toBe(1);
  });

  it("restricts to the snapshot paths when they are given and counts the rest", () => {
    const report = computeChangeCoupling(sampleHistory(), LOOSE, [".\\a.ts", "b.ts", "../bad.ts"]);
    expect(report.pairs.map((pair) => [pair.a, pair.b, pair.sharedRevisions])).toEqual([["a.ts", "b.ts", 4]]);
    expect(report.limits.skipped["notInSnapshot"]).toBe(1);
    expect(report.limits.skipped["invalidInputPaths"]).toBe(1);
    // An empty list is a scope with no files, not "no scope".
    expect(computeChangeCoupling(sampleHistory(), LOOSE, []).pairs).toEqual([]);
  });

  it("orders ties by shared revisions, then path, and is independent of input order", () => {
    const history = stubHistory([
      stubCommit(4, [f("p.ts"), f("q.ts"), f("r.ts")]),
      stubCommit(3, [f("p.ts"), f("q.ts"), f("r.ts")]),
    ]);
    const report = computeChangeCoupling(history, LOOSE);
    expect(report.pairs.map((pair) => `${pair.a}|${pair.b}`)).toEqual(["p.ts|q.ts", "p.ts|r.ts", "q.ts|r.ts"]);
    const forward = JSON.stringify(computeChangeCoupling(sampleHistory(), LOOSE, ["a.ts", "b.ts", "c.ts"]));
    const backward = JSON.stringify(computeChangeCoupling(sampleHistory(), LOOSE, ["c.ts", "b.ts", "a.ts"]));
    expect(backward).toBe(forward);
  });

  it("truncates to maxResults and flags it", () => {
    const report = computeChangeCoupling(sampleHistory(), { ...LOOSE, maxResults: 2 });
    expect(report.pairs.map((pair) => pair.b)).toEqual(["b.ts", "c.ts"]);
    expect(report.totals).toMatchObject({ pairsQualifying: 3, reported: 2 });
    expect(report.limits.truncatedBy).toContain("maxResults");
  });

  it("stops tracking new pairs at the pair budget and reports it", () => {
    const report = computeChangeCoupling(sampleHistory(), { ...LOOSE, maxTrackedPairs: 1 });
    expect(report.limits.truncatedBy).toContain("maxTrackedPairs");
    expect(report.limits.skipped["pairsDropped"]).toBeGreaterThan(0);
    expect(report.pairs.length).toBeLessThanOrEqual(1);
  });

  it("stops at the pair work budget, newest change sets first, and reports it", () => {
    const report = computeChangeCoupling(sampleHistory(), { ...LOOSE, maxPairWork: 3 });
    expect(report.limits.truncatedBy).toContain("maxPairWork");
    expect(report.limits.skipped["changeSetsNotProcessed"]).toBeGreaterThan(0);
    expect(report.limits.notes.join(" ")).toMatch(/shared revision counts/i);
  });

  it("stays fast for a wide change set", () => {
    const wide = Array.from({ length: 400 }, (_, index) => f(`dir/file-${String(index).padStart(3, "0")}.ts`));
    const history = stubHistory([stubCommit(3, wide), stubCommit(2, wide), stubCommit(1, wide)]);
    const started = performance.now();
    const report = computeChangeCoupling(history, { minRevisions: 2, minSharedRevisions: 2, minDegree: 50, maxChangeSetSize: 400 });
    expect(performance.now() - started).toBeLessThan(5000);
    expect(report.totals.pairsQualifying).toBe((400 * 399) / 2);
    expect(report.pairs).toHaveLength(50);
  });

  it("keeps one call near a second even with every option at its ceiling", () => {
    const names = Array.from({ length: COUPLING_CEILINGS.maxChangeSetSize }, (_, index) => `src/file-${String(index)}.ts`);
    const commits = Array.from({ length: 40 }, (_, index) => stubCommit(index + 1, names.map((name) => f(name))));
    const started = performance.now();
    const report = computeChangeCoupling(stubHistory(commits.reverse()), {
      minRevisions: 1,
      minSharedRevisions: 1,
      minDegree: 0,
      maxResults: COUPLING_CEILINGS.maxResults,
      evidenceCommits: 20,
      maxChangeSetSize: COUPLING_CEILINGS.maxChangeSetSize,
      maxTrackedPairs: COUPLING_CEILINGS.maxTrackedPairs,
      maxPairWork: COUPLING_CEILINGS.maxPairWork,
    });
    // About 1 s on an ordinary machine; the bound is loose enough for a loaded CI host and tight
    // enough to catch a ceiling raised back toward the old tens-of-seconds range.
    expect(performance.now() - started).toBeLessThan(8000);
    expect(report.limits.truncatedBy).toEqual(expect.arrayContaining(["maxPairWork", "maxTrackedPairs"]));
  }, 30_000);

  it("rejects ceilings that would let one call run for tens of seconds", () => {
    expect(COUPLING_CEILINGS.maxPairWork).toBeLessThanOrEqual(5_000_000);
    expect(COUPLING_CEILINGS.maxTrackedPairs).toBeLessThanOrEqual(500_000);
    expect(rejectionCode(() => computeChangeCoupling(stubHistory([]), { maxPairWork: COUPLING_CEILINGS.maxPairWork + 1 }))).toBe(
      "insights/invalid-options",
    );
    expect(rejectionCode(() => computeChangeCoupling(stubHistory([]), { maxTrackedPairs: COUPLING_CEILINGS.maxTrackedPairs + 1 }))).toBe(
      "insights/invalid-options",
    );
    expect(rejectionCode(() => computeChangeCoupling(stubHistory([]), { maxChangeSetSize: COUPLING_CEILINGS.maxChangeSetSize + 1 }))).toBe(
      "insights/invalid-options",
    );
  });

  it("says when maxChangeSetSize asks for more than the history window kept", () => {
    const big = Array.from({ length: 150 }, (_, index) => f(`pkg/file-${String(index)}.ts`));
    const history = stubHistory([
      stubCommit(3, [f("a.ts"), f("b.ts")]),
      stubCommit(2, big, { mass: true }),
      stubCommit(1, [f("a.ts"), f("b.ts")]),
    ]);
    const asked = computeChangeCoupling(history, { ...LOOSE, maxChangeSetSize: 500 });
    expect(asked.thresholds.maxChangeSetSize).toBe(500);
    expect(asked.thresholds.effectiveMaxChangeSetSize).toBe(100);
    expect(asked.limits.notes.join(" ")).toContain("maxFilesPerCommit (100)");
    expect(asked.totals.changeSetsIgnored).toBe(1);
    const fitting = computeChangeCoupling(history, { ...LOOSE, maxChangeSetSize: 100 });
    expect(fitting.thresholds.effectiveMaxChangeSetSize).toBe(100);
    expect(fitting.limits.notes.join(" ")).not.toContain("maxFilesPerCommit");
    const smaller = computeChangeCoupling(history, { ...LOOSE, maxChangeSetSize: 30 });
    expect(smaller.thresholds.effectiveMaxChangeSetSize).toBe(30);
  });

  it("reports an empty window without inventing rows", () => {
    const report = computeChangeCoupling(stubHistory([]), LOOSE);
    expect(report.pairs).toEqual([]);
    expect(report.totals).toEqual({
      changeSetsConsidered: 0,
      changeSetsIgnored: 0,
      filesConsidered: 0,
      pairsQualifying: 0,
      reported: 0,
    });
  });

  it("merges the history limits into its own", () => {
    const base = sampleHistory();
    const truncated = { ...base, limits: { ...base.limits, truncated: true, truncatedBy: ["maxCommits"], notes: ["history note"] } };
    const report = computeChangeCoupling(truncated, LOOSE);
    expect(report.limits.truncated).toBe(true);
    expect(report.limits.truncatedBy).toContain("maxCommits");
    expect(report.limits.notes).toContain("history note");
  });

  it("rejects invalid options with a precise code", () => {
    for (const options of [
      { minRevisions: 0 },
      { minSharedRevisions: 0 },
      { minDegree: 101 },
      { minDegree: -1 },
      { maxChangeSetSize: 0 },
      { maxChangeSetSize: 1001 },
      { maxResults: 501 },
      { evidenceCommits: 21 },
      { maxTrackedPairs: 0 },
      { maxPairWork: 0 },
      { surprise: true },
    ]) {
      expect(rejectionCode(() => computeChangeCoupling(sampleHistory(), options as never))).toBe(
        "insights/invalid-options",
      );
    }
  });
});

describe("change coupling over a real repository", () => {
  let repo: FixtureRepo;
  beforeAll(async () => {
    repo = await createFixtureRepo();
    await repo.write("src/model.ts", lines(5));
    await repo.write("src/view.ts", lines(5));
    await repo.write("src/readme.md", lines(2));
    await repo.commit("c1", "2024-05-01T10:00:00Z", ALICE);
    await repo.write("src/model.ts", lines(6));
    await repo.write("src/view.ts", lines(6));
    await repo.commit("c2", "2024-05-02T10:00:00Z", BOB);
    await repo.write("src/readme.md", lines(3));
    await repo.commit("c3", "2024-05-03T10:00:00Z", ALICE);
    await repo.move("src/model.ts", "src/domain.ts");
    await repo.write("src/view.ts", lines(7));
    await repo.commit("c4", "2024-05-04T10:00:00Z", BOB);
    await repo.write("src/domain.ts", lines(8));
    await repo.write("src/view.ts", lines(8));
    await repo.commit("c5", "2024-05-05T10:00:00Z", ALICE);
  }, 60_000);
  afterAll(async () => {
    await repo.dispose();
  });

  it("couples the renamed file through its whole history without leaking an identity", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    const report = computeChangeCoupling(history, { minRevisions: 2, minSharedRevisions: 2, minDegree: 50 });
    expect(report.pairs.map((pair) => [pair.a, pair.b, pair.sharedRevisions, pair.revisionsA, pair.revisionsB])).toEqual([
      ["src/domain.ts", "src/view.ts", 4, 4, 4],
    ]);
    expect(report.pairs[0]?.degree).toBe(100);
    expect(report.pairs[0]?.evidenceCommits).toHaveLength(4);
    const serialised = JSON.stringify(report);
    for (const identity of [ALICE, BOB]) {
      expect(serialised).not.toContain(identity.email);
      expect(serialised).not.toContain(identity.name);
    }
    expect(JSON.stringify(computeChangeCoupling(history, { minRevisions: 2, minSharedRevisions: 2, minDegree: 50 }))).toBe(
      serialised,
    );
  }, 60_000);
});
