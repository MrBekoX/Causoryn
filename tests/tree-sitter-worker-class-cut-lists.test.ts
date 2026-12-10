/**
 * A list that a reader cut is unknown, never a value.
 *
 * A reader keeps at most N children of a list (parameters, type parameters, members). When a list has more, what it reads is a prefix, not the declaration: the arity, the type
 * parameters that may shadow a classifier, the members of a body and the parameters in scope are unknown. An unknown part is a state that reaches every fact (a call, a type, a
 * route, a test): the file is unreadable (`OutlineFile.unreadable`), so every call of it is capped, every type of it is open and every name it declares is an unread name. It is never
 * a concrete value such as `minArity: 0` ("takes any number of arguments"), which a resolution takes as proof.
 *
 * Kotlin specification, Overload resolution, "Call without an explicit receiver": a level that has no applicable candidate is skipped and the next level is tried, so a member that needs
 * an argument is not a candidate of `f()` and the call binds the top-level function (not checked with kotlinc). JLS 6.4.1: a type variable shadows a type of the same name in its scope.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const kotlinCalls = async (files: Record<string, string>, caller: string): Promise<string[]> => {
  const response = await kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path, content })));
  const all = kotlinLines(response, "CALLS");
  return all.filter((line) => line.includes(`:${caller} ->`));
};
const javaCalls = async (files: Record<string, string>, caller: string): Promise<string[]> => {
  const all = javaLines(await analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content }))), "CALLS");
  return all.filter((line) => line.startsWith(`${caller} ->`));
};
const phpCalls = async (files: Record<string, string>, caller: string): Promise<string[]> => {
  const all = phpLines(await analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content }))), "CALLS");
  return all.filter((line) => line.startsWith(`${caller} ->`));
};
const verified = (found: readonly string[]): string[] => found.filter((line) => line.endsWith("verified") || line.endsWith("[verified]"));
const range = (count: number, make: (at: number) => string): string => Array.from({ length: count }, (_unused, at) => make(at)).join(", ");

describe("Kotlin: a parameter list cut at the reader's bound is unknown", () => {
  // 207 annotated parameters: each has an annotation, so the list has more children than the reader keeps. The first is required, so `f()` is not a candidate of the member.
  const annotated = `@A req: Int, ${range(206, (at) => `@A x${String(at)}: Int = 0`)}`;
  const member = (parameters: string, extra = ""): Record<string, string> => ({
    "a.kt": `package p\nannotation class A\nfun f() {}\n${extra}class C {\n    fun f(${parameters}) {}\n    fun g() = f()\n}\n`,
  });

  it("control: a short list that needs an argument is skipped, and the call binds the top-level f", async () => {
    expect(await kotlinCalls(member("req: Int, x0: Int = 0"), "p.C.g")).toEqual(["Method:p.C.g -> Function:p.f [verified]"]);
  });

  it("207 annotated parameters (more children than the reader keeps): the call is not verified to C.f, which needs an argument", async () => {
    const found = await kotlinCalls(member(annotated), "p.C.g");
    expect(verified(found).filter((line) => line.endsWith("p.C.f verified"))).toEqual([]);
    expect(verified(found)).toEqual([]);
  });

  it("515 plain parameters (more entries than the reader keeps): the same", async () => {
    const plain = range(515, (at) => `x${String(at)}: Int`);
    expect(verified(await kotlinCalls(member(plain), "p.C.g"))).toEqual([]);
  });

  it("a cut list on a top-level function: a call of it from another file is not verified", async () => {
    const plain = range(515, (at) => `x${String(at)}: Int`);
    const files = { "a.kt": `package p\nfun f(${plain}) {}\n`, "b.kt": `package p\nclass C {\n  fun g() = f()\n}\n` };
    expect(verified(await kotlinCalls(files, "p.C.g"))).toEqual([]);
  });

  it("a cut primary constructor: a call that constructs the class is not verified", async () => {
    const plain = range(515, (at) => `val x${String(at)}: Int`);
    const files = { "a.kt": `package p\nclass C(${plain})\nclass D { fun g() = C() }\n` };
    expect(verified(await kotlinCalls(files, "p.D.g"))).toEqual([]);
  });

  it("a cut secondary constructor: a call that constructs the class is not verified", async () => {
    const plain = range(515, (at) => `x${String(at)}: Int`);
    const files = { "a.kt": `package p\nclass C(val a: Int = 0) {\n  constructor(${plain}) : this(1)\n}\nclass D { fun g() = C() }\n` };
    expect(verified(await kotlinCalls(files, "p.D.g")).filter((line) => line.endsWith("p.C.C verified"))).toEqual([]);
  });

  it("a parameter of a function type past the bound is invoked by `f()`: the call is not proven to the top-level f", async () => {
    const plain = range(515, (at) => `x${String(at)}: Int`);
    const files = { "a.kt": `package p\nfun f() {}\nclass C {\n  fun h(${plain}, f: () -> Unit) { f() }\n}\n` };
    expect(verified(await kotlinCalls(files, "p.C.h"))).toEqual([]);
  });

  it("an anonymous function with a cut list: a parameter past the bound is invoked by `f()`, so the call is not proven to the top-level f", async () => {
    const plain = range(515, (at) => `x${String(at)}: Int`);
    const files = { "a.kt": `package p\nfun f() {}\nclass C {\n  fun g() { val h = fun(${plain}, f: () -> Unit) { f() } }\n}\n` };
    expect(verified(await kotlinCalls(files, "p.C.g"))).toEqual([]);
  });

  it("control: an anonymous function with a short list binds its parameter the same way, and the worker reads it (a parameter in scope is not the top-level f)", async () => {
    const files = { "a.kt": `package p\nfun f() {}\nclass C {\n  fun g() { val h = fun(x0: Int, f: () -> Unit) { f() } }\n}\n` };
    expect(verified(await kotlinCalls(files, "p.C.g"))).toEqual([]);
  });
});

describe("Kotlin: a type parameter list cut at the reader's bound, a body cut at the reader's bound, a nesting cut at the reader's bound", () => {
  const variables = (count: number): string => range(count, (at) => `T${String(at)}`);
  const KOTLIN_BASE = "package p\nopen class Base {\n  fun m() {}\n}\nclass T3 {\n  fun m() {}\n}\nclass T40 {\n  fun m() {}\n}\n";

  it("control: a short type parameter list shadows the class of its name (`x.m()` on a variable of type T3 binds the bound's m, never the class T3)", async () => {
    const files = {
      "a.kt": `${KOTLIN_BASE}fun <${variables(3)}, B : Base> f(x: B) { x.m() }\n`,
    };
    expect(verified(await kotlinCalls(files, "p.f")).filter((line) => line.endsWith("p.T3.m verified"))).toEqual([]);
  });

  it("a function whose type parameter list is cut: a type variable past the bound shadows the class of its name, so the call is not proven to that class", async () => {
    const files = {
      "a.kt": `${KOTLIN_BASE}fun <${variables(40)}, T40 : Base> g(x: T40) { x.m() }\n`,
    };
    expect(verified(await kotlinCalls(files, "p.g")).filter((line) => line.endsWith("p.T40.m verified"))).toEqual([]);
  });

  it("a class whose type parameter list is cut: the same, in a member", async () => {
    const files = {
      "a.kt": `${KOTLIN_BASE}class K<${variables(40)}, T40 : Base> {\n  fun g(x: T40) { x.m() }\n}\n`,
    };
    expect(verified(await kotlinCalls(files, "p.K.g")).filter((line) => line.endsWith("p.T40.m verified"))).toEqual([]);
  });

  it("a class body with more members than the reader keeps: the constructor that the first members show is not the constructor of the class", async () => {
    const properties = Array.from({ length: 520 }, (_unused, at) => `  val v${String(at)} = 0`).join("\n");
    const files = { "a.kt": `package p\nclass C {\n${properties}\n  constructor(a: Int) : super()\n}\nclass D { fun g() = C(1) }\n` };
    expect(verified(await kotlinCalls(files, "p.D.g"))).toEqual([]);
  });

  it("a type nested deeper than its qualified name can be kept is skipped: the file is unknown, so a call written elsewhere in it is not proven", async () => {
    const long = (at: number): string => `N${String(at)}${"x".repeat(200)}`;
    let source = "package p\nfun f() {}\nclass E {\n  fun g() = f()\n}\n";
    for (let at = 0; at < 8; at += 1) source += `class ${long(at)} {\n`.replace("class ", at === 0 ? "class " : "  class ");
    for (let at = 7; at >= 0; at -= 1) source += "}\n";
    expect(verified(await kotlinCalls({ "a.kt": source }, "p.E.g"))).toEqual([]);
  });

  it("control: the same file with short names is read, and the call is proven", async () => {
    const source = "package p\nfun f() {}\nclass E {\n  fun g() = f()\n}\nclass N0 {\n  class N1 {\n  }\n}\n";
    expect(await kotlinCalls({ "a.kt": source }, "p.E.g")).toEqual(["Method:p.E.g -> Function:p.f [verified]"]);
  });
});

describe("Java: a type variable list cut at the reader's bound is unknown (JLS 6.4.1: a type variable shadows the type of its name)", () => {
  const variables = (count: number): string => range(count, (at) => `T${String(at)}`);
  const base = "class Base { void m() { } }\nclass T70 { void m() { } }\n";

  it("control: a short list shadows nothing it does not declare", async () => {
    const found = await javaCalls({ "p/A.java": `package p;\n${base}class A { <${variables(3)}, B extends Base> void g(B x) { x.m(); } }\n` }, "p.A.g");
    expect(verified(found).filter((line) => line.endsWith("p.T70.m verified"))).toEqual([]);
  });

  it("a method whose type variable list is cut: the call on a parameter of the variable T70 is not proven to the class T70", async () => {
    const found = await javaCalls({ "p/A.java": `package p;\n${base}class A { <${variables(70)}, T70 extends Base> void g(T70 x) { x.m(); } }\n` }, "p.A.g");
    expect(verified(found).filter((line) => line.endsWith("p.T70.m verified"))).toEqual([]);
  });

  it("a class whose type variable list is cut: the same, in a member", async () => {
    const found = await javaCalls({ "p/A.java": `package p;\n${base}class A<${variables(70)}, T70 extends Base> { void g(T70 x) { x.m(); } }\n` }, "p.A.g");
    expect(verified(found).filter((line) => line.endsWith("p.T70.m verified"))).toEqual([]);
  });

  it("a constructor whose type variable list is cut: the same", async () => {
    const found = await javaCalls({ "p/A.java": `package p;\n${base}class A { <${variables(70)}, T70 extends Base> A(T70 x) { x.m(); } }\n` }, "p.A.A");
    expect(verified(found).filter((line) => line.endsWith("p.T70.m verified"))).toEqual([]);
  });
});

describe("PHP: a parameter list past the tracked bound leaves the receiver unknown (the sibling that already was a state)", () => {
  const parameters = range(300, (at) => `$p${String(at)}`);

  it("a variable that may be a parameter past the bound is not a typed receiver", async () => {
    const files = {
      "A.php": `<?php\nnamespace P;\nclass Repo { public function m() {} }\nclass C {\n  public function g(${parameters}, Repo $late) { $late->m(); }\n}\n`,
    };
    expect(verified(await phpCalls(files, "P\\C::g")).filter((line) => line.endsWith("P\\Repo::m verified"))).toEqual([]);
  });
});
