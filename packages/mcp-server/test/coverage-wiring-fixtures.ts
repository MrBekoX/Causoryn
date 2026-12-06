import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { TestPlanResult } from "@causoryn/preflight";

/**
 * Shared fixtures of the coverage-report wiring tests. `PRE_CHANGE_PLAN` is a plan WITHOUT
 * coverage; its content-addressed id was computed with the code as it was before the
 * coverage wiring existed (see GOLDEN_PRE_CHANGE_PLAN_ID in coverage-wiring.test.ts).
 */
export const PRE_CHANGE_PLAN: TestPlanResult = {
  snapshotId: "snapshot:fixture",
  identifiedSymbols: [
    { nodeId: "node:method-create", kind: "Method", qualifiedName: "OrderService.create" },
  ],
  unresolvedSymbols: [{ target: "Ghost.run", reason: "symbol not found in the snapshot" }],
  candidates: [
    {
      candidateId: "testplan:0001",
      testNodeId: "node:test-creates",
      testQualifiedName: "OrderService > creates",
      testKind: "Test",
      changedNodeId: "node:method-create",
      changedQualifiedName: "OrderService.create",
      matchLevel: "direct",
      resolution: "verified",
      depth: 1,
      reason: "direct TESTS edge",
      evidenceIds: ["evidence:1"],
      edges: [
        {
          edgeId: "edge:1",
          kind: "TESTS",
          from: "node:test-creates",
          to: "node:method-create",
          resolution: "verified",
          evidenceIds: ["evidence:1"],
        },
      ],
    },
  ],
  missingCoverageCandidates: [
    {
      nodeId: "node:method-cancel",
      kind: "Method",
      qualifiedName: "OrderService.cancel",
      reason: "missing-coverage: no TESTS edge points to changed symbol",
    },
  ],
  summary: { direct: 1, naming: 0, callSite: 0, totalCandidates: 1, missingCoverageCandidates: 1 },
  truncated: false,
  truncatedBy: [],
  limits: { maxDepth: 3, maxCandidates: 20 },
  rationales: ["fixture rationale"],
};

/** A coverage section that belongs on top of {@link PRE_CHANGE_PLAN}. */
export const FIXTURE_COVERAGE: NonNullable<TestPlanResult["coverage"]> = {
  reports: [
    {
      index: 1,
      format: "lcov",
      testIdentity: "recorded",
      files: 1,
      mappedFiles: 1,
      unmatchedFiles: 0,
      ambiguousFiles: 0,
    },
  ],
  observedCandidates: [
    {
      candidateId: "testplan:observed:0001",
      testNodeId: "node:test-creates",
      testQualifiedName: "OrderService > creates",
      testKind: "Test",
      changedNodeId: "node:method-create",
      changedQualifiedName: "OrderService.create",
      matchLevel: "observed",
      resolution: "heuristic",
      observedTestName: "OrderService > creates",
      coveredLines: 3,
      executableLines: 3,
      source: { reportIndex: 1, format: "lcov", file: "src/order-service.ts" },
      evidenceIds: [],
      reason: "observed in coverage report #1",
    },
  ],
  suiteCovered: [],
  unmappedTests: [],
  unmappedTestCount: 0,
  diagnostics: [],
};

export function planWithCoverage(coverage: TestPlanResult["coverage"] = FIXTURE_COVERAGE): TestPlanResult {
  return {
    ...PRE_CHANGE_PLAN,
    summary: { ...PRE_CHANGE_PLAN.summary, observed: coverage?.observedCandidates.length ?? 0 },
    ...(coverage === undefined ? {} : { coverage }),
  };
}

const tempDirs: string[] = [];

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `causoryn-covwire-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

export function removeTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

/** src/order-service.ts (class lines 1-8, `create` lines 2-4, `cancel` 5-7) + a describe/it test file. */
export function writeSampleWorkspace(root: string): void {
  mkdirSync(path.join(root, "src"), { recursive: true });
  mkdirSync(path.join(root, "tests"), { recursive: true });
  mkdirSync(path.join(root, "reports"), { recursive: true });
  writeFileSync(
    path.join(root, "src", "order-service.ts"),
    `export class OrderService {\n  create(id: string): string {\n    return id;\n  }\n  cancel(id: string): string {\n    return id;\n  }\n}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(root, "tests", "order-service.test.ts"),
    `import { describe, it, expect } from "vitest";\nimport { OrderService } from "../src/order-service.js";\ndescribe("OrderService", () => {\n  it("creates", () => {\n    expect(new OrderService().create("1")).toBe("1");\n  });\n});\n`,
    "utf8",
  );
}

/** lcov report: the test "OrderService > creates" reached all of `create` and none of `cancel`. */
export const LCOV_WITH_TEST_IDENTITY = [
  "TN:OrderService > creates",
  "SF:src/order-service.ts",
  "DA:2,1",
  "DA:3,1",
  "DA:4,1",
  "DA:5,0",
  "DA:6,0",
  "DA:7,0",
  "end_of_record",
  "",
].join("\n");

/** lcov report without test identity (the common istanbul/jest output). */
export const LCOV_WITHOUT_TEST_IDENTITY = LCOV_WITH_TEST_IDENTITY.replace("TN:OrderService > creates\n", "TN:\n");

/**
 * Go cover profile of `blocks` disjoint blocks of `blockLines` lines in one file. A few hundred
 * bytes expand into millions of line entries, which is what makes it the worst case for the parser.
 */
export function goCoverProfile(blocks: number, blockLines = 10_000): string {
  const lines = ["mode: set"];
  for (let block = 0; block < blocks; block += 1) {
    const first = 1 + block * blockLines;
    lines.push(`example.com/m/pkg/f.go:${String(first)}.1,${String(first + blockLines - 1)}.2 1 1`);
  }
  return `${lines.join("\n")}\n`;
}

/** True when this host can create a directory link (a junction on Windows, a symlink elsewhere). */
export function canCreateDirectoryLink(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), "causoryn-covwire-linkprobe-"));
  try {
    mkdirSync(path.join(dir, "target"));
    symlinkSync(path.join(dir, "target"), path.join(dir, "link"), "junction");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A syntactically valid lcov report padded with ignorable `FN:` lines up to `bytes` bytes, so
 * size caps can be exercised without producing millions of line entries.
 */
export function paddedLcov(bytes: number): string {
  const head = "TN:\nSF:src/order-service.ts\n";
  const tail = "DA:2,1\nDA:3,1\nDA:4,1\nend_of_record\n";
  const filler = "FNF:0\n";
  const fillerCount = Math.max(0, Math.floor((bytes - head.length - tail.length) / filler.length));
  return head + filler.repeat(fillerCount) + tail;
}
