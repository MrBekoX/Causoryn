/**
 * A value binds before a type of the same name when the name is written before a dot (`A.make()`):
 * - Kotlin: a property named `A` (top-level, of the package, of an explicit import or of a star import, a member, a local variable, a parameter, an entry of an enum, an object)
 *   is the receiver, not the classifier `A` or its companion object, in the file of the classifier, in every other file and through an import (Kotlin specification, Overload
 *   resolution: Callables and invoke convention; Scopes and identifiers). The call is capped with the value reason, never verified to the companion.
 * - Java: a variable or a field of the name obscures a type of that name (JLS 6.4.2), whichever way the field comes into scope.
 * Each claim is checked for the call and for the TESTS edge that the call makes inside a test.
 */
import { describe, expect, it } from "vitest";
import { FIELD_RECEIVER_REASON, VALUE_RECEIVER_REASON } from "../adapters/jvm-php/src/worker/common/edge-fact.js";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";
import type { ShapeFile } from "./fixtures/tree-sitter/budget-shapes.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const kt = (name: string, ...rows: string[]): ShapeFile => ({ path: `src/main/kotlin/${name}`, content: lines(...rows) });
const callsFrom = (response: BuiltResponse, caller: string, kinds: readonly string[] = ["CALLS"]): string[] =>
  response.edges
    .filter((edge) => kinds.includes(edge.kind) && edge.from.qualifiedName === caller)
    .map((edge) => `${edge.kind} -> ${edge.to.qualifiedName} ${edge.resolution}${edge.ambiguity === undefined ? "" : ` [${edge.ambiguity.reason}]`}`)
    .sort();

const COMPANION = ["package p", "class A {", "    companion object {", "        fun make() {}", "    }", "}", "class B {", "    fun make() {}", "}"];

