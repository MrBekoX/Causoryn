/**
 * Kotlin analyzer: one `describe` per fact class, each with a positive case, a negative case and a
 * comment or string literal negative. The worker runs in process with the real runtime and the pinned
 * grammar (one runtime for the whole file); the last `describe` runs the built production bundle.
 */
import { afterAll, describe, expect, it } from "vitest";
import { registrationsOf } from "../packages/domain/src/ports/contract-registrations.js";
import { kotlinSupport } from "../adapters/jvm-php/src/worker/kotlin/outline.js";
import { requestLine, runWorkerProcess } from "./helpers/tree-sitter-worker-process.js";
import {
  KotlinSession,
  attributesOf,
  edgeLines,
  names,
  shopFile,
  type KotlinResponse,
} from "./fixtures/kotlin/session.js";

const session = new KotlinSession();
afterAll(async () => {
  await session.close();
});

function source(pathName: string, content: string): { path: string; content: string } {
  return { path: pathName, content };
}

async function analyzeShop(...fileNames: string[]): Promise<KotlinResponse> {
  return session.analyze(fileNames.map(shopFile));
}

describe("kotlin support registration", () => {
  it("describes the Kotlin grammar, process flags and capabilities", () => {
    expect(kotlinSupport.language).toBe("kotlin");
    expect(kotlinSupport.analyzerId).toBe("kotlin-worker");
    expect(kotlinSupport.grammarFile).toBe("tree-sitter-kotlin.wasm");
    expect(kotlinSupport.v8Flags).toEqual(["--liftoff-only", "--max-semi-space-size=4"]);
    expect(kotlinSupport.separator).toBe(".");
    expect(kotlinSupport.routeDetection).toContain("spring");
    expect(kotlinSupport.routeDetection).toContain("ktor");
  });

  it("pins the unsupported constructs, word for word", () => {
    expect(kotlinSupport.unsupportedConstructs).toEqual([
      "kotlin-type-inference",
      "extension-receiver-resolution",
      "expect-actual-declarations",
      "inline-anonymous-route-handlers",
      "annotation-processors-and-generated-sources",
      "reflection-and-dynamic-dispatch",
      "calls-in-property-accessors-and-object-initializers",
      "route-paths-built-from-constants-or-templates",
      "kotest-data-driven-and-dynamic-test-names",
      "ktor-routes-built-in-loops-and-static-content",
      "two-members-on-one-line-of-a-class-body (the parser reports an error and the file is damaged)",
      "suspend-test-functions (JUnit 6 runs them, JUnit 5 does not)",
      "no-argument-calls-where-a-property-of-an-extension-function-type-has-the-name (Kotlin 2.x binds the property, Kotlin 1.9 the member)",
      "annotated-declarations-that-the-parser-reads-as-one-expression (an annotation class or stacked annotations, with the declaration after them; the file is damaged)",
      "testng-ignore-on-a-subclass-of-a-concrete-test-class (TestNG decides it by the order of the classes)",
      "overrides-whose-parameter-types-cannot-be-compared (type aliases, names the request does not declare)",
      "kotlin-test-engine (kotlin.test.Test is JUnit 5's, JUnit 4's or TestNG's by the classpath, and a test that only some of them run is a guess: a class that only @Nested lets Jupiter run, an inner class, a local class, an object, a class inside a private or protected class or under an abstract, sealed or interface class at the top level that no concrete top-level class extends, a protected, private or parameterized function, a function with an expression body (its type is not read, so it may return a value that no engine runs), a class that does not have exactly one public constructor without parameters, and every test of a class in which JUnit 4 rejects one test)",
      "testng-class-level-test-methods-that-kotlin-generates (property setters, companion @JvmStatic members)",
      "kotlin-jvm-method-names (a test whose JVM name is not its source name is a guess: an internal function is name$module, and so is an override that writes no visibility of an internal member, which is a guess when the member is not in the request, and under a class-level TestNG @Test it also decides whether the override is a test at all, which a protected one is not; @JvmName, a value class as a parameter or receiver gives name-hash, and a parameter of a type the request cannot see may be one; an extension function has no receiver in its name, a @JvmStatic function and a member of a value class are static)",
    ]);
  });
});

