/**
 * Kotlin: the values, the invoke convention and the type parameters that a call may meet before the declaration the worker found (Kotlin specification, Overload
 * resolution; Scopes and identifiers; Declarations, Type parameters).
 * - A property whose type is an extension function type (`val d: Log.(Throwable) -> Unit`) is a callable of an explicit receiver: `Log.d(e)` is `d.invoke(Log, e)` when
 *   no member takes the arguments. It may be a parameter, a local, a top-level or imported property, or a member of an implicit receiver.
 * - A class name followed by arguments is a constructor, and also `Foo.Companion.invoke(...)`, a callable of the same level: an inapplicable constructor does not end
 *   the walk.
 * - A name before a dot binds a value before a type, level by level: a property of the package before a star-imported type, the members of the receiver of a lambda,
 *   the members that an object expression inherits, the entries of an enclosing enum class, a catch parameter.
 * - The type parameters of a generic function are in scope in the local classes it declares and shadow a classifier of the same name; a nested class, an object or a
 *   companion object does not see the type parameters of the class around it.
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

const LOG = ["package p", "object Log {", "    fun d(msg: String) {}", "}"];

describe("Kotlin: a value of an extension function type is a callable of an explicit receiver", () => {
  it("a parameter of the call's name (this receiver)", async () => {
    const response = await one("package p", "class Builder {", "    fun add(x: String) {}", "    fun run(add: Builder.(Int) -> Unit) {", "        this.add(1)", "    }", "}");
    expect(capped(from(response, "Method:p.Builder.run"))).toBe(true);
  });

  it("a local value", async () => {
    const response = await one(...LOG, "fun run(e: Exception) {", "    val d: Log.(Throwable) -> Unit = {}", "    Log.d(e)", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a parameter", async () => {
    const response = await one(...LOG, "fun run(d: Log.(Throwable) -> Unit, e: Exception) {", "    Log.d(e)", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a parameter of a lambda", async () => {
    const response = await one(...LOG, "fun run(e: Exception) {", "    val g = { d: Log.(Throwable) -> Unit -> Log.d(e) }", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a top-level property of the package, in another file", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", [...LOG, "fun run(e: Exception) {", "    Log.d(e)", "}"]], ["src/main/kotlin/p/B.kt", ["package p", "val d: Log.(Throwable) -> Unit = {}"]]);
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a top-level property brought in by a star import", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.*", "object Log {", "    fun d(msg: String) {}", "}", "fun run(e: Exception) {", "    Log.d(e)", "}"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "val d: p.Log.(Throwable) -> Unit = {}"]],
    );
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a top-level property brought in by an explicit import", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.d", "object Log {", "    fun d(msg: String) {}", "}", "fun run(e: Exception) {", "    Log.d(e)", "}"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "val d: p.Log.(Throwable) -> Unit = {}"]],
    );
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a member of the enclosing class", async () => {
    const response = await one(...LOG, "class C {", "    val d: Log.(Throwable) -> Unit = {}", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}");
    expect(capped(from(response, "Method:p.C.run"))).toBe(true);
  });

  it("a member that the enclosing class inherits", async () => {
    const response = await one(...LOG, "open class B {", "    val d: Log.(Throwable) -> Unit = {}", "}", "class C : B() {", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}");
    expect(capped(from(response, "Method:p.C.run"))).toBe(true);
  });

  it("a property of the companion object of the enclosing class", async () => {
    const response = await one(...LOG, "class C {", "    companion object {", "        val d: Log.(Throwable) -> Unit = {}", "    }", "    fun run(e: Exception) {", "        Log.d(e)", "    }", "}");
    expect(capped(from(response, "Method:p.C.run"))).toBe(true);
  });

  it("a call with no argument is capped when a local value of the name is in scope: Kotlin 1.9 binds the member of no parameter, Kotlin 2.5 binds the value", async () => {
    const response = await one("package p", "object Log {", "    fun d() {}", "}", "fun run(d: Log.() -> Unit) {", "    Log.d()", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Log.d [heuristic]"]);
  });

  it("a call with no argument keeps the member when no local value of the name is in scope (control)", async () => {
    const response = await one("package p", "object Log {", "    fun d() {}", "}", "fun run(e: Log.() -> Unit) {", "    Log.d()", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Log.d [verified]"]);
  });

  it("a value of another name does not cap (control)", async () => {
    const response = await one(...LOG, "val other: Log.(Throwable) -> Unit = {}", "fun run(e: Exception, f: Int) {", "    val g = 1", "    Log.d(\"x\")", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Log.d [verified]"]);
  });

  it("a property of a class that is not a receiver of the call does not cap (control)", async () => {
    const response = await one(...LOG, "class Unrelated {", "    val d: Log.(Throwable) -> Unit = {}", "}", "fun run() {", "    Log.d(\"x\")", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Log.d"))).toEqual(["Function:p.run -> Method:p.Log.d [verified]"]);
  });
});

describe("Kotlin: a class name with arguments may be an invoke operator of its companion object", () => {
  it("a companion invoke that takes other arguments than the constructor", async () => {
    const response = await one("package p", "class Foo(x: Int) {", "    companion object {", "        operator fun invoke(s: String): Foo = Foo(1)", "    }", "}", "fun run() {", "    Foo(\"a\")", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("an extension invoke on the companion, declared in another file", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", "class Foo(x: Int) {", "    companion object", "}", "fun run() {", "    Foo(\"a\")", "}"]], ["src/main/kotlin/p/B.kt", ["package p", "operator fun Foo.Companion.invoke(s: String): Foo = Foo(1)"]]);
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("an extension invoke on Any", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", "class Foo(x: Int) {", "    companion object", "}", "fun run() {", "    Foo(\"a\")", "}"]], ["src/main/kotlin/p/B.kt", ["package p", "operator fun Any.invoke(s: String): Foo = Foo(1)"]]);
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("an invoke the companion inherits from an interface of the request", async () => {
    const response = await one("package p", "interface Maker {", "    operator fun invoke(s: String): Foo", "}", "class Foo(x: Int) {", "    companion object : Maker {", "        override fun invoke(s: String): Foo = Foo(1)", "    }", "}", "fun run() {", "    Foo(\"a\")", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a companion whose supertype is outside the request", async () => {
    const response = await one("package p", "class Foo(x: Int) {", "    companion object : Outside()", "}", "fun run() {", "    Foo(1)", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a qualified class name", async () => {
    const response = await one("package p", "class Foo(x: Int) {", "    companion object {", "        operator fun invoke(s: String): Foo = Foo(1)", "    }", "}", "fun run() {", "    p.Foo(\"a\")", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("a companion with no invoke leaves the constructor proven (control)", async () => {
    const response = await one("package p", "class Foo(x: Int) {", "    companion object {", "        fun other(s: String) {}", "    }", "}", "fun run() {", "    Foo(1)", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Foo.Foo [verified]"]);
  });

  it("an invoke of another number of parameters is not a candidate (control)", async () => {
    const response = await one("package p", "class Foo(x: Int) {", "    companion object {", "        operator fun invoke(a: String, b: String): Foo = Foo(1)", "    }", "}", "fun run() {", "    Foo(1)", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Foo.Foo [verified]"]);
  });

  it("a class without a companion object has no invoke to call (control)", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", "class Foo(x: Int)", "fun run() {", "    Foo(1)", "}"]], ["src/main/kotlin/p/B.kt", ["package p", "operator fun Any.invoke(s: String): Int = 1"]]);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Foo.Foo [verified]"]);
  });

  it("an extension invoke on another companion is not a candidate (control)", async () => {
    const response = await files(["src/main/kotlin/p/A.kt", ["package p", "class Foo(x: Int) {", "    companion object", "}", "class Bar {", "    companion object", "}", "fun run() {", "    Foo(1)", "}"]], ["src/main/kotlin/p/B.kt", ["package p", "operator fun Bar.Companion.invoke(s: Int): Bar = Bar()"]]);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Foo.Foo [verified]"]);
  });
});

describe("Kotlin: a value binds before a type of the name before the dot", () => {
  const OTHER = ["class Other {", "    fun d(msg: String) {}", "}"];

  it("a property of the package binds before a class that a star import brings in", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.*", "fun run() {", "    Log.d(\"x\")", "}"]],
      ["src/main/kotlin/p/B.kt", ["package p", ...OTHER, "val Log = Other()"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "object Log {", "    fun d(msg: String) {}", "}"]],
    );
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("an explicit import binds before a property of the package (control)", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.Log", "fun run() {", "    Log.d(\"x\")", "}"]],
      ["src/main/kotlin/p/B.kt", ["package p", ...OTHER, "val Log = Other()"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "object Log {", "    fun d(msg: String) {}", "}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:q.Log.d [verified]"]);
  });

  it("the receiver of a lambda may have a property of the name", async () => {
    const response = await one(...LOG, ...OTHER, "class Holder {", "    val Log = Other()", "}", "fun run(h: Holder) {", "    with(h) {", "        Log.d(\"x\")", "    }", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("the members that an object expression inherits", async () => {
    const response = await one(...LOG, ...OTHER, "open class Base {", "    val Log = Other()", "}", "fun run() {", "    val r = object : Base() {", "        fun go() {", "            Log.d(\"x\")", "        }", "    }", "}");
    expect(capped(from(response, "Function:p.run"))).toBe(true);
  });

  it("an entry of the enclosing enum class", async () => {
    const response = await one("package p", "object Red {", "    fun d(msg: String) {}", "}", "enum class Color {", "    Red, Green;", "    fun d(msg: String) {}", "    fun go() {", "        Red.d(\"x\")", "    }", "}");
    expect(capped(from(response, "Method:p.Color.go"))).toBe(true);
  });

  it("an entry of the enclosing enum class, from a nested class of it", async () => {
    const response = await one("package p", "object Red {", "    fun d(msg: String) {}", "}", "enum class Color {", "    Red, Green;", "    class Nested {", "        fun go() {", "            Red.d(\"x\")", "        }", "    }", "}");
    expect(capped(from(response, "Method:p.Color.Nested.go"))).toBe(true);
  });

  it("an enum entry of another enum does not cap (control)", async () => {
    const response = await one("package p", "object Red {", "    fun d(msg: String) {}", "}", "enum class Color {", "    Green, Blue", "}", "class C {", "    fun go() {", "        Red.d(\"x\")", "    }", "}");
    expect(from(response, "Method:p.C.go")).toEqual(["Method:p.C.go -> Method:p.Red.d [verified]"]);
  });

  it("a catch parameter", async () => {
    const response = await one("package p", "object Err {", "    fun d(msg: String) {}", "}", "fun Exception.d(msg: String) {}", "fun run() {", "    try { } catch (Err: Exception) { Err.d(\"x\") }", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Err.d"))).toEqual([]);
  });

  it("a loop variable", async () => {
    const response = await one(...LOG, ...OTHER, "fun run(xs: List<Other>) {", "    for (Log in xs) { Log.d(\"x\") }", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Log.d"))).toEqual([]);
  });

  it("a destructured value", async () => {
    const response = await one(...LOG, ...OTHER, "fun run(pair: Pair<Other, Int>) {", "    val (Log, n) = pair", "    Log.d(\"x\")", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Log.d"))).toEqual([]);
  });

  it("a call in a lambda that no name reaches stays proven when it is no scope with a receiver (control: top-level)", async () => {
    const response = await one(...LOG, "fun run() {", "    Log.d(\"x\")", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Log.d"))).toEqual(["Function:p.run -> Method:p.Log.d [verified]"]);
  });
});

describe("Kotlin: the type parameters of a generic function are in scope in its local classes", () => {
  it("a local class in a generic function reads the type parameter, not the class of the same name", async () => {
    const response = await one("package p", "class T", "fun <T> outer() {", "    class L {", "        fun g(x: T) {}", "        fun run(t: p.T) {", "            g(t)", "        }", "    }", "}", "fun g(x: T) {}");
    expect(capped(from(response, "Method:p.outer.L.run"))).toBe(true);
  });

  it("a local class in a function of a generic function", async () => {
    const response = await one("package p", "class T", "fun <T> outer() {", "    fun <U> inner() {", "        class L {", "            fun g(x: T) {}", "            fun run(t: p.T) {", "                g(t)", "            }", "        }", "    }", "}", "fun g(x: T) {}");
    expect(capped(from(response, "Method:p.outer.L.run"))).toBe(true);
  });

  it("a local class in a member function of a generic class", async () => {
    const response = await one("package p", "class T", "class Box<T> {", "    fun m() {", "        class L {", "            fun g(x: T) {}", "            fun run(t: p.T) {", "                g(t)", "            }", "        }", "    }", "}", "fun g(x: T) {}");
    expect(capped(from(response, "Method:p.Box.m.L.run"))).toBe(true);
  });

  it("a function without a type parameter of the name keeps the signature rule (control)", async () => {
    const response = await one("package p", "class T", "fun <U> outer() {", "    class L {", "        fun g(x: T) {}", "        fun run(t: T) {", "            g(t)", "        }", "    }", "}", "fun g(x: T) {}");
    expect(from(response, "Method:p.outer.L.run")).toEqual(["Method:p.outer.L.run -> Method:p.outer.L.g [verified]"]);
  });

  it("a companion object does not see the type parameter of its class", async () => {
    const response = await one("package p", "class Entity", "class Repo<Entity> {", "    fun save(e: Entity) {}", "    companion object {", "        fun save(e: Entity) {}", "    }", "    fun run(x: p.Entity) {", "        save(x)", "    }", "}");
    expect(capped(from(response, "Method:p.Repo.run"))).toBe(true);
  });

  it("a nested object does not see the type parameter of its class", async () => {
    const response = await one("package p", "class Entity", "class Repo<Entity> {", "    fun save(e: Entity) {}", "    object Helper {", "        fun save(e: Entity) {}", "        fun run(x: p.Entity) {", "            save(x)", "        }", "    }", "}", "fun save(e: Entity) {}");
    expect(from(response, "Method:p.Repo.Helper.run")).toEqual(["Method:p.Repo.Helper.run -> Method:p.Repo.Helper.save [verified]"]);
  });

  it("a nested class that is not inner does not see the type parameter of its class", async () => {
    const response = await one("package p", "class Entity", "class Repo<Entity> {", "    class Nest {", "        fun save(e: Entity) {}", "        fun run(x: p.Entity) {", "            save(x)", "        }", "    }", "}", "fun save(e: Entity) {}");
    expect(from(response, "Method:p.Repo.Nest.run")).toEqual(["Method:p.Repo.Nest.run -> Method:p.Repo.Nest.save [verified]"]);
  });

  it("an inner class sees the type parameter of its class (control)", async () => {
    const response = await one("package p", "class Entity", "class Repo<Entity> {", "    inner class In {", "        fun save(e: Entity) {}", "        fun run(x: p.Entity) {", "            save(x)", "        }", "    }", "}", "fun save(e: Entity) {}");
    expect(capped(from(response, "Method:p.Repo.In.run"))).toBe(true);
  });
});

describe("Kotlin: siblings of the Java record, anonymous body, qualified creation and name rules", () => {
  const OTHER = ["class Other {", "    fun d(msg: String) {}", "}"];

  it("a vararg primary constructor is a declaration of the class, so it shares its node with a secondary one (control: the Java implicit constructor has no node)", async () => {
    const response = await one("package p", "class R(vararg val xs: String) {", "    constructor(a: Int, b: Int) : this()", "}", "fun run(): R {", "    return R(\"a\", \"b\")", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.R.R"))).toEqual(["Function:p.run -> Method:p.R.R [verified]"]);
  });

  it("a single vararg primary constructor stays proven (control)", async () => {
    const response = await one("package p", "class R(vararg val xs: String)", "fun run(): R {", "    return R(\"a\", \"b\")", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("p.R"))).toEqual(["Function:p.run -> Method:p.R.R [verified]"]);
  });

  it("an inner class of an object expression is in scope in the whole body, before its declaration too", async () => {
    const response = await one("package p", "open class Base", "class K {", "    fun d() {}", "}", "fun run() {", "    val o = object : Base() {", "        fun go() {", "            K().d()", "        }", "        inner class K {", "            fun d() {}", "        }", "    }", "}");
    expect(from(response, "Method:p.run.go").filter((line) => line.includes("Method:p.K.d") && line.endsWith("[verified]"))).toEqual([]);
  });

  it("a class of an object expression that an enclosing object expression's supertype declares", async () => {
    const response = await one("package p", "open class Base {", "    class K {", "        fun d() {}", "    }", "}", "open class Mid", "class K {", "    fun d() {}", "}", "fun run() {", "    val o = object : Base() {", "        fun go() {", "            val m = object : Mid() {", "                fun again() {", "                    K().d()", "                }", "            }", "        }", "    }", "}");
    expect(from(response, "Method:p.run.again").filter((line) => line.includes("Method:p.K.d") && line.endsWith("[verified]"))).toEqual([]);
  });

  it("a call of an inner class constructor through an object is a member of that object's class", async () => {
    const response = await one("package p", "class Outer {", "    inner class Inner {", "        fun d() {}", "    }", "}", "class Inner {", "    fun d() {}", "}", "fun run(o: Outer) {", "    o.Inner().d()", "}");
    expect(from(response, "Function:p.run").filter((line) => line.endsWith("p.Inner.d [verified]") && !line.includes("Outer"))).toEqual([]);
  });

  it("a star-imported private class does not hide a class of another star import", async () => {
    const response = await files(
      ["src/main/kotlin/q/Q.kt", ["package q", "private class Log {", "    fun d(msg: String) {}", "}", "class Pad"]],
      ["src/main/kotlin/r/R.kt", ["package r", "class Log {", "    fun d(msg: String) {}", "}"]],
      ["src/main/kotlin/p/A.kt", ["package p", "import q.*", "import r.*", "fun run() {", "    Log().d(\"x\")", "}"]],
    );
    expect(from(response, "Function:p.run").filter((line) => line.includes("q.Log"))).toEqual([]);
  });

  it("a parameter of a lambda named like an object", async () => {
    const response = await one(...LOG, ...OTHER, "fun run(xs: List<Other>) {", "    xs.forEach { Log -> Log.d(\"x\") }", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Log.d"))).toEqual([]);
  });

  it("a subject variable of when named like an object", async () => {
    const response = await one(...LOG, ...OTHER, "fun run(o: Other) {", "    when (val Log = o) {", "        else -> Log.d(\"x\")", "    }", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Log.d"))).toEqual([]);
  });

  it("a destructured parameter of a lambda named like an object", async () => {
    const response = await one(...LOG, ...OTHER, "fun run(xs: List<Pair<Other, Int>>) {", "    xs.forEach { (Log, n) -> Log.d(\"x\") }", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Log.d"))).toEqual([]);
  });

  it("a lambda without a value of the name stays proven (control: a lambda may have a receiver, but no type of the request has the value)", async () => {
    const response = await one(...LOG, "fun run(xs: List<String>) {", "    xs.forEach { Log.d(it) }", "}");
    expect(from(response, "Function:p.run").filter((line) => line.includes("Method:p.Log.d"))).toEqual(["Function:p.run -> Method:p.Log.d [verified]"]);
  });
});
