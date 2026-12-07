/**
 * Applicability by type. Java and Kotlin pick the declaration of a call by the types of its arguments, which the worker does not
 * read, so a selection is proven only when no other declaration of that name that the call could select exists anywhere in the
 * search (JLS 15.12.1, 15.12.2; Kotlin specification, Overload resolution, Call without an explicit receiver: the first level
 * that holds an APPLICABLE callable binds, and a level whose candidates do not take the argument types is skipped). The search
 * of Kotlin covers every implicit receiver and its extensions, the explicit imports, the package, the star imports, the default
 * imports and the constructors of the classifiers of the name; the search of Java covers a single static import and the
 * on-demand imports, which bring in every accessible static member of the type, the inherited ones included (JLS 6.4.1, 7.5.4).
 * A call with no argument keeps its level. One test per level pair, in a class, a nested class, a companion and an object.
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
const OPEN = "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer";
const INCOMPLETE = "the request is incomplete; a closer declaration may be in a file that was not analyzed";

type Reasoned = { edges: readonly { kind: string; ambiguity?: { reason: string } }[] };
const reasons = (response: Reasoned): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const kt = (files: Record<string, string>, extra: Record<string, unknown> = {}): Promise<KotlinResponse> =>
  kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })), extra);

/** The CALLS lines whose caller contains `fragment`, without the calls that no declaration of the request answers. */
function from(response: KotlinResponse, fragment: string): string[] {
  return kotlinLines(response, "CALLS")
    .filter((line) => (line.split(" -> ")[0] as string).includes(fragment) && !line.endsWith("[unresolved]"))
    .map((line) => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, ""))
    .sort();
}
const lone = (lines: string[]): string => lines.map((line) => line.split(" -> ")[1]).join(" | ");

describe("Java: a single static import and an on-demand import of the same name", () => {
  const A = "package q;\npublic class A { public static void log(int x) {} }\n";
  const USER = (imports: string): string => `package r;\n${imports}\nclass C { void go() { log("x"); } }\n`;

  it("an overload inherited by the on-demand type competes with the single import", async () => {
    const response = await java({
      "q/A.java": A,
      "q/Base.java": "package q;\npublic class Base { public static void log(String s) {} }\n",
      "q/B.java": "package q;\npublic class B extends Base { public static void log(int x) {} }\n",
      "r/C.java": USER("import static q.A.log;\nimport static q.B.*;"),
    });
    expect(javaLines(response, "CALLS").filter((line) => line.includes(".log "))).toEqual(["r.C.go -> q.A.log heuristic"]);
    expect(reasons(response)).toContain(SEVERAL);
  });

  it("an on-demand type with a supertype outside the request may supply any signature", async () => {
    const response = await java({
      "q/A.java": A,
      "q/B.java": "package q;\npublic class B extends org.lib.Outside { public static void log(int x) {} }\n",
      "r/C.java": USER("import static q.A.log;\nimport static q.B.*;"),
    });
    expect(javaLines(response, "CALLS").filter((line) => line.includes(".log "))).toEqual(["r.C.go -> q.A.log heuristic"]);
    expect(reasons(response)).toContain(OPEN);
  });

  it("an on-demand type whose own overload has the signature of the single import shadows nothing else", async () => {
    const response = await java({
      "q/A.java": A,
      "q/B.java": "package q;\npublic class B { public static void log(int x) {} }\n",
      "r/C.java": USER("import static q.A.log;\nimport static q.B.*;").replace('log("x")', "log(1)"),
    });
    expect(javaLines(response, "CALLS").filter((line) => line.includes(".log "))).toEqual(["r.C.go -> q.A.log verified"]);
  });

  it("an inherited method of the same signature as the single import is shadowed too", async () => {
    const response = await java({
      "q/A.java": A,
      "q/Base.java": "package q;\npublic class Base { public static void log(int x) {} }\n",
      "q/B.java": "package q;\npublic class B extends Base { }\n",
      "r/C.java": USER("import static q.A.log;\nimport static q.B.*;").replace('log("x")', "log(1)"),
    });
    expect(javaLines(response, "CALLS").filter((line) => line.includes(".log "))).toEqual(["r.C.go -> q.A.log verified"]);
  });
});