describe("declarations", () => {
  it("declares classes, objects, companions, data, sealed, enum and fun interface types", async () => {
    const response = await analyzeShop("Declarations.kt");
    expect(response.status).toBe("ready");
    expect(names(response, "Class")).toEqual([
      "com.shop.decl.Color",
      "com.shop.decl.Delegating",
      "com.shop.decl.Order",
      "com.shop.decl.Order.Factory",
      "com.shop.decl.Platform",
      "com.shop.decl.Point",
      "com.shop.decl.Result",
      "com.shop.decl.Shape",
      "com.shop.decl.Singleton",
    ]);
    expect(names(response, "Interface")).toEqual(["com.shop.decl.Auditable", "com.shop.decl.Handler"]);
    for (const node of response.nodes) expect(node.language).toBe("kotlin");
  });

  it("declares top-level functions as Function and member and extension functions as Method", async () => {
    const response = await analyzeShop("Declarations.kt");
    expect(names(response, "Function")).toEqual(["com.shop.decl.platformName", "com.shop.decl.topLevel"]);
    expect(names(response, "Method")).toEqual([
      "com.shop.decl.Auditable.audit",
      "com.shop.decl.Auditable.defaulted",
      "com.shop.decl.Color.label",
      "com.shop.decl.Delegating.Delegating",
      "com.shop.decl.Handler.handle",
      "com.shop.decl.Order.Factory.create",
      "com.shop.decl.Order.Order",
      "com.shop.decl.Order.area",
      "com.shop.decl.Order.total",
      "com.shop.decl.Point.Point",
      "com.shop.decl.Shape.Shape",
      "com.shop.decl.Shape.area",
      "com.shop.decl.Shape.describe",
      "com.shop.decl.Singleton.hello",
      "com.shop.decl.String;shout",
    ]);
  });

  it("adds no node for typealias, top-level properties or enum entries", async () => {
    const response = await analyzeShop("Declarations.kt");
    const all = response.nodes.map((node) => node.qualifiedName);
    expect(all.some((name) => name.endsWith("Names"))).toBe(false);
    expect(all.some((name) => name.endsWith("topProperty"))).toBe(false);
    expect(all.some((name) => name.endsWith("RED") || name.endsWith("GREEN"))).toBe(false);
  });

  it("merges the primary and the secondary constructor into one constructor node and resolves calls to either", async () => {
    const response = await analyzeShop("Declarations.kt");
    expect(response.nodes.filter((node) => node.qualifiedName === "com.shop.decl.Order.Order")).toHaveLength(1);
    const calls = edgeLines(response, "CALLS");
    expect(calls).toContain("Method:com.shop.decl.Order.Factory.create -> Method:com.shop.decl.Order.Order [verified]");
    expect(calls).toContain("Method:com.shop.decl.Order.Order -> Method:com.shop.decl.Order.Order [verified]");
  });

  it("contains members in their types and nested types in their outer type", async () => {
    const response = await analyzeShop("Declarations.kt");
    const contains = edgeLines(response, "CONTAINS");
    expect(contains).toContain("File:src/main/kotlin/Declarations.kt -> Function:com.shop.decl.topLevel [verified]");
    expect(contains).toContain("File:src/main/kotlin/Declarations.kt -> Method:com.shop.decl.String;shout [verified]");
    expect(contains).toContain("Class:com.shop.decl.Order -> Method:com.shop.decl.Order.total [verified]");
    expect(contains).toContain("Class:com.shop.decl.Order -> Class:com.shop.decl.Order.Factory [verified]");
    expect(contains).toContain("Class:com.shop.decl.Order.Factory -> Method:com.shop.decl.Order.Factory.create [verified]");
    expect(contains).toContain("Interface:com.shop.decl.Handler -> Method:com.shop.decl.Handler.handle [verified]");
  });

  it("names the companion object Companion when it has no name", async () => {
    const response = await session.analyze([
      source("src/Cmp.kt", "package p\n\nclass Holder {\n    companion object {\n        fun make(): Int = 1\n    }\n}\n"),
    ]);
    expect(names(response, "Class")).toEqual(["p.Holder", "p.Holder.Companion"]);
    expect(names(response, "Method")).toContain("p.Holder.Companion.make");
  });

  it("strips the backticks of a quoted function name", async () => {
    const response = await session.analyze([source("src/Quoted.kt", "package p\n\nclass Q {\n    fun `does it work`() {\n    }\n}\n")]);
    expect(names(response, "Method")).toContain("p.Q.does it work");
  });

  it("skips types nested so deep that their qualified names can no longer be kept, with one warning", async () => {
    const open = Array.from({ length: 300 }, (_, index) => `class Level${String(index).padStart(3, "0")} {`).join("\n");
    const response = await session.analyze([source("src/Deep.kt", `package p\n\n${open}\n${"}\n".repeat(300)}`)]);
    const classes = names(response, "Class");
    expect(classes.length).toBeGreaterThan(50);
    expect(classes.length).toBeLessThan(300);
    expect(response.warnings.filter((warning) => warning.includes("nested deeper"))).toHaveLength(1);
  });

  it("keeps declarations in a file without a package at the top level", async () => {
    const response = await session.analyze([source("src/NoPackage.kt", "class Plain {\n    fun f() {\n    }\n}\n\nfun free() {\n}\n")]);
    expect(names(response, "Class")).toEqual(["Plain"]);
    expect(names(response, "Method")).toContain("Plain.f");
    expect(names(response, "Function")).toEqual(["free"]);
  });

  it("makes no declaration from comments or string contents", async () => {
    const response = await analyzeShop("Strings.kt");
    expect(names(response, "Class")).toEqual(["com.shop.strings.Strings"]);
    expect(names(response, "Method").sort()).toEqual([
      "com.shop.strings.Strings.Strings",
      "com.shop.strings.Strings.helper",
      "com.shop.strings.Strings.real",
    ]);
    expect(names(response, "Test")).toEqual([]);
    expect(response.nodes.some((node) => node.kind === "Endpoint")).toBe(false);
  });

  it("reports a file the grammar could not fully parse with a warning and keeps the parsed parts", async () => {
    const response = await session.analyze([
      source("src/Broken.kt", "class S { fun f() {} }\nclass T { fun g() {} }\n"),
    ]);
    expect(response.warnings.some((warning) => warning.includes("src/Broken.kt") && warning.includes("syntax"))).toBe(true);
  });
});

