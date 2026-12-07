/**
 * Kotlin: the receiver type of an extension is read through the classifier lookup, so a name that stands for a type outside the request is not filed under its written name
 * (Kotlin specification, Declarations, Type alias; Scopes and identifiers; Packages and imports; Overload resolution, Call without an explicit receiver).
 * - A receiver that an import alias, an import from outside the request, a star import from outside the request or a qualified name gives may be a type alias of any type. It
 *   is opaque: it may apply, so it caps the call. `kotlin.Any` and `kotlin.Enum` through an alias are what they are, a universal receiver and a library supertype of an enum.
 * - A type alias declared in the body of a type is a classifier of that type's scope: it shadows a class of the package, an explicit import and a star import of the same
 *   name, for the receiver of an extension and for the receiver of the caller alike.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const files = (...parts: readonly (readonly [string, readonly string[]])[]): Promise<KotlinResponse> =>
  kotlin.analyze(parts.map(([path, lines]) => ({ path, content: [...lines, ""].join("\n") })));
const one = (...lines: string[]): Promise<KotlinResponse> => files(["src/main/kotlin/p/A.kt", lines]);
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const from = (response: KotlinResponse, caller: string): string[] => edgeLines(response, "CALLS").map(plain).filter((line) => line.startsWith(`${caller} ->`)).sort();
const capped = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => !line.endsWith("[verified]"));
const proven = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => line.endsWith("[verified]"));
const only = (lines: readonly string[], target: string): string[] => lines.filter((line) => line.includes(target));

/** A farther receiver holds `g`: `I.run` calls `g()`, which `C` (through `B`) has. */
const NEARER = ["open class B {", "    fun g() {}", "}", "class C : B() {", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}"];
const OTHER = ["class Other {", "    fun d(msg: String) {}", "}", "object Log {", "    fun d(msg: String) {}", "}"];

describe("Kotlin: an extension receiver that an import alias or a name outside the request gives is opaque", () => {
  const nearer = async (...extra: string[]): Promise<readonly string[]> => only(from(await one("package p", ...extra, ...NEARER), "Method:p.C.I.run"), "B.g");
  const value = async (...code: string[]): Promise<readonly string[]> => only(from(await one("package p", ...code, ...OTHER, "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"), "Method:p.C.run"), "Log.d");

  it("an alias import of kotlin.Any: an extension function binds before the member of the farther receiver", async () => {
    expect(capped(await nearer("import kotlin.Any as Thing", "fun Thing.g() {}"))).toBe(true);
  });

  it("an alias import of kotlin.Any: a nullable receiver", async () => {
    expect(capped(await nearer("import kotlin.Any as Thing", "fun Thing?.g() {}"))).toBe(true);
  });

  it("an alias import of kotlin.Any: an extension property binds a name written before a dot", async () => {
    expect(capped(await value("import kotlin.Any as Thing", "val Thing.Log: Other get() = Other()"))).toBe(true);
  });

  it("an alias import of kotlin.Any in another file of the package", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", ...NEARER]], ["src/main/kotlin/p/X.kt", ["package p", "import kotlin.Any as Thing", "fun Thing.g() {}"]]);
    expect(capped(only(from(response, "Method:p.C.I.run"), "B.g"))).toBe(true);
  });

  it("an alias import of java.lang.Object", async () => {
    expect(capped(await nearer("import java.lang.Object as Obj", "fun Obj.g() {}"))).toBe(true);
  });

  it("a member extension function on an alias of kotlin.Any", async () => {
    expect(capped(only(from(await one("package p", "import kotlin.Any as Thing", "open class B {", "    fun g() {}", "}", "class C : B() {", "    fun Thing.g() {}", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}"), "Method:p.C.I.run"), "B.g"))).toBe(true);
  });

  it("an explicit import of a name outside the request, which may be a type alias of Any", async () => {
    expect(capped(await nearer("import q.Anything", "fun Anything.g() {}"))).toBe(true);
  });

  it("an explicit import of an outside name: an extension property", async () => {
    expect(capped(await value("import q.Anything", "val Anything.Log: Other get() = Other()"))).toBe(true);
  });

  it("a star import of a package outside the request", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", ...NEARER]], ["src/main/kotlin/p/X.kt", ["package p", "import q.*", "fun Anything.g() {}"]]);
    expect(capped(only(from(response, "Method:p.C.I.run"), "B.g"))).toBe(true);
  });

  it("a qualified name outside the request", async () => {
    expect(capped(await nearer("fun q.Anything.g() {}"))).toBe(true);
  });

  it("a qualified name whose type alias the request declares in another package", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", ...NEARER, "fun r.Anything.g() {}"]], ["src/main/kotlin/r/R.kt", ["package r", "typealias Anything = Any"]]);
    expect(capped(only(from(response, "Method:p.C.I.run"), "B.g"))).toBe(true);
  });

  it("an alias import of a type alias the request declares in another package", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", "import r.Anything as Whatever", ...NEARER, "fun Whatever.g() {}"]], ["src/main/kotlin/r/R.kt", ["package r", "typealias Anything = Any"]]);
    expect(capped(only(from(response, "Method:p.C.I.run"), "B.g"))).toBe(true);
  });

  it("an alias import of kotlin.Enum applies to an enum before a top-level function of the name", async () => {
    const response = await one("package p", "import kotlin.Enum as En", "enum class E {", "    A;", "    fun run() {", "        g()", "    }", "}", "fun g() {}", "fun En<*>.g() {}");
    expect(capped(only(from(response, "Method:p.E.run"), "p.g"))).toBe(true);
  });

  it("an alias import of kotlin.Comparable applies to an enum", async () => {
    const response = await one("package p", "import kotlin.Comparable as Cmp", "enum class E {", "    A;", "    fun run() {", "        g()", "    }", "}", "fun g() {}", "fun Cmp<*>.g() {}");
    expect(capped(only(from(response, "Method:p.E.run"), "p.g"))).toBe(true);
  });

  it("an alias import of java.io.Serializable applies to an enum", async () => {
    const response = await one("package p", "import java.io.Serializable as Ser", "enum class E {", "    A;", "    fun run() {", "        g()", "    }", "}", "fun g() {}", "fun Ser.g() {}");
    expect(capped(only(from(response, "Method:p.E.run"), "p.g"))).toBe(true);
  });

  it("control: the written Enum applies to an enum", async () => {
    const response = await one("package p", "enum class E {", "    A;", "    fun run() {", "        g()", "    }", "}", "fun g() {}", "fun Enum<*>.g() {}");
    expect(capped(only(from(response, "Method:p.E.run"), "p.g"))).toBe(true);
  });

  it("control: an alias import of a library class that no type of the request has as a supertype does not apply", async () => {
    expect(proven(await nearer("import kotlin.String as Str", "fun Str.g() {}"))).toBe(true);
  });

  it("control: a platform class named with its package does not apply", async () => {
    expect(proven(await nearer("fun java.lang.StringBuilder.g() {}"))).toBe(true);
  });

  it("control: an extension on a type that the request declares applies only to that type", async () => {
    expect(proven(await nearer("class Z", "fun Z.g() {}"))).toBe(true);
  });
});

