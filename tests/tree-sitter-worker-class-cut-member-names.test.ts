/**
 * Java, Kotlin and PHP: a member type whose qualified name a reader cut is still found. The name of a member is `owner.name`; once that is longer than a qualified name
 * keeps, it is stored under a cut key, so a lookup that builds `owner.name` by concatenation misses it and goes on to a farther type of the same name (JLS 6.4.1: the
 * member types of the nearest class come first). A lookup whose owner or member name was cut is made through the link from the member to its owner, and a name that
 * cannot be keyed that way is open: never proven.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";
import { KotlinSession, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const segment = (at: number, width: number): string => `s${String(at)}${"x".repeat(width - String(at).length - 1)}`;
/** A package of `count` segments of `width` characters. */
const pkg = (count: number, width: number, separator = "."): string => Array.from({ length: count }, (_unused, at) => segment(at, width)).join(separator);
/** What the calls made by the method that starts at `fromLine` point at: the line where each target starts, and how well the edge is proven. */
function callsFrom(response: Awaited<ReturnType<typeof analyzeJava>> | KotlinResponse, fromLine: number): { readonly line: number | undefined; readonly resolution: string }[] {
  const startOf = (qualifiedName: string): number | undefined => response.nodes.find((candidate) => candidate.qualifiedName === qualifiedName)?.span?.startLine;
  return response.edges
    .filter((edge) => edge.kind === "CALLS" && startOf(edge.from.qualifiedName) === fromLine)
    .map((edge) => ({ line: startOf(edge.to.qualifiedName), resolution: edge.resolution }));
}

const nothingVerifiedAt = (calls: { line: number | undefined; resolution: string }[], line: number): void => {
  expect(calls.filter((call) => call.line === line && call.resolution === "verified")).toEqual([]);
};

describe("Java: a member type whose qualified name was cut is the nearer type", () => {
  const LONG_PACKAGE = pkg(7, 70);
  const LONG_CLASS = `C${"c".repeat(40)}`;

  it("h1: a nested static class of a long class hides the one of the outer class", async () => {
    const response = await analyzeJava([
      {
        path: "p/A.java",
        content: [`package ${LONG_PACKAGE};`, "class A {", "  static class D { D() {} }", `  static class ${LONG_CLASS} {`, "    static class D { D() {} }", "    static void g() { new D(); }", "  }", "}", ""].join("\n"),
      },
    ]);
    const calls = callsFrom(response, 6);
    expect(calls.length).toBeGreaterThan(0);
    // The D of the long class (line 5) is the one the call creates; the D of A (line 3) lies farther and is never the proven target.
    nothingVerifiedAt(calls, 3);
  });

  it("h3: a member class of a local class hides the local class of the same name (a deep path cuts the qualified name)", async () => {
    const response = await analyzeJava([
      {
        path: `${LONG_PACKAGE.replaceAll(".", "/")}/A.java`,
        content: [`package ${LONG_PACKAGE};`, "public class A {", "  void m() {", "    class K { K() {} }", "    class M {", "      class K { K() {} }", "      void g() { new K(); }", "    }", "  }", "}", ""].join("\n"),
      },
    ]);
    const calls = callsFrom(response, 7);
    expect(calls.length).toBeGreaterThan(0);
    // The member K of M (line 6) is read; the local K (line 4) lies farther.
    nothingVerifiedAt(calls, 4);
  });

  it("control: the same shapes with short names are proven to the member type", async () => {
    const response = await analyzeJava([
      { path: "p/A.java", content: ["package p;", "class A {", "  static class D { D() {} }", "  static class C {", "    static class D { D() {} }", "    static void g() { new D(); }", "  }", "}", ""].join("\n") },
    ]);
    expect(callsFrom(response, 6)).toEqual([{ line: 5, resolution: "verified" }]);
  });

  it("a member type that the cut owner inherits from its supertype is found too", async () => {
    const response = await analyzeJava([
      {
        path: "p/A.java",
        content: [`package ${LONG_PACKAGE};`, "class A {", "  static class D { D() {} }", `  static class ${LONG_CLASS} extends B {`, "    static void g() { new D(); }", "  }", "  static class B {", "    static class D { D() {} }", "  }", "}", ""].join("\n"),
      },
    ]);
    const calls = callsFrom(response, 5);
    expect(calls.length).toBeGreaterThan(0);
    nothingVerifiedAt(calls, 3);
  });
});

