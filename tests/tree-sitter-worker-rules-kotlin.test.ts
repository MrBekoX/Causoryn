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

  it("keeps a member of the first receiver verified when the call has no argument, because a member beats an extension on the same receiver", async () => {
    const source = "package p\nclass C {\n  fun foo() {}\n  fun go() {\n    foo()\n  }\n}\nfun C.foo() {}\n";
    expect(calls(await kt(one(source)), "p.C.go")).toEqual(["Method:p.C.go -> Method:p.C.foo [verified]"]);
  });

  it("caps a member of the first receiver that takes an argument when an extension of the name and count may take the argument types", async () => {
    const source = "package p\nclass C {\n  fun run(block: () -> Unit) {}\n  fun go() {\n    run { }\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.C.go")).toEqual(["Method:p.C.go -> Method:p.C.run [heuristic]"]);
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

const RECEIVER =
  "the receiver of an extension is not a type declared in the request, so its members and its extensions may bind the name before this declaration";
const INTERNAL =
  "an internal declaration may belong to another module and be invisible here, and another declaration of this name could then bind the call";

describe("Kotlin: a local class keeps the enclosing instance as an implicit receiver", () => {
  it("binds the member of the outer class through the captured instance, not the function of the package", async () => {
    const source = "package p\nfun foo() = 0\nclass Outer {\n  fun foo() = 1\n  fun make(): Any {\n    class Local {\n      fun run() = foo()\n    }\n    return Local()\n  }\n}\n";
    for (const extra of MODES) expect(calls(await kt(one(source), extra), "p.Outer.make(src/main/kotlin/p/A.kt).Local.run")).toEqual(extra.incomplete === true ? ["Method:p.Outer.make(src/main/kotlin/p/A.kt).Local.run -> Method:p.Outer.foo [heuristic]"] : ["Method:p.Outer.make(src/main/kotlin/p/A.kt).Local.run -> Method:p.Outer.foo [verified]"]);
  });

  it("keeps the inner class and its outer class as receivers of a local class declared in a method of the inner class", async () => {
    const source = "package p\nfun foo() = 0\nclass Outer {\n  fun foo() = 1\n  inner class In {\n    fun make(): Any {\n      class Local {\n        fun run() = foo()\n      }\n      return Local()\n    }\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.Outer.In.make(src/main/kotlin/p/A.kt).Local.run")).toEqual(["Method:p.Outer.In.make(src/main/kotlin/p/A.kt).Local.run -> Method:p.Outer.foo [verified]"]);
  });

  it("leaves a call unresolved when the local class and its outer class have no such member", async () => {
    const source = "package p\nclass Outer {\n  fun make(): Any {\n    class Local {\n      fun run() = foo()\n    }\n    return Local()\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.Outer.make(src/main/kotlin/p/A.kt).Local.run")).toEqual(["Method:p.Outer.make(src/main/kotlin/p/A.kt).Local.run -> UnknownExternal:foo [unresolved]"]);
  });

  it("does not give a nested class the outer instance, although a local class has it", async () => {
    const source = "package p\nfun foo() = 0\nclass Outer {\n  fun foo() = 1\n  class Nested {\n    fun run() = foo()\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.Outer.Nested.run")).toEqual(["Method:p.Outer.Nested.run -> Function:p.foo [verified]"]);
  });
});

describe("Kotlin: the receiver of an extension is the nearest implicit receiver", () => {
  it("binds the member of the extension receiver before the function of the package", async () => {
    const source = "package p\nfun foo() {}\nclass C {\n  fun foo() {}\n}\nfun C.bar() {\n  foo()\n}\n";
    for (const extra of MODES) expect(calls(await kt(one(source), extra), "p.C.bar")).toEqual(["Method:p.C.bar -> Method:p.C.foo [verified]"]);
  });

  it("does not prove the function of the package when the receiver is not declared in the request", async () => {
    const source = "package p\nfun getString(id: Int) {}\nfun Context.show() {\n  getString(1)\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.Context.show")).toEqual(["Method:p.Context.show -> Function:p.getString [heuristic]"]);
    expect(reasons(response)).toEqual([RECEIVER]);
  });

  it("does the same for a receiver that is a type parameter, a type alias, or a generic type", async () => {
    for (const header of ["fun <T> T.show() {", "typealias X = String\nfun X.show() {", "fun List<String>.show() {"]) {
      const source = `package p\nfun foo(id: Int) {}\n${header}\n  foo(1)\n}\n`;
      const response = await kt(one(source));
      expect(reasons(response)).toEqual([RECEIVER]);
    }
  });

  it("puts the receiver of a member extension before the dispatch receiver, and the dispatch receiver after it", async () => {
    const source =
      "package p\nclass C {\n  fun foo() {}\n}\nclass K {\n  fun foo() {}\n  fun bar() {}\n  fun C.ext() {\n    foo()\n    bar()\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.K.C.ext")).toEqual(["Method:p.K.C.ext -> Method:p.C.foo [verified]", "Method:p.K.C.ext -> Method:p.K.bar [verified]"]);
  });

  it("does not take a member extension for a plain member of its class, whose receiver is not available in the class", async () => {
    const source = "package p\nfun ext() {}\nclass C\nclass K {\n  fun C.ext() {}\n  fun run() {\n    ext()\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.K.run")).toEqual(["Method:p.K.run -> Function:p.ext [verified]"]);
  });
});

