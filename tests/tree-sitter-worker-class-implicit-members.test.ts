/**
 * The members a type has without declaring them, and the declarations that overload them. Every class has the methods
 * of `Object` (JLS 4.3.2, 8.4.8; interfaces JLS 9.2) and every Kotlin class those of `Any` (Kotlin specification, Built-in
 * types, `kotlin.Any`; https://kotlinlang.org/api/core/kotlin-stdlib/kotlin/-any/), so a method that has the name and
 * argument count of one of them but another signature is an overload of it, and the call picks one by the types of its
 * arguments (JLS 15.12.2): whichever level of the supertype graph the declaration is found at. A Kotlin enum class is a
 * `kotlin.Enum`, which on the JVM also has `clone` (https://kotlinlang.org/api/core/kotlin-stdlib/kotlin/-enum/; the
 * `java.lang.Enum` it maps to: https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Enum.html).
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const IMPLICIT =
  "the type has a member of this name and argument count that its declaration does not show (an enum method, a record accessor, or a method of Object or Any), so the declaration found may be an overload of it or the one it implements, and the call may select either";

type Reasoned = { edges: readonly { kind: string; ambiguity?: { reason: string } }[] };
const reasons = (response: Reasoned): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const kt = (files: Record<string, string>): Promise<KotlinResponse> =>
  kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })));

describe("Java: a method inherited from the request that overloads a method of Object is not proven", () => {
  it("equals(Base) of the superclass, called as equals(o) and this.equals(o)", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public boolean equals(Base other) { return true; }\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  boolean same(Object o) { return equals(o); }\n  boolean same2(Object o) { return this.equals(o); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.same -> p.Base.equals heuristic", "p.Sub.same2 -> p.Base.equals heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT, IMPLICIT]);
  });

  it("wait(String) of the superclass, called as wait(5L)", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public void wait(String s) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  void go() throws Exception { wait(5L); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.go -> p.Base.wait heuristic"]);
  });

  it("super.equals(o) reaches the same overload", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public boolean equals(Base other) { return true; }\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  boolean same(Object o) { return super.equals(o); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.same -> p.Base.equals heuristic"]);
  });

  it("an interface method that overloads equals, reached through the implementing class", async () => {
    const response = await java({
      "p/Api.java": "package p;\npublic interface Api {\n  boolean equals(Api other);\n}\n",
      "p/Impl.java": "package p;\npublic abstract class Impl implements Api {\n  boolean same(Object o) { return equals(o); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Impl.same -> p.Api.equals heuristic"]);
  });

  it("a declaration three levels up", async () => {
    const response = await java({
      "p/A.java": "package p;\npublic class A {\n  public String toString(int radix) { return \"\"; }\n  public boolean equals(A other) { return true; }\n}\n",
      "p/B.java": "package p;\npublic class B extends A {}\n",
      "p/C.java": "package p;\npublic class C extends B {\n  boolean same(Object o) { return equals(o); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.C.same -> p.A.equals heuristic"]);
  });

  it("control: equals(Object) of the superclass replaces the method of Object and keeps its level", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  @Override public boolean equals(Object other) { return true; }\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  boolean same(Object o) { return equals(o); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.same -> p.Base.equals verified"]);
  });

  it("control: a method that shares no argument count with a method of Object keeps its level", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public boolean equals(Base a, Base b) { return true; }\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  boolean same(Base a) { return equals(a, a); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Sub.same -> p.Base.equals verified"]);
  });
});

describe("the reason of an overload of an implicit member names Object, Any and the enum or record members", () => {
  it("a method of the type itself that overloads equals", async () => {
    const response = await java({ "p/Foo.java": "package p;\nclass Foo {\n  boolean equals(Foo f) { return true; }\n  boolean t(Object o) { return equals(o); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Foo.t -> p.Foo.equals heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });

  it("an enum method that overloads compareTo keeps the same reason", async () => {
    const response = await java({ "p/Mode.java": "package p;\npublic enum Mode {\n  A, B;\n  int compareTo(String s) { return 0; }\n  int cmp() { return compareTo(B); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Mode.cmp -> p.Mode.compareTo heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });
});

describe("Kotlin: the members of Any overloaded by a declaration at any level, and the members of kotlin.Enum", () => {
  it("equals(Base) of the superclass, called as equals(o)", async () => {
    const response = await kt({
      "p/Base.kt": "package p\nopen class Base {\n  fun equals(other: Base): Boolean = true\n}\n",
      "p/Sub.kt": "package p\nclass Sub : Base() {\n  fun same(o: Any): Boolean {\n    return equals(o)\n  }\n}\n",
    });
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("Sub.same"))).toEqual(["Method:p.Sub.same -> Method:p.Base.equals [heuristic]"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });

  it("an enum class has clone, so a top-level clone() is not what an enum method calls", async () => {
    const response = await kt({ "p/Mode.kt": "package p\nfun clone(): String = \"\"\nenum class Mode {\n  A;\n  fun c(): Any = clone()\n}\n" });
    expect(kotlinLines(response, "CALLS")).toEqual(["Method:p.Mode.c -> UnknownExternal:clone [unresolved]"]);
  });

  it("control: a class that is not an enum has no clone, so the top-level function binds", async () => {
    const response = await kt({ "p/Plain.kt": "package p\nfun clone(): String = \"\"\nclass Plain {\n  fun c(): Any = clone()\n}\n" });
    expect(kotlinLines(response, "CALLS")).toEqual(["Method:p.Plain.c -> Function:p.clone [verified]"]);
  });

  it("control: name, ordinal and compareTo of the enum are implicit too", async () => {
    const response = await kt({ "p/Mode.kt": "package p\nfun name(): String = \"\"\nfun ordinal(): Int = 0\nenum class Mode {\n  A;\n  fun n(): Any = name()\n  fun o(): Any = ordinal()\n}\n" });
    expect(kotlinLines(response, "CALLS")).toEqual(["Method:p.Mode.n -> UnknownExternal:name [unresolved]", "Method:p.Mode.o -> UnknownExternal:ordinal [unresolved]"]);
  });
});