describe("Kotlin: a nested class whose qualified name was cut is the nearer classifier", () => {
  const LONG_PACKAGE = pkg(7, 70);
  const LONG_CLASS = `C${"c".repeat(40)}`;
  const source = (header: string, nearer: string): string =>
    [header, "class A {", "    class D {", "        fun f() {}", "    }", `    class ${nearer} {`, "        class D {", "            fun f() {}", "        }", "        fun g() {", "            D().f()", "        }", "    }", "}", ""].join("\n");

  it("a nested class of a long class hides the one of the outer class, for the class and for a call on it", async () => {
    const result = await kotlin.analyze([{ path: `src/main/kotlin/${LONG_PACKAGE.replaceAll(".", "/")}/A.kt`, content: source(`package ${LONG_PACKAGE}`, LONG_CLASS) }]);
    const calls = callsFrom(result, 10);
    expect(calls.length).toBeGreaterThan(0);
    // The D of the long class (line 7) is the one the call reads; the D of A (lines 3 and 4) lies farther and is no target at all, proven or not.
    expect(calls.some((call) => call.line === 7)).toBe(true);
    expect(calls.filter((call) => call.line === 3 || call.line === 4)).toEqual([]);
  });

  it("control: the same shape with short names is proven to the nearer class", async () => {
    const result = await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: source("package p", "C") }]);
    const calls = callsFrom(result, 10);
    expect(calls.some((call) => call.line === 7 && call.resolution === "verified")).toBe(true);
    nothingVerifiedAt(calls, 3);
  });
});

describe("PHP: a name read in a namespace that was cut is not proven", () => {
  // PHP has no member types: a name is the namespace and the name. A cut namespace is no prefix of what the lookup concatenates, so the names read in it are not proven.
  const BS = "\\";
  const NS = `V${BS}${Array.from({ length: 8 }, (_unused, at) => segment(at, 70)).join(BS)}`;
  const calls = async (...files: { path: string; content: string }[]): Promise<string[]> => phpLines(await analyzePhp(files), "CALLS");
  const notVerified = (lines: readonly string[]): boolean => lines.every((line) => !/ verified$/u.test(line));

  it("a class of the cut namespace and one of another namespace with the same name", async () => {
    const lines = await calls(
      { path: "src/a.php", content: `<?php namespace ${NS}; class Foo { public static function m() {} } function g() { Foo::m(); new Foo(); }` },
      { path: "src/b.php", content: "<?php namespace App; class Foo { public static function m() {} }" },
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(notVerified(lines)).toBe(true);
  });

  it("a relative name and a `namespace\` name of the cut namespace", async () => {
    const lines = await calls(
      { path: "src/a.php", content: `<?php namespace ${NS}; class Foo { public static function m() {} }` },
      { path: "src/c.php", content: `<?php namespace ${NS}${BS}Sub; class Foo { public static function m() {} }` },
      { path: "src/d.php", content: `<?php namespace ${NS}; function g() { Sub${BS}Foo::m(); namespace${BS}Foo::m(); }` },
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(notVerified(lines)).toBe(true);
  });

  it("a function of the cut namespace and a global one of the same name", async () => {
    const lines = await calls(
      { path: "src/a.php", content: `<?php namespace ${NS}; function helper() {} function g() { helper(); }` },
      { path: "src/b.php", content: "<?php function helper() {}" },
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(notVerified(lines)).toBe(true);
  });
});
