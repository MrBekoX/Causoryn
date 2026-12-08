/**
 * A file that the parser misreads may declare more than the parser saw, and a line terminator may end a comment where the grammar does not.
 *
 * Hidden top-level types. An unreadable file (`OutlineFile.unreadable`: a scan that was cut, a Java unicode escape that changes a token, a lone carriage return that ends a line
 * comment) may declare top-level types that the parser never saw. Capping the names that it did read is not enough. A top-level type of a package is in scope in every compilation
 * unit of the package and shadows a type-import-on-demand and the implicit import of `java.lang` (JLS 6.4.1: "A package declaration never shadows any other declaration. A
 * type-import-on-demand declaration never causes any other declaration to be shadowed."; JLS 7.5.2; the scope of a top-level type is all the compilation units of its package, JLS
 * 6.3). A single-type import shadows the types of the package that other compilation units declare (JLS 6.4.1), so an import by name is not affected. So a simple type name that a
 * file of the package of an unreadable file resolves through an import on demand, through the platform packages, or as not found, may stand for the hidden type: the resolution is
 * open (capped), and an unreadable file whose package was not read opens every package. Kotlin has the same order (the package before the star imports and the default imports,
 * Kotlin specification, Packages and imports; not checked with kotlinc); PHP binds a class name with the namespace of the file or an import, with no fallback to another namespace.
 *
 * Line terminators. JLS 3.4: a line terminator is LF, CR or CR LF, and a `//` comment ends at it (JLS 3.7). tree-sitter-java reads a lone CR as comment text, so a member written after
 * `// note\r` is invisible to it: the file is unreadable. Kotlin: the grammar's `NL` is `'\n' | '\r' '\n'?` (Kotlin specification, Lexical grammar), a lone CR is a newline and
 * ends a line comment; tree-sitter-kotlin 1.1.0 reads it as comment text, so the same rule holds. PHP: zend_language_scanner ends a single-line comment at `\r`, `\n` or `?>`, and
 * tree-sitter-php 0.24 does the same, so a PHP file with a lone CR in a comment is read correctly (pinned below).
 */
import { afterAll, describe, expect, it } from "vitest";
import { piecesOf } from "../adapters/jvm-php/src/worker/comments.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const javaCalls = async (files: Record<string, string>, caller: string): Promise<string[]> => javaLines(await java(files), "CALLS").filter((line) => line.startsWith(`${caller} ->`));
const kotlinCalls = async (files: Record<string, string>, caller: string): Promise<string[]> =>
  kotlinLines(await kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path, content }))), "CALLS").filter((line) => line.includes(`:${caller} ->`));
const phpCalls = async (files: Record<string, string>, caller: string): Promise<string[]> =>
  phpLines(await analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content }))), "CALLS").filter((line) => line.startsWith(`${caller} ->`));
const verified = (found: readonly string[]): string[] => found.filter((line) => line.endsWith("verified") || line.endsWith("[verified]"));

describe("Java: a top-level type that an unreadable file declares and the parser did not see (javac 17: B.r prints p.Util.m)", () => {
  const UTIL = "package q; public class Util { public static void m() { System.out.println(\"q.Util.m\"); } }";
  const HIDDEN = "class Util { static void m() { System.out.println(\"p.Util.m\"); } }";
  const files = (hiding: string, b = "package p; import q.*; class B { void r() { Util.m(); } }"): Record<string, string> => ({
    "p/A.java": `package p;\nclass A {}\n${hiding}\n`,
    "p/B.java": b,
    "q/Util.java": UTIL,
  });
  const ESCAPE = `// note \\u000A ${HIDDEN}`;
  const CARRIAGE_RETURN = `// note\r ${HIDDEN}`;

  it("control: with no hidden type the call is proven to q.Util.m", async () => {
    expect(await javaCalls(files("// note"), "p.B.r")).toEqual(["p.B.r -> q.Util.m verified"]);
  });

  it("an escape that ends a comment hides p.Util: the import on demand does not prove the call", async () => {
    expect(verified(await javaCalls(files(ESCAPE), "p.B.r"))).toEqual([]);
    expect((await javaCalls(files(ESCAPE), "p.B.r")).length).toBeGreaterThan(0);
  });

  it("a lone carriage return that ends a comment hides p.Util in the same way", async () => {
    expect(verified(await javaCalls(files(CARRIAGE_RETURN), "p.B.r"))).toEqual([]);
  });

  it("a single-type import is not affected (JLS 6.4.1: it shadows the types of the package that other compilation units declare)", async () => {
    expect(await javaCalls(files(ESCAPE, "package p; import q.Util; class B { void r() { Util.m(); } }"), "p.B.r")).toEqual(["p.B.r -> q.Util.m verified"]);
  });

  it("a file of another package is not affected: the hidden type is not in its scope", async () => {
    expect(await javaCalls(files(ESCAPE, "package r; import q.*; class B { void r() { Util.m(); } }"), "r.B.r")).toEqual(["r.B.r -> q.Util.m verified"]);
  });

  it("a creation and a super type of the same name are capped as well", async () => {
    const creation = files(ESCAPE, "package p; import q.*; class B { void r() { new Util(); } }");
    expect(verified(await javaCalls(creation, "p.B.r"))).toEqual([]);
    const inherits = files(ESCAPE, "package p; import q.*; class B extends Util { }");
    const response = await java(inherits);
    expect(verified(javaLines(response, "INHERITS"))).toEqual([]);
  });

  it("an unreadable file that declares no package may hold a `package` clause that the parser did not read: every package is open", async () => {
    const hidden: Record<string, string> = { ...files("// unused"), "A.java": `// note \\u000A package p;\nclass A {}\n` };
    expect(verified(await javaCalls({ "p/B.java": hidden["p/B.java"] as string, "q/Util.java": UTIL, "A.java": hidden["A.java"] as string }, "p.B.r"))).toEqual([]);
  });

  it("a name that the package declares in a readable file still binds before the import on demand (the hidden type cannot be a second declaration of it)", async () => {
    const response = await java({ ...files(ESCAPE), "p/Util.java": "package p; class Util { static void m() { } }" });
    expect(verified(javaLines(response, "CALLS").filter((line) => line.startsWith("p.B.r ->")))).toEqual(["p.B.r -> p.Util.m verified"]);
  });
});

