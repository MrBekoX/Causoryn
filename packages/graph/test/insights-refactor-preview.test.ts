import { describe, expect, it } from "vitest";

import { GraphRepositoryError } from "@causoryn/domain/ports";

import { previewRename, previewSafeDelete } from "../src/insights-refactor-preview.js";
import { Fixture, nodeIdByName } from "./insights-graph-fixtures.js";

function workspace(): Fixture {
  const fx = new Fixture();
  const lib = fx.file("src/lib.ts", "typescript");
  const a = fx.file("src/a.ts", "typescript");
  const b = fx.file("src/b.ts", "typescript");
  const testFile = fx.file("tests/lib.test.ts", "typescript");
  const calc = fx.node("Function", "calc", "src/lib.ts", { language: "typescript", line: 3 });
  const other = fx.node("Function", "other", "src/lib.ts", { language: "typescript", line: 20 });
  const callerA = fx.node("Function", "callerA", "src/a.ts", { language: "typescript", line: 5 });
  const callerB = fx.node("Function", "callerB", "src/b.ts", { language: "typescript", line: 2 });
  const callerB2 = fx.node("Function", "callerB2", "src/b.ts", { language: "typescript", line: 8 });
  const testNode = fx.node("Test", "calc works", "tests/lib.test.ts", { language: "typescript" });
  fx.contains(lib, calc);
  fx.contains(lib, other);
  fx.contains(a, callerA);
  fx.contains(b, callerB);
  fx.contains(b, callerB2);
  fx.contains(testFile, testNode);
  fx.edge("CALLS", callerA, calc, { line: 10 });
  fx.edge("CALLS", callerB, calc, { line: 4 });
  fx.edge("CALLS", callerB2, calc, { line: 9, resolution: "heuristic" });
  fx.edge("CALLS", testNode, calc, { line: 7, path: "tests/lib.test.ts" });
  fx.edge("IMPORTS", a, lib, { line: 1 });
  return fx;
}