describe("Kotlin: the receiver of an extension is told apart by what it resolves to, not by how it is written", () => {
  const nearer = async (...extra: string[]): Promise<readonly string[]> => only(from(await one("package p", ...extra, ...NEARER), "Method:p.C.I.run"), "B.g");

  it("a star import of a package of the Java platform (in the file of the extension) brings classes only, so a receiver of that name is the class", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", ...NEARER]], ["src/main/kotlin/p/X.kt", ["package p", "import java.util.*", "fun Date.g() {}"]]);
    expect(proven(only(from(response, "Method:p.C.I.run"), "B.g"))).toBe(true);
  });

  it("a star import of a package outside the request and outside the Java platform may bring a type alias of any type", async () => {
    expect(capped(await nearer("import org.example.types.*", "fun Date.g() {}"))).toBe(true);
  });

  it("a star import of kotlin.collections may bring a type alias (ArrayList)", async () => {
    expect(capped(await nearer("import kotlin.collections.*", "fun Foo.g() {}"))).toBe(true);
  });

  it("an alias import of a class that the request declares is that class: an extension of an unrelated class does not apply", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", "import q.Real as R", ...NEARER, "fun R.g() {}"]], ["src/main/kotlin/q/Real.kt", ["package q", "class Real"]]);
    expect(proven(only(from(response, "Method:p.C.I.run"), "B.g"))).toBe(true);
  });

  it("an alias import of a class that the request declares: the extension applies to that class", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.Real as R", "open class B {", "    fun g() {}", "}", "class C : B() {", "    fun run(r: Real) { }", "}", "fun R.g() {}"]],
      ["src/main/kotlin/q/Real.kt", ["package q", "class Real {", "    fun run() { g() }", "}"]],
    );
    expect(capped(only(from(response, "Method:q.Real.run"), "g"))).toBe(true);
  });

  it("a type alias that an object declares is not in scope outside the object, but a receiver of that name may be one in another file: it is capped", async () => {
    expect(capped(await nearer("object O {", "    typealias Foo = Any", "}", "fun Foo.g() {}"))).toBe(true);
  });

  it("a qualified name whose first segment is a nested type alias of a class", async () => {
    expect(capped(await nearer("class Holder {", "    typealias Inner = Any", "}", "fun Holder.Inner.g() {}"))).toBe(true);
  });

  it("an alias import of the generic Comparable with arguments applies to an enum", async () => {
    const response = await one("package p", "import kotlin.Comparable as Cmp", "enum class E {", "    A;", "    fun run() {", "        g()", "    }", "}", "fun g() {}", "fun <T> Cmp<T>.g() {}");
    expect(capped(only(from(response, "Method:p.E.run"), "p.g"))).toBe(true);
  });
});

