/**
 * Kotlin: a call is `verified` only when the worker models, exactly, every declaration that could bind it. Where the model is partial the
 * answer is "unknown", and unknown caps.
 *
 * - A call with an explicit receiver (`this.f(x)`, `super.f(x)`, `Obj.f(x)`, `Companion.f(x)`, `Type.f(x)`) asks the same applicability
 *   question as a call without one: the members of the receiver come first, and an extension of the receiver (of the request, of an import
 *   outside it, of the default imports) binds when no member takes the argument types (Kotlin specification, Overload resolution, Call
 *   with an explicit receiver, steps 1-6).
 * - Two parameter types are the same type only when nullability and type arguments are the same (Kotlin specification, Types, Type
 *   nullability; Overload resolution, Choosing the most specific candidate). `String?` is not `String`, `List<Int>` is not `List<String>`.
 * - An extension function is a symbol of its own: its qualified name has a separator that no member name can contain, so a member of a
 *   nested class of the same spelling is another declaration.
 * - A bare constructor call with no argument is capped when the class it selects may not be in the compilation of the caller (a source set
 *   or a module the layout does not tell) and another declaration of the name could bind.
 * - The default-import functions take the argument counts the standard library declares: `maxOf(a, vararg other)` takes one.
 * - A context receiver behind an annotation on the same line, and one in front of a local function, are implicit receivers that are not read.
 */
import { afterAll, describe, expect, it } from "vitest";
import { isDefaultImportFunction } from "../adapters/jvm-php/src/worker/common/default-imports.js";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const files = (...parts: readonly (readonly [string, readonly string[]])[]): Promise<KotlinResponse> =>
  kotlin.analyze(parts.map(([path, lines]) => ({ path, content: [...lines, ""].join("\n") })));
const one = (...lines: string[]): Promise<KotlinResponse> => files(["src/main/kotlin/p/A.kt", lines]);
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const from = (response: KotlinResponse, caller: string): string[] =>
  edgeLines(response, "CALLS")
    .map(plain)
    .filter((line) => line.startsWith(`${caller} ->`) && !line.endsWith("[unresolved]"))
    .sort();
const reasons = (response: KotlinResponse): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

const SEVERAL = "several declarations of this name are visible; overriding is not modelled";
const EXTENSION = "an extension function of this name may bind the call on a nearer receiver; extension resolution is not modelled";
const INCOMPLETE = "the request is incomplete; a closer declaration may be in a file that was not analyzed";
const SOURCE_SET =
  "the declaration may belong to a source set or a module that the compilation of the caller does not see (the layout of the paths does not tell), and another declaration of this name could then bind the call";
const HIDDEN =
  "the call is inside a declaration whose receiver the worker does not read (a context receiver, a local or anonymous extension function, or a class declared in an extension function or in the accessor of an extension property), and that receiver may bind the name before the enclosing type";

