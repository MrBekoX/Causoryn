/**
 * A call written on the name of a type reaches only what the type gives to its own name, in every language.
 * - Kotlin: `A.f()` where `A` is a classifier reaches the members of the companion object of `A`, a nested object or classifier, the entries of an enum and its implicit
 *   statics, and (for a Java class) its static members. It never reaches an instance member of `A`, in the file of `A`, in another file, and through an import
 *   (Kotlin specification, Overload resolution: Call with an explicit type receiver; Declarations: Companion objects).
 * - Java: `A.f()` with a type name reaches a static method only (JLS 15.12.3), so an instance method is never the target of such a call.
 * - PHP: `A::f()` on a method that is not static is valid only where `$this` is an instance of `A` or of a subclass (PHP 8 throws an `Error` otherwise; manual, Classes and
 *   Objects, Static Keyword), which the call rules of the runtime-validity module already decide.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaEdgeLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpEdgeLines } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const files = (...sources: string[]): Promise<KotlinResponse> => kotlin.analyze(sources.map((content, at) => ({ path: `src/main/kotlin/p/F${String(at)}.kt`, content: `${content}\n` })));
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const from = (response: KotlinResponse, caller: string): string[] => edgeLines(response, "CALLS").map(plain).filter((line) => line.startsWith(`${caller} ->`)).sort();

const CALLER = ["package p", "class C {", "    fun f() {", "        A.make()", "    }", "}"].join("\n");

describe("Kotlin: a class name used as a receiver never reaches an instance member of the class", () => {
  it("the class is declared in another file of the package: the companion object's member is the target", async () => {
    const response = await files(CALLER, ["package p", "class A {", "    fun make() {}", "    companion object {", "        fun make() {}", "    }", "}"].join("\n"));
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.Companion.make [verified]"]);
  });

  it("the class is reached through an import", async () => {
    const response = await files(
      ["package p", "import q.A", "class C {", "    fun f() {", "        A.make()", "    }", "}"].join("\n"),
      ["package q", "class A {", "    fun make() {}", "    companion object {", "        fun make() {}", "    }", "}"].join("\n"),
    );
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:q.A.Companion.make [verified]"]);
  });

  it("a named companion object is the target", async () => {
    const response = await files(CALLER, ["package p", "class A {", "    fun make() {}", "    companion object Factory {", "        fun make() {}", "    }", "}"].join("\n"));
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.Factory.make [verified]"]);
  });

  it("an interface with a companion object", async () => {
    const response = await files(CALLER, ["package p", "interface A {", "    fun make()", "    companion object {", "        fun make() {}", "    }", "}"].join("\n"));
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.Companion.make [verified]"]);
  });

  it("a nested class reached as A.B.make() from another file", async () => {
    const response = await files(
      ["package p", "class C {", "    fun f() {", "        A.B.make()", "    }", "}"].join("\n"),
      ["package p", "class A {", "    class B {", "        fun make() {}", "        companion object {", "            fun make() {}", "        }", "    }", "}"].join("\n"),
    );
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.B.Companion.make [verified]"]);
  });

  it("a class with only an instance member of the name: no declaration is the target, in another file and in the same file", async () => {
    const across = await files(CALLER, ["package p", "class A {", "    fun make() {}", "}"].join("\n"));
    expect(from(across, "Method:p.C.f").filter((line) => line.endsWith("[verified]"))).toEqual([]);
    expect(from(across, "Method:p.C.f").join("\n")).not.toContain("Method:p.A.make");
    const same = await files(["package p", "class A {", "    fun make() {}", "}", "class C {", "    fun f() {", "        A.make()", "    }", "}"].join("\n"));
    expect(from(same, "Method:p.C.f").join("\n")).not.toContain("Method:p.A.make");
  });

  it("an interface or an abstract class with only an instance member of the name", async () => {
    const response = await files(CALLER, ["package p", "interface A {", "    fun make()", "}"].join("\n"));
    expect(from(response, "Method:p.C.f").join("\n")).not.toContain("Method:p.A.make");
  });

  it("a companion object that has no member of the name, and a class that has one: still no instance member", async () => {
    const response = await files(CALLER, ["package p", "class A {", "    fun make() {}", "    companion object {", "        fun other() {}", "    }", "}"].join("\n"));
    expect(from(response, "Method:p.C.f").join("\n")).not.toContain("Method:p.A.make");
    expect(from(response, "Method:p.C.f").filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });

  it("a nested object of the class is reached by its name, and its members are its own", async () => {
    const response = await files(
      ["package p", "class C {", "    fun f() {", "        A.make()", "    }", "}"].join("\n"),
      ["package p", "object A {", "    fun make() {}", "}"].join("\n"),
    );
    expect(from(response, "Method:p.C.f")).toEqual(["Method:p.C.f -> Method:p.A.make [verified]"]);
  });

  it("an enum: the implicit statics are not a declaration, and an instance member of the enum is not a candidate", async () => {
    const response = await files(
      ["package p", "class C {", "    fun f() {", "        Color.valueOf(\"X\")", "        Color.bright()", "    }", "}"].join("\n"),
      ["package p", "enum class Color {", "    X;", "    fun bright() {}", "}"].join("\n"),
    );
    const lines = from(response, "Method:p.C.f");
    expect(lines.filter((line) => line.endsWith("[verified]"))).toEqual([]);
    expect(lines.join("\n")).not.toContain("Method:p.Color.bright");
  });

  it("a class whose supertype declares the companion member is not claimed either", async () => {
    const response = await files(
      ["package p", "class C {", "    fun f() {", "        B.make()", "    }", "}"].join("\n"),
      ["package p", "open class A {", "    companion object {", "        fun make() {}", "    }", "}", "class B : A() {", "    fun make() {}", "}"].join("\n"),
    );
    expect(from(response, "Method:p.C.f").join("\n")).not.toContain("Method:p.B.make");
  });
});

describe("Java: a call on a type name reaches a static method only (JLS 15.12.3)", () => {
  const java = (...sources: string[]): ReturnType<typeof analyzeJava> => analyzeJava(sources.map((content, at) => ({ path: `p/F${String(at)}.java`, content })));
  const line = (response: Awaited<ReturnType<typeof analyzeJava>>, caller: string): string[] => javaEdgeLines(response, "CALLS").filter((entry) => entry.startsWith(`${caller} ->`));

  it("a static method is the target", async () => {
    const response = await java("package p; class C { void f() { A.make(); } }", "package p; class A { static void make() {} }");
    expect(line(response, "p.C.f")).toEqual(["p.C.f -> p.A.make verified"]);
  });

  it("an instance method of the name is not the target of a call on the type name", async () => {
    const response = await java("package p; class C { void f() { A.make(); } }", "package p; class A { void make() {} }");
    expect(line(response, "p.C.f").filter((entry) => entry.endsWith(" verified"))).toEqual([]);
  });

  it("a static method of the superclass is the target of the call on the subclass name", async () => {
    const response = await java("package p; class C { void f() { A.make(1); } }", "package p; class A extends B { void other() {} }", "package p; class B { static void make(int x) {} }");
    expect(line(response, "p.C.f")).toEqual(["p.C.f -> p.B.make verified"]);
  });
});

describe("PHP: a non-static method called with :: needs an instance of the class as $this", () => {
  const php = (...sources: string[]): ReturnType<typeof analyzePhp> => analyzePhp(sources.map((content, at) => ({ path: `src/F${String(at)}.php`, content })));
  const src = (...lines: string[]): string => ["<?php", ...lines].join("\n");
  const line = (response: Awaited<ReturnType<typeof analyzePhp>>, caller: string): string[] => phpEdgeLines(response, "CALLS").filter((entry) => entry.startsWith(`${caller} ->`));

  it("a class that is no subclass of A cannot call A::make() on an instance method", async () => {
    const response = await php(src("class A { public function make() {} }", "class C { public function f() { A::make(); } }"));
    expect(line(response, "C.f").filter((entry) => entry.endsWith(" verified"))).toEqual([]);
  });

  it("a subclass of A can", async () => {
    const response = await php(src("class A { public function make() {} }", "class C extends A { public function f() { A::make(); } }"));
    expect(line(response, "C.f")).toEqual(["C.f -> A.make verified"]);
  });

  it("a static method is the target from anywhere", async () => {
    const response = await php(src("class A { public static function make() {} }", "class C { public function f() { A::make(); } }"));
    expect(line(response, "C.f")).toEqual(["C.f -> A.make verified"]);
  });
});