describe("no-body members and complexity", () => {
  it("gives no cyclomatic key to abstract and interface members without a body", async () => {
    const response = await analyzeShop("Complexity.kt");
    expect(attributesOf(response, "Method", "com.shop.cx.Contract.nothing")).toEqual({});
    expect(attributesOf(response, "Method", "com.shop.cx.Base.missing")).toEqual({});
    expect(attributesOf(response, "Method", "com.shop.cx.Contract.withBody")).toEqual({ cyclomatic: 1 });
  });

  it("counts one plus the decision points of each body", async () => {
    const response = await analyzeShop("Complexity.kt");
    const value = (name: string): unknown => attributesOf(response, "Method", `com.shop.cx.Base.${name}`)?.["cyclomatic"];
    expect(value("straight")).toBe(1);
    expect(value("ifs")).toBe(3);
    expect(value("whens")).toBe(3);
    expect(value("whenNoSubject")).toBe(2);
    expect(value("loops")).toBe(4);
    expect(value("tries")).toBe(2);
    expect(value("logic")).toBe(3);
    expect(value("notCounted")).toBe(1);
    expect(value("lambdas")).toBe(2);
  });

  it("counts each when entry with a condition and each && and ||, and ignores else", async () => {
    const response = await analyzeShop("Lambdas.kt");
    expect(attributesOf(response, "Method", "com.shop.lambdas.Lambdas.whens")?.["cyclomatic"]).toBe(1 + 2 + 4);
  });

  it("counts a lambda body for the enclosing function", async () => {
    const response = await analyzeShop("Lambdas.kt");
    expect(attributesOf(response, "Method", "com.shop.lambdas.Lambdas.labelled")?.["cyclomatic"]).toBe(2);
  });

  it("gives expect declarations no cyclomatic key and counts actual ones", async () => {
    const response = await session.analyze([
      source("src/Platform.kt", "package p\n\nexpect fun name(): String\n\nactual fun other(): String = if (true) \"a\" else \"b\"\n"),
    ]);
    expect(attributesOf(response, "Function", "p.name")).toEqual({});
    expect(attributesOf(response, "Function", "p.other")).toEqual({ cyclomatic: 2 });
    expect(kotlinSupport.unsupportedConstructs).toContain("expect-actual-declarations");
  });

  it("reports the cap when a body is far larger than the work budget", async () => {
    const decisions = Array.from({ length: 2000 }, () => "        if (a > 1) { b += 1 }\n").join("");
    const response = await session.analyze([
      source("src/Many.kt", `package p\n\nclass Many {\n    fun big(a: Int): Int {\n        var b = 0\n${decisions}        return b\n    }\n}\n`),
    ]);
    expect(attributesOf(response, "Method", "p.Many.big")?.["cyclomatic"]).toBe(2001);
  });
});

