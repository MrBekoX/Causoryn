/**
 * Names are read by node type or field, never by position, and a declaration whose header is damaged is not trusted.
 *
 * Positional names (Java, JLS 4.4, 8.1.2, 8.4.4; every reader of the three languages): a type parameter is `repeat(annotation) type_identifier type_bound?` in tree-sitter-java, so the
 * child at position 0 is an annotation when the parameter has one: the name of `<@Ann T>` is the `type_identifier`, and its bound is the `type_bound` among all the code children, however
 * many annotations stand before them. A name or bound past the children that are read is unknown (the list is cut), never absent. The sweep of the positional reads of the three
 * languages is `POSITIONAL` below; each row is a reader that decides by position and why it cannot be reached by an annotation or a modifier, or the test that proves it reads by type.
 *
 * Damaged headers (all three languages): a member or a type whose header (modifiers, type parameters, parameters, supertypes) holds an ERROR or MISSING node has an unreadable
 * signature. A call that may bind its name is capped with the damaged reason, also outside the damaged region (JLS 15.12.1: the search stops at the first class that has a member of the
 * name, and applicability by arity is read from the signature that was misread).
 *
 * Unicode escapes (Java only, JLS 3.3): `\uXXXX` is translated before the text is read as tokens, in code, in comments and in literals. An eligible escape (preceded by an even number of
 * contiguous backslashes) that is outside a literal or a comment, or that translates to a quote, a backslash or a line terminator in a literal, or to a line terminator, `*` or `/` in a
 * comment, may change what the file declares: the file is unreadable (every call of the file and every call of a name it declares is capped). An escape that changes no token
 * (`"caf\u00e9"`, `'\u0000'`) leaves the file readable. Nothing is translated and mapped back (offsets and rows). Kotlin has no such escape outside a literal, and PHP's `\u{...}` is in a
 * double-quoted string only.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines, names as javaNames } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const calls = async (files: Record<string, string>, caller: string): Promise<string[]> => javaLines(await java(files), "CALLS").filter((line) => line.startsWith(`${caller} ->`));

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

describe("Java type parameters: the name is the type_identifier and the bound the type_bound, whatever stands before them (JLS 4.4; javac 17 prints B.m for each row)", () => {
  const BASE = {
    "p/T.java": "package p; class T {}",
    "p/Ann.java": "package p; import java.lang.annotation.*; @Target({ElementType.TYPE_PARAMETER, ElementType.TYPE_USE}) @interface Ann {}",
    "p/Ann2.java": "package p; import java.lang.annotation.*; @Target({ElementType.TYPE_PARAMETER, ElementType.TYPE_USE}) @interface Ann2 {}",
    "p/Ann3.java": "package p; import java.lang.annotation.*; @Target({ElementType.TYPE_PARAMETER, ElementType.TYPE_USE}) @interface Ann3 {}",
    "p/B.java": "package p; class B { void m(T t) { } }",
  };
  const CLASS = (variables: string): Record<string, string> => ({ ...BASE, "p/C.java": `package p; class C${variables} extends B { void m(T t) { } void r(p.T x) { m(x); } }` });
  const METHOD = (variables: string): Record<string, string> => ({ ...BASE, "p/C.java": `package p; class C extends B { ${variables} void m(T t) { } void r(p.T x) { m(x); } }` });

  it("control: a type variable T of the class makes C.m(T) an overload of B.m(p.T), so the call is not proven to C.m", async () => {
    expect(await calls(CLASS("<T>"), "p.C.r")).toEqual(["p.C.r -> p.C.m heuristic"]);
    expect(await calls(METHOD("<T>"), "p.C.r")).toEqual(["p.C.r -> p.C.m heuristic"]);
  });

  it("an annotated type variable is the same variable: <@Ann T>, <@Ann @Ann2 T>, <@Ann @Ann2 @Ann3 T extends Object>", async () => {
    for (const variables of ["<@Ann T>", "<@Ann @Ann2 T>", "<@Ann @Ann2 @Ann3 T>", "<@Ann @Ann2 @Ann3 T extends Object>", "<@Ann(1) T>", "<T extends @Ann Object>"]) {
      expect(await calls(CLASS(variables), "p.C.r"), `class ${variables}`).toEqual(["p.C.r -> p.C.m heuristic"]);
      expect(await calls(METHOD(variables), "p.C.r"), `method ${variables}`).toEqual(["p.C.r -> p.C.m heuristic"]);
    }
  });

  it("the second variable of a list is read by type as well: <U, @Ann T>", async () => {
    expect(await calls(CLASS("<U, @Ann T>"), "p.C.r")).toEqual(["p.C.r -> p.C.m heuristic"]);
    expect(await calls(METHOD("<@Ann U, @Ann2 T>"), "p.C.r")).toEqual(["p.C.r -> p.C.m heuristic"]);
  });

  it("a bound after many annotations is read by type: C.m(T) with T extends Number overrides B<Q extends Number>.m(Q), so the call is proven (javac 17 compiles it, C.m runs)", async () => {
    const files = (variables: string): Record<string, string> => ({
      ...BASE,
      "p/B.java": "package p; class B<Q extends Number> { void m(Q q) { } }",
      "p/C.java": `package p; class C${variables} extends B<T> { void m(T t) { } void r(T x) { m(x); } }`,
    });
    expect(await calls(files("<T extends Number>"), "p.C.r")).toEqual(["p.C.r -> p.C.m verified"]);
    expect(await calls(files("<@Ann T extends Number>"), "p.C.r")).toEqual(["p.C.r -> p.C.m verified"]);
    expect(await calls(files("<@Ann @Ann2 @Ann3 T extends Number>"), "p.C.r")).toEqual(["p.C.r -> p.C.m verified"]);
    expect(await calls(files("<@Ann @Ann2 @Ann3 T extends Object>"), "p.C.r")).toEqual(["p.C.r -> p.C.m heuristic"]);
  });

  it("more annotations than are read before the name leave the list cut: the parameter types are unreadable, never the name of an annotation", async () => {
    const many = Array.from({ length: 80 }, (_unused, at) => `@Ann${String(at % 3 + 1 === 1 ? "" : at % 3 + 1)}`).join(" ");
    expect(await calls(CLASS(`<${many} T>`), "p.C.r")).toEqual(["p.C.r -> p.C.m heuristic"]);
    expect(await calls(METHOD(`<${many} T>`), "p.C.r")).toEqual(["p.C.r -> p.C.m heuristic"]);
  });
});

describe("Java: a declaration whose header holds a type annotation before `...` is read as variable arity (tree-sitter-java has an ERROR there; javac 17 prints C.m for every row)", () => {
  const PREAMBLE = "package p;\nimport java.lang.annotation.*;\n@Target(ElementType.TYPE_USE) @interface A {}\n@Target(ElementType.TYPE_USE) @interface B {}\n";
  const OUTER_M = "static void m(String s, String t) { }";
  const row = (params: string, call: string, rival = OUTER_M, typeParameters = ""): Record<string, string> => ({
    "p/Outer.java": `${PREAMBLE}class Outer {\n  ${rival}\n  static class C {\n    ${typeParameters}void m(${params}) { }\n    void r() { ${call}; }\n  }\n}\n`,
  });
  const rows: readonly (readonly [string, Record<string, string>])[] = [
    ["String @A ... xs", row("String @A ... xs", 'm("a", "b")')],
    ["two annotations", row("String @A @B ... xs", 'm("a", "b")')],
    ["generic method", row("T @A ... xs", 'm("a", "b")', OUTER_M, "<T> ")],
    ["leading parameter, qualified type", row("int x, java.lang.String @A ... xs", 'm(1, "a", "b")', "static void m(int x, String s, String t) { }")],
    ["parameterized type", row("java.util.List<String> @A ... xs", "m(null, null)", "static void m(java.util.List<String> a, java.util.List<String> b) { }")],
    ["final modifier", row("final String @A ... xs", 'm("a", "b")')],
    ["declaration annotation before the type", row("@Deprecated String @A ... xs", 'm("a", "b")')],
    ["no arguments", row("String @A ... xs", "m()", "static void m() { }")],
  ];

  it("control: without the annotation the member is variable arity and the call is proven to it", async () => {
    expect(await calls(row("String ... xs", 'm("a", "b")'), "p.Outer.C.r")).toEqual(["p.Outer.C.r -> p.Outer.C.m verified"]);
  });

  it.each(rows)("%s: the call is not proven to the outer m that the call cannot reach (the search stops at C, JLS 15.12.1)", async (_label, files) => {
    const lines = await calls(files, "p.Outer.C.r");
    expect(lines.filter((line) => line.endsWith("verified"))).toEqual([]);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("a method that the type inherits: the interface default method with the annotated spread is the callee (javac: I.m), not the outer m", async () => {
    const files = { "p/Outer.java": `${PREAMBLE}class Outer {\n  ${OUTER_M}\n  interface I { default void m(String @A ... xs) { } }\n  static class D implements I {\n    void r() { m("a", "b"); }\n  }\n}\n` };
    expect((await calls(files, "p.Outer.D.r")).filter((line) => line.endsWith("verified"))).toEqual([]);
  });

  it("an enum method (javac: E.m)", async () => {
    const files = { "p/Outer.java": `${PREAMBLE}class Outer {\n  ${OUTER_M}\n  enum E {\n    X;\n    void m(String @A ... xs) { }\n    void r() { m("a", "b"); }\n  }\n}\n` };
    expect((await calls(files, "p.Outer.E.r")).filter((line) => line.endsWith("verified"))).toEqual([]);
  });

  it("the damage is limited to the name: a call of another name in the same file is still proven", async () => {
    const files = { "p/Outer.java": `${PREAMBLE}class Outer {\n  static class C {\n    void m(String @A ... xs) { }\n    void other() { }\n    void r() { other(); }\n  }\n}\n` };
    expect(await calls(files, "p.Outer.C.r")).toEqual(["p.Outer.C.r -> p.Outer.C.other verified"]);
  });

  it("a call of the name from another file is capped too (the name is a damaged name of the request)", async () => {
    const files = {
      "p/Outer.java": `${PREAMBLE}class Outer {\n  static class C {\n    void m(String @A ... xs) { }\n  }\n}\n`,
      "p/User.java": "package p;\nclass User {\n  static void m(String s, String t) { }\n  void r(Outer.C c) { c.m(\"a\", \"b\"); }\n}\n",
    };
    expect((await calls(files, "p.User.r")).filter((line) => line.endsWith("verified"))).toEqual([]);
  });

  it("the type that holds the damaged member is open: a call that reaches a member through it is not proven", async () => {
    const response = await java({ "p/Outer.java": `${PREAMBLE}class Outer {\n  static class C {\n    void m(String @A ... xs) { }\n    void n() { }\n  }\n}\n` });
    expect(javaNames(response, "Class")).toContain("p.Outer.C");
    expect(response.warnings.some((warning) => warning.includes("syntax errors"))).toBe(true);
  });
});

describe("PHP: a method whose header holds an error is not trusted (a syntax error, and a valid PHP 8.3 header that tree-sitter-php 0.24 rejects: a constructor promotion with `readonly` and no visibility)", () => {
  const FILE = (header: string): Record<string, string> => ({
    "C.php": `<?php\nnamespace App;\nfunction m($a, $b) { }\nclass C {\n  public function ${header} { }\n  public function r() { $this->m(1, 2); }\n}\n`,
  });
  const lines = async (files: Record<string, string>): Promise<string[]> =>
    phpLines(await analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content }))), "CALLS").filter((line) => line.startsWith("App\\C.r ->"));

  it("control: a header that parses gives a verified call", async () => {
    expect(await lines(FILE("m($a, $b)"))).toEqual(["App\\C.r -> App\\C.m verified"]);
  });

  it("an ERROR among the parameters: the arity of the method is unknown, so the call is not verified to it", async () => {
    const found = await lines(FILE("m($a $b)"));
    expect(found.filter((line) => line.endsWith("verified"))).toEqual([]);
  });

  // `__construct(readonly int $x)` is valid PHP 8.3 (php -l: no syntax errors) and is an ERROR inside the parameters of tree-sitter-php 0.24: a real damaged header, not a syntax error of the test.
  const PROMOTED = (header: string): Record<string, string> => ({
    "C.php": `<?php\nnamespace App;\nclass B {\n  public function __construct() { }\n}\nclass C extends B {\n  public function __construct(${header}) { parent::__construct(); }\n}\nfunction make() { return new C(1); }\n`,
  });
  const calls = async (files: Record<string, string>, caller: string): Promise<string[]> =>
    phpLines(await analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content }))), "CALLS").filter((line) => line.startsWith(`${caller} ->`));

  it("control: a promoted parameter with a visibility parses, and `new C(1)` is verified to the constructor", async () => {
    expect(await calls(PROMOTED("public readonly int $x"), "App\\make")).toEqual(["App\\make -> App\\C.__construct verified"]);
  });

  for (const header of ["readonly int $x", "readonly public int $x", "readonly ?int $x = null"]) {
    it(`a damaged constructor header (${header}): \`new C(1)\` is a call into it and is not verified (\`parent::__construct()\` in its body binds the constructor of B, which is read: it stays verified)`, async () => {
      expect((await calls(PROMOTED(header), "App\\C.__construct")).filter((line) => line.endsWith("verified"))).toEqual(["App\\C.__construct -> App\\B.__construct verified"]);
      expect((await calls(PROMOTED(header), "App\\make")).filter((line) => line.endsWith("verified"))).toEqual([]);
    });
  }
});

describe("Kotlin: a function type with a context parameter is an ERROR in tree-sitter-kotlin 1.1.0 (valid Kotlin 2.2; not checked with kotlinc), and nothing that follows it is trusted", () => {
  const run = async (...parts: readonly string[]): Promise<string[]> =>
    kotlinLines(await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: `${parts.join("\n")}\n` }]), "CALLS").filter((line) => !line.endsWith("[verified]"));

  it("the call after the damaged declaration is not verified, whatever it binds", async () => {
    const found = await kotlin.analyze([
      {
        path: "src/main/kotlin/p/A.kt",
        content: "package p\ninterface A\nfun f(a: Any, b: Int) {}\nfun g(x: Any) = f(x, 1)\nfun h(x: context(A) () -> Unit, y: Int) {}\nfun i(x: Any) = f(x, 1)\n",
      },
    ]);
    const verified = kotlinLines(found, "CALLS").filter((line) => line.endsWith("[verified]") && line.includes("p.i"));
    expect(verified).toEqual([]);
    expect(found.warnings.some((warning) => warning.includes("syntax errors"))).toBe(true);
    expect(await run("package p")).toEqual([]);
  });
});

describe("Java unicode escapes (JLS 3.3): an escape that may change a token makes the file unreadable, one that changes none does not (javac 17: C.fa for each dangerous row, Outer.fa for each harmless one)", () => {
  const FA = 'void fa() { }';
  const file = (row: string): Record<string, string> => ({ "p/Outer.java": `package p;\nclass Outer {\n  static void fa() { }\n  static class C {\n    ${row}\n    void r() { fa(); }\n  }\n}\n` });
  const caller = "p.Outer.C.r";
  const dangerous: readonly (readonly [string, string])[] = [
    ["a line feed ends a line comment", `// \\u000A ${FA}`],
    ["a carriage return ends a line comment", `// \\u000D ${FA}`],
    ["a translated star and slash close a block comment", `/* x *\\u002F ${FA}`],
    ["several u letters", `// \\uuu000A ${FA}`],
    ["an escaped identifier", "void f\\u0061() { }"],
    ["an escaped quote ends a string", `String s = "\\u0022; ${FA} //";`],
    ["an escaped brace", "void fa() \\u007b }"],
  ];
  const harmless: readonly (readonly [string, string])[] = [
    ["a letter in a string", 'String s = "caf\\u00e9 \\u0041";'],
    ["a character literal", "char c = '\\u0000'; int x = '\\u0041';"],
    ["a letter in a comment", "// caf\\u00e9 \\u0041\n    /* \\u00e9 */"],
    ["a text block", 'String s = """\n        caf\\u00e9\n        """;'],
    ["an escaped backslash is no escape", 'String s = "a\\\\\\\\u000A";'],
  ];

  it("control: no escape, the call is proven to the outer fa", async () => {
    expect(await calls(file("String s = \"x\";"), caller)).toEqual([`${caller} -> p.Outer.fa verified`]);
  });

  it.each(dangerous)("%s: the call is not proven", async (_label, row) => {
    const lines = await calls(file(row), caller);
    expect(lines.filter((line) => line.endsWith("verified"))).toEqual([]);
  });

  it.each(harmless)("%s: the call is proven", async (_label, row) => {
    expect(await calls(file(row), caller)).toEqual([`${caller} -> p.Outer.fa verified`]);
  });

  it("a type of the unreadable file is open: a call on a receiver of that type is not proven in another file (the hidden fa is a member of C, javac: C.fa)", async () => {
    const files = {
      "p/Outer.java": "package p;\nclass Outer {\n  static class C {\n    // \\u000A void fa() { }\n  }\n}\n",
      "p/User.java": "package p;\nclass User {\n  static void fa() { }\n  void r(Outer.C c) { c.fa(); }\n}\n",
    };
    expect((await calls(files, "p.User.r")).filter((line) => line.endsWith("verified"))).toEqual([]);
  });
});

