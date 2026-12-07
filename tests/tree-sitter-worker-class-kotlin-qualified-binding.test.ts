/**
 * Kotlin: a qualified name is bound at its head, once, and the rest of the name is read in what the head names.
 * - `A.make()` is a call on the classifier that `A` stands for where the call is written. A classifier of the name that a class declares itself, or that its companion object
 *   declares (a nested object, an enum, a nested class), is nearer than the class of the package, so the call never goes to the companion object of the package class
 *   (Kotlin specification, Scopes and identifiers: Linked scopes; Declarations: Classifier declaration scopes and Companion objects).
 * - A qualified type name `A.X` binds `A` first. When `A` is a classifier of a nearer scope and `X` is not a nested classifier of it, the name stands for something that is not
 *   followed (a property of an object has a value, not a type); it never falls back to `X` of a farther `A` (Kotlin specification, Declarations: Type alias and Classifier
 *   declaration; Type system: Type expressions).
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const one = (...lines: string[]): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]);
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const from = (response: KotlinResponse, caller: string): string[] => edgeLines(response, "CALLS").map(plain).filter((line) => line.startsWith(`${caller} ->`)).sort();
const verified = (lines: readonly string[]): string[] => lines.filter((line) => line.endsWith("[verified]"));

describe("Kotlin: a call on a name goes to the nearest classifier of that name", () => {
  const PACKAGE_A = ["package p", "class A {", "    companion object {", "        fun make() {}", "    }", "}"];

  it("a nested object of the class is the receiver, not the companion object of the class of the package", async () => {
    const response = await one(...PACKAGE_A, "class C {", "    object A {", "        fun make() {}", "    }", "    fun f() {", "        A.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.C.A.make [verified]"]);
  });

  it("an object of the companion object of the class is the receiver", async () => {
    const response = await one(...PACKAGE_A, "class C {", "    companion object {", "        object A {", "            fun make() {}", "        }", "    }", "    fun f() {", "        A.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.C.Companion.A.make [verified]"]);
  });

  it("the call is written in an inner class of the class that declares the nearer object", async () => {
    const response = await one(...PACKAGE_A, "class C {", "    object A {", "        fun make() {}", "    }", "    inner class I {", "        fun f() {", "            A.make()", "        }", "    }", "}");
    expect(from(response, "Method:p.C.I.f")).toEqual(["Method:p.C.I.f -> Method:p.C.A.make [verified]"]);
  });

  it("a nested enum of the name has an implicit valueOf that the call reaches; the companion object of the package class is not it", async () => {
    const response = await one("package p", "class A {", "    companion object {", "        fun valueOf(name: String) {}", "    }", "}", "class C {", "    enum class A { X; }", "    fun f() {", "        A.valueOf(\"X\")", "    }", "}");
    expect(verified(from(response, "Method:p.C.f"))).toEqual([]);
  });

  it("a nested class that has a companion object of its own goes through that companion", async () => {
    const response = await one(...PACKAGE_A, "class C {", "    class A {", "        companion object {", "            fun make() {}", "        }", "    }", "    fun f() {", "        A.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.C.A.Companion.make [verified]"]);
  });

  it("a nested class of the companion object of the class, with a companion object of its own", async () => {
    const response = await one(...PACKAGE_A, "class C {", "    companion object {", "        class A {", "            companion object {", "                fun make() {}", "            }", "        }", "    }", "    fun f() {", "        A.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.C.Companion.A.Companion.make [verified]"]);
  });

  it("a nested object of an outer class is nearer than the class of the package, from a nested class", async () => {
    const response = await one(...PACKAGE_A, "class C {", "    object A {", "        fun make() {}", "    }", "    class N {", "        fun f() {", "            A.make()", "        }", "    }", "}");
    expect(from(response, "Method:p.C.N.f")).toEqual(["Method:p.C.N.f -> Method:p.C.A.make [verified]"]);
  });

  it("a nested type alias of the name is nearer than the class of the package: the call is not proven", async () => {
    const response = await one(...PACKAGE_A, "open class H {", "    companion object {", "        fun make() {}", "    }", "}", "class C {", "    typealias A = H", "    fun f() {", "        A.make()", "    }", "}");
    expect(verified(from(response, "Method:p.C.f"))).toEqual([]);
  });

  it("a local class of the name is nearer than the class of the package", async () => {
    const response = await one(...PACKAGE_A, "class C {", "    fun f() {", "        object A {", "            fun make() {}", "        }", "        A.make()", "    }", "}");
    expect(verified(from(response, "Method:p.C.f")).filter((line) => line.includes("p.A.Companion"))).toEqual([]);
  });

  it("control: the class of the package is the receiver when no nearer classifier has the name", async () => {
    const response = await one(...PACKAGE_A, "class C {", "    fun f() {", "        A.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.Companion.make [verified]"]);
  });

  it("control: a nested object of another class is not in scope", async () => {
    const response = await one(...PACKAGE_A, "class D {", "    object A {", "        fun make() {}", "    }", "}", "class C {", "    fun f() {", "        A.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.Companion.make [verified]"]);
  });

  it("control: the package class is in another file, so the nearer object is the only A that the call can see", async () => {
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/p/A.kt", content: [...PACKAGE_A, ""].join("\n") },
      { path: "src/main/kotlin/p/C.kt", content: ["package p", "class C {", "    object A {", "        fun make() {}", "    }", "    fun f() {", "        A.make()", "    }", "}", ""].join("\n") },
    ]);
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.C.A.make [verified]"]);
  });
});

describe("Kotlin: a qualified name whose head is bound nearer never falls back to a farther head", () => {
  const FAR = ["package p", "class A {", "    object X {", "        fun make() {}", "    }", "}", "class Q {", "    fun make() {}", "}"];

  it("`A.X.make()` where a nested object A has a property X: the object X of the package class is not the receiver", async () => {
    const response = await one(...FAR, "class C {", "    object A {", "        val X = Q()", "    }", "    fun f() {", "        A.X.make()", "    }", "}");
    expect(verified(from(response, "Method:p.C.f"))).toEqual([]);
  });

  it("the same object inside the companion object of the class", async () => {
    const response = await one(...FAR, "class C {", "    companion object {", "        object A {", "            val X = Q()", "        }", "    }", "    fun f() {", "        A.X.make()", "    }", "}");
    expect(verified(from(response, "Method:p.C.f"))).toEqual([]);
  });

  it("a nested class A whose member X is a nested object is read in A", async () => {
    const response = await one(...FAR, "class C {", "    class A {", "        object X {", "            fun make() {}", "        }", "    }", "    fun f() {", "        A.X.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.C.A.X.make [verified]"]);
  });

  it("a local object A with a property X: the farther A.X is not the receiver", async () => {
    const response = await one(...FAR, "class C {", "    fun f() {", "        object A {", "            val X = Q()", "        }", "        A.X.make()", "    }", "}");
    expect(verified(from(response, "Method:p.C.f")).filter((line) => line.includes("p.A.X"))).toEqual([]);
  });

  it("a nested type alias A hides the class A of the package for `A.X`", async () => {
    const response = await one(...FAR, "class C {", "    typealias A = Q", "    fun f() {", "        A.X.make()", "    }", "}");
    expect(verified(from(response, "Method:p.C.f"))).toEqual([]);
  });

  it("a qualified type that is written as a supertype binds its head first", async () => {
    const response = await one("package p", "open class Base {", "    fun g() {}", "}", "class A {", "    open class X : Base()", "}", "class C {", "    object A {", "        val X = 1", "    }", "    class D : A.X() {", "        fun f() {", "            g()", "        }", "    }", "}");
    // `A.X` names a property of the object A, which is no class: the supertype is not the class X of the package class, so no member is inherited from it.
    expect(verified(from(response, "Method:p.C.D.f"))).toEqual([]);
  });

  it("control: the head is bound at the package and the tail is a nested object of it", async () => {
    const response = await one(...FAR, "class C {", "    fun f() {", "        A.X.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.X.make [verified]"]);
  });

  it("control: a nested object A of another class is not in scope", async () => {
    const response = await one(...FAR, "class D {", "    object A {", "        val X = Q()", "    }", "}", "class C {", "    fun f() {", "        A.X.make()", "    }", "}");
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.X.make [verified]"]);
  });
});