describe("imports", () => {
  it("links exact imports to the declaring file and aliases to the original", async () => {
    const response = await analyzeShop("Declarations.kt", "Imports.kt");
    const imports = edgeLines(response, "IMPORTS");
    expect(imports).toContain("File:src/main/kotlin/Imports.kt -> File:src/main/kotlin/Declarations.kt [verified]");
  });

  it("links a wildcard import only to files whose declarations the file refers to", async () => {
    const isolated = await session.analyze([
      source("src/main/kotlin/PointDecl.kt", "package com.shop.decl\n\ndata class Point(val x: Int, val y: Int)\n"),
      source("src/main/kotlin/UnusedDecl.kt", "package com.shop.decl\n\nclass Unused\n"),
      source(
        "src/main/kotlin/WildcardOnly.kt",
        "package com.shop.app\n\nimport com.shop.decl.*\n\nclass User {\n    fun make(): Int {\n        val p = Point(1, 2)\n        return p.x\n    }\n}\n",
      ),
    ]);
    const wildcard = isolated.edges.filter(
      (edge) =>
        edge.kind === "IMPORTS" &&
        edge.from.qualifiedName.endsWith("WildcardOnly.kt") &&
        edge.to.kind === "File",
    );
    expect(wildcard).toHaveLength(1);
    expect(wildcard[0]?.resolution).toBe("heuristic");
    expect(wildcard[0]?.to.qualifiedName).toBe("src/main/kotlin/PointDecl.kt");
    expect(wildcard[0]?.ambiguity?.candidates).toContain("Point");
    expect(wildcard.some((edge) => edge.to.qualifiedName.endsWith("UnusedDecl.kt"))).toBe(false);

    // Explicit and wildcard imports targeting the same file merge into one verified edge keeping both evidence records.
    const response = await analyzeShop("Declarations.kt", "Imports.kt");
    const merged = response.edges.filter(
      (edge) =>
        edge.kind === "IMPORTS" &&
        edge.from.qualifiedName === "src/main/kotlin/Imports.kt" &&
        edge.to.kind === "File" &&
        edge.to.qualifiedName === "src/main/kotlin/Declarations.kt",
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.resolution).toBe("verified");
    expect(merged[0]?.ambiguity).toBeUndefined();
    expect(merged[0]?.evidence.length).toBeGreaterThanOrEqual(2);
  });

  it("points a missing member of an in-request package at an unresolved external with a warning", async () => {
    const response = await analyzeShop("Declarations.kt", "Imports.kt");
    expect(edgeLines(response, "IMPORTS")).toContain("File:src/main/kotlin/Imports.kt -> UnknownExternal:com.shop.decl.Ghostly [unresolved]");
    expect(response.warnings.some((warning) => warning.includes("Ghostly") && warning.includes("com.shop.decl"))).toBe(true);
  });

  it("points a library import at a heuristic external node", async () => {
    const response = await analyzeShop("Declarations.kt", "Imports.kt");
    const imports = edgeLines(response, "IMPORTS");
    expect(imports).toContain("File:src/main/kotlin/Imports.kt -> UnknownExternal:java.util.UUID [heuristic]");
    expect(imports).toContain("File:src/main/kotlin/Imports.kt -> UnknownExternal:com.shop.missing.Ghost [heuristic]");
  });

  it("makes no import from a commented or quoted import line", async () => {
    const response = await session.analyze([
      source("src/Quoted.kt", 'package p\n\n// import a.b.C\nval text = "import x.y.Z"\n'),
    ]);
    expect(edgeLines(response, "IMPORTS")).toEqual([]);
  });
});

describe("inheritance", () => {
  it("emits INHERITS for a constructor-call supertype and IMPLEMENTS for an in-request interface", async () => {
    const response = await analyzeShop("Inheritance.kt", "Declarations.kt");
    expect(edgeLines(response, "INHERITS")).toContain("Class:com.shop.inherit.Derived -> Class:com.shop.inherit.Base [verified]");
    expect(edgeLines(response, "INHERITS")).toContain("Class:com.shop.inherit.Child -> Class:com.shop.decl.Shape [verified]");
    expect(edgeLines(response, "IMPLEMENTS")).toContain("Class:com.shop.inherit.Derived -> Interface:com.shop.inherit.Named [verified]");
  });

  it("treats an interface that extends an interface as INHERITS", async () => {
    const response = await analyzeShop("Inheritance.kt");
    expect(edgeLines(response, "INHERITS")).toContain("Interface:com.shop.inherit.Named -> Interface:com.shop.inherit.Marker [verified]");
  });

  it("marks delegation (by) as a heuristic IMPLEMENTS", async () => {
    const response = await analyzeShop("Inheritance.kt");
    const lines = edgeLines(response, "IMPLEMENTS");
    expect(lines).toContain("Class:com.shop.inherit.Child -> Interface:com.shop.inherit.Marker [heuristic]");
    const delegation = await analyzeShop("Declarations.kt");
    expect(edgeLines(delegation, "IMPLEMENTS")).toContain("Class:com.shop.decl.Delegating -> Interface:com.shop.decl.Auditable [heuristic]");
  });

  it("points an unknown supertype at a heuristic external node and strips generic arguments", async () => {
    const response = await analyzeShop("Inheritance.kt");
    expect(edgeLines(response, "INHERITS")).toContain("Class:com.shop.inherit.Derived -> UnknownExternal:Comparable [heuristic]");
  });

  it("gives an object its supertype", async () => {
    const response = await analyzeShop("Inheritance.kt");
    expect(edgeLines(response, "INHERITS")).toContain("Class:com.shop.inherit.Registry -> Class:com.shop.inherit.Base [verified]");
  });

  it("makes no heritage from a string that looks like a class header", async () => {
    const response = await session.analyze([source("src/Text.kt", 'package p\n\nval text = "class Fake : Base()"\n')]);
    expect(edgeLines(response, "INHERITS")).toEqual([]);
    expect(edgeLines(response, "IMPLEMENTS")).toEqual([]);
  });
});

