/**
 * A spent work budget is sound for every kind of edge, not for the calls only. A walk that the budget cut answers "unknown", and the facts builder is the backstop for the
 * rest: an edge that is recorded after the budget was spent is never `verified`, with the one budget reason, whatever its kind (CALLS, TESTS, IMPORTS, INHERITS, IMPLEMENTS,
 * ROUTES_TO). Each invariant is checked in the three languages and for every kind the project of `edge-kinds.ts` has.
 * - A budget of no steps (the whole request is answered after the cut), and a sweep of short budgets (the cut falls into every phase): nothing is verified that the full run
 *   does not verify, and a CONTAINS edge is left alone.
 * - A hostile file that spends the budget, and normal files that are resolved after it: their heritage, imports, tests and calls are not verified.
 * - The enclosing chain of a declaration is a cut walk: a name read after the cut is bound as `open`, never as the type of the package it falls through to.
 */
import { describe, expect, it } from "vitest";
import { budgetGuard, edgeFact } from "../adapters/jvm-php/src/worker/common/edge-fact.js";
import { BUDGET_DIAGNOSTIC, BUDGET_REASON, MAX_REQUEST_WORK, WorkBudget } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import { ResponseBuilder, type BuiltResponse, type EdgeKind, type EdgeRecord } from "../adapters/jvm-php/src/worker/facts.js";
import type { OutlineFile } from "../adapters/jvm-php/src/worker/types.js";
import { javaNestedMemberExtends, kotlinDeepReads, phpTraitGraph, type ShapeFile } from "./fixtures/tree-sitter/budget-shapes.js";
import { EDGE_KINDS, javaEveryKind, kotlinEveryKind, phpEveryKind } from "./fixtures/tree-sitter/edge-kinds.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

type Language = "java" | "kotlin" | "php";
const PROJECTS: Record<Language, (root?: string) => ShapeFile[]> = { java: javaEveryKind, kotlin: kotlinEveryKind, php: phpEveryKind };
const LANGUAGES: readonly Language[] = ["java", "kotlin", "php"];

const keyOf = (edge: EdgeRecord): string => `${edge.kind} ${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`;
const verified = (response: BuiltResponse, kind?: string): string[] =>
  response.edges.filter((edge) => edge.resolution === "verified" && edge.kind !== "CONTAINS" && (kind === undefined || edge.kind === kind)).map(keyOf).sort();

describe("the guard of the facts builder", () => {
  const FILE = { path: "a.txt", hash: "0".repeat(64) } as unknown as OutlineFile;
  const KINDS: readonly EdgeKind[] = ["CALLS", "TESTS", "IMPORTS", "INHERITS", "IMPLEMENTS", "ROUTES_TO", "CONTAINS"];
  const nodeOf = (name: string) => ({ kind: "Class" as const, qualifiedName: name, relativePath: "a.txt" });
  const record = (spend: boolean, kind: EdgeKind): EdgeRecord | undefined => {
    const budget = new WorkBudget(1);
    const builder = new ResponseBuilder({ analyzerId: "t", language: "java", routeDetection: "none", unsupportedConstructs: [] });
    builder.setEdgeGuard(budgetGuard(budget));
    builder.addFileNode("a.txt", FILE.hash);
    builder.addNode({ ...nodeOf("A"), relativePath: "a.txt" });
    builder.addNode({ ...nodeOf("B"), relativePath: "a.txt" });
    if (spend) budget.charge(2);
    builder.addEdge(edgeFact(kind, nodeOf("A"), nodeOf("B"), "verified", { file: FILE, startLine: 1, endLine: 1 }, "a proof"));
    return builder.build("x", undefined).edges.find((edge) => edge.kind === kind);
  };

  it.each(KINDS.filter((kind) => kind !== "CONTAINS"))("%s: an edge recorded after the budget was spent is heuristic with the budget reason, and one before it is verified", (kind) => {
    expect(record(false, kind)?.resolution).toBe("verified");
    const cut = record(true, kind);
    expect(cut?.resolution).toBe("heuristic");
    expect(cut?.ambiguity).toEqual({ candidates: ["B"], reason: BUDGET_REASON });
    expect(cut?.evidence[0]?.rationale).toContain("(heuristic; ");
  });

  it("CONTAINS: a declaration is not a lookup, so it stays verified after the budget was spent", () => {
    expect(record(true, "CONTAINS")?.resolution).toBe("verified");
  });
});

describe("the project of every edge kind", () => {
  it.each(LANGUAGES)("%s: the full run verifies an edge of every kind", async (language) => {
    const { response, steps } = await measureWork(language, PROJECTS[language]());
    expect(steps).toBeLessThan(MAX_REQUEST_WORK);
    for (const kind of EDGE_KINDS) expect(verified(response, kind), `${language} ${kind}`).not.toEqual([]);
  });
});

