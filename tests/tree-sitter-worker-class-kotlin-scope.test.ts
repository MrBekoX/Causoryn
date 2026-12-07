/**
 * Kotlin: the enclosing scope of types and bodies. One scope chain (named type, local type, object
 * expression, lambda, function body, init block, extension function, declaration with a context receiver)
 * decides the owner of a call, its implicit receivers, which type names it sees and when it is capped
 * (Kotlin specification: Scopes and identifiers, Declarations, Overload resolution, Receivers).
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const kt = (content: string, extra: Record<string, unknown> = {}): Promise<KotlinResponse> =>
  kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content }], extra);

const LAMBDA = "the call is inside a lambda, and a lambda receiver may bind the name instead of the enclosing type";
const ANONYMOUS = "the call is inside an anonymous class body or an object expression, whose own members and supertypes may bind the name instead of the enclosing type";
const HIDDEN =
  "the call is inside a declaration whose receiver the worker does not read (a context receiver, a local or anonymous extension function, or a class declared in an extension function or in the accessor of an extension property), and that receiver may bind the name before the enclosing type";

function reasons(response: KotlinResponse): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

/** The CALLS lines whose caller name contains `fragment`. */
function from(response: KotlinResponse, fragment: string): string[] {
  return edgeLines(response, "CALLS").filter((line) => (line.split(" -> ")[0] as string).includes(fragment));
}

function nodeNames(response: KotlinResponse): string[] {
  return response.nodes.map((node) => `${node.kind}:${node.qualifiedName}`);
}

describe("Kotlin scope chain: a local class keeps the receivers between it and its outer type", () => {
  it("inside a lambda with a receiver, the outer type's member is capped (with(h) { class Local })", async () => {
    const source = "package p\nclass Helper {\n  fun foo(): Int { return 2 }\n}\nclass Outer {\n  fun foo(): Int { return 1 }\n  fun make(h: Helper) {\n    with(h) {\n      class Local {\n        fun run() { foo() }\n      }\n      Local()\n    }\n  }\n}\n";
    const response = await kt(source);
    expect(from(response, "Local.run")).toEqual(["Method:p.Outer.make(src/main/kotlin/p/A.kt).Local.run -> Method:p.Outer.foo [heuristic]"]);
    expect(reasons(response)).toContain(LAMBDA);
  });

  it("inside an object expression, the outer type's member is capped", async () => {
    const source = "package p\nopen class Base {\n  fun foo() {}\n}\nclass Outer {\n  fun foo() {}\n  fun make() {\n    val x = object : Base() {\n      fun mk() {\n        class Local {\n          fun run() { foo() }\n        }\n      }\n    }\n  }\n}\n";
    const response = await kt(source);
    expect(from(response, "Local.run").every((line) => line.endsWith("[heuristic]"))).toBe(true);
    expect(from(response, "Local.run")).not.toEqual([]);
    expect(reasons(response)).toContain(ANONYMOUS);
  });

  it("control: in a plain function body the outer type's member stays verified", async () => {
    const source = "package p\nclass Outer {\n  fun foo() {}\n  fun make() {\n    class Local {\n      fun run() { foo() }\n    }\n  }\n}\n";
    expect(from(await kt(source), "Local.run")).toEqual(["Method:p.Outer.make(src/main/kotlin/p/A.kt).Local.run -> Method:p.Outer.foo [verified]"]);
  });

  it("inside an apply lambda in a property initializer, the outer member is capped", async () => {
    const source = "package p\nclass Helper\nclass Outer {\n  fun foo() {}\n  val x = Helper().apply {\n    class Local {\n      fun run() { foo() }\n    }\n  }\n}\n";
    const lines = from(await kt(source), "Local.run");
    expect(lines).not.toEqual([]);
    expect(lines.every((line) => line.endsWith("[heuristic]"))).toBe(true);
  });

  it("inside a secondary constructor lambda, the outer member is capped", async () => {
    const source = "package p\nclass Helper\nclass Outer(a: Int) {\n  fun foo() {}\n  constructor() : this(1) {\n    with(Helper()) {\n      class Local {\n        fun run() { foo() }\n      }\n    }\n  }\n}\n";
    const lines = from(await kt(source), "Local.run");
    expect(lines).not.toEqual([]);
    expect(lines.every((line) => line.endsWith("[heuristic]"))).toBe(true);
  });

  it("a class nested in a local class keeps the gap: its call past the local class is capped", async () => {
    const source = "package p\nclass Helper\nclass Outer {\n  fun foo() {}\n  fun make(h: Helper) {\n    with(h) {\n      class Local {\n        inner class Deep {\n          fun run() { foo() }\n        }\n      }\n    }\n  }\n}\n";
    const lines = from(await kt(source), "Deep.run");
    expect(lines).not.toEqual([]);
    expect(lines.every((line) => line.endsWith("[heuristic]"))).toBe(true);
  });

  it("a member of the local class itself is not capped by the gap behind it", async () => {
    const source = "package p\nclass Helper\nclass Outer {\n  fun make(h: Helper) {\n    with(h) {\n      class Local {\n        fun a() {}\n        fun run() { a() }\n      }\n    }\n  }\n}\n";
    expect(from(await kt(source), "Local.run")).toEqual(["Method:p.Outer.make(src/main/kotlin/p/A.kt).Local.run -> Method:p.Outer.make(src/main/kotlin/p/A.kt).Local.a [verified]"]);
  });
});