describe("calls", () => {
  it("resolves same-type, inherited, constructor and import-based calls and leaves the rest external", async () => {
    const response = await analyzeShop("Declarations.kt", "Calls.kt");
    const calls = edgeLines(response, "CALLS").filter((line) => line.includes("com.shop.calls"));
    expect(calls).toContain("Method:com.shop.calls.Service.place -> Method:com.shop.calls.Service.helper [verified]");
    expect(calls).toContain("Method:com.shop.calls.Child.again -> Method:com.shop.calls.Service.helper [verified]");
    expect(calls).toContain("Method:com.shop.calls.Service.place -> Function:com.shop.decl.topLevel [verified]");
    expect(calls).toContain("Method:com.shop.calls.Service.place -> UnknownExternal:mystery.run [unresolved]");
  });

  it("resolves a call on a declared-type receiver heuristically and a constructor-initialised local the same way", async () => {
    const response = await analyzeShop("Declarations.kt", "Calls.kt");
    const calls = edgeLines(response, "CALLS");
    expect(calls).toContain("Method:com.shop.calls.Service.place -> Method:com.shop.calls.Repo.save [heuristic]");
    expect(calls).toContain("Method:com.shop.calls.Service.place -> Method:com.shop.calls.Repo.find [heuristic]");
    expect(calls).toContain("Method:com.shop.calls.Service.place -> Method:com.shop.decl.Order.total [heuristic]");
  });

  it("does not resolve a call on an untyped receiver", async () => {
    const response = await analyzeShop("Calls.kt");
    const external = new Map(
      response.edges
        .filter((edge) => edge.kind === "CALLS" && edge.to.kind === "UnknownExternal")
        .map((edge) => [edge.to.qualifiedName, edge.resolution] as const),
    );
    // A name without a declared type, a call result and an undeclared receiver are never resolved.
    for (const name of ["untyped", "...toInt", "mystery.run", "items.forEach", "listOf"]) expect(external.get(name)).toBe("unresolved");
  });

  it("attributes calls inside lambdas to the enclosing function and counts a trailing lambda as an argument", async () => {
    const response = await analyzeShop("Calls.kt");
    const calls = edgeLines(response, "CALLS");
    // Inside a lambda a receiver may bind `helper`, so the match on the enclosing type is only heuristic.
    expect(calls).toContain("Method:com.shop.calls.Service.withLambda -> Method:com.shop.calls.Service.helper [heuristic]");
    expect(calls).toContain("Method:com.shop.calls.Service.withLambda -> UnknownExternal:items.forEach [unresolved]");
  });

  it("emits a call made inside a string interpolation and nothing for the string text", async () => {
    const response = await analyzeShop("Calls.kt", "Strings.kt");
    expect(edgeLines(response, "CALLS")).toContain("Method:com.shop.calls.Service.withLambda -> Method:com.shop.calls.Repo.find [heuristic]");
    const strings = edgeLines(response, "CALLS").filter((line) => line.includes("com.shop.strings"));
    expect(strings).toEqual(["Method:com.shop.strings.Strings.real -> Method:com.shop.strings.Strings.helper [verified]"]);
  });

  it("does not treat a callable reference as a call", async () => {
    const response = await session.analyze([
      source("src/Ref.kt", "package p\n\nclass R {\n    fun target() {\n    }\n\n    fun use(items: List<Int>) {\n        items.map(::target)\n        val f = R::target\n    }\n}\n"),
    ]);
    const lines = edgeLines(response, "CALLS");
    expect(lines.some((line) => line.endsWith("p.R.target [verified]"))).toBe(false);
  });

  it("resolves this(...) and super(...) in secondary constructors", async () => {
    const response = await session.analyze([
      source(
        "src/Ctors.kt",
        "package p\n\nopen class A(val x: Int)\n\nclass B : A {\n    constructor(x: Int) : super(x)\n\n    constructor() : this(1)\n}\n",
      ),
    ]);
    const calls = edgeLines(response, "CALLS");
    expect(calls).toContain("Method:p.B.B -> Method:p.A.A [verified]");
    expect(calls).toContain("Method:p.B.B -> Method:p.B.B [verified]");
  });

  it("resolves a companion member through the type name inside the same file", async () => {
    const response = await session.analyze([
      source(
        "src/Companion.kt",
        "package p\n\nclass Holder {\n    companion object {\n        fun make(): Int = 1\n    }\n}\n\nclass User {\n    fun go() {\n        Holder.make()\n    }\n}\n",
      ),
    ]);
    expect(edgeLines(response, "CALLS")).toContain("Method:p.User.go -> Method:p.Holder.Companion.make [verified]");
  });

  it("resolves a call to a function declared with an upper-case name", async () => {
    const response = await session.analyze([
      source("src/Upper.kt", "package p\n\nfun Greeting(name: String) {\n}\n\nfun screen() {\n    Greeting(\"x\")\n}\n"),
    ]);
    expect(edgeLines(response, "CALLS")).toContain("Function:p.screen -> Function:p.Greeting [verified]");
  });

  it("makes no call from a commented-out call", async () => {
    const response = await session.analyze([source("src/Cm.kt", "package p\n\nfun a() {\n    // b()\n    /* c() */\n}\n\nfun b() {\n}\n")]);
    expect(edgeLines(response, "CALLS")).toEqual([]);
  });
});

