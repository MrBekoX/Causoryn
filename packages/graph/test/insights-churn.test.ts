import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GraphRepositoryError } from "@causoryn/domain/ports";
import type { GraphNode } from "@causoryn/domain";
import { createGitReader } from "@causoryn/workspace/git";

import {
  collectSnapshotFileMetrics,
  computeChurnHotspots,
  type ChurnReport,
} from "../src/insights-churn.js";
import { readGitHistory } from "../src/insights-git-history.js";
import { ALICE, BOB, createFixtureRepo, lines, type FixtureRepo } from "./insights-git-fixture.js";
import { stubCommit, stubHistory } from "./insights-history-stub.js";

/** Newest first. Hand-computed expectations below refer to these six change sets. */
function sampleHistory() {
  return stubHistory(
    [
      stubCommit(6, [["a.ts", 5, 1], ["b.ts", 1, 0]], { author: 0 }),
      stubCommit(5, [["a.ts", 2, 2], ["logo.png", null, null]], { author: 1 }),
      stubCommit(4, [["a.ts", 1, 0]], { author: 0 }),
      stubCommit(3, [["b.ts", 3, 3], ["c.ts", 10, 0]], { author: 1 }),
      stubCommit(2, [["gone.ts", 4, 0], ["a.ts", 1, 1]], { author: 0 }),
      stubCommit(1, [["a.ts", 20, 0]], { author: 1 }),
    ],
    { authors: 2 },
  );
}

const SYMBOL_FILES = [
  { path: "a.ts", symbolCount: 40, sizeBytes: 4000 },
  { path: "b.ts", symbolCount: 10, sizeBytes: 9000 },
  { path: "c.ts", symbolCount: 100, sizeBytes: 100 },
  { path: "logo.png", sizeBytes: 50 },
];

function byPath(report: ChurnReport, path: string) {
  const entry = report.files.find((candidate) => candidate.path === path);
  if (entry === undefined) throw new Error(`${path} is not in the report`);
  return entry;
}

async function rejectionCode(action: () => unknown): Promise<string> {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphRepositoryError);
    return (error as GraphRepositoryError).code;
  }
  throw new Error("expected a GraphRepositoryError");
}

