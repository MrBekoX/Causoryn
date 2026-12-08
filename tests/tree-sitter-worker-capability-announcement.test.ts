/**
 * What a worker announces as unsupported matches what its code does: a construct that the code models (it has an edge, verified or capped with a reason) is not on the list,
 * and a construct that is on the list gets no verified edge. Each probe reads one entry of the list of its language and runs a source that uses the construct.
 */
import { describe, expect, it } from "vitest";
import { JAVA_UNSUPPORTED_CONSTRUCTS } from "../adapters/jvm-php/src/worker/java/outline.js";
import { KOTLIN_UNSUPPORTED_CONSTRUCTS } from "../adapters/jvm-php/src/worker/kotlin/outline.js";
import { PHP_SUPPORT } from "../adapters/jvm-php/src/worker/php/outline.js";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const BS = String.fromCharCode(92);
const PHP_UNSUPPORTED = PHP_SUPPORT.unsupportedConstructs;
const calls = (response: BuiltResponse, caller: string): string[] =>
  response.edges
    .filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === caller)
    .map((edge) => `${edge.to.qualifiedName} ${edge.resolution}`)
    .sort();
const anyEdgeFrom = (response: BuiltResponse, kinds: readonly string[], prefix: string): boolean => response.edges.some((edge) => kinds.includes(edge.kind) && edge.from.qualifiedName.startsWith(prefix));

describe("Kotlin: the announced list", () => {
  it("does not announce what the worker models: a call on a companion object across files is verified", async () => {
    expect(KOTLIN_UNSUPPORTED_CONSTRUCTS).not.toContain("companion-member-calls-across-files");
    const { response } = await measureWork("kotlin", [
      { path: "src/main/kotlin/p/A.kt", content: lines("package p", "class A {", "    companion object {", "        fun make() {}", "    }", "}") },
      { path: "src/main/kotlin/p/C.kt", content: lines("package p", "class C {", "    fun f() {", "        A.make()", "    }", "}") },
    ]);
    expect(calls(response, "p.C.f")).toEqual(["p.A.Companion.make verified"]);
  });

  it("announces what it does not model: type inference (a call on a value of an inferred type is not verified) and calls in the accessor of a property", async () => {
    expect(KOTLIN_UNSUPPORTED_CONSTRUCTS).toContain("kotlin-type-inference");
    expect(KOTLIN_UNSUPPORTED_CONSTRUCTS).toContain("calls-in-property-accessors-and-object-initializers");
    const { response } = await measureWork("kotlin", [
      { path: "src/main/kotlin/p/B.kt", content: lines("package p", "class B {", "    fun m() {}", "    companion object {", "        fun f() = 1", "        fun make() = B()", "    }", "}") },
      { path: "src/main/kotlin/p/A.kt", content: lines("package p", "class A {", "    fun viaCall() {", "        val b = B.make()", "        b.m()", "    }", "    val x: Int", "        get() = B.f()", "}", "object O {", "    val z = B.f()", "}") },
    ]);
    expect(calls(response, "p.A.viaCall").filter((entry) => entry.startsWith("p.B.m"))).toEqual([]);
    expect(anyEdgeFrom(response, ["CALLS"], "p.A.x")).toBe(false);
    expect(anyEdgeFrom(response, ["CALLS"], "p.O")).toBe(false);
  });
});

describe("PHP: the announced list", () => {
  it("does not announce what the worker models: a call that reaches __call or __callStatic is an edge to the magic method", async () => {
    expect(PHP_UNSUPPORTED).not.toContain("magic-call-and-callstatic");
    const { response } = await measureWork("php", [
      {
        path: "src/a.php",
        content: lines(
          "<?php",
          "class B { public function __call($n, $a) {} public static function __callStatic($n, $a) {} }",
          "class A { public function f(B $b) { $b->nothing(); B::nothingStatic(); } }",
        ),
      },
    ]);
    expect(calls(response, "A.f")).toEqual(["B.__call heuristic", "B.__callStatic heuristic"]);
  });

  it("announces what it does not model: a variable or qualified function name, a variable of an inferred type, calls outside a body", async () => {
    for (const name of ["variable-function-and-method-names", "qualified-function-calls", "calls-outside-function-and-method-bodies", "local-variable-type-inference"]) expect(PHP_UNSUPPORTED).toContain(name);
    const { response } = await measureWork("php", [
      {
        path: "src/a.php",
        content: lines(
          "<?php",
          "namespace N;",
          "function helper() {}",
          "class B { public function m() {} }",
          `class A { public function f() { $b = new B(); $b->m(); ${BS}N${BS}helper(); $name = 'helper'; $name(); } }`,
          "helper();",
        ),
      },
    ]);
    expect(calls(response, "N\\A.f").filter((entry) => entry.endsWith("verified") && !entry.startsWith("N\\B "))).toEqual([]);
    expect(calls(response, "N\\A.f").filter((entry) => entry.startsWith("N\\B.m"))).toEqual([]);
    expect(response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.kind === "File")).toEqual([]);
  });
});

describe("Java: the announced list", () => {
  it("announces what it does not model: var, field initializers, initializer blocks, enum constant arguments and JUnit 3 naming", async () => {
    expect(JAVA_UNSUPPORTED_CONSTRUCTS.join("\n")).toContain("local-variable-type-inference");
    expect(JAVA_UNSUPPORTED_CONSTRUCTS.join("\n")).toContain("calls-outside-method-and-constructor-bodies");
    expect(JAVA_UNSUPPORTED_CONSTRUCTS.join("\n")).toContain("junit3-naming-convention-tests");
    const { response } = await measureWork("java", [
      {
        path: "p/A.java",
        content: lines(
          "package p;",
          "class B { void m() {} static int f() { return 1; } }",
          "class A extends junit.framework.TestCase {",
          "  int x = B.f();",
          "  static { B.f(); }",
          "  void viaVar() { var b = new B(); b.m(); }",
          "  public void testSomething() { B.f(); }",
          "}",
          "enum E { X(B.f()); E(int a) {} }",
        ),
      },
    ]);
    expect(calls(response, "p.A.viaVar").filter((entry) => entry.startsWith("p.B.m"))).toEqual([]);
    expect(response.edges.filter((edge) => edge.kind === "TESTS")).toEqual([]);
    expect(response.edges.filter((edge) => edge.kind === "CALLS" && (edge.from.qualifiedName === "p.A" || edge.from.qualifiedName.startsWith("p.E"))).map((edge) => edge.to.qualifiedName)).toEqual([]);
  });

  it("does not announce what it models: a call through a typed variable, a qualified super and an enclosing instance are edges", async () => {
    expect(JAVA_UNSUPPORTED_CONSTRUCTS.join("\n")).not.toContain("qualified");
    const { response } = await measureWork("java", [
      {
        path: "p/A.java",
        content: lines("package p;", "class B { void m() {} }", "class A extends B {", "  void foo() {}", "  class In { void run() { A.this.foo(); A.super.m(); B b = new B(); b.m(); } }", "}"),
      },
    ]);
    expect(calls(response, "p.A.In.run")).toEqual(["p.A.foo heuristic", "p.B verified", "p.B.m heuristic"]);
  });
});