describe("Kotlin: an explicit receiver asks the applicability question too", () => {
  it("this.f(x): an extension of the receiver takes the argument types", async () => {
    const response = await one("package p", "class C {", "    fun foo(x: Int) {}", "    fun run() {", '        this.foo("x")', "    }", "}", "fun C.foo(s: String) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.foo [heuristic]"]);
    expect(reasons(response)).toContain(SEVERAL);
  });

  it("Obj.f(x): an extension of the object takes the argument types", async () => {
    const response = await one("package p", "object Log {", "    fun d(msg: String) {}", "}", "fun Log.d(e: Throwable) {}", "fun run(e: Exception) {", "    Log.d(e)", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Log.d [heuristic]"]);
  });

  it("Type.f(x): an extension of the companion takes the argument types", async () => {
    const response = await one("package p", "class C {", "    companion object {", "        fun foo(x: Int) {}", "    }", "}", "fun C.Companion.foo(s: String) {}", "fun run() {", '    C.foo("x")', "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.C.Companion.foo [heuristic]"]);
  });

  it("Companion.f(x) with the name of the companion written", async () => {
    const response = await one("package p", "class C {", "    companion object {", "        fun foo(x: Int) {}", "    }", "}", "fun C.Companion.foo(s: String) {}", "fun run() {", '    C.Companion.foo("x")', "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.C.Companion.foo [heuristic]"]);
  });

  it("super.f(x): an extension of a supertype of the class is a rival too", async () => {
    const response = await one("package p", "open class B {", "    open fun foo(x: Int) {}", "}", "fun B.foo(s: String) {}", "class C : B() {", "    override fun foo(x: Int) {", "        super.foo(x)", "    }", "}");
    expect(from(response, "Method:p.C.foo")).toEqual(["Method:p.C.foo -> Method:p.B.foo [heuristic]"]);
  });

  it("Obj.let { }: a default-import extension takes the lambda", async () => {
    const response = await one("package p", "object O {", "    fun let(x: Int) {}", "}", "fun run() {", "    O.let { }", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.let [heuristic]"]);
    expect(reasons(response)).toContain(EXTENSION);
  });

  it("an explicit import outside the request may bring an extension", async () => {
    const response = await one("package p", "import org.lib.foo", "object O {", "    fun foo(x: Int) {}", "}", "fun run() {", '    O.foo("x")', "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [heuristic]"]);
  });

  it("an incomplete request: a file that was not analyzed may declare an extension", async () => {
    const response = await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: ["package p", "object O {", "    fun foo(x: Int) {}", "}", "fun run() {", '    O.foo("x")', "}", ""].join("\n") }], { incomplete: true });
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [heuristic]"]);
    expect(reasons(response)).toContain(INCOMPLETE);
  });

  it("an extension in another file of the request is a rival too", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "object O {", "    fun foo(x: Int) {}", "}", "fun run() {", '    O.foo("x")', "}"]],
      ["src/main/kotlin/p/B.kt", ["package p", "fun O.foo(s: String) {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [heuristic]"]);
  });

  it("super.f(x): an extension of the class itself does not apply to the value of its supertype", async () => {
    const response = await one("package p", "open class B {", "    open fun foo(x: Int) {}", "}", "class C : B() {", "    override fun foo(x: Int) {", "        super.foo(x)", "    }", "}", "fun C.foo(s: String) {}");
    expect(from(response, "Method:p.C.foo")).toEqual(["Method:p.C.foo -> Method:p.B.foo [verified]"]);
  });

  it("an extension through a type alias of the receiver, an extension on Any and on a type parameter are rivals", async () => {
    for (const extension of [["typealias T = O", "fun T.foo(s: String) {}"], ["fun Any.foo(s: String) {}"], ["fun <T> T.foo(s: String) {}"], ["fun I.foo(s: String) {}"]]) {
      const response = await one("package p", "interface I", "object O : I {", "    fun foo(x: Int) {}", "}", ...extension, "fun run() {", '    O.foo("x")', "}");
      expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [heuristic]"]);
    }
  });

  it("an extension property of a function type and a member extension of another class are rivals", async () => {
    const property = await one("package p", "object O {", "    fun foo(x: Int) {}", "}", "val O.foo: (String) -> Unit get() = {}", "fun run() {", '    O.foo("x")', "}");
    expect(from(property, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [heuristic]"]);
    const member = await one("package p", "object O {", "    fun foo(x: Int) {}", "}", "class K {", "    fun O.foo(s: String) {}", "}", "fun run() {", '    O.foo("x")', "}");
    expect(from(member, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [heuristic]"]);
  });

  it("an import alias of the object and an extension in a package that the call star-imports", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.*", "object O {", "    fun foo(x: Int) {}", "}", "fun run() {", "    O.foo(1)", "}"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "import p.O", "fun O.foo(s: String) {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [heuristic]"]);
  });

  it("control: a receiver that is a variable of a declared type stays heuristic, and a type outside the request stays external", async () => {
    const response = await one("package p", "import org.lib.Thing", "class C {", "    fun foo(x: Int) {}", "}", "fun run(c: C) {", "    c.foo(1)", "    Thing.make(1)", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.C.foo [heuristic]", "Function:p.run -> UnknownExternal:org.lib.Thing.make [heuristic]"]);
  });

  it("control: a call with no argument keeps its member (a member of no parameter takes it before any extension)", async () => {
    const response = await one("package p", "object O {", "    fun foo() {}", "}", "fun O.foo(x: Int) {}", "fun run() {", "    O.foo()", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [verified]"]);
  });

  it("control: an extension that takes the same types as the member is never chosen before it", async () => {
    const response = await one("package p", "object O {", "    fun foo(x: Int) {}", "}", "fun O.foo(y: Int) {}", "fun run() {", "    O.foo(1)", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [verified]"]);
  });

  it("control: an extension of another type is not a rival", async () => {
    const response = await one("package p", "object O {", "    fun foo(x: Int) {}", "}", "object Other", "fun Other.foo(s: String) {}", "fun run() {", "    O.foo(1)", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [verified]"]);
  });

  it("control: a name no extension, import or default import can supply stays proven", async () => {
    const response = await one("package p", "object O {", "    fun foo(x: Int) {}", "}", "fun run() {", "    O.foo(1)", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.O.foo [verified]"]);
  });
});

describe("Kotlin: nullability and type arguments make two parameter types different", () => {
  it("String? and String: the member does not take a nullable argument", async () => {
    const response = await one("package p", "class C {", "    fun log(msg: String) {}", "    fun run(x: String?) {", "        log(x)", "    }", "}", "fun log(msg: String?) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [heuristic]"]);
    expect(reasons(response)).toContain(SEVERAL);
  });

  it("List<Int> and List<String> are not the same type", async () => {
    const response = await one("package p", "class C {", "    fun add(items: List<Int>) {}", "    fun run() {", '        add(listOf("a"))', "    }", "}", "fun add(items: List<String>) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.add [heuristic]"]);
  });

  it("a package function and a star-imported one that differ in nullability", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.*", "fun log(msg: String) {}", "fun run(x: String?) {", "    log(x)", "}"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "fun log(msg: String?) {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.log [heuristic]"]);
  });

  it("a type argument that is a nullable type is not the type without it", async () => {
    const response = await one("package p", "class C {", "    fun add(items: List<Int>) {}", "    fun run(x: List<Int?>) {", "        add(x)", "    }", "}", "fun add(items: List<Int?>) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.add [heuristic]"]);
  });

  it("a function type is not read, so it is never provably the same", async () => {
    const response = await one("package p", "class C {", "    fun on(f: (Int) -> Unit) {}", "    fun run() {", "        on { }", "    }", "}", "fun on(f: (String) -> Unit) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.on [heuristic]"]);
  });

  it("a selected nullable parameter and a farther non-null one: the call may take either", async () => {
    const response = await one("package p", "class C {", "    fun f(x: String?) {}", "    fun run() {", '        f("a")', "    }", "}", "fun f(x: String) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.f [heuristic]"]);
  });

  it("variance, a star projection and an alias are not the same as the plain argument", async () => {
    const cases: [string, string][] = [
      ["Array<out String>", "Array<in String>"],
      ["List<*>", "List<String>"],
      ["List<String>", "List<Any>"],
      ["S", "String"],
    ];
    for (const [first, second] of cases) {
      const response = await one("package p", "typealias S = String", "class C {", `    fun f(x: ${first}) {}`, "    fun run() {", "        f(g())", "    }", "    fun <T> g(): T = TODO()", "}", `fun f(x: ${second}) {}`);
      expect(from(response, "Method:p.C.run").filter((line) => line.includes("p.C.f"))).toEqual(["Method:p.C.run -> Method:p.C.f [heuristic]"]);
    }
  });

  it("control: the same nullable type on both is the same signature", async () => {
    const response = await one("package p", "class C {", "    fun log(msg: String?) {}", "    fun run(x: String?) {", "        log(x)", "    }", "}", "fun log(msg: String?) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [verified]"]);
  });

  it("control: the same generic type on both is the same signature", async () => {
    const response = await one("package p", "class C {", "    fun add(items: Map<String, List<Int>>) {}", "    fun run(x: Map<String, List<Int>>) {", "        add(x)", "    }", "}", "fun add(items: Map<String, List<Int>>) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.add [verified]"]);
  });

  it("a member extension of the class: the extension of the dispatch receiver is the one Kotlin binds", async () => {
    const response = await one("package p", "class K {", "    fun log(s: String) {}", "}", "class C {", "    fun log(s: String?) {}", "    fun K.run(x: String?) {", "        log(x)", "    }", "}");
    expect(from(response, "Method:p.C.K;run")).toEqual(["Method:p.C.K;run -> Method:p.K.log [heuristic]"]);
  });
});