describe("a budget of no steps: the whole request is answered after the cut", () => {
  it.each(LANGUAGES)("%s: no edge of any kind but CONTAINS is verified, and each one that was has the budget reason", async (language) => {
    const full = await measureWork(language, PROJECTS[language]());
    const cut = await measureWork(language, PROJECTS[language](), 0);
    expect(verified(cut.response)).toEqual([]);
    expect(cut.response.diagnostics.filter((entry) => entry.message === BUDGET_DIAGNOSTIC)).toHaveLength(1);
    const wasVerified = new Set(verified(full.response));
    const downgraded = cut.response.edges.filter((edge) => wasVerified.has(keyOf(edge)));
    for (const kind of EDGE_KINDS) {
      // The kinds that stay verified-capable in the full run are the ones whose downgrade is tested: every edge of the kind that was verified is now heuristic with the reason.
      const ofKind = downgraded.filter((edge) => edge.kind === kind);
      for (const edge of ofKind) {
        expect(edge.resolution, `${language} ${keyOf(edge)}`).toBe("heuristic");
        expect(edge.ambiguity?.reason, `${language} ${keyOf(edge)}`).toBe(BUDGET_REASON);
        expect(edge.evidence.every((item) => item.rationale.includes("(heuristic; "))).toBe(true);
      }
    }
    // The import, the heritage and (where the handler is found without a lookup) the route edges are among them. A test edge is recorded with the target of its call, which a cut
    // lookup does not find, so the run has none that is verified (the loop above and the first line of this test).
    const kinds = new Set(downgraded.map((edge) => edge.kind));
    for (const kind of ["IMPORTS", "INHERITS", "IMPLEMENTS"]) expect(kinds.has(kind as "IMPORTS"), `${language} ${kind}`).toBe(true);
    if (language !== "php") expect(kinds.has("ROUTES_TO"), `${language} ROUTES_TO`).toBe(true);
    // A declaration is a fact of the request, not a lookup: the containment edges are the same.
    const contains = (response: BuiltResponse): string[] => response.edges.filter((edge) => edge.kind === "CONTAINS").map((edge) => `${keyOf(edge)} ${edge.resolution}`).sort();
    expect(contains(cut.response)).toEqual(contains(full.response));
  });

  it.each(LANGUAGES)("%s: a short budget cuts the request in every phase, and it never claims more than the full run", async (language) => {
    const full = new Set(verified((await measureWork(language, PROJECTS[language]())).response));
    for (const limit of [1, 2, 3, 5, 8, 13, 21, 34, 55, 89]) {
      const { response } = await measureWork(language, PROJECTS[language](), limit);
      for (const edge of verified(response)) expect(full.has(edge), `${language} limit ${String(limit)}: ${edge}`).toBe(true);
      if (response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)) {
        // Whatever was recorded after the cut is capped: the edges that are verified are only the ones that were recorded before it.
        const capped = response.edges.filter((edge) => edge.ambiguity?.reason === BUDGET_REASON);
        for (const edge of capped) expect(edge.resolution).toBe("heuristic");
      }
    }
  });
});

describe("a hostile file spends the budget, and normal files are resolved after it", () => {
  /** The edges of the normal project (the package `z`); a request resolves its files in the order of their paths, so they come after the hostile one. */
  const ofProject = (response: BuiltResponse, kind: string, pattern: RegExp): EdgeRecord[] =>
    response.edges.filter((edge) => edge.kind === kind && (pattern.test(edge.from.qualifiedName) || pattern.test(edge.from.relativePath ?? "")));

  /** A PHP request does not have a shape that is short enough for the file limit and spends the whole budget (its walks are shared), so the budget of its case is shortened. */
  const SHAPES: ReadonlyArray<readonly [Language, string, ShapeFile[], number | undefined]> = [
    ["java", "2,000 nested member classes that each extend a class", javaNestedMemberExtends(2000), undefined],
    ["kotlin", "6,000 classes read from the innermost of 100 nested classes", kotlinDeepReads(100, 6000), undefined],
    ["php", "a trait graph of 500 classes that call a method, with a budget of 5,000 steps", phpTraitGraph(64, 16, 500, { call: "$this->m()", deepMethod: true }), 5_000],
  ];

  it.each(SHAPES)("%s, %s: the heritage, import, test and call edges of the normal files are not verified", async (language, _label, hostile, limit) => {
    const { response, steps } = await measureWork(language, [...hostile, ...PROJECTS[language]("z")], limit);
    expect(steps).toBeGreaterThan(limit ?? MAX_REQUEST_WORK);
    expect(response.diagnostics.filter((entry) => entry.message === BUDGET_DIAGNOSTIC)).toHaveLength(1);
    const project = /^(?:src\/(?:main\/kotlin\/)?|tests\/|test\/|src\/test\/kotlin\/)?z[/\\.]|^Z[\\.]|^z\./u;
    let present = 0;
    for (const kind of ["CALLS", "TESTS", "IMPORTS", "INHERITS", "IMPLEMENTS"]) {
      const edges = ofProject(response, kind, project);
      present += edges.length;
      for (const edge of edges) expect(edge.resolution, `${language} ${keyOf(edge)}`).not.toBe("verified");
    }
    expect(present).toBeGreaterThan(0);
    for (const kind of ["IMPORTS", "INHERITS", "IMPLEMENTS"]) expect(ofProject(response, kind, project).length, `${language} ${kind}`).toBeGreaterThan(0);
  }, 120_000);
});