describe("computeChurnHotspots", () => {
  it("counts revisions, lines, binary changes and authors per snapshot file", () => {
    const report = computeChurnHotspots(sampleHistory(), SYMBOL_FILES, { minRevisions: 1 });
    expect(byPath(report, "a.ts")).toMatchObject({
      revisions: 5,
      linesAdded: 29,
      linesRemoved: 4,
      binaryChanges: 0,
      authors: 2,
      firstChangeAt: new Date((1_700_000_000 + 1 * 3600) * 1000).toISOString(),
      lastChangeAt: new Date((1_700_000_000 + 6 * 3600) * 1000).toISOString(),
    });
    expect(byPath(report, "b.ts")).toMatchObject({ revisions: 2, linesAdded: 4, linesRemoved: 3, authors: 2 });
    expect(byPath(report, "c.ts")).toMatchObject({ revisions: 1, linesAdded: 10, linesRemoved: 0, authors: 1 });
    expect(byPath(report, "logo.png")).toMatchObject({ revisions: 1, linesAdded: 0, binaryChanges: 1 });
    expect(report.totals).toEqual({ filesWithChanges: 4, candidates: 4, reported: 4 });
  });

  it("scores revisions/maxRevisions x size/maxSize over the candidates, null without a size", () => {
    const report = computeChurnHotspots(sampleHistory(), SYMBOL_FILES, { minRevisions: 1 });
    expect(report.sizeProxy).toBe("symbols");
    expect(report.files.map((entry) => [entry.path, entry.score, entry.sizeValue])).toEqual([
      ["a.ts", 0.4, 40],
      ["c.ts", 0.2, 100],
      ["b.ts", 0.04, 10],
      ["logo.png", null, null],
    ]);
  });

  it("drops files below minRevisions (default 2) before normalising", () => {
    const report = computeChurnHotspots(sampleHistory(), SYMBOL_FILES);
    expect(report.files.map((entry) => [entry.path, entry.score])).toEqual([
      ["a.ts", 1],
      ["b.ts", 0.1],
    ]);
    expect(report.totals).toEqual({ filesWithChanges: 4, candidates: 2, reported: 2 });
  });

  it("can use file size in bytes as the proxy", () => {
    const report = computeChurnHotspots(sampleHistory(), SYMBOL_FILES, { minRevisions: 1, sizeProxy: "bytes" });
    // maxRevisions 5, maxBytes 9000: a = 1 * 4000/9000, b = 0.4 * 1, c = 0.2 * 100/9000, logo = 0.2 * 50/9000
    expect(report.sizeProxy).toBe("bytes");
    expect(report.files.map((entry) => [entry.path, entry.score])).toEqual([
      ["a.ts", 0.444444],
      ["b.ts", 0.4],
      ["c.ts", 0.002222],
      ["logo.png", 0.001111],
    ]);
  });

  it("keeps files that are not in the snapshot out of the report and says so", () => {
    const report = computeChurnHotspots(sampleHistory(), SYMBOL_FILES, { minRevisions: 1 });
    expect(report.files.map((entry) => entry.path)).not.toContain("gone.ts");
    expect(report.limits.skipped["notInSnapshot"]).toBe(1);
  });

  it("lists the newest evidence commits, bounded", () => {
    const report = computeChurnHotspots(sampleHistory(), SYMBOL_FILES, { evidenceCommits: 2 });
    expect(byPath(report, "a.ts").evidenceCommits).toEqual(["6", "5"].map((hex) => hex.padStart(40, "0")));
    const none = computeChurnHotspots(sampleHistory(), SYMBOL_FILES, { evidenceCommits: 0 });
    expect(byPath(none, "a.ts").evidenceCommits).toEqual([]);
  });

  it("truncates to maxResults and flags it", () => {
    const report = computeChurnHotspots(sampleHistory(), SYMBOL_FILES, { minRevisions: 1, maxResults: 2 });
    expect(report.files.map((entry) => entry.path)).toEqual(["a.ts", "c.ts"]);
    expect(report.totals).toEqual({ filesWithChanges: 4, candidates: 4, reported: 2 });
    expect(report.limits.truncated).toBe(true);
    expect(report.limits.truncatedBy).toContain("maxResults");
  });

  it("breaks score ties by revisions, then churn, then path", () => {
    const history = stubHistory([
      stubCommit(3, [["z.ts", 1, 0], ["y.ts", 2, 0], ["x.ts", 1, 0]]),
      stubCommit(2, [["z.ts", 1, 0], ["y.ts", 2, 0], ["x.ts", 1, 0]]),
    ]);
    const files = ["x.ts", "y.ts", "z.ts"].map((path) => ({ path, symbolCount: 5 }));
    const report = computeChurnHotspots(history, files);
    expect(report.files.map((entry) => entry.path)).toEqual(["y.ts", "x.ts", "z.ts"]);
    expect(new Set(report.files.map((entry) => entry.score))).toEqual(new Set([1]));
  });

  it("excludes mass changes (they carry no files) and reports them", () => {
    const history = stubHistory([
      stubCommit(3, [["a.ts", 1, 0]]),
      stubCommit(2, [["a.ts", 500, 500], ["b.ts", 1, 1]], { mass: true }),
      stubCommit(1, [["a.ts", 1, 0]]),
    ]);
    const report = computeChurnHotspots(history, [{ path: "a.ts", symbolCount: 1 }]);
    expect(byPath(report, "a.ts")).toMatchObject({ revisions: 2, linesAdded: 2 });
  });

  it("normalises caller paths and counts unusable ones", () => {
    const history = stubHistory([stubCommit(2, [["src/a.ts", 1, 0]]), stubCommit(1, [["src/a.ts", 1, 0]])]);
    const report = computeChurnHotspots(history, [
      { path: ".\\src\\a.ts", symbolCount: 3 },
      { path: "../outside.ts", symbolCount: 1 },
      { path: "/abs.ts", symbolCount: 1 },
      { path: "src/a.ts", symbolCount: 7 },
    ]);
    expect(byPath(report, "src/a.ts").sizeValue).toBe(7);
    expect(report.limits.skipped["invalidInputPaths"]).toBe(2);
  });

  it("does not depend on the order of the file list and serialises identically", () => {
    const forward = JSON.stringify(computeChurnHotspots(sampleHistory(), SYMBOL_FILES, { minRevisions: 1 }));
    const backward = JSON.stringify(
      computeChurnHotspots(sampleHistory(), [...SYMBOL_FILES].reverse(), { minRevisions: 1 }),
    );
    expect(backward).toBe(forward);
  });

  it("reports an empty window without inventing rows", () => {
    const report = computeChurnHotspots(stubHistory([]), SYMBOL_FILES);
    expect(report.files).toEqual([]);
    expect(report.totals).toEqual({ filesWithChanges: 0, candidates: 0, reported: 0 });
  });

  it("rejects invalid options with a precise code", async () => {
    const history = sampleHistory();
    for (const options of [
      { maxResults: 0 },
      { maxResults: 501 },
      { minRevisions: 0 },
      { sizeProxy: "loc" },
      { evidenceCommits: 21 },
      { surprise: 1 },
    ]) {
      expect(await rejectionCode(() => computeChurnHotspots(history, SYMBOL_FILES, options as never))).toBe(
        "insights/invalid-options",
      );
    }
  });

  it("merges the history limits into its own", () => {
    const history = stubHistory([stubCommit(1, [["a.ts", 1, 0]])]);
    const truncated = {
      ...history,
      limits: { ...history.limits, truncated: true, truncatedBy: ["maxCommits"], notes: ["history note"] },
    };
    const report = computeChurnHotspots(truncated, [{ path: "a.ts", symbolCount: 1 }]);
    expect(report.limits.truncatedBy).toContain("maxCommits");
    expect(report.limits.notes).toContain("history note");
    expect(report.limits.skipped["massCommits"]).toBe(0);
  });
});

