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
