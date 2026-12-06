import { createSnapshot, type NodeKind, type SnapshotGraph, type SnapshotNodeInput } from "@causoryn/domain";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import { describe, expect, it } from "vitest";

import {
  COMPLEXITY_LIMIT_CEILINGS,
  findComplexityHotspots,
} from "../src/index.js";

/**
 * WP9c: cyclomatic hotspots from the `attributes.cyclomatic` the analyzers attach to
 * Function, Method and Test nodes. Pure over the snapshot; nothing here reads a file.
 */

interface Spec {
  readonly kind: NodeKind;
  readonly name: string;
  readonly path: string;
  readonly cyclomatic?: unknown;
  readonly line?: number;
  readonly language?: string;
}

function snapshotOf(specs: readonly Spec[], options: { reverse?: boolean; state?: SnapshotGraph["meta"]["state"] } = {}): SnapshotGraph {
  const nodes: SnapshotNodeInput[] = specs.map((spec) => ({
    kind: spec.kind,
    qualifiedName: spec.name,
    relativePath: spec.path,
    ...(spec.language === undefined ? {} : { language: spec.language }),
    location: { relativePath: spec.path, startLine: spec.line ?? 1, endLine: (spec.line ?? 1) + 3, sourceHash: `sha256:${spec.path}` },
    attributes: spec.cyclomatic === undefined ? {} : { cyclomatic: spec.cyclomatic },
  }));
  return createSnapshot({
    workspaceId: "ws_complexity",
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: options.state ?? "ready",
    createdAt: "2026-12-05T00:00:00.000Z",
    nodes: options.reverse === true ? [...nodes].reverse() : nodes,
    edges: [],
  });
}

const BASE: readonly Spec[] = [
  { kind: "Function", name: "alpha", path: "src/api/a.ts", cyclomatic: 12, line: 4 },
  { kind: "Method", name: "Svc.beta", path: "src/api/b.ts", cyclomatic: 30, line: 9 },
  { kind: "Function", name: "gamma", path: "src/apiary/c.ts", cyclomatic: 12 },
  { kind: "Test", name: "suite > slow", path: "src/api/a.test.ts", cyclomatic: 15 },
  { kind: "Function", name: "small", path: "src/api/a.ts", cyclomatic: 3 },
  { kind: "Function", name: "ten", path: "src/util.ts", cyclomatic: 10 },
  { kind: "Method", name: "Svc.noBody", path: "src/api/b.ts" },
  { kind: "Class", name: "Svc", path: "src/api/b.ts", cyclomatic: 99 },
];

function invalid(action: () => unknown): GraphRepositoryError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphRepositoryError);
    return error as GraphRepositoryError;
  }
  throw new Error("expected the call to throw");
}