describe("collectSnapshotFileMetrics", () => {
  function node(kind: GraphNode["kind"], qualifiedName: string, relativePath?: string): GraphNode {
    return {
      id: `${kind}:${qualifiedName}`,
      kind,
      qualifiedName,
      ...(relativePath === undefined
        ? {}
        : { location: { relativePath, startLine: 1, endLine: 2, sourceHash: "h" } }),
      attributes: {},
    };
  }

  it("counts code-structure symbols per file and lists files without symbols", () => {
    const metrics = collectSnapshotFileMetrics({
      nodes: [
        node("File", "src/a.ts"),
        node("File", "src/empty.ts"),
        node("Class", "A", "src/a.ts"),
        node("Method", "A.run", "src/a.ts"),
        node("Function", "helper", "src/a.ts"),
        node("Interface", "Shape", "src/a.ts"),
        node("Type", "Id", "src/a.ts"),
        node("Endpoint", "GET /x", "src/a.ts"),
        node("Function", "elsewhere", "src/other.ts"),
      ],
    });
    expect(metrics).toEqual([
      { path: "src/a.ts", symbolCount: 5 },
      { path: "src/empty.ts", symbolCount: 0 },
    ]);
  });
});

describe("churn over a real repository", () => {
  let repo: FixtureRepo;
  beforeAll(async () => {
    repo = await createFixtureRepo();
    await repo.write("src/core.ts", lines(10));
    await repo.write("src/util.ts", lines(3));
    await repo.commit("c1", "2024-05-01T10:00:00Z", ALICE);
    await repo.write("src/core.ts", lines(14));
    await repo.commit("c2", "2024-05-02T10:00:00Z", BOB);
    await repo.move("src/core.ts", "src/engine.ts");
    await repo.write("src/engine.ts", lines(14) + "tail\n");
    await repo.commit("c3", "2024-05-03T10:00:00Z", BOB);
    await repo.write("src/engine.ts", lines(14) + "tail\nmore\n");
    await repo.commit("c4", "2024-05-04T10:00:00Z", ALICE);
  }, 60_000);
  afterAll(async () => {
    await repo.dispose();
  });

  it("ranks the renamed file by its whole history and never leaks an identity", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    const report = computeChurnHotspots(history, [
      { path: "src/engine.ts", symbolCount: 6 },
      { path: "src/util.ts", symbolCount: 2 },
    ]);
    expect(report.files.map((entry) => entry.path)).toEqual(["src/engine.ts"]);
    expect(byPath(report, "src/engine.ts")).toMatchObject({
      revisions: 4,
      linesAdded: 10 + 4 + 1 + 1,
      linesRemoved: 0,
      authors: 2,
    });
    const serialised = JSON.stringify(report);
    for (const identity of [ALICE, BOB]) {
      expect(serialised).not.toContain(identity.email);
      expect(serialised).not.toContain(identity.name);
    }
    expect(JSON.stringify(computeChurnHotspots(history, [{ path: "src/engine.ts", symbolCount: 6 }]))).toBe(
      JSON.stringify(computeChurnHotspots(history, [{ path: "src/engine.ts", symbolCount: 6 }])),
    );
  }, 60_000);
});
