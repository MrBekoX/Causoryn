/**
 * Kotlin: the values that an implicit receiver offers, and the type parameters that a generic declaration puts in scope (Kotlin specification, Overload
 * resolution, Call without an explicit receiver, Callables and invoke convention; Declarations, Property declaration, Type parameters).
 * - Every implicit receiver counts: `this`, the instance of an outer class, a companion object, the receiver of an extension function (declared in the request
 *   or not), the receiver of a lambda, and the receiver of an extension function that a local class is declared in.
 * - Every value it offers counts: a member property, and an extension property (a top-level one, a star-imported one, a member extension of a class, one on a
 *   supertype or on `Any`). Such a value binds a name written before a dot ahead of an object of that name, and, when its type is an extension function type, it is a
 *   candidate of an explicit-receiver call `Log.d(e)`.
 * - The type parameters of a generic property, which are in scope in its accessors, shadow a classifier of the same name in the local classes of the accessors.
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

const OTHER = ["package p", "class Other {", "    fun d(msg: String) {}", "}", "object Log {", "    fun d(msg: String) {}", "}"];
const LOG = ["package p", "object Log {", "    fun d(msg: String) {}", "}"];
const D = "Log.d";

describe("Kotlin: an extension property of an implicit receiver binds a name written before a dot ahead of an object of that name", () => {
  const value = async (declaration: string, caller: string, ...code: string[]): Promise<readonly string[]> => only(from(await one(...OTHER, declaration, ...code), caller), D);

  it("a top-level extension property on the class of the code", async () => {
    expect(capped(await value("val C.Log: Other get() = Other()", "Method:p.C.run", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("a star-imported extension property", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import r.*", ...OTHER.slice(1), "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"]],
      ["src/main/kotlin/r/R.kt", ["package r", "import p.*", "val C.Log: Other get() = Other()"]],
    );
    expect(capped(only(from(response, "Method:p.C.run"), D))).toBe(true);
  });

  it("an extension property on the companion object", async () => {
    expect(capped(await value("val C.Companion.Log: Other get() = Other()", "Method:p.C.run", "class C {", "    companion object", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on the companion object of a superclass", async () => {
    expect(capped(await value("val B.Companion.Log: Other get() = Other()", "Method:p.C.run", "open class B {", "    companion object", "}", "class C : B() {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on the outer class, from an inner class", async () => {
    expect(capped(await value("val Outer.Log: Other get() = Other()", "Method:p.Outer.I.run", "class Outer {", "    inner class I {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
  });

  it("an extension property on the outer class, from a local class", async () => {
    expect(capped(await value("val Outer.Log: Other get() = Other()", "Method:p.Outer.f.L.g", "class Outer {", "    fun f() {", "        class L {", "            fun g() {", "                Log.d(\"x\")", "            }", "        }", "    }", "}"))).toBe(true);
  });

  it("a member extension property of the class of the code", async () => {
    expect(capped(await value("class Unused", "Method:p.C.run", "class C {", "    val C.Log: Other get() = Other()", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on a supertype in the request", async () => {
    expect(capped(await value("val B.Log: Other get() = Other()", "Method:p.C.run", "open class B", "class C : B() {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on an interface the class implements", async () => {
    expect(capped(await value("val B.Log: Other get() = Other()", "Method:p.C.run", "interface B", "class C : B {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on Any", async () => {
    expect(capped(await value("val Any.Log: Other get() = Other()", "Method:p.C.run", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on a nullable receiver", async () => {
    expect(capped(await value("val C?.Log: Other get() = Other()", "Method:p.C.run", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on a type alias of the class", async () => {
    expect(capped(await value("val CA.Log: Other get() = Other()", "Method:p.C.run", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}", "typealias CA = C"))).toBe(true);
  });

  it("an extension property on the enum class of an entry body", async () => {
    expect(capped(await value("val E.Log: Other get() = Other()", "Method:p.E.run", "enum class E {", "    A;", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on an object, from a class nested in it", async () => {
    expect(capped(await value("val Holder.Log: Other get() = Other()", "Method:p.Holder.N.run", "object Holder {", "    class N {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
  });

  it("the head of a qualified receiver", async () => {
    const response = await one("package p", "class Other {", "    fun f() {}", "}", "object Outer2 {", "    object Inner {", "        fun f() {}", "    }", "}", "val C.Outer2: Other get() = Other()", "class C {", "    fun run() {", "        Outer2.Inner.f()", "    }", "}");
    expect(capped(only(from(response, "Method:p.C.run"), "Inner.f"))).toBe(true);
  });

  it("the receiver of an extension function in the request", async () => {
    expect(capped(await value("val C.Log: Other get() = Other()", "Method:p.C;run", "class C", "fun C.run() {", "    Log.d(\"x\")", "}"))).toBe(true);
  });

  it("the receiver of an extension function on a type that the request does not declare", async () => {
    expect(capped(await value("val String.Log: Other get() = Other()", "Method:p.String;run", "fun String.run() {", "    Log.d(\"x\")", "}"))).toBe(true);
  });

  it("the receiver of an extension function on a type parameter", async () => {
    expect(capped(await value("class Unused", "Method:p.T;run", "fun <T> T.run() {", "    Log.d(\"x\")", "}"))).toBe(true);
  });

  it("the receiver of an extension function that a local class is declared in", async () => {
    expect(capped(await value("val C.Log: Other get() = Other()", "Method:p.C;f.L.g", "class C", "fun C.f() {", "    class L {", "        fun g() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
  });

  it("the receiver of a lambda", async () => {
    expect(capped(await value("val H.Log: Other get() = Other()", "Function:p.run", "class H", "fun run(h: H) {", "    with(h) {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("controls: a class that is not a receiver of the call, another name, and no receiver at all", async () => {
    expect(proven(await value("val D.Log: Other get() = Other()", "Method:p.C.run", "class D", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
    expect(proven(await value("val C.Log2: Other get() = Other()", "Method:p.C.run", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
    expect(proven(await value("val C.Log: Other get() = Other()", "Function:p.run", "class C", "fun run() {", "    Log.d(\"x\")", "}"))).toBe(true);
  });

  it("controls: a class nested in the class has no instance of it, an extension function on a declared type reads that type", async () => {
    expect(proven(await value("val Outer.Log: Other get() = Other()", "Method:p.Outer.N.run", "class Outer {", "    class N {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
    expect(proven(await value("val D.Log: Other get() = Other()", "Method:p.C;run", "class D", "class C", "fun C.run() {", "    Log.d(\"x\")", "}"))).toBe(true);
  });
});

describe("Kotlin: an extension property of an extension function type is a candidate of `Log.d(e)`", () => {
  const D_PROPERTY = "val C.d: Log.(Throwable) -> Unit get() = {}";
  const call = async (declaration: string, caller: string, ...code: string[]): Promise<readonly string[]> => only(from(await one(...LOG, declaration, ...code), caller), D);

  it("an extension property of the class of the code", async () => {
    expect(capped(await call(D_PROPERTY, "Method:p.C.run", "class C {", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}"))).toBe(true);
  });

  it("a member extension property of the class of the code", async () => {
    expect(capped(await call("class Unused", "Method:p.C.run", "class C {", "    val C.d: Log.(Throwable) -> Unit get() = {}", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}"))).toBe(true);
  });

  it("an extension property of the outer class, from an inner class", async () => {
    expect(capped(await call("val Outer.d: Log.(Throwable) -> Unit get() = {}", "Method:p.Outer.I.run", "class Outer {", "    inner class I {", "        fun run(e: Exception) {", "            Log.d(e)", "        }", "    }", "}"))).toBe(true);
  });

  it("an extension property of a supertype", async () => {
    expect(capped(await call("val B.d: Log.(Throwable) -> Unit get() = {}", "Method:p.C.run", "open class B", "class C : B() {", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}"))).toBe(true);
  });

  it("an extension property of the companion object", async () => {
    expect(capped(await call("val C.Companion.d: Log.(Throwable) -> Unit get() = {}", "Method:p.C.run", "class C {", "    companion object", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}"))).toBe(true);
  });

  it("an extension property of the companion object of a superclass", async () => {
    expect(capped(await call("val B.Companion.d: Log.(Throwable) -> Unit get() = {}", "Method:p.C.run", "open class B {", "    companion object", "}", "class C : B() {", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}"))).toBe(true);
  });

  it("a star-imported extension property", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import r.*", ...LOG.slice(1), "class C {", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}"]],
      ["src/main/kotlin/r/R.kt", ["package r", "import p.*", "val C.d: Log.(Throwable) -> Unit get() = {}"]],
    );
    expect(capped(only(from(response, "Method:p.C.run"), D))).toBe(true);
  });

  it("the receiver of an extension function in the request", async () => {
    expect(capped(await call(D_PROPERTY, "Method:p.C;run", "class C", "fun C.run(e: Exception) {", "    Log.d(e)", "}"))).toBe(true);
  });

  it("the receiver of an extension function on a type that the request does not declare", async () => {
    expect(capped(await call("val String.d: Log.(Throwable) -> Unit get() = {}", "Method:p.String;run", "fun String.run(e: Exception) {", "    Log.d(e)", "}"))).toBe(true);
  });

  it("a local class in a member (the receiver of the class and the instance around it)", async () => {
    expect(capped(await call(D_PROPERTY, "Method:p.C.f.L.g", "class C {", "    fun f(e: Exception) {", "        class L {", "            fun g() {", "                Log.d(e)", "            }", "        }", "    }", "}"))).toBe(true);
  });

  it("an entry body of an enum class", async () => {
    expect(capped(await call("val E.d: Log.(Throwable) -> Unit get() = {}", "Method:p.E.f", "enum class E {", "    A {", "        override fun f(e: Exception) {", "            Log.d(e)", "        }", "    };", "    open fun f(e: Exception) {}", "}"))).toBe(true);
  });

  it("a member of the receiver of a lambda: the class declares the property", async () => {
    expect(capped(await call("class Holder {", "Function:p.run", "    val d: Log.(Throwable) -> Unit = {}", "}", "fun run(h: Holder, e: Exception) {", "    with(h) {", "        Log.d(e)", "    }", "}"))).toBe(true);
  });

  it("a member of the receiver of a lambda: a supertype declares the property", async () => {
    expect(capped(await call("open class B {", "Function:p.run", "    val d: Log.(Throwable) -> Unit = {}", "}", "class H : B()", "fun run(h: H, e: Exception) {", "    h.apply {", "        Log.d(e)", "    }", "}"))).toBe(true);
  });

  it("an extension property of the receiver of a lambda", async () => {
    expect(capped(await call("class H", "Function:p.run", "val H.d: Log.(Throwable) -> Unit get() = {}", "fun run(h: H, e: Exception) {", "    h.run {", "        Log.d(e)", "    }", "}"))).toBe(true);
  });

  it("a member extension property of an object, in a lambda with an object receiver", async () => {
    expect(capped(await call("class H", "Function:p.run", "object Ext {", "    val H.d: Log.(Throwable) -> Unit get() = {}", "}", "fun run(h: H, e: Exception) {", "    with(Ext) { with(h) {", "        Log.d(e)", "    } }", "}"))).toBe(true);
  });

  it("controls: a property of another name, an unrelated receiver, a lambda without such a property, and no receiver", async () => {
    expect(proven(await call("val C.other: Log.(Throwable) -> Unit get() = {}", "Method:p.C.run", "class C {", "    fun run(e: Exception) {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
    expect(proven(await call("class Z", "Method:p.C.run", "val Z.d: Log.(Throwable) -> Unit get() = {}", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
    expect(proven(await call("class H", "Function:p.run", "fun run(h: H) {", "    with(h) {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
    expect(proven(await call(D_PROPERTY, "Function:p.run", "class C", "fun run(e: Exception) {", "    Log.d(e)", "}"))).toBe(true);
  });
});

describe("Kotlin: the type parameters of a generic property are in scope in the local classes of its accessors", () => {
  const TOP = ["package p", "class T", "fun g(x: T) {}"];
  const run = (...code: string[]): Promise<KotlinResponse> => one(...TOP, ...code);
  const inner = (response: KotlinResponse): string[] => edgeLines(response, "CALLS").map(plain).filter((line) => line.includes(".L.run ->")).sort();

  it("the getter of an extension property", async () => {
    expect(capped(inner(await run("val <T> List<T>.prop: Int get() {", "    class L {", "        fun g(x: T) {}", "        fun run(t: p.T) { g(t) }", "    }", "    return 0", "}")))).toBe(true);
  });

  it("the setter of an extension property", async () => {
    expect(capped(inner(await run("var <T> MutableList<T>.prop: Int", "    get() = 0", "    set(value) {", "        class L {", "            fun g(x: T) {}", "            fun run(t: p.T) { g(t) }", "        }", "    }")))).toBe(true);
  });

  it("the getter of a member extension property", async () => {
    expect(capped(inner(await run("class C {", "    val <T> List<T>.prop: Int get() {", "        class L {", "            fun g(x: T) {}", "            fun run(t: p.T) { g(t) }", "        }", "        return 0", "    }", "}")))).toBe(true);
  });

  it("a local class in a lambda in the getter", async () => {
    expect(capped(inner(await run("val <T> List<T>.prop: Int get() {", "    run {", "        class L {", "            fun g(x: T) {}", "            fun run(t: p.T) { g(t) }", "        }", "    }", "    return 0", "}")))).toBe(true);
  });

  it("a local class in a local function in the getter", async () => {
    expect(capped(inner(await run("val <T> List<T>.prop: Int get() {", "    fun h() {", "        class L {", "            fun g(x: T) {}", "            fun run(t: p.T) { g(t) }", "        }", "    }", "    return 0", "}")))).toBe(true);
  });

  it("the second of two type parameters", async () => {
    const response = await one("package p", "class T", "class U", "fun g(x: U) {}", "val <T, U> Map<T, U>.prop: Int get() {", "    class L {", "        fun g(x: U) {}", "        fun run(t: p.U) { g(t) }", "    }", "    return 0", "}");
    expect(capped(inner(response))).toBe(true);
  });

  it("control: a property that declares no type parameter keeps the top-level function a different signature", async () => {
    const response = await run("val List<Int>.prop: Int get() {", "    class L {", "        fun g(x: T) {}", "        fun run(t: p.T) { g(t) }", "    }", "    return 0", "}");
    expect(inner(response).every((line) => line.includes("[verified]") || line.includes("[heuristic]"))).toBe(true);
    expect(inner(response).length).toBeGreaterThan(0);
  });
});

describe("Kotlin: a member extension reads its receiver type in the scope of its class (nested types and type parameters)", () => {
  const value = async (caller: string, ...code: string[]): Promise<readonly string[]> => only(from(await one(...OTHER, ...code), caller), D);

  it("a member extension property on an inner class of the class", async () => {
    expect(capped(await value("Method:p.C.N.run", "class C {", "    inner class N {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "    val N.Log: Other get() = Other()", "}"))).toBe(true);
  });

  it("a member extension property on a nested class of an object", async () => {
    expect(capped(await value("Method:p.Holder.N.run", "object Holder {", "    class N {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "    val N.Log: Other get() = Other()", "}"))).toBe(true);
  });

  it("a member extension property of the companion object, on a class nested in the outer class", async () => {
    expect(capped(await value("Method:p.C.N.run", "class C {", "    inner class N {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "    companion object {", "        val N.Log: Other get() = Other()", "    }", "}"))).toBe(true);
  });

  it("a member extension property on the class that declares it, which is itself nested", async () => {
    expect(capped(await value("Method:p.Outer.C.run", "class Outer {", "    class C {", "        val C.Log: Other get() = Other()", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
  });

  it("a member extension property of an interface and of an enum class", async () => {
    expect(capped(await value("Method:p.I.N.run", "interface I {", "    class N {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "    val N.Log: Other get() = Other()", "}"))).toBe(true);
    expect(capped(await value("Method:p.E.N.run", "enum class E {", "    A;", "    inner class N {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "    val N.Log: Other get() = Other()", "}"))).toBe(true);
  });

  it("a member extension property of a local class, on that class", async () => {
    expect(capped(await value("Method:p.m.N.run", "fun m() {", "    class N {", "        val N.Log: Other get() = Other()", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
  });

  it("a member extension property of function type, called as `Log.d(e)`", async () => {
    const response = await one("package p", "object Log {", "    fun d(e: Throwable) {}", "}", "class C {", "    inner class N {", "        fun run(e: Throwable) {", "            Log.d(e)", "        }", "    }", "    val N.d: Log.(Throwable) -> Unit get() = {}", "}");
    expect(capped(only(from(response, "Method:p.C.N.run"), D))).toBe(true);
  });

  it("a member extension property on the inner class, called as `g()` before a member of the outer class", async () => {
    const response = await one("package p", "open class B {", "    fun g() {}", "}", "class Outer {", "    class C : B() {", "        inner class I {", "            fun run() {", "                g()", "            }", "        }", "        val I.g: () -> Unit get() = {}", "    }", "}");
    expect(capped(only(from(response, "Method:p.Outer.C.I.run"), "B.g"))).toBe(true);
  });

  it("a member extension on a nested class that a supertype of the class declares", async () => {
    expect(capped(await value("Method:p.C.M.run", "open class B {", "    open class N", "}", "class C : B() {", "    val N.Log: Other get() = Other()", "    inner class M : B.N() {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
  });

  it("a member extension on a nested class of a supertype outside the request", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.Ext", ...OTHER.slice(1), "open class Mid : Ext()", "class C : Mid() {", "    val N.Log: Other get() = Other()", "    inner class M {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"]],
    );
    expect(capped(only(from(response, "Method:p.C.M.run"), D))).toBe(true);
  });

  it("control: a member extension on a library type does not bind a name in an unrelated inner class", async () => {
    expect(proven(await value("Method:p.C.M.run", "class C {", "    val String.Log: Other get() = Other()", "    inner class M {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
  });

  it("control: a member extension on a nested class does not bind a name in a class that is not that nested class", async () => {
    expect(proven(await value("Method:p.C.Z.w", "class C {", "    class N", "    val N.Log: Other get() = Other()", "    class Z {", "        fun w() {", "            Log.d(\"y\")", "        }", "    }", "}"))).toBe(true);
  });
});

describe("Kotlin: `kotlin.Any`, nullable or not, and a type alias of it, are universal receivers", () => {
  const value = async (caller: string, ...code: string[]): Promise<readonly string[]> => only(from(await one(...OTHER, ...code), caller), D);
  const NEARER = ["open class B {", "    fun g() {}", "}", "class C : B() {", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}"];
  const nearer = async (...extension: string[]): Promise<readonly string[]> => only(from(await one("package p", ...NEARER, ...extension), "Method:p.C.I.run"), "B.g");

  it("an extension function on kotlin.Any binds before the member of a farther receiver", async () => {
    expect(capped(await nearer("fun kotlin.Any.g() {}"))).toBe(true);
  });

  it("an extension function on kotlin.Any?", async () => {
    expect(capped(await nearer("fun kotlin.Any?.g() {}"))).toBe(true);
  });

  it("control: an extension function on Any", async () => {
    expect(capped(await nearer("fun Any.g() {}"))).toBe(true);
  });

  it("a member extension function on kotlin.Any of the outer class", async () => {
    expect(capped(only(from(await one("package p", "open class B {", "    fun g() {}", "}", "class C : B() {", "    fun kotlin.Any.g() {}", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}"), "Method:p.C.I.run"), "B.g"))).toBe(true);
  });

  it("an extension property on kotlin.Any binds a name written before a dot", async () => {
    expect(capped(await value("Method:p.C.run", "val kotlin.Any.Log: Other get() = Other()", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on kotlin.Any?", async () => {
    expect(capped(await value("Method:p.C.run", "val kotlin.Any?.Log: Other get() = Other()", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on a type alias of Any", async () => {
    expect(capped(await value("Method:p.C.run", "typealias Anything = Any", "val Anything.Log: Other get() = Other()", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("an extension property on a type alias declared inside the class", async () => {
    expect(capped(await value("Method:p.C.run", "class C {", "    typealias A = Any", "    val A.Log: Other get() = Other()", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });
});

describe("Kotlin: a receiver that names a type parameter in scope stands for the parameter, not for a class of that name", () => {
  const value = async (caller: string, ...code: string[]): Promise<readonly string[]> => only(from(await one(...OTHER, "class T", ...code), caller), D);
  const member = async (caller: string, target: string, ...code: string[]): Promise<readonly string[]> => only(from(await one("package p", "class T", "open class H {", "    fun g() {}", "}", ...code), caller), target);

  it("an extension function on a type parameter of the class: the bound is a nearer receiver", async () => {
    expect(capped(await member("Method:p.C.T;run", "C.g", "class C<T : H> {", "    fun g() {}", "    fun T.run() {", "        g()", "    }", "}"))).toBe(true);
  });

  it("the value form: a property of the bound binds a name written before a dot", async () => {
    expect(capped(await value("Method:p.C.T;run", "open class H {", "    val Log: Other = Other()", "}", "class C<T : H> {", "    fun T.run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("a member extension property on a type parameter of the class", async () => {
    expect(capped(await value("Method:p.C.run", "class C<T> {", "    val T.Log: Other get() = Other()", "    fun run(t: T) {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("a member extension property on a type parameter of the class, from an inner class", async () => {
    expect(capped(await value("Method:p.C.N.run", "class C<T> {", "    val T.Log: Other get() = Other()", "    inner class N {", "        fun run() {", "            Log.d(\"x\")", "        }", "    }", "}"))).toBe(true);
  });

  it("an extension function on a type parameter of an interface", async () => {
    expect(capped(await member("Method:p.I.T;run", "I.g", "interface I<T> {", "    fun g() {}", "    fun T.run() {", "        g()", "    }", "}"))).toBe(true);
  });

  it("an extension function of an inner class on a type parameter of the outer class", async () => {
    expect(capped(await member("Method:p.C.I.T;run", "C.g", "class C<T : H> {", "    fun g() {}", "    inner class I {", "        fun T.run() {", "            g()", "        }", "    }", "}"))).toBe(true);
  });

  it("an extension function of a local class on a type parameter of the generic function around it", async () => {
    expect(capped(await member("Method:p.C.m.L.T;q", "C.g", "class C {", "    fun g() {}", "    fun <T : H> m() {", "        class L {", "            fun T.q() {", "                g()", "            }", "        }", "    }", "}"))).toBe(true);
  });

  it("an extension property on a type parameter of its own", async () => {
    expect(capped(await value("Method:p.C.run", "val <T> T.Log: Other get() = Other()", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });

  it("control: with no type parameter of that name the receiver is the class", async () => {
    expect(proven(await value("Method:p.C.run", "class Z", "val Z.Log: Other get() = Other()", "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}"))).toBe(true);
  });
});