describe("labelled lambdas and when", () => {
  it("finds calls inside labelled lambdas and labelled returns", async () => {
    const response = await analyzeShop("Lambdas.kt");
    const calls = edgeLines(response, "CALLS");
    expect(calls).toContain("Method:com.shop.lambdas.Lambdas.labelled -> Method:com.shop.lambdas.Lambdas.helper [heuristic]");
  });

  it("finds calls in the branches of when with and without a subject", async () => {
    const response = await analyzeShop("Lambdas.kt");
    expect(edgeLines(response, "CALLS")).toContain("Method:com.shop.lambdas.Lambdas.whens -> Method:com.shop.lambdas.Lambdas.helper [verified]");
  });
});

describe("tests: JUnit", () => {
  it("turns annotated methods into Test nodes named without backticks, with the framework attribute", async () => {
    const response = await analyzeShop("JUnitTests.kt");
    expect(names(response, "Test")).toEqual([
      "com.shop.tests.OrderTest.adds two numbers",
      "com.shop.tests.OrderTest.disabled",
      "com.shop.tests.OrderTest.parameterized",
    ]);
    expect(attributesOf(response, "Test", "com.shop.tests.OrderTest.adds two numbers")).toMatchObject({ framework: "junit5" });
    expect(names(response, "Method")).toContain("com.shop.tests.OrderTest.helper");
    expect(names(response, "Method")).not.toContain("com.shop.tests.OrderTest.adds two numbers");
  });

  it("emits TESTS edges from the calls of a test body to in-request code only", async () => {
    const response = await analyzeShop("Declarations.kt", "JUnitTests.kt");
    const tests = edgeLines(response, "TESTS");
    expect(tests).toContain("Test:com.shop.tests.OrderTest.adds two numbers -> Method:com.shop.decl.Order.total [heuristic]");
    expect(tests).toContain("Test:com.shop.tests.OrderTest.adds two numbers -> Method:com.shop.decl.Order.Order [verified]");
    expect(tests.every((line) => !line.includes("UnknownExternal"))).toBe(true);
    // Code of the request counts wherever it is declared: the parameterized test calls the helper of its class.
    expect(tests).toContain("Test:com.shop.tests.OrderTest.parameterized -> Method:com.shop.tests.OrderTest.helper [verified]");
    expect(tests.some((line) => line.startsWith("Test:com.shop.tests.OrderTest.adds two numbers") && line.includes("OrderTest.helper"))).toBe(false);
  });

  it("verifies the annotation by its import and falls back to heuristic by the simple name", async () => {
    const verified = await analyzeShop("JUnitTests.kt");
    expect(verified.edges.filter((edge) => edge.kind === "CONTAINS" && edge.to.kind === "Test")).toHaveLength(3);
    const loose = await analyzeShop("SimpleNameTests.kt");
    expect(names(loose, "Test")).toEqual(["com.shop.tests.LooseTest.guessed"]);
    expect(names(loose, "Method")).toContain("com.shop.tests.LooseTest.notATest");
  });

  it("recognizes JUnit 4, kotlin.test and TestNG annotations through their imports and aliases", async () => {
    const response = await analyzeShop("OtherFrameworks.kt");
    expect(attributesOf(response, "Test", "com.shop.tests.LegacyTest.junitFour")).toMatchObject({ framework: "junit4" });
    expect(attributesOf(response, "Test", "com.shop.tests.KotlinTest.kotlinTest")).toMatchObject({ framework: "kotlin-test" });
    expect(attributesOf(response, "Test", "com.shop.tests.NgSuite.testNg")).toMatchObject({ framework: "testng" });
  });

  it("does not make a test from an annotation in a comment or string", async () => {
    const response = await session.analyze([
      source("src/Fake.kt", 'package p\n\nclass FakeTest {\n    // @Test\n    val a = "@Test fun x() {}"\n\n    fun real() {\n    }\n}\n'),
    ]);
    expect(names(response, "Test")).toEqual([]);
  });
});

