import { createSnapshot, type SnapshotGraph, type SnapshotNodeInput } from "@causoryn/domain";
import { parseArchitecturePolicy } from "@causoryn/graph";
import { describe, expect, it } from "vitest";

import { verifyChange } from "../src/index.js";

/**
 * A `scope: modules` cycle rule reads the Module layer. On a snapshot without any Module,
 * Package or Namespace node the rule cannot find anything, which must be visible in the
 * architecture check's limitations instead of reading as a clean evaluation.
 */

const MODULES_POLICY = parseArchitecturePolicy(
  [
    "version: 1",
    "rules:",
    "  - id: no-module-cycles",
    "    type: no-cycles",
    "    severity: error",
    "    scope: modules",
    "",
  ].join("\n"),
);

function snapshotOf(nodes: readonly SnapshotNodeInput[]): SnapshotGraph {
  return createSnapshot({
    workspaceId: "ws-empty-scope",
    revision: { id: "rev", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: "2026-12-05T00:00:00.000Z",
    nodes,
    edges: [],
  });
}

const FILE_ONLY: SnapshotNodeInput[] = [
  {
    kind: "File",
    qualifiedName: "src/a.ts",
    relativePath: "src/a.ts",
    language: "typescript",
    location: { relativePath: "src/a.ts", startLine: 1, endLine: 1, sourceHash: "sha256:a" },
  },
];

const WITH_MODULE: SnapshotNodeInput[] = [
  ...FILE_ONLY,
  { kind: "Module", qualifiedName: "src", attributes: { directory: "src" } },
];

describe("verifyChange — architecture rules with an empty scope", () => {
  it("reports an empty modules scope as a limitation of the architecture check", () => {
    const report = verifyChange({
      baseSnapshot: snapshotOf(FILE_ONLY),
      targetSnapshot: snapshotOf(FILE_ONLY),
      checks: ["architecture"],
      guardPolicy: MODULES_POLICY,
    });
    expect(report.checks.architecture.status).toBe("evaluated");
    expect(report.checks.architecture.limitations.some((line) => line.includes("no-module-cycles"))).toBe(true);
    expect(report.limitations.some((line) => line.includes("not a clean pass"))).toBe(true);
  });

  it("adds no such limitation when the scope holds a Module node", () => {
    const report = verifyChange({
      baseSnapshot: snapshotOf(WITH_MODULE),
      targetSnapshot: snapshotOf(WITH_MODULE),
      checks: ["architecture"],
      guardPolicy: MODULES_POLICY,
    });
    expect(report.limitations.some((line) => line.includes("not a clean pass"))).toBe(false);
  });
});