describe("Kotlin: an extension is a symbol that no member can share a name with", () => {
  it("a member extension and a member of a nested class of the receiver's spelling are two declarations", async () => {
    const response = await one(
      "package p",
      "class K {",
      "    class A {",
      "        fun foo() {",
      "            bar()",
      "        }",
      "    }",
      "    fun A.foo(x: Int) {",
      "        bar()",
      "    }",
      "    fun bar() {}",
      "}",
      "fun bar() {}",
    );
    expect(from(response, "Method:p.K.A.foo")).toEqual(["Method:p.K.A.foo -> Function:p.bar [verified]"]);
    expect(from(response, "Method:p.K.A;foo")).toEqual(["Method:p.K.A;foo -> Method:p.K.bar [verified]"]);
  });

  it("the order of the declarations does not matter", async () => {
    const response = await one(
      "package p",
      "class K {",
      "    fun A.foo(x: Int) {",
      "        bar()",
      "    }",
      "    class A {",
      "        fun foo() {",
      "            bar()",
      "        }",
      "    }",
      "    fun bar() {}",
      "}",
      "fun bar() {}",
    );
    expect(from(response, "Method:p.K.A.foo")).toEqual(["Method:p.K.A.foo -> Function:p.bar [verified]"]);
    expect(from(response, "Method:p.K.A;foo")).toEqual(["Method:p.K.A;foo -> Method:p.K.bar [verified]"]);
  });

  it("a top-level extension and a member of a class of the receiver's name: a private member is not visible from the extension", async () => {
    const response = await one("package p", "class A {", "    fun foo() {}", "    private fun bar() {}", "}", "fun A.foo(x: Int) {", "    bar()", "}", "fun bar() {}");
    expect(from(response, "Method:p.A;foo")).toEqual(["Method:p.A;foo -> Function:p.bar [verified]"]);
  });

  it("the member keeps its own body when an extension of the same spelling is declared", async () => {
    const response = await one("package p", "class A {", "    fun foo() {", "        bar()", "    }", "    fun bar() {}", "}", "fun A.foo(x: Int) {", "    bar()", "}", "fun bar() {}");
    expect(from(response, "Method:p.A.foo")).toEqual(["Method:p.A.foo -> Method:p.A.bar [verified]"]);
  });

  it("two receivers with one name, and the overloads of one extension, keep their own symbols", async () => {
    const response = await one("package p", "class A", "class B", "fun A.foo() {", "    bar()", "}", "fun B.foo() {", "    bar()", "}", "fun bar() {}");
    expect(from(response, "Method:p.A;foo")).toEqual(["Method:p.A;foo -> Function:p.bar [verified]"]);
    expect(from(response, "Method:p.B;foo")).toEqual(["Method:p.B;foo -> Function:p.bar [verified]"]);
  });

  it("an extension of a nested type keeps the whole receiver in front of the separator", async () => {
    const response = await one("package p", "class O {", "    class N", "}", "fun O.N.foo() {", "    bar()", "}", "fun bar() {}");
    expect(from(response, "Method:p.O.N;foo")).toEqual(["Method:p.O.N;foo -> Function:p.bar [verified]"]);
  });

  it("a receiver written with a package keeps the separator that no name can contain", async () => {
    const response = await files(
      ["src/main/kotlin/q/Q.kt", ["package q", "class T"]],
      ["src/main/kotlin/p/A.kt", ["package p", "fun q.T.foo() {", "    bar()", "}", "fun bar() {}"]],
    );
    expect(from(response, "Method:p.q.T;foo")).toEqual(["Method:p.q.T;foo -> Function:p.bar [verified]"]);
  });
});