describe("previewRename", () => {
  it("lists every reference site grouped per file with resolution, confidence and test flags", () => {
    const result = previewRename(workspace().build(), { symbol: "calc", newName: "compute" });
    expect(result.status).toBe("ok");
    expect(result.newQualifiedName).toBe("compute");
    expect(result.files.map((file) => file.relativePath)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/lib.ts",
      "tests/lib.test.ts",
    ]);
    const b = result.files.find((file) => file.relativePath === "src/b.ts");
    expect(b?.sites.map((site) => [site.startLine, site.resolution, site.confidence])).toEqual([
      [4, "verified", "high"],
      [9, "heuristic", "medium"],
    ]);
    const lib = result.files.find((file) => file.relativePath === "src/lib.ts");
    expect(lib?.sites[0]).toMatchObject({ kind: "declaration", startLine: 3, confidence: "high" });
    const tests = result.files.find((file) => file.relativePath === "tests/lib.test.ts");
    expect(tests?.hasTestSites).toBe(true);
    expect(tests?.sites[0]?.isTest).toBe(true);
    expect(result.summary.totalSites).toBe(5);
    expect(result.summary.testSites).toBe(1);
    expect(result.files[0]?.sites[0]?.evidenceId).toMatch(/^evidence:/);
  });

  it("reports name-only candidates (unresolved calls, file-level imports) separately and never as sites", () => {
    const fx = workspace();
    const caller = fx.node("Function", "dyn", "src/b.ts", { language: "typescript", line: 30 });
    fx.edge("CALLS", caller, fx.external("registry.calc"), { resolution: "unresolved", line: 31 });
    const result = previewRename(fx.build(), { symbol: "calc", newName: "compute" });
    expect(result.status).toBe("ok");
    const possible = result.possibleSites.map((site) => [site.relativePath, site.startLine, site.confidence]);
    expect(possible).toContainEqual(["src/b.ts", 31, "low"]);
    // a.ts imports the declaring file: file-level import may name the symbol
    expect(result.possibleSites.some((site) => site.relativePath === "src/a.ts" && site.edgeKind === "IMPORTS")).toBe(true);
    expect(result.summary.totalSites).toBe(5);
  });

  it("rejects invalid or unchanged names without throwing and reports conflicts", () => {
    const snapshot = workspace().build();
    for (const bad of ["1abc", "with space", "", "calc"]) {
      const result = previewRename(snapshot, { symbol: "calc", newName: bad });
      expect(result.status).toBe("invalid-name");
      expect(result.files).toHaveLength(0);
    }
    const conflict = previewRename(snapshot, { symbol: "calc", newName: "other" });
    // Fix round 1 (C7): a clash is a distinct status, not an "ok" with a side list.
    expect(conflict.status).toBe("conflicting");
    expect(conflict.conflicts.map((entry) => entry.qualifiedName)).toEqual(["other"]);
    expect(conflict.warnings.join(" ")).toMatch(/conflict/i);
  });

  it("reports unresolved, ambiguous and unsupported targets as statuses", () => {
    const fx = workspace();
    fx.node("Function", "dup", "src/a.ts", { language: "typescript" });
    fx.node("Function", "dup", "src/b.ts", { language: "typescript" });
    const snapshot = fx.build();
    expect(previewRename(snapshot, { symbol: "nope", newName: "x" }).status).toBe("unresolved-target");
    const ambiguous = previewRename(snapshot, { symbol: "dup", newName: "x" });
    expect(ambiguous.status).toBe("ambiguous-target");
    expect(ambiguous.candidates).toHaveLength(2);
    expect(previewRename(snapshot, { symbol: "src/lib.ts", newName: "x" }).status).toBe("unsupported-kind");
  });

  it("resolves the target by node id and renames the last qualified-name segment of a method", () => {
    const fx = new Fixture();
    const file = fx.file("src/s.ts", "typescript");
    const klass = fx.node("Class", "Svc", "src/s.ts", { language: "typescript" });
    const method = fx.node("Method", "Svc.run", "src/s.ts", { language: "typescript", line: 4 });
    const caller = fx.node("Function", "go", "src/s.ts", { language: "typescript", line: 20 });
    fx.contains(file, klass);
    fx.contains(klass, method);
    fx.contains(file, caller);
    fx.edge("CALLS", caller, method, { line: 21 });
    const snapshot = fx.build();
    const result = previewRename(snapshot, { symbol: nodeIdByName(snapshot, "Svc.run"), newName: "execute" });
    expect(result.status).toBe("ok");
    expect(result.newQualifiedName).toBe("Svc.execute");
    expect(result.summary.totalSites).toBe(2);
  });

  it("warns when the owner type has subclasses or implementors that may override the member", () => {
    const fx = new Fixture();
    const file = fx.file("src/s.ts", "typescript");
    const iface = fx.node("Interface", "IRun", "src/s.ts", { language: "typescript" });
    const method = fx.node("Method", "IRun.run", "src/s.ts", { language: "typescript" });
    const impl = fx.node("Class", "Impl", "src/s.ts", { language: "typescript" });
    fx.contains(file, iface);
    fx.contains(iface, method);
    fx.contains(file, impl);
    fx.edge("IMPLEMENTS", impl, iface);
    const result = previewRename(fx.build(), { symbol: "IRun.run", newName: "execute" });
    expect(result.warnings.join(" ")).toMatch(/implementor|subclass/i);
  });

  it("lists edges without a source span as unlocated references", () => {
    const fx = new Fixture();
    const file = fx.file("src/a.ts", "typescript");
    const klass = fx.node("Class", "K", "src/a.ts", { language: "typescript" });
    const stray = fx.node("Function", "stray", "src/a.ts", { language: "typescript" });
    fx.contains(file, klass);
    fx.contains(file, stray);
    fx.edge("REFERENCES", stray, klass, { span: false });
    const result = previewRename(fx.build(), { symbol: "K", newName: "Kk" });
    expect(result.unlocated).toHaveLength(1);
    expect(result.unlocated[0]?.edgeKind).toBe("REFERENCES");
    expect(result.summary.unlocated).toBe(1);
  });

  it("truncates sites at maxSites, is deterministic and validates options", () => {
    const fx = new Fixture();
    const file = fx.file("src/m.ts", "typescript");
    const target = fx.node("Function", "target", "src/m.ts", { language: "typescript" });
    fx.contains(file, target);
    for (let i = 0; i < 8; i += 1) {
      const caller = fx.node("Function", `c${String(i)}`, "src/m.ts", { language: "typescript", line: 10 + i });
      fx.contains(file, caller);
      fx.edge("CALLS", caller, target, { line: 100 + i });
    }
    const limited = previewRename(fx.build(), { symbol: "target", newName: "t2", maxSites: 3 });
    expect(limited.summary.totalSites).toBe(9);
    expect(limited.files.flatMap((entry) => entry.sites)).toHaveLength(3);
    expect(limited.truncated).toBe(true);
    expect(limited.truncatedBy).toContain("maxSites");
    expect(JSON.stringify(previewRename(fx.build(true), { symbol: "target", newName: "t2", maxSites: 3 }))).toBe(
      JSON.stringify(limited),
    );
    expect(() => previewRename(fx.build(), { symbol: "target", newName: "t2", maxSites: 99999 })).toThrow(GraphRepositoryError);
    expect(() => previewRename(fx.build(), { symbol: "", newName: "t2" })).toThrow(GraphRepositoryError);
    expect(() => previewRename(fx.build(), { symbol: "target" } as never)).toThrow(GraphRepositoryError);
  });
});