describe("findComplexityHotspots", () => {
  it("lists Function, Method and Test nodes at or above the default threshold 10, highest first, then by name", () => {
    const result = findComplexityHotspots(snapshotOf(BASE));
    expect(result.rows.map((row) => [row.qualifiedName, row.cyclomatic])).toEqual([
      ["Svc.beta", 30],
      ["suite > slow", 15],
      ["alpha", 12],
      ["gamma", 12],
      ["ten", 10],
    ]);
    expect(result.rows[0]).toEqual({
      symbolId: expect.any(String),
      qualifiedName: "Svc.beta",
      kind: "Method",
      path: "src/api/b.ts",
      line: 9,
      cyclomatic: 30,
    });
    expect(result.snapshotId).toBe(snapshotOf(BASE).meta.id);
    expect(result.limits).toEqual({ minCyclomatic: 10, maxResults: 50 });
  });

  it("never lists a Class (or any kind outside Function, Method, Test), even with the attribute", () => {
    const result = findComplexityHotspots(snapshotOf(BASE), { minCyclomatic: 1 });
    expect(result.rows.map((row) => row.kind).sort()).toEqual(["Function", "Function", "Function", "Function", "Method", "Test"].sort());
    expect(result.rows.some((row) => row.qualifiedName === "Svc")).toBe(false);
  });

  it("counts the totals over the whole scope: with metric, without metric, above threshold", () => {
    const result = findComplexityHotspots(snapshotOf(BASE));
    expect(result.totals).toEqual({ functionsWithMetric: 6, functionsWithoutMetric: 1, aboveThreshold: 5 });
  });

  it("treats a missing or implausible value as 'without metric', never as a zero or a hotspot", () => {
    const result = findComplexityHotspots(
      snapshotOf([
        { kind: "Function", name: "zero", path: "src/a.ts", cyclomatic: 0 },
        { kind: "Function", name: "negative", path: "src/a.ts", cyclomatic: -4 },
        { kind: "Function", name: "fraction", path: "src/a.ts", cyclomatic: 2.5 },
        { kind: "Function", name: "text", path: "src/a.ts", cyclomatic: "40" },
        { kind: "Function", name: "huge", path: "src/a.ts", cyclomatic: 100001 },
        { kind: "Function", name: "nan", path: "src/a.ts", cyclomatic: null },
        { kind: "Function", name: "real", path: "src/a.ts", cyclomatic: 100000 },
      ]),
      { minCyclomatic: 1 },
    );
    expect(result.rows.map((row) => row.qualifiedName)).toEqual(["real"]);
    expect(result.totals).toEqual({ functionsWithMetric: 1, functionsWithoutMetric: 6, aboveThreshold: 1 });
  });

  it("cuts the list at maxResults, keeps the full count and says it was truncated", () => {
    const result = findComplexityHotspots(snapshotOf(BASE), { maxResults: 2 });
    expect(result.rows.map((row) => row.qualifiedName)).toEqual(["Svc.beta", "suite > slow"]);
    expect(result.totals.aboveThreshold).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toEqual(["maxResults"]);
    const whole = findComplexityHotspots(snapshotOf(BASE), { maxResults: 5 });
    expect(whole.truncated).toBe(false);
    expect(whole.truncatedBy).toEqual([]);
  });

  it("scope is a path prefix on a directory boundary, or one file", () => {
    const api = findComplexityHotspots(snapshotOf(BASE), { scope: "src/api" });
    expect(api.rows.map((row) => row.qualifiedName)).toEqual(["Svc.beta", "suite > slow", "alpha"]);
    expect(api.totals).toEqual({ functionsWithMetric: 4, functionsWithoutMetric: 1, aboveThreshold: 3 });
    const file = findComplexityHotspots(snapshotOf(BASE), { scope: "src/api/b.ts", minCyclomatic: 1 });
    expect(file.rows.map((row) => row.qualifiedName)).toEqual(["Svc.beta"]);
    const spelled = findComplexityHotspots(snapshotOf(BASE), { scope: "./src\\api/" });
    expect(spelled.rows.map((row) => row.qualifiedName)).toEqual(api.rows.map((row) => row.qualifiedName));
  });

  it("is a pure function of the snapshot content: node order does not matter", () => {
    const forward = findComplexityHotspots(snapshotOf(BASE), { minCyclomatic: 1 });
    const reverse = findComplexityHotspots(snapshotOf(BASE, { reverse: true }), { minCyclomatic: 1 });
    expect(JSON.stringify(reverse)).toBe(JSON.stringify(forward));
  });

  it("breaks ties by qualified name, then by path, so equal values keep a total order", () => {
    const result = findComplexityHotspots(
      snapshotOf([
        { kind: "Function", name: "same", path: "src/z.ts", cyclomatic: 11, line: 1 },
        { kind: "Function", name: "same", path: "src/a.ts", cyclomatic: 11, line: 9 },
        { kind: "Function", name: "another", path: "src/m.ts", cyclomatic: 11, line: 5 },
      ]),
    );
    expect(result.rows.map((row) => [row.qualifiedName, row.path, row.line])).toEqual([
      ["another", "src/m.ts", 5],
      ["same", "src/a.ts", 9],
      ["same", "src/z.ts", 1],
    ]);
  });

  it("returns an empty, honest result for a snapshot with no function nodes", () => {
    const result = findComplexityHotspots(snapshotOf([{ kind: "Class", name: "OnlyClass", path: "src/a.ts" }]));
    expect(result.rows).toEqual([]);
    expect(result.totals).toEqual({ functionsWithMetric: 0, functionsWithoutMetric: 0, aboveThreshold: 0 });
    expect(result.truncated).toBe(false);
  });

  it("states its ceilings: maxResults 500, minCyclomatic 100000 (the analyzers' cap)", () => {
    expect(COMPLEXITY_LIMIT_CEILINGS).toEqual({ maxResults: 500, minCyclomatic: 100000 });
    expect(findComplexityHotspots(snapshotOf(BASE), { maxResults: 500, minCyclomatic: 100000 }).rows).toEqual([]);
  });

  it("accepts a scope of exactly 1024 characters (the length the MCP schema allows)", () => {
    const scope = `${"d/".repeat(511)}ab`;
    expect(scope).toHaveLength(1024);
    expect(findComplexityHotspots(snapshotOf(BASE), { scope }).rows).toEqual([]);
  });

  it.each([
    [{ minCyclomatic: 0 }],
    [{ minCyclomatic: 100001 }],
    [{ minCyclomatic: 1.5 }],
    [{ maxResults: 0 }],
    [{ maxResults: 501 }],
    [{ scope: "" }],
    [{ scope: "." }],
    [{ scope: "/" }],
    [{ scope: "../outside" }],
    [{ scope: "src/../../outside" }],
    [{ scope: "/etc/passwd" }],
    [{ scope: "C:\\work\\repo" }],
    [{ scope: "\\\\server\\share\\repo" }],
    [{ scope: "src/a\u0000b" }],
    [{ scope: "  " }],
    [{ scope: "x".repeat(1025) }],
    [{ surprise: 1 }],
  ])("rejects invalid options %j with a stable error", (options) => {
    const error = invalid(() => findComplexityHotspots(snapshotOf(BASE), options as never));
    expect(error.code).toBe("graph/insights-invalid-input");
  });

  it("refuses a snapshot that is not ready or partial", () => {
    const error = invalid(() => findComplexityHotspots(snapshotOf(BASE, { state: "failed" })));
    expect(error.code).toBe("graph/insights-snapshot-state");
  });

  it("keeps working on a big snapshot without keeping every row", () => {
    const specs: Spec[] = Array.from({ length: 5000 }, (_, index) => ({
      kind: "Function" as const,
      name: `fn${String(index).padStart(5, "0")}`,
      path: `src/f${String(index % 50)}.ts`,
      cyclomatic: (index % 40) + 1,
      line: index + 1,
    }));
    const result = findComplexityHotspots(snapshotOf(specs), { minCyclomatic: 1, maxResults: 25 });
    expect(result.rows).toHaveLength(25);
    expect(result.rows.every((row) => row.cyclomatic === 40)).toBe(true);
    expect(result.totals.aboveThreshold).toBe(5000);
    expect(result.truncated).toBe(true);
  });
});
