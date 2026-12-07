/**
 * Kotlin sweep: every construct that introduces a name or a receiver is either modelled, capped with a
 * fixed reason, or never reaches a `verified` edge (Kotlin specification: Scopes and identifiers,
 * Declarations, Overload resolution). Each test names the construct in its title.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const kt = (content: string, extra: Record<string, unknown> = {}): Promise<KotlinResponse> =>
  kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content }], extra);

function calls(response: KotlinResponse, from: string): string[] {
  return edgeLines(response, "CALLS").filter((line) => line.startsWith(`Method:${from} `) || line.startsWith(`Function:${from} `));
}

const TYPED = "the receiver type comes from a declaration; the runtime type may differ and there is no type inference";
const DAMAGED = "the call is in a part of the file that the parser could not read, so the declaration that holds it may be missing or misplaced";
const ANONYMOUS = "the call is inside an anonymous class body or an object expression, whose own members and supertypes may bind the name instead of the enclosing type";
const LAMBDA = "the call is inside a lambda, and a lambda receiver may bind the name instead of the enclosing type";

function reasons(response: KotlinResponse): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

describe("Kotlin sweep: constructs that bind a name or a receiver", () => {
  it("object expression: a call inside it is heuristic (the anonymous object and its supertypes come first)", async () => {
    const source = "package p\nfun foo() {}\nclass C {\n  fun run() {\n    val o = object : Runnable {\n      override fun run() {\n        foo()\n      }\n    }\n  }\n}\n";
    const response = await kt(source);
    expect(calls(response, "p.C.run").filter((line) => line.includes("foo"))).toEqual(["Method:p.C.run -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual([ANONYMOUS]);
  });

  it("lambda with a receiver: a call inside it is heuristic", async () => {
    const source = "package p\nfun foo() {}\nfun run() {\n  with(Any()) {\n    foo()\n  }\n}\n";
    const response = await kt(source);
    expect(calls(response, "p.run").filter((line) => line.includes("foo"))).toEqual(["Function:p.run -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toContain(LAMBDA);
  });

  it("this@label names the labelled type, and a typed receiver is never verified", async () => {
    const source = "package p\nclass Outer {\n  fun foo() {}\n  inner class In {\n    fun foo() {}\n    fun run() {\n      this@Outer.foo()\n    }\n  }\n}\n";
    const response = await kt(source);
    expect(calls(response, "p.Outer.In.run")).toEqual(["Method:p.Outer.In.run -> Method:p.Outer.foo [heuristic]"]);
    expect(reasons(response)).toEqual([TYPED]);
  });

  it("this@label of a lambda or a function is not a type, so the call is unresolved", async () => {
    const source = "package p\nclass C {\n  fun foo() {}\n  fun run() {\n    with(Any()) {\n      this@with.foo()\n    }\n  }\n}\n";
    expect(calls(await kt(source), "p.C.run").filter((line) => line.includes("foo"))).toEqual(["Method:p.C.run -> UnknownExternal:...foo [unresolved]"]);
  });

  it("this in an extension function is the extension receiver, in a top-level and in a member extension", async () => {
    const source = "package p\nclass C {\n  fun foo() {}\n}\nclass K {\n  fun foo() {}\n  fun C.ext() {\n    this.foo()\n  }\n}\nfun C.top() {\n  this.foo()\n}\n";
    const response = await kt(source);
    expect(calls(response, "p.K.C;ext")).toEqual(["Method:p.K.C;ext -> Method:p.C.foo [heuristic]"]);
    expect(calls(response, "p.C;top")).toEqual(["Method:p.C;top -> Method:p.C.foo [heuristic]"]);
  });

  it("enum entry with a body: the grammar reads it as an error, so the call of the body is capped", async () => {
    const source = "package p\nfun foo() = 1\nenum class E { A { override fun f() = foo() }, B; abstract fun f(): Int }\n";
    const response = await kt(source);
    expect(edgeLines(response, "CALLS")).toEqual(["Function:p.f -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual([DAMAGED]);
  });

  it("property accessor: field and value bind no call, and the accessor body owns none", async () => {
    const source = "package p\nfun foo() = 1\nclass C {\n  var x: Int = 0\n    get() = foo()\n    set(value) {\n      field = value\n    }\n}\n";
    expect(edgeLines(await kt(source), "CALLS")).toEqual([]);
  });

  it("type parameter: a call on a value of a type parameter is heuristic, even when a class has that name", async () => {
    const source = "package p\nclass T {\n  fun foo() {}\n}\nfun <T> f(t: T) {\n  t.foo()\n}\n";
    const response = await kt(source);
    expect(calls(response, "p.f")).toEqual(["Function:p.f -> Method:p.T.foo [heuristic]"]);
    expect(reasons(response)).toEqual([TYPED]);
  });

  it("typealias: constructing through an alias is not bound to anything", async () => {
    const source = "package p\nclass Real\ntypealias Name = Real\nfun run() {\n  Name()\n}\n";
    expect(edgeLines(await kt(source), "CALLS")).toEqual(["Function:p.run -> UnknownExternal:Name [unresolved]"]);
  });

  it("@JvmStatic on a companion function does not change how Kotlin binds the call", async () => {
    const plain = "package p\nclass C {\n  companion object {\n    fun foo() {}\n  }\n  fun run() {\n    foo()\n  }\n}\n";
    const annotated = plain.replace("    fun foo() {}", "    @JvmStatic\n    fun foo() {}");
    expect(calls(await kt(annotated), "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.Companion.foo [verified]"]);
    expect(calls(await kt(plain), "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.Companion.foo [verified]"]);
  });

  it("context receivers: a top-level declaration parses as an expression without an owner, so it has no edge", async () => {
    const source = "package p\nclass Ctx {\n  fun bar() {}\n}\nfun bar() {}\ncontext(Ctx) fun withCtx() {\n  bar()\n}\n";
    expect(edgeLines(await kt(source), "CALLS")).toEqual([]);
  });

  it("context receivers: a member declaration breaks the grammar, so the class is read as damaged and nothing in it is verified", async () => {
    const source = "package p\nclass Ctx {\n  fun bar() {}\n}\nfun bar() {}\nclass K {\n  fun bar() {}\n  context(Ctx) fun withCtx() {\n    bar()\n  }\n}\n";
    const response = await kt(source);
    expect(edgeLines(response, "CALLS")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("syntax errors"))).toBe(true);
  });

  it("a local class declared inside an extension function does not prove a call that the extension receiver could bind", async () => {
    const source = "package p\nfun foo() {}\nclass C {\n  fun foo() {}\n}\nfun C.make(): Any {\n  class Local {\n    fun run() = foo()\n  }\n  return Local()\n}\n";
    const response = await kt(source);
    expect(calls(response, "p.C;make(src/main/kotlin/p/A.kt).Local.run")).toEqual(["Method:p.C;make(src/main/kotlin/p/A.kt).Local.run -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual(["the call is inside a declaration whose receiver the worker does not read (a context receiver, a local or anonymous extension function, or a class declared in an extension function or in the accessor of an extension property), and that receiver may bind the name before the enclosing type"]);
  });
});