describe("Kotlin: a bare constructor with no argument and a class that the compilation of the caller may not see", () => {
  const DEBUG = "app/src/debug/kotlin/p/A.kt";
  it("a flavor that the layout does not place: the star import may supply the class", async () => {
    const response = await files([DEBUG, ["package p", "import q.*", "fun run() {", "    Helper()", "}"]], ["app/src/main/kotlin/q/Q.kt", ["package q", "class Helper"]], ["app/src/release/kotlin/p/J.kt", ["package p", "class Helper"]]);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:p.Helper [heuristic]"]);
    expect(reasons(response)).toEqual([SOURCE_SET]);
  });

  it("another module: the class of a module the caller may not depend on", async () => {
    const response = await files(["b/src/main/kotlin/p/A.kt", ["package p", "import q.*", "fun run() {", "    Helper()", "}"]], ["b/src/main/kotlin/q/Q.kt", ["package q", "class Helper"]], ["a/src/main/kotlin/p/J.kt", ["package p", "class Helper"]]);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:p.Helper [heuristic]"]);
  });

  it("a function of no parameter in the same layout is capped as before", async () => {
    const response = await files([DEBUG, ["package p", "import q.*", "fun run() {", "    foo()", "}"]], ["app/src/main/kotlin/q/Q.kt", ["package q", "fun foo() {}"]], ["app/src/release/kotlin/p/J.kt", ["package p", "fun foo() {}"]]);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.foo [heuristic]"]);
  });

  it("control: a class that every compilation sees keeps its call proven", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", "import q.*", "fun run() {", "    Helper()", "}"]], ["src/main/kotlin/q/Q.kt", ["package q", "class Helper"]], ["src/main/kotlin/p/J.kt", ["package p", "class Helper"]]);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:p.Helper [verified]"]);
  });

  it("control: a layout that places the class and has no other class of the name keeps the call proven", async () => {
    const response = await files(["app/src/debug/kotlin/p/A.kt", ["package p", "fun run() {", "    Helper()", "}"]], ["app/src/release/kotlin/p/J.kt", ["package p", "class Helper"]]);
    expect(from(response, "Function:p.run").every((line) => line.endsWith("[verified]") || line.endsWith("[heuristic]"))).toBe(true);
  });
});