describe("Kotlin: a type alias declared in the body of a type shadows a class of the package", () => {
  const nearer = async (...inside: string[]): Promise<readonly string[]> =>
    only(from(await one("package p", "class A", "open class B {", "    fun g() {}", "}", "class C : B() {", ...inside, "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}"), "Method:p.C.I.run"), "B.g");
  const value = async (...inside: string[]): Promise<readonly string[]> =>
    only(from(await one("package p", "class A", ...OTHER, "class C {", ...inside, "    fun run() {", "        Log.d(\"x\")", "    }", "}"), "Method:p.C.run"), "Log.d");

  it("an extension property on the alias", async () => {
    expect(capped(await value("    typealias A = Any", "    val A.Log: Other get() = Other()"))).toBe(true);
  });

  it("the receiver of the caller is the alias, which stands for a class that holds the name nearer", async () => {
    const response = await one("package p", "class A", "open class H {", "    fun g() {}", "}", "class C {", "    typealias A = H", "    fun g() {}", "    fun A.run() {", "        g()", "    }", "}");
    expect(capped(only(from(response, "Method:p.C.A;run"), "C.g"))).toBe(true);
  });

  it("a member extension function on the alias applies to a nearer receiver", async () => {
    expect(capped(await nearer("    typealias A = Any", "    fun A.g() {}"))).toBe(true);
  });

  it("an alias declared in an interface", async () => {
    const response = await one("package p", "class A", ...OTHER, "interface C {", "    typealias A = Any", "    val A.Log: Other get() = Other()", "    fun run() {", "        Log.d(\"x\")", "    }", "}");
    expect(capped(only(from(response, "Method:p.C.run"), "Log.d"))).toBe(true);
  });

  it("an alias of the outer class, read from a class nested in it", async () => {
    const response = await one("package p", "class A", ...OTHER, "class C {", "    typealias A = Any", "    class N {", "        val A.Log: Other get() = Other()", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}");
    expect(capped(only(from(response, "Method:p.C.N.run"), "Log.d"))).toBe(true);
  });

  it("an alias shadows an explicit import of the same name", async () => {
    const response = await one("package p", "import q.A", ...OTHER, "class C {", "    typealias A = Any", "    val A.Log: Other get() = Other()", "    fun run() {", "        Log.d(\"x\")", "    }", "}");
    expect(capped(only(from(response, "Method:p.C.run"), "Log.d"))).toBe(true);
  });

  it("an alias shadows a star import of a package that the request declares", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import r.*", ...OTHER, "class C {", "    typealias A = Any", "    val A.Log: Other get() = Other()", "    fun run() {", "        Log.d(\"x\")", "    }", "}"]],
      ["src/main/kotlin/r/R.kt", ["package r", "class A"]],
    );
    expect(capped(only(from(response, "Method:p.C.run"), "Log.d"))).toBe(true);
  });

  it("the head of a qualified name is the alias", async () => {
    const response = await one("package p", "class A {", "    class Inner", "}", "open class H {", "    fun g() {}", "}", "class C {", "    typealias A = H", "    fun g() {}", "    fun A.Inner.run() {", "        g()", "    }", "}");
    expect(capped(only(from(response, "Method:p.C.A.Inner;run"), "C.g"))).toBe(true);
  });

  it("control: an alias of another class does not shadow the package class", async () => {
    const response = await one("package p", "class A", ...OTHER, "class D {", "    typealias A = Any", "}", "class C {", "    val A.Log: Other get() = Other()", "    fun run(a: A) {", "        Log.d(\"x\")", "    }", "}");
    expect(only(from(response, "Method:p.C.run"), "Log.d").every((line) => line.endsWith("[verified]") || line.includes("extension"))).toBe(true);
  });

  it("control: with no class A in the package the alias is still opaque", async () => {
    const response = await one("package p", ...OTHER, "class C {", "    typealias A = Any", "    val A.Log: Other get() = Other()", "    fun run() {", "        Log.d(\"x\")", "    }", "}");
    expect(capped(only(from(response, "Method:p.C.run"), "Log.d"))).toBe(true);
  });
});