describe("Java: a lone carriage return ends a line comment (JLS 3.4, 3.7; javac 17 prints Inner.fa for the first row)", () => {
  const outer = (comment: string): Record<string, string> => ({
    "p/Outer.java": `package p;\nclass Outer {\n  void fa() { }\n  class Inner {\n    ${comment}    void fa() { }\n    void g() { fa(); }\n  }\n}\n`,
  });
  const caller = "p.Outer.Inner.g";

  it("control: with a line feed the member after the comment is read, and the call is proven to Inner.fa", async () => {
    expect(await javaCalls(outer("// note\n"), caller)).toEqual(["p.Outer.Inner.g -> p.Outer.Inner.fa verified"]);
  });

  it("a lone CR: the member after it is not hidden in a comment that Java has ended, so the call is not proven to the outer fa", async () => {
    const found = await javaCalls(outer("// note\r"), caller);
    expect(verified(found).filter((line) => line.endsWith("p.Outer.fa verified"))).toEqual([]);
  });

  it("CR LF is one line terminator: the file is read as usual", async () => {
    expect(await javaCalls(outer("// note\r\n"), caller)).toEqual(["p.Outer.Inner.g -> p.Outer.Inner.fa verified"]);
  });

  it("a lone CR inside a block comment ends nothing", async () => {
    expect(await javaCalls(outer("/* note\r */\n"), caller)).toEqual(["p.Outer.Inner.g -> p.Outer.Inner.fa verified"]);
  });

  it("a lone CR followed by white space only hides nothing: the file stays readable", async () => {
    expect(await javaCalls(outer("// note\r   \n"), caller)).toEqual(["p.Outer.Inner.g -> p.Outer.Inner.fa verified"]);
  });

  it("an escape written after the CR is code, not comment text: it is classified as code", async () => {
    const found = await javaCalls(outer("// note\r    void f\\u0061() { }\n"), caller);
    expect(verified(found).filter((line) => line.endsWith("p.Outer.fa verified"))).toEqual([]);
  });
});

describe("the comment lexer ends a line comment at a line terminator of the language (java and kotlin: CR, LF; php: CR, LF or `?>`)", () => {
  const kinds = (text: string, language: "java" | "kotlin" | "php"): string[] => piecesOf(text, language).map((piece) => `${piece.kind}:${text.slice(piece.from, piece.to)}`);

  it("java: a comment ends at a lone CR", () => {
    expect(kinds("a // x\r b\n", "java")).toEqual(["code:a ", "comment:// x", "code:\r b\n"]);
  });

  it("kotlin: a comment ends at a lone CR", () => {
    expect(kinds("a // x\r b\n", "kotlin")).toEqual(["code:a ", "comment:// x", "code:\r b\n"]);
  });

  it("php: a comment ends at a lone CR, and at the closing tag", () => {
    expect(kinds("a // x\r b\n", "php")).toEqual(["code:a ", "comment:// x", "code:\r b\n"]);
    expect(kinds("a # x ?> b\n", "php")).toEqual(["code:a ", "comment:# x ", "code:?> b\n"]);
    expect(kinds("a // x ?> b\n", "php")).toEqual(["code:a ", "comment:// x ", "code:?> b\n"]);
  });

  it("CR LF ends the comment before the CR", () => {
    expect(kinds("a // x\r\n b\n", "java")).toEqual(["code:a ", "comment:// x", "code:\r\n b\n"]);
  });

  it("java and kotlin keep `?>` as comment text", () => {
    expect(kinds("a // x ?> b\n", "java")).toEqual(["code:a ", "comment:// x ?> b", "code:\n"]);
  });
});