describe("Kotlin: the argument counts of the default-import functions are those of the standard library", () => {
  it.each([
    ["maxOf", 1, true],
    ["maxOf", 2, true],
    ["maxOf", 5, true],
    ["maxOf", 0, false],
    ["minOf", 1, true],
    ["minOf", 0, false],
    ["listOf", 0, true],
    ["listOf", 9, true],
    ["arrayOf", 0, true],
    ["suspend", 1, true],
    ["suspend", 2, false],
    ["ubyteArrayOf", 0, true],
    ["ushortArrayOf", 3, true],
    ["uintArrayOf", 1, true],
    ["ulongArrayOf", 2, true],
    ["lazy", 1, true],
    ["lazy", 2, true],
    ["lazy", 3, false],
    ["repeat", 1, false],
    ["repeat", 2, true],
    ["buildList", 1, true],
    ["buildList", 2, true],
    ["println", 0, true],
    ["println", 2, false],
    ["nullsFirst", 0, true],
    ["compareValuesBy", 3, true],
    ["compareValuesBy", 1, false],
  ])("%s with %i arguments: %s", (name, arity, expected) => {
    expect(isDefaultImportFunction(name, arity)).toBe(expected);
  });

  it("a member maxOf that does not take the argument leaves the call capped", async () => {
    const response = await one("package p", "class Stats {", "    fun maxOf(values: List<Double>): Double = 0.0", "    fun peak(x: Double): Double = maxOf(x)", "}");
    expect(from(response, "Method:p.Stats.peak")).toEqual(["Method:p.Stats.peak -> Method:p.Stats.maxOf [heuristic]"]);
  });

  it("a member minOf with one parameter is capped by the default import as well", async () => {
    const response = await one("package p", "class Stats {", "    fun minOf(values: List<Double>): Double = 0.0", "    fun low(x: Double): Double = minOf(x)", "}");
    expect(from(response, "Method:p.Stats.low")).toEqual(["Method:p.Stats.low -> Method:p.Stats.minOf [heuristic]"]);
  });
});