/**
 * The reads of the three languages that take a child by its position (`nthChild`, `codeChild`): each file, how many such reads it has, and why a leading annotation, attribute, modifier or
 * comment cannot stand where the read looks (or the reader that skips it). A new positional read changes a count: it has to be added here with its reason.
 */
const POSITIONAL: Readonly<Record<string, { readonly reads: number; readonly why: string }>> = {
  "java/calls.ts": { reads: 1, why: "the first child of a method invocation or a creation is the receiver or the name: Java has no annotation in an expression head (JLS 15.12, 15.9)" },
  "kotlin/annotation-classes.ts": { reads: 1, why: "the last child of an annotated expression is the expression the annotations are on (the annotations are its leading children by the grammar); only its type is checked, to tell an argument list of the last annotation from a swallowed declaration" },
  "kotlin/annotations.ts": { reads: 1, why: "the callee of a call_expression is its first child by the grammar; an annotation is not a child of a call" },
  "kotlin/calls.ts": { reads: 1, why: "the callee of a call_expression is its first child by the grammar" },
  "kotlin/declarations.ts": { reads: 1, why: "the callee of the initializer's call_expression is its first child by the grammar" },
  "kotlin/outline.ts": { reads: 10, why: "the context(...) detection: every read checks the type of the child, a leading `modifiers` child (annotations) is skipped by index (isContextCall) or followed (annotatedContext), and the parts of an infix expression are checked by type" },
  "php/arg-exprs.ts": { reads: 6, why: "the inside of a parenthesized expression, the elements of a literal list (an element has exactly one child: the count is checked and its type is checked), and the statements of a constructor body, each read with its type checked: an expression and a statement have no attribute or modifier child" },
  "php/attribute-flags.ts": { reads: 3, why: "the inside of a parenthesized flag expression and the scope and the name of `Attribute::TARGET_METHOD`: the type of each is checked, and an expression has no attribute or modifier child" },
  "php/existence.ts": { reads: 3, why: "the arguments of a `class_exists`, `function_exists` or kin call: an argument is a name (when named, its field is read) and a value, the type of each is checked, and an expression has no attribute or modifier child" },
  "php/imports.ts": { reads: 15, why: "the operands of a constant expression (a parenthesized expression, an argument, a concatenation), the inside of a parenthesized path that starts with a literal (`('x.php')`: one child, an expression) and the one argument of `plugin_dir_path(__FILE__)` (the count of arguments is checked, an argument wraps one expression), the operand of an include, the two arguments of `define('NAME', value)` and the elements of a `const` statement (the count is checked; an element is its name and its value, the type of the name is checked): an expression has no attribute or modifier child" },
  "php/laravel-boot.ts": { reads: 2, why: "the elements of the literal list of files of `withRouting(web: [...])`: an element has exactly one child (the count is checked) and its type is checked; the list is only read when every element is a path expression" },
  "php/params.ts": { reads: 2, why: "the first named child of an optional_type or a union member is the type: the `?` is an anonymous token and a type has no attribute" },
  "php/pest.ts": { reads: 2, why: "the arguments of a `test`, `it` or `describe` call: an argument is a name (when named) and a value, and the type of each is checked; a named argument ends the read" },
  "php/provider-facts.ts": { reads: 10, why: "the statements of the body of `map()`, the elements of the literal list of provider classes and of the returned config array (key and value, the count is checked), and the value of a `return`: each read checks the type of the child, and a statement, an expression and a list element have no attribute or modifier child" },
  "php/route-args.ts": { reads: 8, why: "the arguments of a route call, the two named children of `A::class` and the elements of a literal array: each read checks the type of the child and the field `name` of an argument (a named argument is not read by position), tested with every shape in tree-sitter-worker-class-bounded-reads and tree-sitter-worker-standard-php" },
  "php/route-handlers.ts": { reads: 4, why: "the two elements of `[X::class, 'method']`: an element is key and value in this order, an element with a key is not a handler, and the type of the owner is checked" },
  "php/route-load-sites.ts": { reads: 1, why: "the operand of a `require` or `include`: the expression is the only child of the include node, an expression has no attribute or modifier child" },
  "php/route-loads.ts": { reads: 1, why: "the inside of a parenthesized expression of a path: it has one child, an expression" },
  "php/route-resources.ts": { reads: 6, why: "the key and the value of an element of the options array of a resource and of `resources([...])`: an element has exactly these two children (the count is checked) and the key is a literal" },
  "php/routes.ts": { reads: 4, why: "the elements of the array of `Route::group([...], fn)`: an element is key and value in this order (the count is checked), a spread element has one child, tested with every shape in tree-sitter-worker-class-bounded-reads" },
  "php/symfony.ts": { reads: 5, why: "the key and the value of an element of the verbs list and of a localized path array: an element has exactly these children (the count is checked) and the key is a literal" },
};

describe("every read of the three languages that takes a child by its position is listed with why it is safe", () => {
  const WORKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "adapters", "jvm-php", "src", "worker");
  const countOf = (file: string): number =>
    readFileSync(path.join(WORKER, file), "utf8")
      .split("\n")
      .filter((line) => /\b(?:nthChild|codeChild)\(/u.test(line) && !/^\s*(?:\*|\/\/|\/\*)/u.test(line)).length;

  it.each(Object.entries(POSITIONAL))("%s", (file, row) => {
    expect(countOf(file), row.why).toBe(row.reads);
  });

  it("no other file of the three languages has one", () => {
    const found = ["java", "kotlin", "php"].flatMap((dir) => readdirSync(path.join(WORKER, dir)).filter((name) => name.endsWith(".ts")).map((name) => `${dir}/${name}`)).filter((file) => countOf(file) > 0);
    expect(found.sort()).toEqual(Object.keys(POSITIONAL).sort());
  });
});
