/**
 * Signature identity. A method overrides an inherited one only when it has the same signature (JLS 8.4.2, 8.4.8.1), and two
 * parameter types are the same type only when each written type names the same type in the scope of its own declaration
 * (JLS 6.4.1, 6.5.5, 4.6): the text `Key` stands for different types in two declarations when a nested type hides the
 * inherited one or when the declarations lie in different packages, and the dims written after a parameter name belong to
 * its type (JLS 8.4.1, `String s[]`). A name the worker cannot show to be one type on both sides may be two, so the member is
 * a rival. A single static import shadows only the on-demand imports of the same signature (JLS 6.4.1, 7.5.3), so the others
 * compete with it (JLS 15.12.2.1).
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const SEVERAL = "several declarations of this name are visible; overriding is not modelled";
const UNSEEN = "an import whose target, or one of whose supertypes, is outside the request may supply this name";

type Reasoned = { edges: readonly { kind: string; ambiguity?: { reason: string } }[] };
const reasons = (response: Reasoned): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const kt = (files: Record<string, string>): Promise<KotlinResponse> =>
  kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })));

describe("Java: a parameter type with the same written name is the same type only where it names the same entry", () => {
  it("a nested Key of the subclass hides the inherited one", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public static class Key {}\n  public void put(Key k) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  public static class Key {}\n  public void put(Key k) {}\n  void go() { put(new Base.Key()); }\n}\n",
    });
    expect(javaLines(response, "CALLS").filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
    expect(reasons(response)).toContain(SEVERAL);
  });

  it("the same simple name in two packages", async () => {
    const response = await java({
      "a/Foo.java": "package a;\npublic class Foo {}\n",
      "a/Base.java": "package a;\npublic class Base {\n  public void hi(Foo f) {}\n}\n",
      "b/Foo.java": "package b;\npublic class Foo {}\n",
      "b/Sub.java": "package b;\npublic class Sub extends a.Base {\n  public void hi(Foo f) {}\n  void go() { hi(new a.Foo()); }\n}\n",
    });
    expect(javaLines(response, "CALLS").filter((line) => line.includes(".hi "))).toEqual(["b.Sub.go -> b.Sub.hi heuristic"]);
  });

  it("a parameter with dims after its name has an array type", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public void hi(String s) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  public void hi(String s[]) {}\n  void go() { hi(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi heuristic"]);
  });

  it("a type variable of the same name may have another bound", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base<T> {\n  public void hi(T t) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub<T extends Number> extends Base<T> {\n  public void hi(T t) {}\n  void go(T t) { hi(t); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Sub.hi heuristic"]);
  });

  it("the same type written in two ways (Key and Base.Key) is read to one entry in each scope, so the override is proven (JLS 6.5.5.2, 8.4.2)", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public static class Key {}\n  public void put(Key k) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  public void put(Base.Key k) {}\n  void go() { put(null); }\n}\n",
    });
    expect(javaLines(response, "CALLS").filter((line) => line.startsWith("p.Sub.go"))).toEqual(["p.Sub.go -> p.Sub.put verified"]);
  });

  it("control: the same java.lang name, the same declared type, the same imported type and arrays keep the override", async () => {
    const response = await java({
      "p/Item.java": "package p;\npublic class Item {}\n",
      "p/Base.java": "package p;\nimport java.util.List;\npublic class Base {\n  public void a(String s) {}\n  public void b(Item i) {}\n  public void c(List<String> l) {}\n  public void d(int[] n) {}\n  public void e(String... s) {}\n  public void f(java.util.Map m) {}\n}\n",
      "p/Sub.java":
        "package p;\nimport java.util.List;\npublic class Sub extends Base {\n  public void a(String s) {}\n  public void b(Item i) {}\n  public void c(List<String> l) {}\n  public void d(int n[]) {}\n  public void e(String... s) {}\n  public void f(java.util.Map m) {}\n  void go() { a(null); b(null); c(null); d(null); e(); f(null); }\n}\n",
    });
    expect(javaLines(response, "CALLS").filter((line) => line.startsWith("p.Sub.go"))).toEqual([
      "p.Sub.go -> p.Sub.a verified",
      "p.Sub.go -> p.Sub.b verified",
      "p.Sub.go -> p.Sub.c verified",
      "p.Sub.go -> p.Sub.d verified",
      "p.Sub.go -> p.Sub.e verified",
      "p.Sub.go -> p.Sub.f verified",
    ]);
  });
});

describe("Kotlin: the same written parameter type names the same entry or the member is a rival", () => {
  it("a nested Key of the subclass hides the inherited one", async () => {
    const response = await kt({
      "p/Base.kt": "package p\nopen class Base {\n  open class Key\n  open fun put(k: Key) {}\n}\n",
      "p/Sub.kt": "package p\nclass Sub : Base() {\n  class Key\n  fun put(k: Key) {}\n  fun go() {\n    put(Base.Key())\n  }\n}\n",
    });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Sub.go -> Method:p.Sub.put") || line.includes("Sub.go -> Method:p.Base.put"))).toEqual(["Method:p.Sub.go -> Method:p.Sub.put [heuristic]"]);
  });

  it("the same simple name in two packages", async () => {
    const response = await kt({
      "a/Foo.kt": "package a\nclass Foo\n",
      "a/Base.kt": "package a\nopen class Base {\n  open fun hi(f: Foo) {}\n}\n",
      "b/Foo.kt": "package b\nclass Foo\n",
      "b/Sub.kt": "package b\nclass Sub : a.Base() {\n  fun hi(f: Foo) {}\n  fun go() {\n    hi(Foo())\n  }\n}\n",
    });
    expect(kotlinLines(response, "CALLS").filter((line) => line.startsWith("Method:b.Sub.go -> Method:"))).toEqual(["Method:b.Sub.go -> Method:b.Sub.hi [heuristic]"]);
  });

  it("control: the same declared type and the same default type keep the override", async () => {
    const response = await kt({
      "p/Item.kt": "package p\nclass Item\n",
      "p/Base.kt": "package p\nopen class Base {\n  open fun a(s: String) {}\n  open fun b(i: Item) {}\n}\n",
      "p/Sub.kt": "package p\nclass Sub : Base() {\n  override fun a(s: String) {}\n  override fun b(i: Item) {}\n  fun go() {\n    a(\"x\")\n    b(Item())\n  }\n}\n",
    });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Sub.go -> Method:p.Sub."))).toEqual(["Method:p.Sub.go -> Method:p.Sub.a [verified]", "Method:p.Sub.go -> Method:p.Sub.b [verified]"]);
  });
});

describe("Java static imports: a single static import shadows only the on-demand imports of the same signature", () => {
  const A = "package q;\npublic class A {\n  public static void log(int x) {}\n}\n";
  const B = "package q;\npublic class B {\n  public static void log(String s) {}\n}\n";

  it("an on-demand overload of another signature competes with the single import", async () => {
    const response = await java({
      "q/A.java": A,
      "q/B.java": B,
      "r/C.java": "package r;\nimport static q.A.log;\nimport static q.B.*;\nclass C {\n  void go() { log(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.A.log heuristic"]);
    expect(reasons(response)).toEqual([SEVERAL]);
  });

  it("an on-demand import of a type outside the request may supply an overload", async () => {
    const response = await java({
      "q/A.java": A,
      "r/C.java": "package r;\nimport static q.A.log;\nimport static ext.Logs.*;\nclass C {\n  void go() { log(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.A.log heuristic"]);
    expect(reasons(response)).toEqual([UNSEEN]);
  });

  it("control: an on-demand method of the same signature is shadowed", async () => {
    const response = await java({
      "q/A.java": A,
      "q/B.java": "package q;\npublic class B {\n  public static void log(int y) {}\n}\n",
      "r/C.java": "package r;\nimport static q.A.log;\nimport static q.B.*;\nclass C {\n  void go() { log(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.A.log verified"]);
  });

  it("control: an on-demand method that takes another number of arguments is no competitor", async () => {
    const response = await java({
      "q/A.java": A,
      "q/B.java": "package q;\npublic class B {\n  public static void log(String s, int n) {}\n}\n",
      "r/C.java": "package r;\nimport static q.A.log;\nimport static q.B.*;\nclass C {\n  void go() { log(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.A.log verified"]);
  });
});