describe("Kotlin: a plain primary-constructor parameter is a local name in initializers (Classifier initialization)", () => {
  it("does not prove the function of the package or a member when an init block calls the parameter", async () => {
    const top = "package p\nfun log(m: String) {}\nclass Worker(log: (String) -> Unit) {\n  init {\n    log(\"start\")\n  }\n}\n";
    const member = "package p\nclass Worker(log: (String) -> Unit) {\n  fun log(m: String) {}\n  init {\n    log(\"start\")\n  }\n}\n";
    for (const [source, target] of [[top, "Function:p.log"], [member, "Method:p.Worker.log"]] as const) {
      const response = await kt(one(source));
      expect(calls(response, "p.Worker.Worker")).toEqual([`Method:p.Worker.Worker -> ${target} [heuristic]`]);
      expect(reasons(response)).toEqual([LOCAL]);
    }
  });

  it("does the same in a property initializer", async () => {
    const source = "package p\nfun log(m: String) {}\nclass Worker(log: (String) -> Unit) {\n  val first = log(\"a\")\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.Worker.Worker")).toEqual(["Method:p.Worker.Worker -> Function:p.log [heuristic]"]);
    expect(reasons(response)).toEqual([LOCAL]);
  });

  it("does not see the parameter in a member function or in a nested class", async () => {
    const source = "package p\nfun log(m: String) {}\nclass Worker(log: (String) -> Unit) {\n  fun run() {\n    log(\"x\")\n  }\n  class Nested {\n    init {\n      log(\"y\")\n    }\n  }\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.Worker.run")).toEqual(["Method:p.Worker.run -> Function:p.log [verified]"]);
    expect(calls(response, "p.Worker.Nested.Nested")).toEqual(["Method:p.Worker.Nested.Nested -> Function:p.log [verified]"]);
  });
});

describe("Kotlin: extension properties and extensions on a type alias count as extensions", () => {
  it("does not prove a companion member when an extension property of the class has the name", async () => {
    const source = "package p\nclass C {\n  companion object {\n    fun foo() {}\n  }\n  fun run() {\n    foo()\n  }\n}\nval C.foo: () -> Unit get() = {}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.Companion.foo [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("does not prove a companion member when an extension on a type alias may apply to the class", async () => {
    const source = "package p\nclass C {\n  companion object {\n    fun foo() {}\n  }\n  fun run() {\n    foo()\n  }\n}\ntypealias X = C\nfun X.foo() {}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.Companion.foo [heuristic]"]);
    expect(reasons(response)).toEqual([EXTENSION]);
  });

  it("keeps the companion member verified when the extension property is on an unrelated type", async () => {
    const source = "package p\nclass C {\n  companion object {\n    fun foo() {}\n  }\n  fun run() {\n    foo()\n  }\n}\nclass D\nval D.foo: () -> Unit get() = {}\n";
    expect(calls(await kt(one(source)), "p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.Companion.foo [verified]"]);
  });
});

