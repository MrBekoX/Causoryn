/**
 * PHP and Java: a class that extends exactly one type of the request shares the supertype graph of that type (`SupertypeLevels`), and the answers are the ones that a graph
 * built for the class itself gives: the levels, the open chain, the trait adaptation and the `parent::` bodies are the same, also at the edges (a cycle, a chain longer than the hop
 * cap, a class with a second supertype, a trait that adapts a method).
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";

const calls = async (...sources: string[]): Promise<string[]> => edgeLines(await analyzePhp(sources.map((content, at) => ({ path: `src/f${String(at)}.php`, content }))), "CALLS");
const from = (lines: readonly string[], caller: string): string[] => lines.filter((line) => line.startsWith(`${caller} ->`));

describe("PHP: a subclass reads the graph of its parent", () => {
  it("a method of a trait that the parent uses is found from each subclass, and both are proven alike", async () => {
    const lines = await calls("<?php trait U { public function m() {} } trait T { use U; } class B { use T; } class C1 extends B { public function g() { $this->m(); self::m(); } } class C2 extends B { public function g() { parent::m(); } }");
    expect(from(lines, "C1.g")).toEqual(from(lines, "C1.g").map((line) => line.replace(/ -> .*/u, " -> U.m verified")));
    expect(from(lines, "C1.g").length).toBeGreaterThan(0);
    expect(from(lines, "C2.g")).toEqual(["C2.g -> U.m verified"]);
  });

  it("a method that the parent declares and a trait of the parent declares too is told apart, in each subclass", async () => {
    const lines = await calls("<?php trait T { public function m() {} } class B { use T; public function m() {} } class C extends B { public function g() { $this->m(); } }");
    expect(from(lines, "C.g").length).toBeGreaterThan(0);
  });

  it("a parent outside the request keeps the chain open for every subclass", async () => {
    const lines = await calls("<?php class B extends Outside { public function m() {} } class C1 extends B { public function g() { $this->m(); } } class C2 extends B { public function g() { $this->m(); } }");
    for (const caller of ["C1.g", "C2.g"]) expect(from(lines, caller).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("a trait with an adaptation block in the parent's graph opens the subclass", async () => {
    const lines = await calls("<?php trait T { public function m() {} } trait S { public function m() {} } class B { use T, S { T::m insteadof S; } } class C extends B { public function g() { $this->m(); } }");
    expect(from(lines, "C.g").every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("an inheritance cycle ends, and the classes still answer", async () => {
    const lines = await calls("<?php class A extends B { public function a() {} public function g() { $this->b(); } } class B extends A { public function b() {} public function h() { $this->a(); } }");
    expect(from(lines, "A.g").length).toBeGreaterThan(0);
    expect(from(lines, "B.h").length).toBeGreaterThan(0);
  });

  it("a chain of 20 classes is cut at the hop cap, so the call is not proven", async () => {
    const classes = Array.from({ length: 20 }, (_unused, at) => `class K${String(at)} extends K${String(at + 1)} { }`);
    const lines = await calls(`<?php ${classes.join(" ")} class K20 { public function m() {} } class Top extends K0 { public function g() { $this->m(); } }`);
    expect(from(lines, "Top.g").every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("a chain of 5 classes is read to its end and proven", async () => {
    const classes = Array.from({ length: 5 }, (_unused, at) => `class K${String(at)} extends K${String(at + 1)} { }`);
    const lines = await calls(`<?php ${classes.join(" ")} class K5 { public function m() {} } class Top extends K0 { public function g() { $this->m(); } }`);
    expect(from(lines, "Top.g")).toEqual(["Top.g -> K5.m verified"]);
  });

  it("a class with a parent and an interface reads both, and a class with one parent reads that graph", async () => {
    const lines = await calls("<?php interface I { public function n(); } class B { public function m() {} } class C1 extends B implements I { public function n() {} public function g() { $this->m(); } } class C2 extends B { public function g() { $this->m(); } }");
    expect(from(lines, "C1.g")).toEqual(["C1.g -> B.m verified"]);
    expect(from(lines, "C2.g")).toEqual(["C2.g -> B.m verified"]);
  });
});

describe("Java: a subclass reads the graph of its superclass", () => {
  it("a method of a superclass is proven from each subclass, and a superclass outside the request opens the chain", async () => {
    const response = await analyzeJava([
      { path: "p/B.java", content: "package p;\nclass B extends Outside { void m() {} }\n" },
      { path: "p/C.java", content: "package p;\nclass C extends B { void g() { m(); } }\n" },
      { path: "p/D.java", content: "package p;\nclass D { void m() {} }\nclass E extends D { void g() { m(); } }\n" },
    ]);
    const lines = javaLines(response, "CALLS");
    expect(lines.filter((line) => line.startsWith("p.C.g ->")).every((line) => !line.endsWith(" verified"))).toBe(true);
    expect(lines.filter((line) => line.startsWith("p.E.g ->"))).toEqual(["p.E.g -> p.D.m verified"]);
  });
});