describe("Kotlin: a farther level holds a declaration that takes the argument count", () => {
  it("a member and the function error of the default imports (kotlin.error)", async () => {
    const response = await kt({ "p/A.kt": 'package p\nclass C {\n  fun error(code: Int) {}\n  fun run() { error("x") }\n}\n' });
    expect(lone(from(response, "p.C.run"))).toBe("Method:p.C.error [heuristic]");
    expect(reasons(response)).toContain(UNSEEN);
  });

  it("a member println and the println of kotlin.io", async () => {
    const response = await kt({ "p/A.kt": 'package p\nclass C {\n  fun println(code: Int) {}\n  fun run() { println("x") }\n}\n' });
    expect(lone(from(response, "p.C.run"))).toBe("Method:p.C.println [heuristic]");
  });

  it("a member with a top-level function of the package", async () => {
    const response = await kt({
      "p/A.kt": 'package p\nfun foo(s: String) {}\nclass Outer {\n  fun foo(x: Int) {}\n  fun run() { foo("a") }\n}\n',
    });
    expect(lone(from(response, "p.Outer.run"))).toBe("Method:p.Outer.foo [heuristic]");
    expect(reasons(response)).toContain(SEVERAL);
  });

  it("an inner class with the function of its outer class", async () => {
    const response = await kt({
      "p/A.kt": 'package p\nclass Outer {\n  fun foo(s: String) {}\n  inner class I {\n    fun foo(x: Int) {}\n    fun run() { foo("a") }\n  }\n}\n',
    });
    expect(lone(from(response, "p.Outer.I.run"))).toBe("Method:p.Outer.I.foo [heuristic]");
  });

  it("a companion function with a top-level function", async () => {
    const response = await kt({
      "p/A.kt": 'package p\nfun foo(s: String) {}\nclass Outer {\n  companion object { fun foo(x: Int) {} }\n  fun run() { foo("a") }\n}\n',
    });
    expect(lone(from(response, "p.Outer.run"))).toBe("Method:p.Outer.Companion.foo [heuristic]");
  });

  it("an object member with a top-level function", async () => {
    const response = await kt({
      "p/A.kt": 'package p\nfun foo(s: String) {}\nobject O {\n  fun foo(x: Int) {}\n  fun run() { foo("a") }\n}\n',
    });
    expect(lone(from(response, "p.O.run"))).toBe("Method:p.O.foo [heuristic]");
  });

  it("an explicit import with a function of the package", async () => {
    const response = await kt({
      "q/F.kt": "package q\nfun foo(x: Int) {}\n",
      "p/F.kt": "package p\nfun foo(s: String) {}\n",
      "p/A.kt": 'package p\nimport q.foo\nfun run() { foo("a") }\n',
    });
    expect(lone(from(response, "p.run"))).toBe("Function:q.foo [heuristic]");
  });

  it("a function of the package with a star import", async () => {
    const response = await kt({
      "r/F.kt": "package r\nfun foo(s: String) {}\n",
      "p/F.kt": "package p\nfun foo(x: Int) {}\n",
      "p/A.kt": 'package p\nimport r.*\nfun run() { foo("a") }\n',
    });
    expect(lone(from(response, "p.run"))).toBe("Function:p.foo [heuristic]");
  });

  it("two star imports that both supply the name", async () => {
    const response = await kt({
      "r/F.kt": "package r\nfun foo(s: String) {}\n",
      "s/F.kt": "package s\nfun foo(x: Int) {}\n",
      "p/A.kt": 'package p\nimport r.*\nimport s.*\nfun run() { foo("a") }\n',
    });
    expect(from(response, "p.run").every((line) => line.endsWith("[heuristic]"))).toBe(true);
  });

  it("a package function with a star import of a package outside the request", async () => {
    const response = await kt({
      "p/F.kt": "package p\nfun foo(x: Int) {}\n",
      "p/A.kt": 'package p\nimport org.lib.*\nfun run() { foo("a") }\n',
    });
    expect(lone(from(response, "p.run"))).toBe("Function:p.foo [heuristic]");
    expect(reasons(response)).toContain(UNSEEN);
  });

  it("a package function with an explicit import outside the request", async () => {
    const response = await kt({
      "p/F.kt": "package p\nfun foo(x: Int) {}\n",
      "p/A.kt": 'package p\nimport org.lib.foo\nfun run() { foo("a") }\n',
    });
    expect(from(response, "p.run").every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("a member with a function of an incomplete request", async () => {
    const response = await kt({ "p/A.kt": "package p\nclass C {\n  fun foo(x: Int) {}\n  fun run() { foo(1) }\n}\n" }, { incomplete: true });
    expect(lone(from(response, "p.C.run"))).toBe("Method:p.C.foo [heuristic]");
    expect(reasons(response)).toContain(INCOMPLETE);
  });

  it("a class constructor and a star-imported constructor of the same name", async () => {
    const response = await kt({
      "r/Item.kt": "package r\nclass Item(s: String)\n",
      "p/Item.kt": "package p\nclass Item(x: Int)\n",
      "p/A.kt": 'package p\nimport r.*\nfun run() { Item("a") }\n',
    });
    expect(lone(from(response, "p.run"))).toBe("Method:p.Item.Item [heuristic]");
  });

  it("a nested class constructor and a star-imported constructor of the same name", async () => {
    const response = await kt({
      "r/Item.kt": "package r\nclass Item(s: String)\n",
      "p/A.kt": 'package p\nimport r.*\nclass Outer {\n  class Item(x: Int)\n  fun run() { Item("a") }\n}\n',
    });
    expect(lone(from(response, "p.Outer.run"))).toBe("Method:p.Outer.Item.Item [heuristic]");
  });

  it("two star imports of classes of the same name", async () => {
    const response = await kt({
      "q/Item.kt": "package q\nclass Item(x: Int)\n",
      "r/Item.kt": "package r\nclass Item(s: String)\n",
      "p/A.kt": 'package p\nimport q.*\nimport r.*\nfun run() { Item("a") }\n',
    });
    expect(from(response, "p.run").every((line) => line.endsWith("[heuristic]"))).toBe(true);
  });
});

describe("Kotlin: a classifier of the name takes the call at its level", () => {
  it("a pseudo-constructor function with its class in another file", async () => {
    const response = await kt({
      "p/FooFactory.kt": "package p\nfun Foo(s: String): Foo = Foo(s.toInt())\n",
      "p/Foo.kt": "package p\nclass Foo(val x: Int)\n",
    });
    expect(from(response, "p.Foo").every((line) => line.endsWith("[heuristic]"))).toBe(true);
    expect(from(response, "p.Foo").length).toBeGreaterThan(0);
  });

  it("a lower-case class of the package against a star-imported function", async () => {
    const response = await kt({
      "q/F.kt": "package q\nfun foo() {}\n",
      "p/C.kt": "package p\nclass foo\n",
      "p/A.kt": "package p\nimport q.*\nfun run() { foo() }\n",
    });
    expect(from(response, "p.run").every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("a type alias of the name against a star-imported function", async () => {
    const response = await kt({
      "q/F.kt": "package q\nfun foo() {}\n",
      "p/T.kt": "package p\nclass Real\ntypealias foo = Real\n",
      "p/A.kt": "package p\nimport q.*\nfun run() { foo() }\n",
    });
    expect(from(response, "p.run").every((line) => !line.endsWith("[verified]"))).toBe(true);
    expect(reasons(response)).toContain(UNSEEN);
  });
});

describe("Kotlin: a constructor is proven only where no receiver can have a member of the name", () => {
  it("a receiver with a supertype outside the request", async () => {
    const response = await kt({
      "p/A.kt": "package p\nimport lib.Base\nclass Item\nclass Outer : Base() {\n  fun run() { Item() }\n}\n",
    });
    expect(lone(from(response, "p.Outer.run"))).toBe("Class:p.Item [heuristic]");
    expect(reasons(response)).toContain(OPEN);
  });

  it("an incomplete request", async () => {
    const response = await kt({ "p/A.kt": "package p\nclass Item\nclass Outer {\n  fun run() { Item() }\n}\n" }, { incomplete: true });
    expect(lone(from(response, "p.Outer.run"))).toBe("Class:p.Item [heuristic]");
    expect(reasons(response)).toContain(INCOMPLETE);
  });

  it("control: a closed request keeps the constructor proven", async () => {
    const response = await kt({ "p/A.kt": "package p\nclass Item\nclass Outer {\n  fun run() { Item() }\n}\n" });
    expect(lone(from(response, "p.Outer.run"))).toBe("Class:p.Item [verified]");
  });
});

describe("Kotlin: what stays proven", () => {
  it("a call with no argument keeps its level", async () => {
    const response = await kt({ "p/A.kt": "package p\nfun foo() {}\nclass C {\n  fun foo() {}\n  fun run() { foo() }\n}\n" });
    expect(lone(from(response, "p.C.run"))).toBe("Method:p.C.foo [verified]");
  });

  it("the only declaration of the name", async () => {
    const response = await kt({ "p/A.kt": "package p\nclass C {\n  fun foo(x: Int) {}\n  fun run() { foo(1) }\n}\n" });
    expect(lone(from(response, "p.C.run"))).toBe("Method:p.C.foo [verified]");
  });

  it("a farther declaration of the same signature is overridden by the nearer one", async () => {
    const response = await kt({ "p/A.kt": "package p\nfun foo(x: Int) {}\nclass C {\n  fun foo(x: Int) {}\n  fun run() { foo(1) }\n}\n" });
    expect(lone(from(response, "p.C.run"))).toBe("Method:p.C.foo [verified]");
  });

  it("a function of the package with a star import of a package of the request that has no such name", async () => {
    const response = await kt({
      "r/F.kt": "package r\nfun other(s: String) {}\n",
      "p/F.kt": "package p\nfun foo(x: Int) {}\n",
      "p/A.kt": "package p\nimport r.*\nfun run() { foo(1) }\n",
    });
    expect(lone(from(response, "p.run"))).toBe("Function:p.foo [verified]");
  });
});
