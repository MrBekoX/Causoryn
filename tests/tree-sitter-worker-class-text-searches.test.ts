/**
 * A decision is never made by searching the text of a node for a word or a character when the node can hold a string or a comment: the word may be in a string (`@A("vararg")`), the character
 * in an annotation argument (`@A("[")`), the comment markers in a string template that holds a string (`"${"/*"}"`), and the answer changes. Each row is a worker run through the build of the facts, and
 * the comment explains the answer by the language specification, not by what the analyzer does.
 */
import { describe, expect, it } from "vitest";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const run = async (language: "java" | "kotlin" | "php", files: Record<string, string>): Promise<BuiltResponse> =>
  (await measureWork(language, Object.entries(files).map(([path, content]) => ({ path, content })))).response;
const calls = (response: BuiltResponse, from: string): string[] =>
  response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === from).map((edge) => `${edge.to.qualifiedName} ${edge.resolution}`).sort();

/** A type in more parentheses than the reader follows: an unreadable receiver, named by a digest of its text. */
const wrapped = (type: string): string => `${"(".repeat(10)}${type}${")".repeat(10)}`;

const ANNOTATION = "annotation class A(val v: String)";

describe("Kotlin: vararg is a modifier of the parameter, read from the tree", () => {
  // Kotlin specification, Overload resolution: a call without a receiver is tried against the members of the implicit receivers (step 2) before the top-level callables (step 3). A member
  // `f(vararg x: Int)` takes `f(1, 2)`, so it is the callee; a member `f(x: Int)` does not take two arguments, so the top-level `f(a, b)` is.
  it('a string template that holds a string with a comment opener in an annotation argument does not hide the vararg: the member is the callee, no top-level f is proven', async () => {
    const response = await run("kotlin", { "App.kt": lines(ANNOTATION, "class C {", '  fun f(@A("${"/*"}") vararg x: Int) {}', "  fun g() { f(1, 2) }", "}", "fun f(a: Int, b: Int) {}") });
    const found = calls(response, "C.g");
    expect(found.some((edge) => edge.startsWith("C.f "))).toBe(true);
    expect(found.some((edge) => edge === "f verified")).toBe(false);
  });

  it("a plain annotation string and a vararg: the same answer (the control of the template row)", async () => {
    const response = await run("kotlin", { "App.kt": lines(ANNOTATION, "class C {", '  fun f(@A("ok") vararg x: Int) {}', "  fun g() { f(1, 2) }", "}", "fun f(a: Int, b: Int) {}") });
    expect(calls(response, "C.g").some((edge) => edge.startsWith("C.f "))).toBe(true);
  });

  it('an annotation argument that spells "vararg" is a string, not the modifier: the member takes one argument, so f(1, 2) is the top-level f', async () => {
    const response = await run("kotlin", { "App.kt": lines(ANNOTATION, "class C {", '  fun f(@A("vararg") x: Int) {}', "  fun g() { f(1, 2) }", "}", "fun f(a: Int, b: Int) {}") });
    const found = calls(response, "C.g");
    expect(found.some((edge) => edge.startsWith("C.f "))).toBe(false);
    expect(found.some((edge) => edge.startsWith("f "))).toBe(true);
  });

  it("a comment between the modifier and the parameter, and the modifier of a constructor parameter, still make it a vararg", async () => {
    const response = await run("kotlin", {
      "App.kt": lines("class C {", "  fun f(vararg /* c */ x: Int) {}", "  fun g() { f(1, 2, 3) }", "}", "fun f(a: Int, b: Int, c: Int, d: Int) {}"),
    });
    expect(calls(response, "C.g").some((edge) => edge.startsWith("C.f "))).toBe(true);
  });

  it("more modifiers than are read before the vararg: the parameter may be a vararg, so no top-level f is proven", async () => {
    const response = await run("kotlin", { "App.kt": lines(ANNOTATION, "class C {", `  fun f(${'@A("a") '.repeat(600)}vararg x: Int) {}`, "  fun g() { f(1, 2) }", "}", "fun f(a: Int, b: Int) {}") });
    expect(calls(response, "C.g").some((edge) => edge === "f verified")).toBe(false);
  });
});

describe("Kotlin: two unreadable receivers that differ are not the same receiver", () => {
  // An extension on a type that the worker cannot read is named by a digest of the text of the type. The digest is of the text as written, with the comments taken out, and the string template
  // `"${"/*"}"` is one string: the comment that a wrong scan found in it ate the rest of the text, and two different types gave one name.
  it("extensions on two different annotated types with such a string have two names", async () => {
    const response = await run("kotlin", {
      "App.kt": lines(ANNOTATION, `fun ${wrapped('@A("${"/*"}") X')}.h() {}`, `fun ${wrapped('@A("${"/*"}") Y')}.h() {}`, "class X", "class Y"),
    });
    const names = response.nodes.filter((node) => node.qualifiedName.endsWith(";h")).map((node) => node.qualifiedName);
    expect(names.every((name) => name.startsWith("unreadable#"))).toBe(true);
    expect(new Set(names).size).toBe(2);
  });
});

describe("Java: the dims of a parameter are its [ tokens", () => {
  // JLS 8.4.1 and 9.7.4: a type annotation may stand before each dim of a parameter (`String s @A("[") []`, `@Target(TYPE_USE)`), so the annotation text is not part of the dims.
  it('an annotation string with a bracket between the dims adds no dimension: C.f(String s @A("[") []) overrides I.f(String[]), so f(a) in C is one method and is proven', async () => {
    // The two methods have the same signature (JLS 8.4.2), so the one of C overrides the one of I and the call has one callee. With a false dimension the signatures differ, the two are overloads, and
    // the call is no longer proven.
    const response = await run("java", {
      "A.java": lines(
        "import java.lang.annotation.*;",
        "@Target(ElementType.TYPE_USE) @interface A { String value(); }",
        "interface I { void f(String[] a); }",
        "class C implements I {",
        '  public void f(String s @A("[") []) {}',
        "  void g(String[] a) { f(a); }",
        "}",
      ),
    });
    expect(calls(response, "C.g")).toEqual(["C.f verified"]);
  });

  it("a comment with a bracket between the dims adds none either, and two real dims are two", async () => {
    const response = await run("java", {
      "A.java": lines("interface I { void f(String[][] a); }", "class C implements I {", "  public void f(String s /* [ */ [] []) {}", "  void g(String[][] a) { f(a); }", "}"),
    });
    expect(calls(response, "C.g")).toEqual(["C.f verified"]);
  });
});

describe("PHP: the operator of a call is not read from the text of its scope", () => {
  // A `::` call on a class expression that holds `->` (`$this->cls::f()`) names a class by a value, so the receiver is unknown and the call is unresolved whatever the text says.
  it("`$this->cls::f()` is unresolved: no magic method and no run-time rule of `->` or `static::` applies to it", async () => {
    const response = await run("php", {
      "a.php": lines("<?php", "class C {", "  public $cls;", "  public static function f() {}", "  public function __call($n, $a) {}", "  public function m() { $this->cls::f(); }", "}"),
    });
    expect(calls(response, "C.m").filter((edge) => !edge.endsWith(" unresolved"))).toEqual([]);
  });
});