describe("the enclosing chain is a cut walk", () => {
  const KOTLIN_FOO = ["package p", "open class Foo", "class Outer {", "    open class Foo", "    class Inner : Foo()", "}"].join("\n");

  it("Kotlin: a supertype read after the cut is not bound to the type of the package that it falls through to", async () => {
    const files = [...kotlinDeepReads(100, 6000), { path: "src/main/kotlin/q/Z.kt", content: `${KOTLIN_FOO}\n` }];
    const { response, steps } = await measureWork("kotlin", files);
    expect(steps).toBeGreaterThan(MAX_REQUEST_WORK);
    const inherits = response.edges.filter((edge) => edge.kind === "INHERITS" && edge.from.qualifiedName === "p.Outer.Inner");
    expect(inherits.length).toBeGreaterThan(0);
    for (const edge of inherits) {
      expect(edge.resolution, keyOf(edge)).not.toBe("verified");
      expect(edge.ambiguity?.reason, keyOf(edge)).toBe(BUDGET_REASON);
    }
  }, 120_000);

  it("Kotlin: with the budget whole, the same file binds the supertype to the nearest class", async () => {
    const { response } = await measureWork("kotlin", [{ path: "src/main/kotlin/q/Z.kt", content: `${KOTLIN_FOO}\n` }]);
    const inherits = response.edges.filter((edge) => edge.kind === "INHERITS" && edge.from.qualifiedName === "p.Outer.Inner");
    expect(inherits.map((edge) => `${edge.to.qualifiedName} ${edge.resolution}`)).toEqual(["p.Outer.Foo verified"]);
  });

  it("Java: a member type of an enclosing class, and a type of the package of the same name, after the cut", async () => {
    const source = ["package p;", "class Foo {}", "class Outer {", "  class Foo {}", "  class Inner extends Foo {}", "}"].join("\n");
    const { response, steps } = await measureWork("java", [...javaNestedMemberExtends(2000), { path: "q/Z.java", content: `${source}\n` }]);
    expect(steps).toBeGreaterThan(MAX_REQUEST_WORK);
    const inherits = response.edges.filter((edge) => edge.kind === "INHERITS" && edge.from.qualifiedName === "p.Outer.Inner");
    expect(inherits.length).toBeGreaterThan(0);
    for (const edge of inherits) {
      expect(edge.resolution, keyOf(edge)).not.toBe("verified");
      expect(edge.ambiguity?.reason, keyOf(edge)).toBe(BUDGET_REASON);
    }
  }, 120_000);
});

describe("an edge that the cut left unproven says so: it carries the budget reason, never the reason of another doubt", () => {
  const SHAPES2: ReadonlyArray<readonly [Language, string, ShapeFile[], number | undefined]> = [
    ["java", "2,000 nested member classes that each extend a class", javaNestedMemberExtends(2000), undefined],
    ["kotlin", "6,000 classes read from the innermost of 100 nested classes", kotlinDeepReads(100, 6000), undefined],
    ["php", "a trait graph of 500 classes that call a method, with a budget of 5,000 steps", phpTraitGraph(64, 16, 500, { call: "$this->m()", deepMethod: true }), 5_000],
  ];

  it.each(SHAPES2)("%s, %s: every edge of the normal files that looks a name up and points into the request has the budget reason", async (language, _label, hostile, limit) => {
    const { response } = await measureWork(language, [...hostile, ...PROJECTS[language]("z")], limit);
    const project = /^(?:src\/(?:main\/kotlin\/)?|tests\/|test\/|src\/test\/kotlin\/)?z[/\\.]|^Z[\\.]|^z\./u;
    let checked = 0;
    for (const edge of response.edges) {
      if (edge.kind === "CONTAINS" || edge.kind === "ROUTES_TO" || edge.to.kind === "UnknownExternal" || !(project.test(edge.from.qualifiedName) || project.test(edge.from.relativePath ?? ""))) continue;
      checked += 1;
      expect(edge.ambiguity?.reason, `${language} ${keyOf(edge)}`).toBe(BUDGET_REASON);
    }
    expect(checked).toBeGreaterThan(0);
  }, 120_000);
});