describe("Kotlin: internal means the same module (Declaration visibility)", () => {
  const core = { path: "core/src/main/kotlin/p/B.kt", content: "package p\nopen class B {\n  internal fun foo() {}\n}\n" };

  it("does not inherit an internal member of another Gradle module, and binds the function of the package", async () => {
    const app = { path: "app/src/main/kotlin/q/C.kt", content: "package q\nimport p.B\nfun foo() {}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n" };
    for (const extra of MODES) {
      const response = await kotlin.analyze([core, app], extra);
      expect(calls(response, "q.C.run")).toEqual([extra.incomplete === true ? "Method:q.C.run -> Function:q.foo [heuristic]" : "Method:q.C.run -> Function:q.foo [verified]"]);
    }
  });

  it("inherits an internal member of the same module, whatever its source set", async () => {
    const test = { path: "core/src/test/kotlin/p/T.kt", content: "package p\nclass T : B() {\n  fun run() {\n    foo()\n  }\n}\n" };
    for (const extra of MODES) expect(calls(await kotlin.analyze([core, test], extra), "p.T.run")).toEqual(["Method:p.T.run -> Method:p.B.foo [verified]"]);
  });

  it("does not prove an internal member of a module that the layout does not tell when another declaration could bind", async () => {
    const base = { path: "core/p/B.kt", content: "package p\nopen class B {\n  internal fun foo() {}\n}\n" };
    const app = { path: "app/q/C.kt", content: "package q\nimport p.B\nfun foo() {}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n" };
    const response = await kotlin.analyze([base, app]);
    expect(calls(response, "q.C.run")).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
    expect(reasons(response)).toEqual([INTERNAL]);
  });

  it("keeps an internal member of a module that the layout does not tell verified when nothing else could bind", async () => {
    const base = { path: "core/p/B.kt", content: "package p\nopen class B {\n  internal fun foo() {}\n}\n" };
    const app = { path: "app/q/C.kt", content: "package q\nimport p.B\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n" };
    expect(calls(await kotlin.analyze([base, app]), "q.C.run")).toEqual(["Method:q.C.run -> Method:p.B.foo [verified]"]);
  });
});

describe("Kotlin: many same-name properties and extensions are answered per question, not per call", () => {
  it("caps every call of a name that thousands of classes declare as a property, and one extension of the name", async () => {
    const classes: string[] = ["package p"];
    for (let index = 0; index < 1500; index += 1) classes.push(`class C${String(index)} {\n  val onClick: () -> Unit = {}\n  fun run() {\n    onClick()\n  }\n}`);
    classes.push("fun onClick() {}", "fun C0.tap() {}");
    const response = await kt(one(classes.join("\n") + "\n"));
    const lines = edgeLines(response, "CALLS").filter((line) => line.includes("onClick"));
    expect(lines).toHaveLength(1500);
    expect(lines.every((line) => line.endsWith("[heuristic]"))).toBe(true);
    expect(new Set(reasons(response))).toEqual(new Set([PROPERTY]));
  });
});

describe("Kotlin: the implicit members of an enum class and of a data class bind before a function of the package", () => {
  it("binds values(), valueOf() and entries of an enum class inside it, not the function of the package", async () => {
    const source = "package p\nfun values() = 0\nfun valueOf(s: String) = 0\nenum class Mode {\n  A, B;\n  fun all() = values()\n  fun parse(s: String) = valueOf(s)\n}\n";
    for (const extra of MODES) {
      const response = await kt(one(source), extra);
      expect(calls(response, "p.Mode.all")).toEqual(["Method:p.Mode.all -> UnknownExternal:values [unresolved]"]);
      expect(calls(response, "p.Mode.parse")).toEqual(["Method:p.Mode.parse -> UnknownExternal:valueOf [unresolved]"]);
    }
  });

  it("binds values() of the enum from a class nested in it, although its instance is not available there", async () => {
    const source = "package p\nfun values() = 0\nenum class Mode {\n  A;\n  class Helper {\n    fun all() = values()\n  }\n}\n";
    expect(calls(await kt(one(source)), "p.Mode.Helper.all")).toEqual(["Method:p.Mode.Helper.all -> UnknownExternal:values [unresolved]"]);
  });

  it("binds copy() and componentN() of a data class inside it, not the function of the package", async () => {
    const source = "package p\nfun copy() = 0\nfun component1() = 0\nfun component3() = 0\ndata class D(val a: Int, val b: Int) {\n  fun dup() = copy()\n  fun first() = component1()\n  fun third() = component3()\n}\n";
    const response = await kt(one(source));
    expect(calls(response, "p.D.dup")).toEqual(["Method:p.D.dup -> UnknownExternal:copy [unresolved]"]);
    expect(calls(response, "p.D.first")).toEqual(["Method:p.D.first -> UnknownExternal:component1 [unresolved]"]);
    expect(calls(response, "p.D.third")).toEqual(["Method:p.D.third -> Function:p.component3 [verified]"]);
  });

  it("keeps a plain class's values() bound to the function of the package", async () => {
    const source = "package p\nfun values() = 0\nclass K {\n  fun all() = values()\n}\n";
    expect(calls(await kt(one(source)), "p.K.all")).toEqual(["Method:p.K.all -> Function:p.values [verified]"]);
  });
});