describe("Kotlin scope chain: a local extension function has its receiver", () => {
  it("a member of the enclosing type is capped inside fun Helper.local()", async () => {
    const source = "package p\nclass Helper {\n  fun foo() {}\n}\nclass Outer {\n  fun foo() {}\n  fun go(h: Helper) {\n    fun Helper.local() {\n      foo()\n    }\n    h.local()\n  }\n}\n";
    const response = await kt(source);
    const lines = from(response, "Outer.go").filter((line) => line.includes("Outer.foo"));
    expect(lines).toEqual(["Method:p.Outer.go -> Method:p.Outer.foo [heuristic]"]);
    expect(reasons(response)).toContain(HIDDEN);
  });

  it("a top-level function is capped inside a local extension function of a top-level function", async () => {
    const source = "package p\nfun foo() {}\nclass Helper {\n  fun foo() {}\n}\nfun go(h: Helper) {\n  fun Helper.local() {\n    foo()\n  }\n}\n";
    const response = await kt(source);
    expect(from(response, "p.go")).toEqual(["Function:p.go -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toContain(HIDDEN);
  });

  it("this.foo() inside the local extension function is not the enclosing class", async () => {
    const source = "package p\nclass Helper {\n  fun foo() {}\n}\nclass Outer {\n  fun foo() {}\n  fun go(h: Helper) {\n    fun Helper.local() {\n      this.foo()\n    }\n  }\n}\n";
    const lines = from(await kt(source), "Outer.go");
    expect(lines.filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });

  it("a call after the local extension function, in the enclosing body, is not capped by it", async () => {
    const source = "package p\nclass Helper\nclass Outer {\n  fun foo() {}\n  fun go(h: Helper) {\n    fun Helper.local() {}\n    foo()\n  }\n}\n";
    expect(from(await kt(source), "Outer.go").filter((line) => line.includes("Outer.foo"))).toEqual(["Method:p.Outer.go -> Method:p.Outer.foo [verified]"]);
  });
});

describe("Kotlin scope chain: an init block is a statement scope", () => {
  it("a local class declared in init captures this@Worker: the member of Worker binds before the top-level function", async () => {
    const source = "package p\nfun log(m: String) {}\nclass Worker {\n  fun log(m: String) {}\n  init {\n    class L {\n      fun r() { log(\"x\") }\n    }\n    L().r()\n  }\n}\n";
    const response = await kt(source);
    const lines = from(response, "L.r");
    expect(lines).toEqual(["Method:p.Worker.Worker(src/main/kotlin/p/A.kt).L.r -> Method:p.Worker.log [verified]"]);
  });

  it("a local function declared in init is not a member: run() binds the top-level function", async () => {
    const source = "package p\nfun helper() {}\nclass W {\n  init {\n    fun helper() {}\n    helper()\n  }\n  fun run() { helper() }\n}\n";
    const response = await kt(source);
    expect(from(response, "W.run")).toEqual(["Method:p.W.run -> Function:p.helper [verified]"]);
    expect(nodeNames(response)).not.toContain("Method:p.W.helper");
  });

  it("calls in the init block keep the constructor as caller", async () => {
    const source = "package p\nclass W {\n  fun a() {}\n  init {\n    a()\n  }\n}\n";
    const response = await kt(source);
    expect(edgeLines(response, "CALLS")).toEqual(["Method:p.W.W -> Method:p.W.a [verified]"]);
  });

  it("a variable declared in init is not a field of the class", async () => {
    const source = "package p\nclass Repo {\n  fun save() {}\n}\nclass W {\n  init {\n    val repo = Repo()\n  }\n  fun run() { repo.save() }\n}\n";
    expect(from(await kt(source), "W.run")).toEqual(["Method:p.W.run -> UnknownExternal:repo.save [unresolved]"]);
  });
});

describe("Kotlin scope chain: a local type is visible in its own block only", () => {
  it("a local class does not shadow a top-level class of the same name in another function", async () => {
    const source = "package p\nclass Local\nclass Outer {\n  fun a(): Any {\n    class Local\n    return Local()\n  }\n  fun b() { Local() }\n}\n";
    const response = await kt(source);
    expect(from(response, "Outer.b")).toEqual(["Method:p.Outer.b -> Class:p.Local [verified]"]);
    expect(from(response, "Outer.a")).toEqual(["Method:p.Outer.a -> Class:p.Outer.a(src/main/kotlin/p/A.kt).Local [verified]"]);
  });

  it("a local class does not hide a star-imported class from another function", async () => {
    const files = [
      { path: "src/main/kotlin/p/A.kt", content: "package p\nimport q.*\nfun a(): Any {\n  class Local\n  return Local()\n}\nfun b() { Local() }\n" },
      { path: "src/main/kotlin/q/B.kt", content: "package q\nclass Local\n" },
    ];
    const response = await kotlin.analyze(files);
    expect(from(response, "p.b")).toEqual(["Function:p.b -> Class:q.Local [verified]"]);
    expect(from(response, "p.a")).toEqual(["Function:p.a -> Class:p.a(src/main/kotlin/p/A.kt).Local [verified]"]);
  });

  it("two functions that declare a local class of the same name each reach their own", async () => {
    const source = "package p\nfun a(): Any {\n  class Local\n  return Local()\n}\nfun b(): Any {\n  class Local\n  return Local()\n}\n";
    const response = await kt(source);
    expect(from(response, "p.a")).toEqual(["Function:p.a -> Class:p.a(src/main/kotlin/p/A.kt).Local [verified]"]);
    expect(from(response, "p.b")).toEqual(["Function:p.b -> Class:p.b(src/main/kotlin/p/A.kt).Local [verified]"]);
  });

  it("a local class is not visible after its block ends", async () => {
    const source = "package p\nclass Local\nfun a(x: Boolean) {\n  if (x) {\n    class Local\n    Local()\n  }\n  Local()\n}\n";
    const lines = from(await kt(source), "p.a");
    expect(lines).toEqual(["Function:p.a -> Class:p.Local [verified]", "Function:p.a -> Class:p.a(src/main/kotlin/p/A.kt).Local [verified]"]);
  });

  it("a local class is not visible before its declaration", async () => {
    const source = "package p\nclass Local\nfun a() {\n  Local()\n  class Local\n  Local()\n}\n";
    expect(from(await kt(source), "p.a")).toEqual(["Function:p.a -> Class:p.Local [verified]", "Function:p.a -> Class:p.a(src/main/kotlin/p/A.kt).Local [verified]"]);
  });

  it("a local class sees itself inside its own body", async () => {
    const source = "package p\nfun a() {\n  class Local {\n    fun mk(): Any { return Local() }\n  }\n}\n";
    expect(from(await kt(source), "Local.mk")).toEqual(["Method:p.a(src/main/kotlin/p/A.kt).Local.mk -> Class:p.a(src/main/kotlin/p/A.kt).Local [verified]"]);
  });

  it("a local class declared in a lambda is visible in that lambda only", async () => {
    const source = "package p\nclass Local\nfun a() {\n  run {\n    class Local\n    Local()\n  }\n  Local()\n}\n";
    const lines = from(await kt(source), "p.a").filter((line) => line.includes("Local"));
    expect(lines).toEqual(["Function:p.a -> Class:p.Local [verified]", "Function:p.a -> Class:p.a(src/main/kotlin/p/A.kt).Local [verified]"]);
  });

  it("a static receiver named like a local class in another function is not the local class", async () => {
    const source = "package p\nclass Local {\n  companion object {\n    fun make() {}\n  }\n}\nfun a() {\n  class Local\n}\nfun b() { Local.make() }\n";
    expect(from(await kt(source), "p.b")).toEqual(["Function:p.b -> Method:p.Local.Companion.make [verified]"]);
  });
});

describe("Kotlin context receivers", () => {
  const CTX = "package p\nclass Ctx {\n  fun bar() {}\n}\nfun bar() {}\n";

  it("context(...) on its own line before a class: the calls of the class are capped", async () => {
    const response = await kt(`${CTX}context(Ctx)\nclass K {\n  fun run() {\n    bar()\n  }\n}\n`);
    expect(from(response, "K.run")).toEqual(["Method:p.K.run -> Function:p.bar [heuristic]"]);
    expect(reasons(response)).toContain(HIDDEN);
  });

  it("context(...) on its own line before a function: the calls of the function are capped", async () => {
    const response = await kt(`${CTX}context(Ctx)\nfun f() {\n  bar()\n}\n`);
    expect(from(response, "p.f")).toEqual(["Function:p.f -> Function:p.bar [heuristic]"]);
    expect(reasons(response)).toContain(HIDDEN);
  });

  it("a class without a context receiver that follows is not capped", async () => {
    const response = await kt(`${CTX}context(Ctx)\nfun f() {\n  bar()\n}\nclass K {\n  fun run() {\n    bar()\n  }\n}\n`);
    expect(from(response, "K.run")).toEqual(["Method:p.K.run -> Function:p.bar [verified]"]);
  });

  it("context(...) and the class on one line: the class is read as an expression, and the file says so", async () => {
    const response = await kt(`${CTX}context(Ctx) class K {\n  fun run() {\n    bar()\n  }\n}\n`);
    expect(from(response, "K.run")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("context receiver"))).toBe(true);
  });

  it("context(...) and the function on one line: the function is read as an expression, and the file says so", async () => {
    const response = await kt(`${CTX}context(Ctx) fun f() {\n  bar()\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("context receiver"))).toBe(true);
  });

  it("a context receiver on a member is still read as damaged", async () => {
    const source = `${CTX}class K {\n  fun bar() {}\n  context(Ctx) fun withCtx() {\n    bar()\n  }\n}\n`;
    const response = await kt(source);
    expect(response.warnings.some((warning) => warning.includes("syntax errors"))).toBe(true);
  });
});
