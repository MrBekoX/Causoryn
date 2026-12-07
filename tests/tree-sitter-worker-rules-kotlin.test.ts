/**
 * Kotlin: a call without a receiver is bound in the order of the specification (Overload resolution,
 * Call without an explicit receiver): local callables, then the implicit receivers by priority (each with
 * its members, then the extensions that apply to it), then the top-level functions. The outer instance is
 * a receiver only for an `inner` class (Declarations, Classifier declaration), a private member is not
 * inherited (Declaration visibility), and what the worker does not model caps the result.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const EXTENSION = "an extension function of this name may bind the call on a nearer receiver; extension resolution is not modelled";
const LOCAL = "a local function, parameter or variable of this name is in scope and binds the call first; local declarations are not graph nodes";
const PROPERTY = "a property of this name may bind the call through invoke; properties are not graph nodes";

const INCOMPLETE_REASON = "the request is incomplete; a closer declaration may be in a file that was not analyzed";

const MODES: readonly Record<string, unknown>[] = [{}, { incomplete: true }];

const kt = (files: { path: string; content: string }[], extra: Record<string, unknown> = {}): Promise<KotlinResponse> =>
  kotlin.analyze(
    files.map((file) => ({ ...file, path: `src/main/kotlin/${file.path}` })),
    extra,
  );

const one = (content: string): { path: string; content: string }[] => [{ path: "p/A.kt", content }];

function calls(response: KotlinResponse, from: string): string[] {
  return edgeLines(response, "CALLS").filter((line) => line.startsWith(`Method:${from} `) || line.startsWith(`Function:${from} `));
}

function reasons(response: KotlinResponse): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

describe("Kotlin: a private member is not inherited, and the default imports are outside the request", () => {
  const privateB = "package p\nopen class B {\n  private fun error(m: String) {}\n}\n";

  it("does not bind the private member of a superclass to a call that kotlin.error receives", async () => {
    const source = `${privateB}class C : B() {\n  fun run() {\n    error("x")\n  }\n}\n`;
    for (const extra of MODES) expect(calls(await kt(one(source), extra), "p.C.run")).toEqual(["Method:p.C.run -> UnknownExternal:error [unresolved]"]);
  });

  it("does not bind a private member of a superclass to a call that an imported function receives", async () => {
    const source = `package p\nimport org.lib.foo\nopen class B {\n  private fun foo() {}\n}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n`;
    expect(calls(await kt(one(source)), "p.C.run")).toEqual(["Method:p.C.run -> UnknownExternal:org.lib.foo [heuristic]"]);
  });

  it("binds the function of the package when the superclass member is private", async () => {
    const source = "package p\nfun foo() {}\nopen class B {\n  private fun foo() {}\n}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [verified]"]);
    const incomplete = await kt(one(source), { incomplete: true });
    expect(calls(incomplete, "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [heuristic]"]);
    expect(reasons(incomplete)).toEqual([INCOMPLETE_REASON]);
  });

  it("calls the private member of the class itself, of an outer class, and of a companion from the class", async () => {
    const source =
      "package p\nclass A {\n  private fun own() {}\n  companion object {\n    private fun made() {}\n  }\n  inner class In {\n    fun go() {\n      own()\n    }\n  }\n  fun run() {\n    own()\n    made()\n  }\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.A.run")).toEqual(["Method:p.A.run -> Method:p.A.Companion.made [verified]", "Method:p.A.run -> Method:p.A.own [verified]"]);
    expect(calls(response, "p.A.In.go")).toEqual(["Method:p.A.In.go -> Method:p.A.own [verified]"]);
  });

  it("does not call a private top-level function of another file", async () => {
    const files = [
      { path: "p/Util.kt", content: "package p\nprivate fun helper() {}\n" },
      { path: "p/A.kt", content: "package p\nclass A {\n  fun run() {\n    helper()\n  }\n}\n" },
    ];
    expect(calls(await kt(files), "p.A.run")).toEqual(["Method:p.A.run -> UnknownExternal:helper [unresolved]"]);
  });

  it("inherits a protected and an internal member", async () => {
    const source = "package p\nopen class B {\n  protected fun a() {}\n  internal fun b() {}\n}\nclass C : B() {\n  fun run() {\n    a()\n    b()\n  }\n}\n";
    for (const extra of MODES) {
      expect(calls(await kt(one(source), extra), "p.C.run")).toEqual(["Method:p.C.run -> Method:p.B.a [verified]", "Method:p.C.run -> Method:p.B.b [verified]"]);
    }
  });
});

describe("Kotlin: the outer instance is a receiver only for an inner class", () => {
  const source =
    "package p\nfun foo(): Int = 0\nclass Outer {\n  fun foo(): Int = 1\n  companion object {\n    fun make(): Int {\n      return foo()\n    }\n  }\n  class Nested {\n    fun run(): Int {\n      return foo()\n    }\n  }\n  inner class In {\n    fun go(): Int {\n      return foo()\n    }\n  }\n}\n";

  it("binds the function of the package from a companion object and from a nested class, and the member from an inner class", async () => {
    const response = await kt(one(source));
    expect(calls(response, "p.Outer.Companion.make")).toEqual(["Method:p.Outer.Companion.make -> Function:p.foo [verified]"]);
    expect(calls(response, "p.Outer.Nested.run")).toEqual(["Method:p.Outer.Nested.run -> Function:p.foo [verified]"]);
    expect(calls(response, "p.Outer.In.go")).toEqual(["Method:p.Outer.In.go -> Method:p.Outer.foo [verified]"]);
  });

  it("leaves a call unresolved when a nested class names a member that only the outer instance has", async () => {
    const text = "package p\nclass Outer {\n  fun foo() {}\n  class Nested {\n    fun run() {\n      foo()\n    }\n  }\n}\n";
    expect(calls(await kt(one(text)), "p.Outer.Nested.run")).toEqual(["Method:p.Outer.Nested.run -> UnknownExternal:foo [unresolved]"]);
  });

  it("keeps the companion of an outer class reachable from a nested class", async () => {
    const text = "package p\nclass Outer {\n  companion object {\n    fun make() {}\n  }\n  class Nested {\n    fun run() {\n      make()\n    }\n  }\n}\n";
    expect(calls(await kt(one(text)), "p.Outer.Nested.run")).toEqual(["Method:p.Outer.Nested.run -> Method:p.Outer.Companion.make [verified]"]);
  });

  it("reaches the members of an outer object from a class nested in it", async () => {
    const text = "package p\nobject O {\n  fun foo() {}\n  class N {\n    fun run() {\n      foo()\n    }\n  }\n}\n";
    expect(calls(await kt(one(text)), "p.O.N.run")).toEqual(["Method:p.O.N.run -> Method:p.O.foo [verified]"]);
  });
});

describe("Kotlin: an extension on a nearer receiver is tried before a member of a farther one", () => {
  it("does not prove the member of a companion object when an extension of the class applies", async () => {
    const source = "package p\nclass C {\n  companion object {\n    fun foo() {}\n  }\n  fun run() {\n    foo()\n  }\n}\nfun C.foo() {}\n";
    for (const extra of MODES) {
      const response = await kt(one(source), extra);
      expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.Companion.foo [heuristic]"]);
      expect(reasons(response)).toEqual([EXTENSION]);
      expect(response.edges.find((edge) => edge.kind === "CALLS")?.ambiguity?.candidates).toEqual(["p.C.Companion.foo", "p.C.foo"]);
    }
  });

  it("does not prove the member of an outer class when an extension of the inner class applies", async () => {
    const source = "package p\nclass Outer {\n  fun foo() {}\n  inner class In {\n    fun run() {\n      foo()\n    }\n  }\n}\nfun Outer.In.foo() {}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.Outer.In.run")).toEqual(["Method:p.Outer.In.run -> Method:p.Outer.foo [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("does not prove the member of the companion of a superclass when an extension of the class applies", async () => {
    const source = "package p\nopen class B {\n  companion object {\n    fun foo() {}\n  }\n}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\nfun C.foo() {}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Method:p.B.Companion.foo [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("does not prove the member of an outer class when an import outside the request may bring an extension", async () => {
    const member = "class Outer {\n  fun foo() {}\n  inner class In {\n    fun run() {\n      foo()\n    }\n  }\n}\n";
    for (const header of ["package p\nimport org.lib.foo\n", "package p\nimport org.lib.*\n"]) {
      const response = await kt(one(`${header}${member}`));
      expect(calls(response, "p.Outer.In.run")).toEqual(["Method:p.Outer.In.run -> Method:p.Outer.foo [heuristic]"]);
      expect(reasons(response)).toEqual([EXTENSION]);
    }
  });

  it("does not prove the member of an outer class when a default-import extension of the same name applies to every receiver", async () => {
    const source = "package p\nclass Outer {\n  fun run(block: () -> Unit) {}\n  inner class In {\n    fun go() {\n      run { }\n    }\n  }\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.Outer.In.go")).toEqual(["Method:p.Outer.In.go -> Method:p.Outer.run [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("caps the member of an outer class, of a companion and of a superclass companion in an incomplete request, where an extension may be in a file that was not analyzed", async () => {
    const outer = "package p\nclass Outer {\n  fun foo() {}\n  inner class In {\n    fun run() {\n      foo()\n    }\n  }\n}\n";
    const companion = "package p\nclass C {\n  companion object {\n    fun foo() {}\n  }\n  fun run() {\n    foo()\n  }\n}\n";
    const inherited = "package p\nopen class B {\n  companion object {\n    fun foo() {}\n  }\n}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n";
    for (const [source, from, target] of [
      [outer, "p.Outer.In.run", "p.Outer.foo"],
      [companion, "p.C.run", "p.C.Companion.foo"],
      [inherited, "p.C.run", "p.B.Companion.foo"],
    ] as const) {
      expect(calls(await kt(one(source)), from)).toEqual([`Method:${from} -> Method:${target} [verified]`]);
      const incomplete = await kt(one(source), { incomplete: true });
      expect(calls(incomplete, from)).toEqual([`Method:${from} -> Method:${target} [heuristic]`]);
      expect(reasons(incomplete)).toEqual([INCOMPLETE_REASON]);
    }
  });

  it("does not cap the member of the first receiver in an incomplete request, because a member beats an extension on the same receiver", async () => {
    const source = "package p\nclass C {\n  fun foo() {}\n  fun run() {\n    foo()\n  }\n}\n";
    expect(calls(await kt(one(source), { incomplete: true }), "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.foo [verified]"]);
  });

  it("keeps a member of the first receiver verified, because a member beats an extension on the same receiver", async () => {
    const source = "package p\nclass C {\n  fun foo() {}\n  fun run(block: () -> Unit) {}\n  fun go() {\n    foo()\n    run { }\n  }\n}\nfun C.foo() {}\n";
    expect(calls(await kt(one(source)), "p.C.go")).toEqual(["Method:p.C.go -> Method:p.C.foo [verified]", "Method:p.C.go -> Method:p.C.run [verified]"]);
  });

  it("proves a member of an outer class when no extension of the name exists", async () => {
    const source = "package p\nclass Outer {\n  fun foo() {}\n  inner class In {\n    fun run() {\n      foo()\n    }\n  }\n}\nfun String.bar() {}\n";
    expect(calls(await kt(one(source)), "p.Outer.In.run")).toEqual(["Method:p.Outer.In.run -> Method:p.Outer.foo [verified]"]);
  });
});

describe("Kotlin: a local declaration binds before every member", () => {
  it("does not bind a member to a call that a local function receives", async () => {
    const inherited = "package p\nopen class B {\n  fun foo() {}\n}\nclass C : B() {\n  fun run() {\n    fun foo() {}\n    foo()\n  }\n}\n";
    const own = "package p\nclass C {\n  fun foo() {}\n  fun run() {\n    fun foo() {}\n    foo()\n  }\n}\n";
    for (const [source, target] of [[inherited, "p.B.foo"], [own, "p.C.foo"]] as const) {
      const response = await kt(one(source));
      expect(calls(response, "p.C.run")).toEqual([`Method:p.C.run -> Method:${target} [heuristic]`]);
      expect(reasons(response)).toEqual([LOCAL]);
    }
  });

  it("does not bind a member to a call that a local variable of function type receives", async () => {
    const source = "package p\nclass C {\n  fun foo() {}\n  fun run() {\n    val foo: () -> Unit = { }\n    foo()\n  }\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.foo [heuristic]"]);
    expect(reasons(response)).toEqual([LOCAL]);
  });

  it("does not bind a member to a call that a parameter of function type receives", async () => {
    const source = "package p\nclass C {\n  fun foo() {}\n  fun run(foo: () -> Unit) {\n    foo()\n  }\n}\n";
    expect(reasons(await kt(one(source)))).toEqual([LOCAL]);
  });

  it("binds the member when the local function is declared after the call, or in another function", async () => {
    const after = "package p\nclass C {\n  fun foo() {}\n  fun run() {\n    foo()\n    fun foo() {}\n  }\n}\n";
    const other = "package p\nclass C {\n  fun foo() {}\n  fun make() {\n    fun foo() {}\n  }\n  fun run() {\n    foo()\n  }\n}\n";
    expect(calls(await kt(one(after)), "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.foo [verified]"]);
    expect(calls(await kt(one(other)), "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.foo [verified]"]);
  });

  it("does not treat a property of the class as a local declaration", async () => {
    const source = "package p\nclass C {\n  val other = 1\n  fun foo() {}\n  fun run() {\n    foo()\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.foo [verified]"]);
  });
});

describe("Kotlin: a property that a call reaches through invoke may bind it", () => {
  it("does not prove the function of the package when a property of the class has the name", async () => {
    const source = "package p\nfun foo() {}\nclass C {\n  val foo: () -> Unit = { }\n  fun run() {\n    foo()\n  }\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual([PROPERTY]);
  });

  it("does not count a private property of a superclass", async () => {
    const source = "package p\nfun foo() {}\nopen class B {\n  private val foo: () -> Unit = { }\n}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [verified]"]);
  });

  it("counts a property that a primary constructor declares", async () => {
    const source = "package p\nfun foo() {}\nclass C(val foo: () -> Unit) {\n  fun run() {\n    foo()\n  }\n}\n";
    expect(reasons(await kt(one(source)))).toEqual([PROPERTY]);
  });
});

describe("Kotlin: a top-level function comes after the extensions of every implicit receiver", () => {
  const top = "package p\nfun foo() {}\n";

  it("does not prove the top-level function when an extension of the calling class has the name", async () => {
    const source = `${top}fun C.foo() {}\nclass C {\n  fun run() {\n    foo()\n  }\n}\n`;
    for (const extra of MODES) {
      const response = await kt(one(source), extra);
      expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [heuristic]"]);
      expect(reasons(response)).toEqual([EXTENSION]);
    }
  });

  it("does the same when the extension is declared on a supertype of the calling class", async () => {
    const source = `${top}open class B\nfun B.foo() {}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n`;
    const response = await kt(one(source));
    expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("does the same when the extension is declared on an outer type that an inner class reaches", async () => {
    const source = `${top}class Outer {\n  inner class In {\n    fun run() {\n      foo()\n    }\n  }\n}\nfun Outer.foo() {}\n`;
    const response = await kt(one(source));
    expect(calls(response, "p.Outer.In.run")).toEqual(["Method:p.Outer.In.run -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("does the same for an extension on Any or on a type parameter", async () => {
    for (const receiver of ["Any", "T"]) {
      const generic = receiver === "T" ? "<T> " : "";
      const source = `${top}fun ${generic}${receiver}.foo() {}\nclass C {\n  fun run() {\n    foo()\n  }\n}\n`;
      expect(reasons(await kt(one(source)))).toEqual([EXTENSION]);
    }
  });

  it("does not prove the top-level function of the package when a default-import extension of the same name and arity applies", async () => {
    const source = "package p\nfun runCatching(block: () -> Unit) {}\nclass C {\n  fun run() {\n    runCatching { }\n  }\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Function:p.runCatching [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("does not prove the top-level function when a star import outside the request may bring an extension", async () => {
    const source = `package p\nimport org.lib.*\nfun foo() {}\nclass C {\n  fun run() {\n    foo()\n  }\n}\n`;
    const response = await kt(one(source));
    expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("binds an explicit import outside the request before the function of the package", async () => {
    const source = `package p\nimport org.lib.foo\nfun foo() {}\nclass C {\n  fun run() {\n    foo()\n  }\n}\n`;
    expect(calls(await kt(one(source)), "p.C.run")).toEqual(["Method:p.C.run -> UnknownExternal:org.lib.foo [heuristic]"]);
  });

  it("keeps the top-level function verified when no extension of that name and arity applies", async () => {
    const unrelated = `${top}fun String.foo() {}\nclass C {\n  fun run() {\n    foo()\n  }\n}\n`;
    const otherArity = `${top}fun C.foo(a: Int) {}\nclass C {\n  fun run() {\n    foo()\n  }\n}\n`;
    const otherName = "package p\nfun bar() {}\nfun C.foo() {}\nclass C {\n  fun run() {\n    bar()\n  }\n}\n";
    const noArgument = "package p\nfun run() {}\nclass C {\n  fun go() {\n    run()\n  }\n}\n";
    expect(calls(await kt(one(unrelated)), "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [verified]"]);
    expect(calls(await kt(one(otherArity)), "p.C.run")).toEqual(["Method:p.C.run -> Function:p.foo [verified]"]);
    expect(calls(await kt(one(otherName)), "p.C.run")).toEqual(["Method:p.C.run -> Function:p.bar [verified]"]);
    expect(calls(await kt(one(noArgument)), "p.C.go")).toEqual(["Method:p.C.go -> Function:p.run [verified]"]);
  });

  it("keeps the top-level function verified outside any type", async () => {
    const source = `${top}fun C.foo() {}\nclass C\nfun main() {\n  foo()\n}\n`;
    expect(calls(await kt(one(source)), "p.main")).toEqual(["Function:p.main -> Function:p.foo [verified]"]);
  });
});