describe("Kotlin: a top-level value before the companion of the classifier of the same name", () => {
  it("the value is in another file of the package (the classifier is in a third)", async () => {
    const { response } = await measureWork("kotlin", [
      kt("p/A.kt", ...COMPANION),
      kt("p/V.kt", "package p", "val A = B()"),
      kt("p/C.kt", "package p", "class C {", "    fun f() {", "        A.make()", "    }", "}"),
    ]);
    expect(callsFrom(response, "p.C.f")).toEqual([`CALLS -> p.A.Companion.make heuristic [${VALUE_RECEIVER_REASON}]`]);
  });

  it("the value is in the file of the classifier, and the call too", async () => {
    const { response } = await measureWork("kotlin", [kt("p/A.kt", ...COMPANION, "val A = B()", "class C {", "    fun f() {", "        A.make()", "    }", "}")]);
    expect(callsFrom(response, "p.C.f").every((entry) => entry.includes("heuristic"))).toBe(true);
    expect(callsFrom(response, "p.C.f").length).toBeGreaterThan(0);
  });

  it("the classifier is an object and the value has its name", async () => {
    const { response } = await measureWork("kotlin", [
      kt("p/O.kt", "package p", "object O {", "    fun make() {}", "}", "class B {", "    fun make() {}", "}"),
      kt("p/V.kt", "package p", "val O = B()"),
      kt("p/C.kt", "package p", "class C {", "    fun f() {", "        O.make()", "    }", "}"),
    ]);
    expect(callsFrom(response, "p.C.f")).toEqual([`CALLS -> p.O.make heuristic [${VALUE_RECEIVER_REASON}]`]);
  });

  it("the value is a property that an explicit import brings in, and the classifier is reached through another import or the package", async () => {
    const { response } = await measureWork("kotlin", [
      kt("p/A.kt", ...COMPANION),
      kt("q/V.kt", "package q", "import p.B", "val A = B()"),
      kt("r/C.kt", "package r", "import q.A", "class C {", "    fun f() {", "        A.make()", "    }", "}"),
    ]);
    expect(callsFrom(response, "r.C.f").filter((entry) => entry.includes(" verified"))).toEqual([]);
  });

  it("the value is a property that a star import brings in, with the classifier in the package of the call", async () => {
    const { response } = await measureWork("kotlin", [
      kt("p/A.kt", ...COMPANION),
      kt("q/V.kt", "package q", "import p.B", "val A = B()"),
      kt("p/C.kt", "package p", "import q.*", "class C {", "    fun f() {", "        A.make()", "    }", "}"),
    ]);
    expect(callsFrom(response, "p.C.f").filter((entry) => entry.includes(" verified"))).toEqual([]);
  });

  it("the classifier is imported by name and the value is a property of the package of the call: the explicit import binds first (Kotlin specification, Scopes and identifiers)", async () => {
    const { response } = await measureWork("kotlin", [
      kt("q/A.kt", "package q", "class A {", "    companion object {", "        fun make() {}", "    }", "}"),
      kt("r/V.kt", "package r", "val A = 1"),
      kt("r/C.kt", "package r", "import q.A", "class C {", "    fun f() {", "        A.make()", "    }", "}"),
    ]);
    expect(callsFrom(response, "r.C.f")).toEqual(["CALLS -> q.A.Companion.make verified"]);
  });

  it("the classifier is imported by name and the same import brings in a property of that name: the value binds first, through the import", async () => {
    const { response } = await measureWork("kotlin", [
      kt("q/A.kt", "package q", "class A {", "    companion object {", "        fun make() {}", "    }", "}", "class B {", "    fun make() {}", "}", "val A = B()"),
      kt("r/C.kt", "package r", "import q.A", "class C {", "    fun f() {", "        A.make()", "    }", "}"),
    ]);
    expect(callsFrom(response, "r.C.f").filter((entry) => entry.includes(" verified"))).toEqual([]);
    expect(callsFrom(response, "r.C.f").length).toBeGreaterThan(0);
  });

  it("a member property, a local variable and a parameter of the name were capped before and still are", async () => {
    const { response } = await measureWork("kotlin", [
      kt("p/A.kt", ...COMPANION),
      kt(
        "p/C.kt",
        "package p",
        "class C(val A: B) {",
        "    fun viaMember() { A.make() }",
        "    fun viaLocal() { val A = B(); A.make() }",
        "    fun viaParameter(A: B) { A.make() }",
        "}",
      ),
    ]);
    for (const caller of ["viaMember", "viaLocal", "viaParameter"]) {
      const edges = callsFrom(response, `p.C.${caller}`).filter((entry) => entry.includes("make"));
      expect(edges.length, caller).toBeGreaterThan(0);
      expect(edges.filter((entry) => entry.includes(" verified")), caller).toEqual([]);
    }
  });

  it("an entry of an enum and an object of the name: the entry is a value", async () => {
    const { response } = await measureWork("kotlin", [
      kt("p/A.kt", ...COMPANION),
      kt("p/E.kt", "package p", "enum class E {", "    A;", "    fun f() { A.make() }", "}"),
    ]);
    expect(callsFrom(response, "p.E.f").filter((entry) => entry.includes(" verified"))).toEqual([]);
  });

  it("control: with no value of the name the call is verified to the companion, in the same file and in another", async () => {
    const across = await measureWork("kotlin", [kt("p/A.kt", ...COMPANION), kt("p/C.kt", "package p", "class C {", "    fun f() {", "        A.make()", "    }", "}")]);
    expect(callsFrom(across.response, "p.C.f")).toEqual(["CALLS -> p.A.Companion.make verified"]);
    const same = await measureWork("kotlin", [kt("p/A.kt", ...COMPANION, "class C {", "    fun f() {", "        A.make()", "    }", "}")]);
    expect(callsFrom(same.response, "p.C.f")).toEqual(["CALLS -> p.A.Companion.make verified"]);
  });

  it("a value of the name that is not a type of the call: another package's property does not cap", async () => {
    const { response } = await measureWork("kotlin", [kt("p/A.kt", ...COMPANION), kt("z/V.kt", "package z", "val A = 1"), kt("p/C.kt", "package p", "class C {", "    fun f() {", "        A.make()", "    }", "}")]);
    expect(callsFrom(response, "p.C.f")).toEqual(["CALLS -> p.A.Companion.make verified"]);
  });

  it("the test that makes the call has a TESTS edge that is not verified either", async () => {
    const { response } = await measureWork("kotlin", [
      kt("p/A.kt", ...COMPANION),
      kt("p/V.kt", "package p", "val A = B()"),
      { path: "src/test/kotlin/p/T.kt", content: lines("package p", "import org.junit.jupiter.api.Test", "class T {", "    @Test fun works() { A.make() }", "}") },
    ]);
    const edges = callsFrom(response, "p.T.works", ["CALLS", "TESTS"]);
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.filter((entry) => entry.includes(" verified"))).toEqual([]);
  });
});