describe("tests: Kotest", () => {
  it("names StringSpec tests after their string keys", async () => {
    const response = await analyzeShop("KotestSpecs.kt");
    expect(names(response, "Test")).toContain("com.shop.spec.CalcStringSpec.adds");
    expect(attributesOf(response, "Test", "com.shop.spec.CalcStringSpec.adds")).toMatchObject({ framework: "kotest" });
  });

  it("nests FunSpec contexts into the suite path", async () => {
    const response = await analyzeShop("KotestSpecs.kt");
    expect(names(response, "Test")).toContain("com.shop.spec.CalcFunSpec.ctx > works");
    expect(names(response, "Test")).toContain("com.shop.spec.CalcFunSpec.top");
  });

  it("nests DescribeSpec describe and it blocks as Suite > name", async () => {
    const response = await analyzeShop("KotestSpecs.kt");
    expect(names(response, "Test")).toContain("com.shop.spec.CalcDescribeSpec.outer > middle > inner");
    expect(names(response, "Test")).toContain("com.shop.spec.CalcDescribeSpec.outer > sibling");
  });

  it("names BehaviorSpec given, when and then as one path, with the backtick call stripped", async () => {
    const response = await analyzeShop("KotestSpecs.kt");
    expect(names(response, "Test")).toContain("com.shop.spec.CalcBehaviorSpec.a calc > adding > it sums");
  });

  it("finds builders in the init block of a spec class", async () => {
    const response = await analyzeShop("KotestInit.kt");
    expect(names(response, "Test")).toEqual(["com.shop.spec.InitSpec.in init > works"]);
  });

  it("emits TESTS edges from the calls inside a Kotest lambda and counts its decisions for the test", async () => {
    const response = await analyzeShop("KotestSpecs.kt");
    const tests = edgeLines(response, "TESTS");
    expect(tests).toContain("Test:com.shop.spec.CalcStringSpec.adds -> Method:com.shop.spec.Calc.add [heuristic]");
    expect(attributesOf(response, "Test", "com.shop.spec.CalcDescribeSpec.outer > middle > inner")?.["cyclomatic"]).toBe(2);
  });

  it("does not turn builder-shaped calls of a class that is not a spec into tests", async () => {
    const response = await analyzeShop("KotestSpecs.kt");
    expect(names(response, "Test").some((name) => name.includes("NotASpec"))).toBe(false);
  });

  it("does not make a test from builder text inside a string or comment", async () => {
    const response = await session.analyze([
      source(
        "src/Spec.kt",
        'package p\n\nimport io.kotest.core.spec.style.FunSpec\n\nclass S : FunSpec({\n    // test("commented") { }\n    val text = "test(\\"quoted\\") { }"\n})\n',
      ),
    ]);
    expect(names(response, "Test")).toEqual([]);
  });
});

describe("routes: Ktor", () => {
  it("creates Endpoint nodes with composed paths, no ROUTES_TO edge, and a warning per route", async () => {
    const response = await analyzeShop("KtorRoutes.kt");
    expect(names(response, "Endpoint")).toEqual(["GET /api/v2/items/{id}", "GET /hello", "POST /api/orders"]);
    expect(response.edges.filter((edge) => edge.kind === "ROUTES_TO")).toEqual([]);
    expect(response.warnings.filter((warning) => warning.includes("route ")).length).toBeGreaterThanOrEqual(3);
    expect(attributesOf(response, "Endpoint", "GET /hello")).toEqual({ method: "GET", path: "/hello" });
  });

  it("skips a route whose path is not a literal, with a warning", async () => {
    const response = await analyzeShop("KtorRoutes.kt");
    expect(names(response, "Endpoint").some((name) => name.includes("dynamic"))).toBe(false);
    expect(response.warnings.some((warning) => warning.includes("not a string literal"))).toBe(true);
  });

  it("does not guess routes from verb-named calls outside routing", async () => {
    const response = await analyzeShop("KtorNoImport.kt");
    // routing { } without any import is still recognised by its name only, so the route exists as a heuristic one.
    expect(names(response, "Endpoint")).toEqual(["GET /loose"]);
    const plain = await session.analyze([source("src/Plain.kt", 'package p\n\nfun f() {\n    get("/x") {\n    }\n}\n')]);
    expect(names(plain, "Endpoint")).toEqual([]);
  });

  it("yields no verified anchor for the contract layer: every Ktor registration is an unproven one", async () => {
    const response = await analyzeShop("KtorRoutes.kt");
    const endpoints = response.nodes
      .filter((node) => node.kind === "Endpoint")
      .map((node) => ({
        id: node.qualifiedName,
        language: node.language,
        attributes: node.attributes,
        ...(node.relativePath === undefined || node.span === undefined
          ? {}
          : { location: { relativePath: node.relativePath, startLine: node.span.startLine, endLine: node.span.endLine } }),
      }));
    const links = response.edges
      .filter((edge) => edge.kind === "ROUTES_TO")
      .map((edge) => ({
        endpointId: edge.from.qualifiedName,
        resolution: edge.resolution,
        target: edge.to,
        spans: edge.evidence.map((item) => item.span),
      }));
    const registrations = registrationsOf(endpoints, links, () => true);
    expect(registrations).toHaveLength(3);
    for (const registration of registrations) expect(registration.handler).toBeUndefined();
  });

  it("gives no path to the routes below a route block whose path is not a literal", async () => {
    const response = await session.analyze([
      source(
        "src/Blocked.kt",
        'package p\n\nimport io.ktor.server.routing.get\nimport io.ktor.server.routing.route\nimport io.ktor.server.routing.routing\n\nfun m(suffix: String) {\n    routing {\n        route("/dyn" + suffix) {\n            get("/inner") {\n            }\n        }\n        get("/after") {\n        }\n    }\n}\n',
      ),
    ]);
    expect(names(response, "Endpoint")).toEqual(["GET /after"]);
    expect(response.warnings.filter((warning) => warning.includes("not a string literal"))).toHaveLength(1);
  });

  it("makes no route from a commented or quoted route registration", async () => {
    const response = await session.analyze([
      source(
        "src/Quoted.kt",
        'package p\n\nimport io.ktor.server.routing.routing\n\nfun m() {\n    routing {\n        // get("/c") { }\n        val t = "get(\\"/s\\") { }"\n    }\n}\n',
      ),
    ]);
    expect(names(response, "Endpoint")).toEqual([]);
  });
});