describe("Kotlin: a lone CR is a newline and ends a line comment; tree-sitter-kotlin reads it as comment text, so the file is unreadable (not checked with kotlinc)", () => {
  const file = (comment: string): Record<string, string> => ({
    "src/main/kotlin/p/A.kt": `package p\nfun fa() {}\nclass Outer {\n  fun fa() {}\n  class Inner {\n    ${comment}    fun fa() {}\n    fun g() { fa() }\n  }\n}\n`,
  });
  const caller = "p.Outer.Inner.g";

  it("control: with a line feed the member after the comment is read, and the call is proven to Inner.fa", async () => {
    expect(await kotlinCalls(file("// note\n"), caller)).toEqual(["Method:p.Outer.Inner.g -> Method:p.Outer.Inner.fa [verified]"]);
  });

  it("a lone CR: the call is not proven to the outer fa", async () => {
    const found = await kotlinCalls(file("// note\r"), caller);
    expect(verified(found)).toEqual([]);
    expect(found.length).toBeGreaterThan(0);
  });

  it("CR LF is one newline: the file is read as usual", async () => {
    expect(await kotlinCalls(file("// note\r\n"), caller)).toEqual(["Method:p.Outer.Inner.g -> Method:p.Outer.Inner.fa [verified]"]);
  });

  it("a hidden top-level class of an unreadable file is a classifier of its package: it shadows a star import", async () => {
    const files = {
      "src/main/kotlin/p/A.kt": "package p\nclass A\n// note\r object Util { fun m() {} }\n",
      "src/main/kotlin/p/B.kt": "package p\nimport q.*\nclass B { fun r() { Util.m() } }\n",
      "src/main/kotlin/q/Util.kt": "package q\nobject Util { fun m() {} }\n",
    };
    expect(verified(await kotlinCalls(files, "p.B.r"))).toEqual([]);
    const control = { ...files, "src/main/kotlin/p/A.kt": "package p\nclass A\n// note\n class Util2 { }\n" };
    expect(await kotlinCalls(control, "p.B.r")).toEqual(["Method:p.B.r -> Method:q.Util.m [verified]"]);
  });
});

describe("hidden top-level functions: a function of the package or namespace of an unreadable file binds before an import on demand and before the global fallback", () => {
  it("Kotlin: a function that a star import supplies is not proven when the package has an unreadable file (not checked with kotlinc)", async () => {
    const files = (hiding: string): Record<string, string> => ({
      "src/main/kotlin/p/A.kt": `package p\nclass A\n${hiding}\n`,
      "src/main/kotlin/p/B.kt": "package p\nimport q.*\nfun r() { helper() }\n",
      "src/main/kotlin/q/H.kt": "package q\nfun helper() {}\n",
    });
    expect(await kotlinCalls(files("// note"), "p.r")).toEqual(["Function:p.r -> Function:q.helper [verified]"]);
    expect(verified(await kotlinCalls(files("// note\r fun helper() {}"), "p.r"))).toEqual([]);
  });

  it("PHP: a call that falls back to the global function is not proven when the namespace has an unreadable file (manual, Namespaces, Fallback to global function)", async () => {
    const tags = Array.from({ length: 40 }, (_unused, at) => `#[\\App\\Meta\\Tag${String(at)}]`).join("\n");
    const files = (hiding: string): Record<string, string> => ({
      "helpers.php": "<?php\nfunction helper() {}\n",
      "src/B.php": "<?php\nnamespace App;\nfunction r() { helper(); }\n",
      "src/A.php": `<?php\nnamespace App;\n${hiding}\nclass A {}\n`,
    });
    expect(await phpCalls(files(""), "App\\r")).toEqual(["App\\r -> helper verified"]);
    expect(verified(await phpCalls(files(tags), "App\\r"))).toEqual([]);
  });
});

describe("PHP: a lone CR ends a single-line comment (zend_language_scanner), as tree-sitter-php does: the file is read correctly (php 8.3 prints B.fa for each row)", () => {
  const file = (comment: string): Record<string, string> => ({
    "B.php": `<?php\nnamespace App;\nclass A { function fa() { } }\nclass B extends A {\n  ${comment}  function fa() { }\n  function g() { $this->fa(); }\n}\n`,
  });
  const caller = "App\\B.g";

  it.each([
    ["a // comment and a lone CR", "// note\r"],
    ["a # comment and a lone CR", "# note\r"],
    ["a // comment and CR LF", "// note\r\n"],
    ["a // comment and LF", "// note\n"],
  ])("%s: the call is proven to B.fa", async (_label, comment) => {
    expect(await phpCalls(file(comment), caller)).toEqual(["App\\B.g -> App\\B.fa verified"]);
  });

  it("a closing tag ends a single-line comment: the text after it is not part of it", async () => {
    const files = { "B.php": "<?php\nnamespace App;\nfunction fa() { }\nfunction g() { fa(); } // note ?>\n<?php\nfunction h() { fa(); }\n" };
    expect(await phpCalls(files, "App\\h")).toEqual(["App\\h -> App\\fa verified"]);
  });
});
