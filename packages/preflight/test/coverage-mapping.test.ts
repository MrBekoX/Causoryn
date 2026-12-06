import { describe, expect, it, vi } from "vitest";

import { createSnapshot, type SnapshotGraph, type SourceSpan } from "@causoryn/domain";

import {
  buildPathIndex,
  createPathContext,
  createSnapshotFileIndex,
  isUsableWorkspaceRoot,
  normalizeReportPath,
} from "../src/coverage-paths.js";
import { deriveTestPlan, parseCoverageReport } from "../src/index.js";
import { createTestNameResolver } from "../src/test-plan-test-names.js";

/** Counts `String.prototype.endsWith` calls made by `run` (a structural work counter, not a timer). */
function countEndsWith(run: () => void): number {
  const spy = vi.spyOn(String.prototype, "endsWith");
  try {
    run();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

/**
 * WP8: mapping of coverage-report paths and test names onto snapshot nodes.
 */

const WS = "ws_wp8_map";

function span(relativePath: string, startLine: number, endLine: number): SourceSpan {
  return { relativePath, startLine, endLine, sourceHash: `sha256:${relativePath}` };
}

describe("buildPathIndex", () => {
  it("prefers exact matches, then the longest aligned suffix, and never guesses between equals", () => {
    const index = buildPathIndex(["main.go", "pkg/main.go", "a/util.py", "b/util.py", "src/app/orders.py"]);
    expect(index.resolve("pkg/main.go")).toEqual({ kind: "mapped", path: "pkg/main.go" });
    // Go import path: the longest known suffix wins over the bare file name.
    expect(index.resolve("github.com/acme/shop/pkg/main.go")).toEqual({ kind: "mapped", path: "pkg/main.go" });
    // Report path relative to a subdirectory of the workspace.
    expect(index.resolve("app/orders.py")).toEqual({ kind: "mapped", path: "src/app/orders.py" });
    // Two files tie -> ambiguous, nothing is chosen.
    expect(index.resolve("util.py")).toEqual({ kind: "ambiguous" });
    expect(index.resolve("nowhere/else.py")).toEqual({ kind: "unmatched" });
    // A suffix must be aligned on "/": "rders.py" is not "orders.py".
    expect(index.resolve("rders.py")).toEqual({ kind: "unmatched" });
  });

  it("retries case-insensitively only when no exact relation exists", () => {
    const index = buildPathIndex(["src/Orders.py", "src/orders.py"]);
    expect(index.resolve("src/orders.py")).toEqual({ kind: "mapped", path: "src/orders.py" });
    expect(index.resolve("src/ORDERS.PY")).toEqual({ kind: "ambiguous" });
    expect(buildPathIndex(["src/Orders.py"]).resolve("SRC/ORDERS.PY")).toEqual({ kind: "mapped", path: "src/Orders.py" });
  });

  it("does not depend on the order of the known paths", () => {
    const a = buildPathIndex(["x/a.py", "y/a.py", "z/b.py"]);
    const b = buildPathIndex(["z/b.py", "y/a.py", "x/a.py"]);
    for (const probe of ["a.py", "b.py", "z/b.py", "q/a.py"]) {
      expect(a.resolve(probe)).toEqual(b.resolve(probe));
    }
  });
});

describe("buildPathIndex work (SEC-2)", () => {
  const known = Array.from({ length: 3000 }, (_, i) => `pkg${String(i)}/index.ts`);
  const index = buildPathIndex(known);

  it("resolves among thousands of same-basename files without scanning them", () => {
    const resolutions: unknown[] = [];
    const calls = countEndsWith(() => {
      for (let i = 0; i < 200; i += 1) {
        resolutions.push(index.resolve(`ci/build/pkg${String(i * 7)}/index.ts`));
        resolutions.push(index.resolve(`other${String(i)}/index.ts`));
      }
    });
    expect(calls).toBeLessThanOrEqual(400 * 10);
    expect(resolutions[0]).toEqual({ kind: "mapped", path: "pkg0/index.ts" });
    expect(resolutions[2]).toEqual({ kind: "mapped", path: "pkg7/index.ts" });
    expect(resolutions[1]).toEqual({ kind: "unmatched" });
  });

  it("keeps the relations: report suffix of a snapshot path, snapshot path suffix of the report, ties", () => {
    const small = buildPathIndex(["a/b/x.ts", "c/b/x.ts", "pkg/y.ts", "y.ts", "src/app/z.ts", "SRC/APP/Q.ts"]);
    expect(small.resolve("b/x.ts")).toEqual({ kind: "ambiguous" });
    expect(small.resolve("a/b/x.ts")).toEqual({ kind: "mapped", path: "a/b/x.ts" });
    expect(small.resolve("deep/ci/a/b/x.ts")).toEqual({ kind: "mapped", path: "a/b/x.ts" });
    // Several snapshot paths are suffixes of the report path: the longest wins.
    expect(small.resolve("ci/pkg/y.ts")).toEqual({ kind: "mapped", path: "pkg/y.ts" });
    expect(small.resolve("ci/other/y.ts")).toEqual({ kind: "mapped", path: "y.ts" });
    // A path the report names relative to a subdirectory beats a shorter snapshot suffix.
    expect(small.resolve("app/z.ts")).toEqual({ kind: "mapped", path: "src/app/z.ts" });
    // Case-insensitive retry only after every case-sensitive relation failed.
    expect(small.resolve("src/app/q.ts")).toEqual({ kind: "mapped", path: "SRC/APP/Q.ts" });
    expect(small.resolve("ci/SRC/APP/z.ts")).toEqual({ kind: "mapped", path: "src/app/z.ts" });
  });
});

describe("normalizeReportPath", () => {
  const context = createPathContext("D:\\work\\repo", ["example.com/shop"]);
  it("handles drive-letter roots, prefixes, traversal and invalid input", () => {
    expect(normalizeReportPath("d:\\WORK\\repo\\src\\a.py", context)).toEqual({ kind: "ok", path: "src/a.py" });
    expect(normalizeReportPath("D:/work/other/a.py", context)).toEqual({ kind: "outside" });
    expect(normalizeReportPath("E:/work/repo/a.py", context)).toEqual({ kind: "outside" });
    expect(normalizeReportPath("/work/repo/a.py", context)).toEqual({ kind: "outside" });
    expect(normalizeReportPath("example.com/shop/pkg/x.go", context)).toEqual({ kind: "ok", path: "pkg/x.go" });
    expect(normalizeReportPath("../x.py", context)).toEqual({ kind: "outside" });
    expect(normalizeReportPath("a/../../x.py", context)).toEqual({ kind: "outside" });
    expect(normalizeReportPath("", context)).toEqual({ kind: "invalid" });
    expect(normalizeReportPath("D:/work/repo", context)).toEqual({ kind: "invalid" });
    expect(normalizeReportPath("x".repeat(2000), context)).toEqual({ kind: "invalid" });
  });

  it("treats UNC as its own root kind and compares host/share case-insensitively (C3/SEC-5)", () => {
    const unc = createPathContext("\\\\srv\\share\\ws", undefined);
    expect(normalizeReportPath("\\\\SRV\\Share\\WS\\a.ts", unc)).toEqual({ kind: "ok", path: "a.ts" });
    expect(normalizeReportPath("//srv/share/ws/src/b.ts", unc)).toEqual({ kind: "ok", path: "src/b.ts" });
    expect(normalizeReportPath("\\\\srv\\other\\ws\\a.ts", unc)).toEqual({ kind: "outside" });
    expect(normalizeReportPath("\\\\evil\\share\\ws\\a.ts", unc)).toEqual({ kind: "outside" });
    // Never equal to a POSIX path with the same segments, nor to a drive path.
    expect(normalizeReportPath("/srv/share/ws/a.ts", unc)).toEqual({ kind: "outside" });
    expect(normalizeReportPath("C:/srv/share/ws/a.ts", unc)).toEqual({ kind: "outside" });
    // A UNC report path against a POSIX or drive root is outside as well.
    expect(normalizeReportPath("\\\\srv\\share\\ws\\a.ts", createPathContext("/srv/share/ws", undefined))).toEqual({
      kind: "outside",
    });
    expect(normalizeReportPath("\\\\srv\\share\\ws\\a.ts", createPathContext("C:\\srv\\share\\ws", undefined))).toEqual({
      kind: "outside",
    });
    // UNC without a share is no usable path; `..` stops at the share root (it never reaches the host).
    expect(normalizeReportPath("\\\\srv", unc)).toEqual({ kind: "invalid" });
    expect(normalizeReportPath("\\\\srv\\share\\..\\..\\ws\\a.ts", unc)).toEqual({ kind: "ok", path: "a.ts" });
    expect(normalizeReportPath("\\\\srv\\share\\..\\other\\a.ts", unc)).toEqual({ kind: "outside" });
    // Without a workspace root a UNC path drops host and share, like a drive letter.
    expect(normalizeReportPath("\\\\srv\\share\\ws\\a.ts", createPathContext(undefined, undefined))).toEqual({
      kind: "ok",
      path: "ws/a.ts",
    });
  });

  it("rejects drive-relative paths such as C:foo instead of reading them as C:/foo", () => {
    const drive = createPathContext("C:\\ws", undefined);
    expect(normalizeReportPath("C:foo.ts", drive)).toEqual({ kind: "invalid" });
    expect(normalizeReportPath("c:", drive)).toEqual({ kind: "invalid" });
    expect(normalizeReportPath("C:\\ws\\foo.ts", drive)).toEqual({ kind: "ok", path: "foo.ts" });
    expect(normalizeReportPath("C:/ws/foo.ts", drive)).toEqual({ kind: "ok", path: "foo.ts" });
    expect(() => createPathContext("C:ws", undefined)).toThrow(/absolute/);
    expect(() => createPathContext("\\\\srv", undefined)).toThrow(/absolute/);
  });

  it("maps a path under any spelling of the root, the primary root first", () => {
    // macOS: the temp directory is /var/... and its real path /private/var/...
    const posix = createPathContext("/private/var/w", undefined, ["/var/w"]);
    expect(normalizeReportPath("/var/w/src/a.ts", posix)).toEqual({ kind: "ok", path: "src/a.ts" });
    expect(normalizeReportPath("/private/var/w/src/a.ts", posix)).toEqual({ kind: "ok", path: "src/a.ts" });
    expect(normalizeReportPath("/elsewhere/a.ts", posix)).toEqual({ kind: "outside" });
    expect(normalizeReportPath("/var/other/a.ts", posix)).toEqual({ kind: "outside" });
    // A relative path is unaffected by aliases.
    expect(normalizeReportPath("src/a.ts", posix)).toEqual({ kind: "ok", path: "src/a.ts" });

    // The primary root wins when both roots contain the path.
    const nested = createPathContext("/ws/app", undefined, ["/ws"]);
    expect(normalizeReportPath("/ws/app/src/a.ts", nested)).toEqual({ kind: "ok", path: "src/a.ts" });
    expect(normalizeReportPath("/ws/lib/a.ts", nested)).toEqual({ kind: "ok", path: "lib/a.ts" });
    // Aliases are tried in the order given.
    const ordered = createPathContext("/real", undefined, ["/a/b", "/a"]);
    expect(normalizeReportPath("/a/b/x.ts", ordered)).toEqual({ kind: "ok", path: "x.ts" });
    expect(normalizeReportPath("/a/c/x.ts", ordered)).toEqual({ kind: "ok", path: "c/x.ts" });
  });

  it("keeps root kinds and drive/UNC case rules for aliases", () => {
    const drive = createPathContext("C:\\Users\\Runner\\w", undefined, ["C:\\Users\\runneradmin\\w", "S:\\"]);
    expect(normalizeReportPath("c:/users/runneradmin/W/src/a.ts", drive)).toEqual({ kind: "ok", path: "src/a.ts" });
    expect(normalizeReportPath("S:\\src\\b.ts", drive)).toEqual({ kind: "ok", path: "src/b.ts" });
    expect(normalizeReportPath("D:\\src\\b.ts", drive)).toEqual({ kind: "outside" });
    // A POSIX root and a drive root never equal each other, aliases included.
    expect(normalizeReportPath("/Users/runneradmin/w/src/a.ts", drive)).toEqual({ kind: "outside" });
    const mixed = createPathContext("/repo", undefined, ["C:\\repo", "\\\\srv\\share\\repo"]);
    expect(normalizeReportPath("C:/REPO/a.ts", mixed)).toEqual({ kind: "ok", path: "a.ts" });
    expect(normalizeReportPath("//SRV/Share/repo/a.ts", mixed)).toEqual({ kind: "ok", path: "a.ts" });
    expect(normalizeReportPath("/REPO/a.ts", mixed)).toEqual({ kind: "outside" });
  });

  it("validates workspaceRootAliases like workspaceRoot", () => {
    for (const bad of ["", "relative/root", "C:ws", "\\\\srv", "/ok\u0000x", "/ok\nx"]) {
      expect(() => createPathContext("/ws", undefined, [bad])).toThrow(/workspaceRootAliases/);
    }
    expect(() => createPathContext("/ws", undefined, [42 as unknown as string])).toThrow(/workspaceRootAliases/);
    expect(() => createPathContext("/ws", undefined, "/x" as unknown as string[])).toThrow(/workspaceRootAliases/);
    expect(() => createPathContext(undefined, undefined, ["/x"])).toThrow(/requires workspaceRoot/);
    expect(() => createPathContext(undefined, undefined, [])).not.toThrow();
    expect(() => createPathContext("/ws", undefined, [])).not.toThrow();
  });

  it("isUsableWorkspaceRoot accepts exactly what createPathContext accepts as a root or alias", () => {
    for (const good of ["/ws", "C:\\ws", "c:/", "\\\\srv\\share\\ws", "/var/w"]) {
      expect(isUsableWorkspaceRoot(good)).toBe(true);
      expect(() => createPathContext(good, undefined, [good])).not.toThrow();
    }
    for (const bad of ["", "relative/root", "C:ws", "\\\\srv", "/ok\u0000x", "/ok\nx", "/ok\tx", 42, undefined, null]) {
      expect(isUsableWorkspaceRoot(bad)).toBe(false);
      expect(() => createPathContext("/ws", undefined, [bad as string])).toThrow(/workspaceRootAliases/);
    }
  });

  it("rejects non-absolute workspace roots", () => {
    expect(() => createPathContext("relative/root", undefined)).toThrow(/absolute/);
    expect(() => createPathContext("", undefined)).toThrow(/workspaceRoot/);
    expect(() => createPathContext("/ok", [""])).toThrow(/pathPrefixes/);
  });
});

function testSnapshot(): SnapshotGraph {
  return createSnapshot({
    workspaceId: WS,
    revision: { id: "rev-1", sequence: 1 },
    configHash: "c",
    analyzerFingerprint: "f",
    state: "ready",
    createdAt: "2026-12-05T09:00:00.000Z",
    nodes: [
      { kind: "File", qualifiedName: "tests/test_orders.py", relativePath: "tests/test_orders.py" },
      { kind: "File", qualifiedName: "tests/test_dup.py", relativePath: "tests/test_dup.py" },
      { kind: "Test", qualifiedName: "tests.test_orders.test_create", relativePath: "tests/test_orders.py", location: span("tests/test_orders.py", 3, 8) },
      { kind: "Test", qualifiedName: "tests.test_orders.TestOrders.test_cancel", relativePath: "tests/test_orders.py", location: span("tests/test_orders.py", 10, 15) },
      { kind: "Test", qualifiedName: "tests.test_dup.test_same", relativePath: "tests/test_dup.py", location: span("tests/test_dup.py", 1, 3) },
      // Same qualified name and file, told apart by the id-only relativePath (parametrised copies).
      { kind: "Test", qualifiedName: "tests.test_dup.test_same", relativePath: "tests/test_dup.py#2", location: span("tests/test_dup.py", 5, 7) },
      { kind: "Test", qualifiedName: "it handles empty input", relativePath: "tests/js.test.ts", location: span("tests/js.test.ts", 1, 3) },
    ],
    edges: [],
  });
}

describe("test-name resolution", () => {
  const snapshot = testSnapshot();
  const resolver = createTestNameResolver(snapshot, createSnapshotFileIndex(snapshot));
  const names = (name: string): string[] => resolver.resolve(name).map((node) => node.qualifiedName);

  it("resolves exact qualified names, with or without a coverage.py phase suffix", () => {
    expect(names("it handles empty input")).toEqual(["it handles empty input"]);
    expect(names("tests.test_orders.test_create|run")).toEqual(["tests.test_orders.test_create"]);
    expect(names("tests.test_orders.test_create|setup")).toEqual(["tests.test_orders.test_create"]);
  });

  it("resolves pytest node ids to the Test node of that file, else to the test file", () => {
    expect(names("tests/test_orders.py::test_create|run")).toEqual(["tests.test_orders.test_create"]);
    expect(names("tests/test_orders.py::TestOrders::test_cancel")).toEqual(["tests.test_orders.TestOrders.test_cancel"]);
    expect(names("tests/test_orders.py::test_create[param-1]")).toEqual(["tests.test_orders.test_create"]);
    expect(names("tests/test_orders.py::test_not_in_graph")).toEqual(["tests/test_orders.py"]);
    expect(names("tests/test_missing.py::test_x")).toEqual([]);
  });

  it("resolves dot-aligned suffixes (dynamic_context = test_function) only when unique", () => {
    expect(names("test_orders.test_create")).toEqual(["tests.test_orders.test_create"]);
    expect(names("TestOrders.test_cancel")).toEqual(["tests.test_orders.TestOrders.test_cancel"]);
    expect(names("test_create")).toEqual(["tests.test_orders.test_create"]);
    expect(names("rders.test_create")).toEqual([]);
  });

  it("never maps ambiguous or unknown names", () => {
    // Two Test nodes share this qualified name: no guess, not even at file level.
    expect(names("tests.test_dup.test_same")).toEqual([]);
    expect(names("completely unknown")).toEqual([]);
    expect(names("")).toEqual([]);
  });

  it("resolves dot-aligned names among thousands of same-last-segment tests without scanning them (SEC-2)", () => {
    const many = createSnapshot({
      workspaceId: WS,
      revision: { id: "rev-many", sequence: 1 },
      configHash: "c",
      analyzerFingerprint: "f",
      state: "ready",
      createdAt: "2026-12-05T09:00:00.000Z",
      nodes: Array.from({ length: 3000 }, (_, i) => ({
        kind: "Test" as const,
        qualifiedName: `m${String(i)}.test_it`,
        relativePath: `tests/m${String(i)}.py`,
        location: span(`tests/m${String(i)}.py`, 1, 3),
      })),
      edges: [],
    });
    const manyResolver = createTestNameResolver(many, createSnapshotFileIndex(many));
    const resolved: string[][] = [];
    const calls = countEndsWith(() => {
      for (let i = 0; i < 200; i += 1) {
        // The report adds a package prefix: the Test node's name is a dot-aligned suffix of it.
        resolved.push(manyResolver.resolve(`pkg.m${String(i * 5)}.test_it`).map((node) => node.qualifiedName));
        resolved.push(manyResolver.resolve(`pkg.unknown${String(i)}.test_it`).map((node) => node.qualifiedName));
      }
    });
    expect(calls).toBeLessThanOrEqual(400 * 10);
    expect(resolved[0]).toEqual(["m0.test_it"]);
    expect(resolved[2]).toEqual(["m5.test_it"]);
    expect(resolved[1]).toEqual([]);
    // A bare last segment shared by every test is ambiguous and stays unmapped.
    expect(manyResolver.resolve("test_it")).toEqual([]);
  });

  it("falls back to the test file when pytest ids name a test that exists twice in the file", () => {
    expect(names("tests/test_dup.py::test_same")).toEqual(["tests/test_dup.py"]);
  });
});

describe("several coverage reports", () => {
  it("uses the report with the most reached lines as the source and combines statuses", () => {
    const snapshot = createSnapshot({
      workspaceId: WS,
      revision: { id: "rev-2", sequence: 1 },
      configHash: "c",
      analyzerFingerprint: "f",
      state: "ready",
      createdAt: "2026-12-05T09:00:00.000Z",
      nodes: [
        { kind: "File", qualifiedName: "src/m.py", relativePath: "src/m.py" },
        { kind: "Function", qualifiedName: "m.f", relativePath: "src/m.py", location: span("src/m.py", 1, 6) },
      ],
      edges: [],
    });
    const first = parseCoverageReport("SF:src/m.py\nDA:2,0\nDA:3,0\nDA:4,0\nend_of_record\n", "lcov");
    const second = parseCoverageReport("mode: set\nsrc/m.py:2.1,3.5 1 1\nsrc/m.py:4.1,5.9 1 0\n", "go-coverprofile");
    const result = deriveTestPlan(snapshot, {
      changedSymbols: ["m.f"],
      coverage: [first, second],
    });
    const covered = result.coverage?.suiteCovered[0];
    expect(covered?.source).toEqual({ reportIndex: 2, format: "go-coverprofile", file: "src/m.py" });
    expect(covered?.coveredLines).toBe(2);
    expect(covered?.executableLines).toBe(4);
    expect(result.coverage?.reports.map((r) => [r.index, r.format, r.mappedFiles])).toEqual([
      [1, "lcov", 1],
      [2, "go-coverprofile", 1],
    ]);
    // Report order is part of the input: swapping it changes only the report indexes.
    const swapped = deriveTestPlan(snapshot, { changedSymbols: ["m.f"], coverage: [second, first] });
    expect(swapped.coverage?.suiteCovered[0]?.source.reportIndex).toBe(1);
  });

  it("treats a symbol with executable lines but no hits in any report as observed uncovered", () => {
    const snapshot = createSnapshot({
      workspaceId: WS,
      revision: { id: "rev-3", sequence: 1 },
      configHash: "c",
      analyzerFingerprint: "f",
      state: "ready",
      createdAt: "2026-12-05T09:00:00.000Z",
      nodes: [
        { kind: "File", qualifiedName: "src/m.py", relativePath: "src/m.py" },
        { kind: "Function", qualifiedName: "m.f", relativePath: "src/m.py", location: span("src/m.py", 1, 6) },
        { kind: "Function", qualifiedName: "m.nolocation", relativePath: "src/m.py" },
      ],
      edges: [],
    });
    const report = parseCoverageReport("SF:src/m.py\nDA:2,0\nDA:3,0\nend_of_record\n", "lcov");
    const result = deriveTestPlan(snapshot, { changedSymbols: ["m.f", "m.nolocation"], coverage: [report] });
    expect(result.coverage?.suiteCovered).toEqual([]);
    expect(result.missingCoverageCandidates.map((m) => m.qualifiedName)).toEqual(["m.f", "m.nolocation"]);
    expect(result.missingCoverageCandidates[0]?.reason).toContain("observed uncovered: 0 of 2");
    // Without a source span nothing can be said about the symbol.
    expect(result.missingCoverageCandidates[1]?.reason).toContain("no line data");
  });
});