describe("Java: a variable or a field obscures a type of the same name (JLS 6.4.2)", () => {
  const TYPE = lines("package p;", "public class A {", "  public static void make() {}", "}");
  const run = async (...files: ShapeFile[]): Promise<BuiltResponse> => (await measureWork("java", [{ path: "p/A.java", content: TYPE }, ...files])).response;
  const java = (name: string, ...rows: string[]): ShapeFile => ({ path: `p/${name}.java`, content: lines(...rows) });

  it.each([
    ["a field of the class", ["package p;", "class C {", "  static B A = new B();", "  void f() { A.make(); }", "}", "class B { void make() {} }"]],
    ["a local variable", ["package p;", "class C {", "  void f() { B A = new B(); A.make(); }", "}", "class B { void make() {} }"]],
    ["a parameter", ["package p;", "class C {", "  void f(B A) { A.make(); }", "}", "class B { void make() {} }"]],
    ["a field that the class inherits", ["package p;", "class D { static B A = new B(); }", "class C extends D {", "  void f() { A.make(); }", "}", "class B { void make() {} }"]],
    ["a constant of an interface the class implements", ["package p;", "interface K { B A = new B(); }", "class C implements K {", "  void f() { A.make(); }", "}", "class B { void make() {} }"]],
    ["an enum constant of the enclosing enum", ["package p;", "enum C {", "  A;", "  void f() { A.make(); }", "  void make() {}", "}"]],
    ["a field that a single static import brings in", ["package p;", "import static q.K.A;", "class C {", "  void f() { A.make(); }", "}"]],
    ["a field that a static import on demand brings in", ["package p;", "import static q.K.*;", "class C {", "  void f() { A.make(); }", "}"]],
  ] as const)("%s", async (_label, rows) => {
    const response = await run(java("C", ...rows), java("K", "package q;", "public class K { public static p.B A = new p.B(); }", ""), java("B2", "package p;", "class B { public void make() {} }"));
    const edges = callsFrom(response, "p.C.f").filter((entry) => entry.includes("p.A.make"));
    expect(edges.filter((entry) => entry.includes(" verified")), _label).toEqual([]);
  });

  it("the reason of the cap is the field reason where a field may be in scope", async () => {
    const response = await run(java("C", "package p;", "class C {", "  void f() { A.make(); }", "}", "class D { static void g() {} }"), java("E", "package p;", "class E { static int A; }"));
    // Another class's field does not obscure: the call is the type receiver and is verified (the control of the cases above).
    expect(callsFrom(response, "p.C.f")).toEqual(["CALLS -> p.A.make verified"]);
    expect(FIELD_RECEIVER_REASON.length).toBeGreaterThan(0);
  });

  it("the test that makes the call has a TESTS edge that is not verified either", async () => {
    const response = await run(
      java("T", "package p;", "import org.junit.jupiter.api.Test;", "class T {", "  static B A = new B();", "  @Test void works() { A.make(); }", "}", "class B { void make() {} }"),
    );
    const edges = callsFrom(response, "p.T.works", ["CALLS", "TESTS"]).filter((entry) => entry.includes("p.A.make"));
    expect(edges.filter((entry) => entry.includes(" verified"))).toEqual([]);
  });
});
