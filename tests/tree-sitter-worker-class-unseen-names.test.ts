/**
 * Declarations the worker cannot see that supply a name. An import whose target, or one of whose
 * supertypes, is outside the request may supply the name of a call, so it caps every in-request result
 * of its rung and of the rungs below (JLS 6.4.1, 7.5.3, 7.5.4, 15.12.1; Kotlin specification, Scopes and
 * identifiers, Overload resolution; PHP manual, Namespaces, Name resolution rules). The implicit library
 * supertypes of an enum or an annotation class count, and so does a receiver the worker cannot read.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const UNSEEN = "an import whose target, or one of whose supertypes, is outside the request may supply this name";
const EXTENSION = "an extension function of this name may bind the call on a nearer receiver; extension resolution is not modelled";

type Reasoned = { edges: readonly { kind: string; ambiguity?: { reason: string } }[] };

function reasons(response: Reasoned): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

const OTHER = { path: "q/Other.java", content: "package q;\npublic class Other {\n  public static void log(Object o) {}\n}\n" };
const caller = (imports: string): { path: string; content: string } => ({
  path: "r/C.java",
  content: `package r;\n${imports}\nclass C {\n  void go() { log("x"); }\n}\n`,
});

describe("Java: a static import whose target is outside the request caps the member another import supplies", () => {
  it("two single static imports: the one outside the request may be the more specific method", async () => {
    const response = await analyzeJava([OTHER, caller("import static ext.Lib.log;\nimport static q.Other.log;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
    expect(reasons(response)).toEqual([UNSEEN]);
  });

  it("the same two imports in the other order give the same result", async () => {
    const response = await analyzeJava([OTHER, caller("import static q.Other.log;\nimport static ext.Lib.log;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
  });

  it("two on-demand static imports", async () => {
    const response = await analyzeJava([OTHER, caller("import static ext.Lib.*;\nimport static q.Other.*;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
    expect(reasons(response)).toEqual([UNSEEN]);
  });

  it("a single import of the request and an on-demand import outside it: the single import shadows only the on-demand methods of its own signature (JLS 6.4.1)", async () => {
    const response = await analyzeJava([OTHER, caller("import static ext.Lib.*;\nimport static q.Other.log;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
    expect(reasons(response)).toEqual([UNSEEN]);
  });

  it("a single import outside the request wins over an on-demand import of the request", async () => {
    const response = await analyzeJava([OTHER, caller("import static ext.Lib.log;\nimport static q.Other.*;")]);
    const lines = javaLines(response, "CALLS");
    expect(lines.filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("three imports: one in the request among several outside it", async () => {
    const response = await analyzeJava([OTHER, caller("import static ext.A.*;\nimport static q.Other.*;\nimport static ext.B.*;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
  });

  it("control: a lone import of the request stays verified", async () => {
    const response = await analyzeJava([OTHER, caller("import static q.Other.log;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log verified"]);
  });

  it("control: an import of the request next to an import of another member of a type outside the request stays verified", async () => {
    const response = await analyzeJava([OTHER, caller("import static ext.Lib.other;\nimport static q.Other.log;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log verified"]);
  });
});

describe("Java: an imported type whose supertype is outside the request may supply the name", () => {
  const SUB = { path: "p/Sub.java", content: "package p;\nimport ext.Base;\npublic class Sub extends Base {}\n" };

  it("on-demand imports", async () => {
    const response = await analyzeJava([OTHER, SUB, caller("import static p.Sub.*;\nimport static q.Other.*;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
    expect(reasons(response)).toEqual([UNSEEN]);
  });

  it("single imports", async () => {
    const response = await analyzeJava([OTHER, SUB, caller("import static p.Sub.log;\nimport static q.Other.log;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
  });

  it("a supertype of the supertype", async () => {
    const mid = { path: "p/Mid.java", content: "package p;\npublic class Mid extends Sub {}\n" };
    const response = await analyzeJava([OTHER, SUB, mid, caller("import static p.Mid.*;\nimport static q.Other.*;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
  });

  it("an implemented interface outside the request", async () => {
    const impl = { path: "p/Impl.java", content: "package p;\npublic class Impl implements ext.Api {}\n" };
    const response = await analyzeJava([OTHER, impl, caller("import static p.Impl.*;\nimport static q.Other.*;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log heuristic"]);
  });

  it("control: an imported type whose supertypes are all in the request keeps the verified edge", async () => {
    const base = { path: "p/Base.java", content: "package p;\npublic class Base {}\n" };
    const sub = { path: "p/Sub.java", content: "package p;\npublic class Sub extends Base {}\n" };
    const response = await analyzeJava([OTHER, base, sub, caller("import static p.Sub.*;\nimport static q.Other.*;")]);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> q.Other.log verified"]);
  });
});

describe("Java: an on-demand static import brings in static members only", () => {
  it("name() of another import is not hidden by the instance methods of an imported enum", async () => {
    const files = [
      { path: "p/Mode.java", content: "package p;\npublic enum Mode { A }\n" },
      { path: "p/Util.java", content: "package p;\npublic class Util {\n  public static String name() { return \"\"; }\n}\n" },
      { path: "r/C.java", content: "package r;\nimport static p.Mode.*;\nimport static p.Util.*;\nclass C {\n  String go() { return name(); }\n}\n" },
    ];
    const response = await analyzeJava(files);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> p.Util.name verified"]);
  });

  it("values() of an imported enum is still implicit", async () => {
    const files = [
      { path: "p/Mode.java", content: "package p;\npublic enum Mode { A }\n" },
      { path: "r/C.java", content: "package r;\nimport static p.Mode.*;\nclass C {\n  Object go() { return values(); }\n}\n" },
    ];
    const response = await analyzeJava(files);
    expect(javaLines(response, "CALLS")).toEqual(["r.C.go -> values unresolved"]);
  });
});

describe("PHP: an import that names a type outside the request is not overridden by a type of the namespace", () => {
  const BAR = { path: "src/Bar.php", content: "<?php\nnamespace App;\nclass Bar {\n  public static function make() {}\n}\n" };

  it("Name::m() and new Name bind the imported class, which is outside the request", async () => {
    const use = { path: "src/U.php", content: "<?php\nnamespace App;\nuse Lib\\Bar;\nfunction run() {\n  new Bar();\n  return Bar::make();\n}\n" };
    const lines = phpLines(await analyzePhp([BAR, use]), "CALLS");
    expect(lines.filter((line) => line.endsWith(" verified"))).toEqual([]);
    expect(lines).toEqual(expect.arrayContaining([expect.stringContaining("Lib\\Bar")]));
  });

  it("an aliased import: the alias, not the same-namespace class, is the name", async () => {
    const use = {
      path: "src/U.php",
      content: "<?php\nnamespace App;\nuse Lib\\Thing as Bar;\nclass K extends Bar {\n  function run() { return Bar::make(); }\n  function r2() { return parent::make(); }\n}\n",
    };
    const response = await analyzePhp([BAR, use]);
    expect(phpLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
    expect(phpLines(response, "INHERITS")).toEqual(["App\\K -> Lib\\Thing heuristic"]);
  });

  it("an import of a class of the request is found whatever the case of its name", async () => {
    const lib = { path: "src/Lib.php", content: "<?php\nnamespace Lib;\nclass BAR {\n  public static function make() {}\n}\n" };
    const use = { path: "src/U.php", content: "<?php\nnamespace App;\nuse Lib\\Bar;\nfunction run() {\n  return Bar::make();\n}\n" };
    expect(phpLines(await analyzePhp([BAR, lib, use]), "CALLS")).toEqual(["App\\run -> Lib\\BAR.make verified"]);
  });

  it("control: without an import the class of the namespace is the name", async () => {
    const use = { path: "src/U.php", content: "<?php\nnamespace App;\nfunction run() {\n  return Bar::make();\n}\n" };
    expect(phpLines(await analyzePhp([BAR, use]), "CALLS")).toEqual(["App\\run -> App\\Bar.make verified"]);
  });

  it("control: an import of a class of the request wins over the same-named class of the namespace", async () => {
    const lib = { path: "src/Lib.php", content: "<?php\nnamespace Lib;\nclass Bar {\n  public static function make() {}\n}\n" };
    const use = { path: "src/U.php", content: "<?php\nnamespace App;\nuse Lib\\Bar;\nfunction run() {\n  return Bar::make();\n}\n" };
    expect(phpLines(await analyzePhp([BAR, lib, use]), "CALLS")).toEqual(["App\\run -> Lib\\Bar.make verified"]);
  });
});

describe("Kotlin: imports whose target is outside the request cap the name that another import supplies", () => {
  const files = (imports: string): { path: string; content: string }[] => [
    { path: "a/A.kt", content: "package a\nfun foo(x: Int) {}\n" },
    { path: "p/P.kt", content: `package p\n${imports}\nfun go() {\n  foo(1)\n}\n` },
  ];

  it("an explicit import of a function outside the request next to one of the request", async () => {
    const response = await kotlin.analyze(files("import ext.foo\nimport a.foo").map((file) => ({ ...file, path: `src/main/kotlin/${file.path}` })));
    const lines = kotlinLines(response, "CALLS");
    expect(lines.filter((line) => line.endsWith("[verified]"))).toEqual([]);
    expect(reasons(response)).toContain(UNSEEN);
  });

  it("star imports of a package outside the request and of one of the request", async () => {
    const response = await kotlin.analyze(files("import ext.*\nimport a.*").map((file) => ({ ...file, path: `src/main/kotlin/${file.path}` })));
    expect(kotlinLines(response, "CALLS")).toEqual(["Function:p.go -> Function:a.foo [heuristic]"]);
    expect(reasons(response)).toEqual([UNSEEN]);
  });

  it("a star import of a package outside the request is a farther level that may hold the overload the arguments select", async () => {
    const same = [{ path: "src/main/kotlin/p/P.kt", content: "package p\nimport ext.*\nfun foo(x: Int) {}\nfun go() {\n  foo(1)\n}\n" }];
    const response = await kotlin.analyze(same);
    expect(kotlinLines(response, "CALLS")).toEqual(["Function:p.go -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual([UNSEEN]);
  });

  it("control: a call with no argument keeps the function of the package against a star import outside the request", async () => {
    const same = [{ path: "src/main/kotlin/p/P.kt", content: "package p\nimport ext.*\nfun foo() {}\nfun go() {\n  foo()\n}\n" }];
    expect(kotlinLines(await kotlin.analyze(same), "CALLS")).toEqual(["Function:p.go -> Function:p.foo [verified]"]);
  });

  it("control: a lone star import of the request stays verified", async () => {
    const response = await kotlin.analyze(files("import a.*").map((file) => ({ ...file, path: `src/main/kotlin/${file.path}` })));
    expect(kotlinLines(response, "CALLS")).toEqual(["Function:p.go -> Function:a.foo [verified]"]);
  });
});

describe("Kotlin: the implicit library supertypes of an enum and an annotation class", () => {
  const kt = (content: string): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content }]);
  const from = (response: KotlinResponse, fragment: string): string[] =>
    kotlinLines(response, "CALLS").filter((line) => (line.split(" -> ")[0] as string).includes(fragment));

  it("an extension on Enum<*> applies to the enum, before its companion object", async () => {
    const source = "package p\nfun Enum<*>.displayName(): String = name\nenum class Mode {\n  A;\n  companion object {\n    fun displayName(): String = \"mode\"\n  }\n  fun show() = displayName()\n}\n";
    const response = await kt(source);
    expect(from(response, "Mode.show")).toEqual(["Method:p.Mode.show -> Method:p.Mode.Companion.displayName [heuristic]"]);
    expect(reasons(response)).toContain(EXTENSION);
  });

  it("an extension on Comparable<*> applies to the enum, before a top-level function", async () => {
    const source = "package p\nfun describe(): Int = 0\nfun Comparable<*>.describe(): Int = 1\nenum class Mode {\n  A;\n  fun show() = describe()\n}\n";
    expect(from(await kt(source), "Mode.show")).toEqual(["Method:p.Mode.show -> Function:p.describe [heuristic]"]);
  });

  it("an extension on Serializable applies to the enum", async () => {
    const source = "package p\nfun describe(): Int = 0\nfun java.io.Serializable.describe(): Int = 1\nenum class Mode {\n  A;\n  fun show() = describe()\n}\n";
    expect(from(await kt(source), "Mode.show")).toEqual(["Method:p.Mode.show -> Function:p.describe [heuristic]"]);
  });

  it("the default-import extensions bounded by Comparable apply to the enum (kotlin.ranges.coerceAtLeast)", async () => {
    const source = "package p\nfun coerceAtLeast(m: Mode): Mode = m\nenum class Mode {\n  A,\n  B;\n  fun low() = coerceAtLeast(A)\n}\n";
    expect(from(await kt(source), "Mode.low")).toEqual(["Method:p.Mode.low -> Function:p.coerceAtLeast [heuristic]"]);
  });

  it("coerceIn, coerceAtMost, rangeTo and rangeUntil too", async () => {
    for (const [name, call] of [
      ["coerceIn", "coerceIn(A, B)"],
      ["coerceAtMost", "coerceAtMost(A)"],
      ["rangeTo", "rangeTo(A)"],
      ["rangeUntil", "rangeUntil(A)"],
    ] as const) {
      const arity = call.includes(",") ? "m: Mode, n: Mode" : "m: Mode";
      const source = `package p\nfun ${name}(${arity}): Mode = m\nenum class Mode {\n  A,\n  B;\n  fun low() = ${call}\n}\n`;
      const lines = from(await kt(source), "Mode.low");
      expect(lines.filter((line) => line.endsWith("[verified]"))).toEqual([]);
    }
  });

  it("an extension on Annotation applies to an annotation class", async () => {
    const source = "package p\nfun describe(): Int = 0\nfun Annotation.describe(): Int = 1\nannotation class Tag {\n  fun show() = describe()\n}\n";
    const lines = from(await kt(source), "Tag.show");
    expect(lines.filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });

  it("an extension on Any applies to a data class", async () => {
    const source = "package p\nfun describe(): Int = 0\nfun Any.describe(): Int = 1\ndata class Pair2(val a: Int) {\n  fun show() = describe()\n}\n";
    expect(from(await kt(source), "Pair2.show")).toEqual(["Method:p.Pair2.show -> Function:p.describe [heuristic]"]);
  });

  it("control: a class that names Comparable as a supertype is capped the same way", async () => {
    const source = "package p\nfun describe(): Int = 0\nfun Comparable<*>.describe(): Int = 1\nclass Mode : Comparable<Mode> {\n  override fun compareTo(other: Mode) = 0\n  fun show() = describe()\n}\n";
    const lines = from(await kt(source), "Mode.show");
    expect(lines.filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });

  it("control: an unrelated extension does not cap the enum", async () => {
    const source = "package p\nfun describe(): Int = 0\nfun String.describe(): Int = 1\nenum class Mode {\n  A;\n  fun show() = describe()\n}\n";
    expect(from(await kt(source), "Mode.show")).toEqual(["Method:p.Mode.show -> Function:p.describe [verified]"]);
  });
});

describe("Kotlin: a receiver the worker cannot read still makes the declaration an extension", () => {
  const two = (a: string): { path: string; content: string }[] => [
    { path: "src/main/kotlin/p/A.kt", content: `package p\nimport q.*\n${a}\nfun go() {\n  foo()\n}\n` },
    { path: "src/main/kotlin/q/B.kt", content: "package q\nfun foo() {}\n" },
  ];

  it("a function type receiver", async () => {
    expect(kotlinLines(await kotlin.analyze(two("fun (() -> Unit).foo() {}")), "CALLS")).toEqual(["Function:p.go -> Function:q.foo [verified]"]);
  });

  it("a suspend function type receiver", async () => {
    expect(kotlinLines(await kotlin.analyze(two("fun (suspend () -> Unit).foo() {}")), "CALLS")).toEqual(["Function:p.go -> Function:q.foo [verified]"]);
  });

  it("a nullable function type receiver", async () => {
    expect(kotlinLines(await kotlin.analyze(two("fun (() -> Unit)?.foo() {}")), "CALLS")).toEqual(["Function:p.go -> Function:q.foo [verified]"]);
  });

  it("a generic receiver", async () => {
    expect(kotlinLines(await kotlin.analyze(two("fun <T> List<T>.foo() {}")), "CALLS")).toEqual(["Function:p.go -> Function:q.foo [verified]"]);
  });

  it("a type alias receiver", async () => {
    expect(kotlinLines(await kotlin.analyze(two("typealias F = () -> Unit\nfun F.foo() {}")), "CALLS")).toEqual(["Function:p.go -> Function:q.foo [verified]"]);
  });

  it("an extension property of a function type receiver", async () => {
    const lines = kotlinLines(await kotlin.analyze(two("val (() -> Unit).foo: () -> Unit get() = {}")), "CALLS");
    expect(lines).toEqual(["Function:p.go -> Function:q.foo [verified]"]);
  });

  it("control: a plain function of the package is still the nearest one", async () => {
    expect(kotlinLines(await kotlin.analyze(two("fun foo() {}")), "CALLS")).toEqual(["Function:p.go -> Function:p.foo [verified]"]);
  });
});
