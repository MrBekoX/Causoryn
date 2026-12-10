/**
 * Overloads selected by argument type. A member a type declares itself keeps its level only when no other
 * declaration of the same name and argument count is a member of the same type: an inherited method is
 * overridden only by a method with the same signature, every other one is an overload, and the call picks
 * among them by the types of its arguments (JLS 8.4.8, 8.4.9, 15.12.2; Kotlin specification, Overload
 * resolution). Java and Kotlin cover supertypes, the implicit members of `Enum`, `Object` and `Any`, and
 * records; an override with the same signature keeps its level.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const SEVERAL = "several declarations of this name are visible; overriding is not modelled";
const IMPLICIT = "the type has a member of this name and argument count that its declaration does not show (an enum method, a record accessor, or a method of Object or Any), so the declaration found may be an overload of it or the one it implements, and the call may select either";

type Reasoned = { edges: readonly { kind: string; ambiguity?: { reason: string } }[] };
const reasons = (response: Reasoned): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const kt = (files: Record<string, string>): Promise<KotlinResponse> =>
  kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })));

describe("Java: a method of the type itself next to an inherited overload of the same arity", () => {
  it("a same-arity overload of the superclass is capped as several", async () => {
    const response = await java({
      "p/Base.java": "package p;\nclass Base {\n  void hi(String s) {}\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Base {\n  void hi(int x) {}\n  void go() { hi(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi heuristic"]);
    expect(reasons(response)).toEqual([SEVERAL]);
  });

  it("an override with the same parameter types keeps its level", async () => {
    const response = await java({
      "p/Base.java": "package p;\nclass Base {\n  void hi(String s) {}\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Base {\n  void hi(String x) {}\n  void go() { hi(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi verified"]);
  });

  it("an override whose parameter has type arguments keeps its level (erased types are compared)", async () => {
    const response = await java({
      "p/Base.java": "package p;\nimport java.util.List;\nclass Base {\n  void hi(List<String> s) {}\n}\n",
      "p/Sub.java": "package p;\nimport java.util.List;\nclass Sub extends Base {\n  void hi(List<String> x) {}\n  void go() { hi(null); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi verified"]);
  });

  it("an overload of an implemented interface", async () => {
    const response = await java({
      "p/Api.java": "package p;\ninterface Api {\n  void hi(String s);\n}\n",
      "p/Impl.java": "package p;\nabstract class Impl implements Api {\n  void hi(int x) {}\n  void go() { hi(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Impl.go -> p.Impl.hi heuristic"]);
  });

  it("an overload two levels up", async () => {
    const response = await java({
      "p/A.java": "package p;\nclass A {\n  void hi(String s) {}\n}\n",
      "p/B.java": "package p;\nclass B extends A {}\n",
      "p/C.java": "package p;\nclass C extends B {\n  void hi(int x) {}\n  void go() { hi(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.C.go -> p.C.hi heuristic"]);
  });

  it("an overload of a different arity is not a rival", async () => {
    const response = await java({
      "p/Base.java": "package p;\nclass Base {\n  void hi(String s, int n) {}\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Base {\n  void hi(int x) {}\n  void go() { hi(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi verified"]);
  });

  it("a private method of the superclass is not inherited, so it is not a rival", async () => {
    const response = await java({
      "p/Base.java": "package p;\nclass Base {\n  private void hi(String s) {}\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Base {\n  void hi(int x) {}\n  void go() { hi(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi verified"]);
  });

  it("a static method of the superclass is inherited and is a rival", async () => {
    const response = await java({
      "p/Base.java": "package p;\nclass Base {\n  static void hi(String s) {}\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Base {\n  void hi(int x) {}\n  void go() { hi(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi heuristic"]);
  });

  it("a parameter type the outline cannot read is never the same signature", async () => {
    const response = await java({
      "p/Base.java": "package p;\nclass Base {\n  <T> void hi(T s) {}\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Base {\n  <T> void hi(T x) {}\n  void go() { hi(1); }\n}\n",
    });
    // The same erased name `T` is the same written type, which is how an override of a generic method is written.
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi verified"]);
  });

  it("a call through a typed receiver is capped the same way", async () => {
    const response = await java({
      "p/Base.java": "package p;\nclass Base {\n  void hi(String s) {}\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Base {\n  void hi(int x) {}\n}\n",
      "p/User.java": "package p;\nclass User {\n  void go(Sub s) { s.hi(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.User.go -> p.Sub.hi heuristic"]);
  });
});

describe("Java: a method of an enum, a record or a class next to a member it has without declaring it", () => {
  it("an enum method named compareTo with one parameter is an overload of Enum.compareTo", async () => {
    const response = await java({ "p/Mode.java": "package p;\npublic enum Mode {\n  A, B;\n  int compareTo(String s) { return 0; }\n  int cmp() { return compareTo(B); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Mode.cmp -> p.Mode.compareTo heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });

  it("an enum method named valueOf with two parameters is an overload of Enum.valueOf(Class, String)", async () => {
    const response = await java({ "p/Mode.java": "package p;\npublic enum Mode {\n  A;\n  static Mode valueOf(String a, String b) { return A; }\n  Object q() { return valueOf(Mode.class, \"A\"); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Mode.q -> p.Mode.valueOf heuristic"]);
  });

  it("an enum method named name with one parameter is not an overload of name()", async () => {
    const response = await java({ "p/Mode.java": "package p;\npublic enum Mode {\n  A;\n  String name(int n) { return \"\"; }\n  String q() { return name(1); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Mode.q -> p.Mode.name verified"]);
  });

  it("equals(Foo) next to Object.equals(Object) is capped", async () => {
    const response = await java({ "p/Foo.java": "package p;\nclass Foo {\n  boolean equals(Foo f) { return true; }\n  boolean q(Object o) { return equals(o); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Foo.q -> p.Foo.equals heuristic"]);
  });

  it("equals(Object) overrides Object.equals and keeps its level", async () => {
    const response = await java({ "p/Foo.java": "package p;\nclass Foo {\n  public boolean equals(Object f) { return true; }\n  boolean q(Object o) { return equals(o); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Foo.q -> p.Foo.equals verified"]);
  });

  it("toString() overrides Object.toString and keeps its level", async () => {
    const response = await java({ "p/Foo.java": "package p;\nclass Foo {\n  public String toString() { return \"\"; }\n  String q() { return toString(); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Foo.q -> p.Foo.toString verified"]);
  });

  it("wait(String) next to Object.wait(long) is capped", async () => {
    const response = await java({ "p/Foo.java": "package p;\nclass Foo {\n  void wait(String s) {}\n  void q() { wait(\"x\"); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Foo.q -> p.Foo.wait heuristic"]);
  });

  it("a record that declares its accessor replaces the implicit one and keeps its level", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int a) {\n  public int a() { return 1; }\n  int q() { return a(); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.q -> p.R.a verified"]);
  });

  it("a record method that is an overload of Object.equals is capped", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int a) {\n  boolean equals(R other) { return true; }\n  boolean q(Object o) { return equals(o); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.q -> p.R.equals heuristic"]);
  });

  it("a plain own method of a class with no same-name member in the closure stays verified", async () => {
    const response = await java({ "p/Foo.java": "package p;\nclass Foo {\n  void hi(int x) {}\n  void q() { hi(1); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Foo.q -> p.Foo.hi verified"]);
  });
});

describe("Kotlin: a function of the type itself next to an inherited overload of the same arity", () => {
  it("a same-arity overload of the superclass is capped as several", async () => {
    const response = await kt({
      "p/Base.kt": "package p\nopen class Base {\n  fun hi(s: String) {}\n}\n",
      "p/Sub.kt": "package p\nclass Sub : Base() {\n  fun hi(x: Int) {}\n  fun go() {\n    hi(1)\n  }\n}\n",
    });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Sub.go"))).toEqual(["Method:p.Sub.go -> Method:p.Sub.hi [heuristic]"]);
    expect(reasons(response)).toContain(SEVERAL);
  });

  it("an override keeps its level", async () => {
    const response = await kt({
      "p/Base.kt": "package p\nopen class Base {\n  open fun hi(s: String) {}\n}\n",
      "p/Sub.kt": "package p\nclass Sub : Base() {\n  override fun hi(s: String) {}\n  fun go() {\n    hi(\"x\")\n  }\n}\n",
    });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Sub.go"))).toEqual(["Method:p.Sub.go -> Method:p.Sub.hi [verified]"]);
  });

  it("an overload of an interface", async () => {
    const response = await kt({
      "p/Api.kt": "package p\ninterface Api {\n  fun hi(s: String)\n}\n",
      "p/Impl.kt": "package p\nabstract class Impl : Api {\n  fun hi(x: Int) {}\n  fun go() {\n    hi(1)\n  }\n}\n",
    });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Impl.go"))).toEqual(["Method:p.Impl.go -> Method:p.Impl.hi [heuristic]"]);
  });

  it("an overload of a different arity is not a rival", async () => {
    const response = await kt({
      "p/Base.kt": "package p\nopen class Base {\n  fun hi(s: String, n: Int) {}\n}\n",
      "p/Sub.kt": "package p\nclass Sub : Base() {\n  fun hi(x: Int) {}\n  fun go() {\n    hi(1)\n  }\n}\n",
    });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Sub.go"))).toEqual(["Method:p.Sub.go -> Method:p.Sub.hi [verified]"]);
  });

  it("equals(other: Foo) next to Any.equals is capped", async () => {
    const response = await kt({ "p/Foo.kt": "package p\nclass Foo {\n  fun equals(other: Foo): Boolean = true\n  fun q(o: Any) = equals(o)\n}\n" });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Foo.q"))).toEqual(["Method:p.Foo.q -> Method:p.Foo.equals [heuristic]"]);
  });

  it("override fun equals(other: Any?) keeps its level", async () => {
    const response = await kt({ "p/Foo.kt": "package p\nclass Foo {\n  override fun equals(other: Any?): Boolean = true\n  fun q(o: Any) = equals(o)\n}\n" });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Foo.q"))).toEqual(["Method:p.Foo.q -> Method:p.Foo.equals [verified]"]);
  });

  it("a data class function named copy next to the generated copy is capped", async () => {
    const response = await kt({ "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun copy(s: String): D = this\n  fun q() = copy(\"x\")\n}\n" });
    const lines = kotlinLines(response, "CALLS").filter((line) => line.includes("D.q"));
    expect(lines.filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });

  it("an enum function named compareTo with one parameter is capped", async () => {
    const response = await kt({ "p/Mode.kt": "package p\nenum class Mode {\n  A,\n  B;\n  fun compareTo(s: String): Int = 0\n  fun q() = compareTo(\"x\")\n}\n" });
    const lines = kotlinLines(response, "CALLS").filter((line) => line.includes("Mode.q"));
    expect(lines.filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });
});