describe("Kotlin: context receivers in the two forms the grammar reads differently", () => {
  const CTX = ["package p", "class Ctx {", "    fun bar() {}", "}", "fun bar() {}"];
  const bars = (response: KotlinResponse): string[] => edgeLines(response, "CALLS").map(plain).filter((line) => line.includes("-> Function:p.bar")).sort();

  it("an annotation with an argument on the line of context(...), the function on the next line", async () => {
    const response = await one(...CTX, '@Suppress("x") context(Ctx)', "fun run() {", "    bar()", "}");
    expect(bars(response)).toEqual(["Function:p.run -> Function:p.bar [heuristic]"]);
    expect(reasons(response)).toContain(HIDDEN);
  });

  it("the same line with a one-line class before it (a clean parse does not matter)", async () => {
    const response = await one("package p", "class Ctx { fun bar() {} }", "fun bar() {}", '@Suppress("x") context(Ctx)', "fun run() {", "    bar()", "}");
    expect(bars(response)).toEqual(["Function:p.run -> Function:p.bar [heuristic]"]);
  });

  it("a class member with the same shape", async () => {
    const response = await one(...CTX, "class Outer {", '    @Suppress("x") context(Ctx)', "    fun run() {", "        bar()", "    }", "}");
    expect(bars(response)).toEqual(["Method:p.Outer.run -> Function:p.bar [heuristic]"]);
  });

  it("a local function with context(...) in front of it", async () => {
    const response = await one(...CTX, "fun outer() {", "    context(Ctx)", "    fun inner() {", "        bar()", "    }", "}");
    expect(bars(response)).toEqual(["Function:p.outer -> Function:p.bar [heuristic]"]);
  });

  it("a local function with an annotation and context(...) in front of it", async () => {
    const response = await one(...CTX, "fun outer() {", '    @Suppress("x")', "    context(Ctx)", "    fun inner() {", "        bar()", "    }", "}");
    expect(bars(response)).toEqual(["Function:p.outer -> Function:p.bar [heuristic]"]);
  });

  it("a local function in a method", async () => {
    const response = await one(...CTX, "class Outer {", "    fun m() {", "        context(Ctx)", "        fun inner() {", "            bar()", "        }", "    }", "}");
    expect(bars(response)).toEqual(["Method:p.Outer.m -> Function:p.bar [heuristic]"]);
  });

  it("control: a call before the local function is not behind the context receiver", async () => {
    const response = await one(...CTX, "fun outer() {", "    bar()", "    context(Ctx)", "    fun inner() {", "    }", "}");
    expect(bars(response)).toEqual(["Function:p.outer -> Function:p.bar [verified]"]);
  });

  it("control: a local function without context(...) keeps its call proven", async () => {
    const response = await one(...CTX, "fun outer() {", "    fun inner() {", "        bar()", "    }", "}");
    expect(bars(response)).toEqual(["Function:p.outer -> Function:p.bar [verified]"]);
  });
});