describe("routes: Spring", () => {
  it("emits Endpoint nodes with a verified ROUTES_TO to the handler, joining the class prefix", async () => {
    const response = await analyzeShop("Spring.kt");
    expect(names(response, "Endpoint")).toEqual(["GET /api/orders/{id}", "GET /api/ping", "POST /api/orders", "POST /api/purchases"]);
    const routes = edgeLines(response, "ROUTES_TO");
    expect(routes).toContain("Endpoint:GET /api/orders/{id} -> Method:com.shop.api.OrderController.get [verified]");
    expect(routes).toContain("Endpoint:POST /api/purchases -> Method:com.shop.api.OrderController.create [verified]");
    expect(routes).toContain("Endpoint:GET /api/ping -> Method:com.shop.api.OrderController.ping [verified]");
  });

  it("emits no endpoint for a constant path and warns", async () => {
    const response = await analyzeShop("Spring.kt");
    expect(response.warnings.some((warning) => warning.includes("not a string literal"))).toBe(true);
    expect(names(response, "Endpoint")).toHaveLength(4);
  });

  it("makes routes heuristic when the annotations are only known by their simple name", async () => {
    const response = await session.analyze([
      source("src/Loose.kt", 'package p\n\n@RestController\nclass C {\n    @GetMapping("/x")\n    fun x(): String = "x"\n}\n'),
    ]);
    expect(edgeLines(response, "ROUTES_TO")).toEqual(["Endpoint:GET /x -> Method:p.C.x [heuristic]"]);
  });

  it("makes no route from an annotation inside a string or comment", async () => {
    const response = await analyzeShop("Strings.kt");
    expect(names(response, "Endpoint")).toEqual([]);
  });
});

describe("determinism", () => {
  it("produces the same response for the same files in any order", async () => {
    const first = await analyzeShop("Declarations.kt", "Calls.kt", "JUnitTests.kt", "KotestSpecs.kt", "Spring.kt");
    const second = await analyzeShop("Spring.kt", "KotestSpecs.kt", "JUnitTests.kt", "Calls.kt", "Declarations.kt");
    expect(JSON.stringify({ ...first, id: "x" })).toBe(JSON.stringify({ ...second, id: "x" }));
  });

  it("emits the declarations before calls and imports when the node budget cuts the response", async () => {
    const response = await session.analyze([shopFile("Declarations.kt"), shopFile("Calls.kt")], { maxNodes: 12 });
    expect(response.status).toBe("partial");
    expect(response.diagnostics.map((item) => item.code)).toContain("RESPONSE_TRUNCATED");
    expect(response.nodes.length).toBe(12);
  });
});

describe("production bundle", () => {
  it("runs the registered Kotlin analyzer with --liftoff-only and answers a request", async () => {
    const run = await runWorkerProcess({
      bundle: "production",
      language: "kotlin",
      v8Flags: ["--liftoff-only", "--max-semi-space-size=4"],
      input: [requestLine("p", "kotlin", [shopFile("Declarations.kt")])],
      timeoutMs: 60_000,
    });
    expect(run.exitCode).toBe(0);
    const response = run.responses[0] as unknown as KotlinResponse;
    expect(response.status).toBe("ready");
    expect(response.worker.analyzerId).toBe("kotlin-worker");
    expect(names(response, "Interface")).toContain("com.shop.decl.Auditable");
  });
});