describe("previewSafeDelete", () => {
  it("returns safe for a symbol with no usage and does not count self or in-subtree usage", () => {
    const fx = new Fixture();
    const file = fx.file("src/s.ts", "typescript");
    const klass = fx.node("Class", "Svc", "src/s.ts", { language: "typescript" });
    const m1 = fx.node("Method", "Svc.a", "src/s.ts", { language: "typescript", line: 3 });
    const m2 = fx.node("Method", "Svc.b", "src/s.ts", { language: "typescript", line: 8 });
    fx.contains(file, klass);
    fx.contains(klass, m1);
    fx.contains(klass, m2);
    fx.edge("CALLS", m1, m2, { line: 4 });
    fx.edge("CALLS", m2, m2, { line: 9 });
    const result = previewSafeDelete(fx.build(), { symbol: "Svc" });
    expect(result.status).toBe("ok");
    expect(result.verdict).toBe("safe");
    expect(result.blockingUsages).toHaveLength(0);
    expect(result.subtreeNodeCount).toBe(3);
  });

  it("blocks on production usage and lists it, including usage of members", () => {
    const fx = new Fixture();
    const file = fx.file("src/s.ts", "typescript");
    const other = fx.file("src/o.ts", "typescript");
    const klass = fx.node("Class", "Svc", "src/s.ts", { language: "typescript" });
    const method = fx.node("Method", "Svc.run", "src/s.ts", { language: "typescript", line: 4 });
    const user = fx.node("Function", "user", "src/o.ts", { language: "typescript", line: 7 });
    fx.contains(file, klass);
    fx.contains(klass, method);
    fx.contains(other, user);
    fx.edge("CALLS", user, method, { line: 8 });
    const result = previewSafeDelete(fx.build(), { symbol: "Svc" });
    expect(result.verdict).toBe("blocked");
    expect(result.blockingUsages).toHaveLength(1);
    expect(result.blockingUsages[0]).toMatchObject({ relativePath: "src/o.ts", startLine: 8, viaMember: "Svc.run" });
    expect(result.reasons.join(" ")).toMatch(/blocking/i);
  });

  it("lists test-only usages separately and keeps the verdict safe with a test note", () => {
    const fx2 = new Fixture();
    const lib = fx2.file("src/lib.ts", "typescript");
    const fn = fx2.node("Function", "helper", "src/lib.ts", { language: "typescript" });
    const testFile = fx2.file("tests/h.test.ts", "typescript");
    const testNode = fx2.node("Test", "helper works", "tests/h.test.ts", { language: "typescript" });
    fx2.contains(lib, fn);
    fx2.contains(testFile, testNode);
    fx2.edge("CALLS", testNode, fn, { line: 3, path: "tests/h.test.ts" });
    const result = previewSafeDelete(fx2.build(), { symbol: "helper" });
    expect(result.verdict).toBe("safe");
    expect(result.blockingUsages).toHaveLength(0);
    expect(result.testOnlyUsages).toHaveLength(1);
    expect(result.reasons.join(" ")).toMatch(/test/i);
  });

  it("is unsure when name-only candidates, framework registration or weak language analysis exist", () => {
    const fx = new Fixture();
    const file = fx.file("src/s.ts", "typescript");
    const target = fx.node("Function", "maybe", "src/s.ts", { language: "typescript" });
    const caller = fx.node("Function", "dyn", "src/s.ts", { language: "typescript", line: 9 });
    fx.contains(file, target);
    fx.contains(file, caller);
    fx.edge("CALLS", caller, fx.external("bus.maybe"), { resolution: "unresolved", line: 10 });
    expect(previewSafeDelete(fx.build(), { symbol: "maybe" }).verdict).toBe("unsure");

    const route = new Fixture();
    const f = route.file("src/r.ts", "typescript");
    const handler = route.node("Function", "listOrders", "src/r.ts", { language: "typescript" });
    const endpoint = route.node("Endpoint", "GET /orders", "src/r.ts", { language: "typescript" });
    route.contains(f, handler);
    route.edge("ROUTES_TO", handler, endpoint);
    const registered = previewSafeDelete(route.build(), { symbol: "listOrders" });
    expect(registered.verdict).toBe("unsure");
    expect(registered.reasons.join(" ")).toMatch(/framework|route/i);

    const go = new Fixture();
    const gf = go.file("pkg/a.go", "go");
    const gfn = go.node("Function", "Unused", "pkg/a.go", { language: "go" });
    go.contains(gf, gfn);
    const goResult = previewSafeDelete(go.build(), { symbol: "Unused" });
    expect(goResult.verdict).toBe("unsure");
    expect(goResult.reasons.join(" ")).toMatch(/semantic/i);
  });

  it("handles a file target: importers of the file and usage of its symbols block deletion", () => {
    const blocked = previewSafeDelete(workspace().build(), { symbol: "src/lib.ts" });
    expect(blocked.verdict).toBe("blocked");
    expect(blocked.blockingUsages.map((site) => site.relativePath)).toContain("src/a.ts");
    const fx = new Fixture();
    const orphan = fx.file("src/orphan.ts", "typescript");
    fx.contains(orphan, fx.node("Function", "o", "src/orphan.ts", { language: "typescript" }));
    expect(previewSafeDelete(fx.build(), { symbol: "src/orphan.ts" }).verdict).toBe("safe");
  });

  it("adds a bounded impact summary by reusing analyzeImpact and can omit it", () => {
    const withImpact = previewSafeDelete(workspace().build(), { symbol: "calc" });
    expect(withImpact.impact?.totalAffectedNodes).toBeGreaterThan(0);
    expect(withImpact.impact?.affected.length).toBeLessThanOrEqual(10);
    const without = previewSafeDelete(workspace().build(), { symbol: "calc", includeImpact: false });
    expect(without.impact).toBeUndefined();
  });

  it("reports unresolved targets as a status and validates options", () => {
    const snapshot = workspace().build();
    expect(previewSafeDelete(snapshot, { symbol: "ghost" }).status).toBe("unresolved-target");
    expect(() => previewSafeDelete(snapshot, { symbol: "calc", maxSites: 0 })).toThrow(GraphRepositoryError);
    expect(JSON.stringify(previewSafeDelete(workspace().build(true), { symbol: "calc" }))).toBe(
      JSON.stringify(previewSafeDelete(workspace().build(false), { symbol: "calc" })),
    );
  });
});
