/**
 * The Java analyzer, fact class by fact class. Every describe has a positive fixture, a negative
 * fixture and a fixture whose only candidates sit in comments, string literals or text blocks.
 * Facts are asserted on the response of the real worker code (same request validation, parser
 * runtime, outline extraction and assembly as the worker process); the last describe runs the built
 * production bundle with its production command line.
 */
import { describe, expect, it } from "vitest";
import { JAVA_UNSUPPORTED_CONSTRUCTS } from "../adapters/jvm-php/src/worker/java/outline.js";
import {
  analyzeJava,
  analyzeOne,
  cyclomatic,
  edgeLines,
  edges,
  inClass,
  loadFixture,
  names,
  node,
  nodeLines,
  runProductionWorker,
} from "./fixtures/java/harness.js";

const SHOP = loadFixture("shop");
const NEGATIVE = loadFixture("negative");

/** Compares the sorted lines of a response with the expected lines, written in any order. */
function expectLines(actual: readonly string[], expected: readonly string[]): void {
  expect(actual).toEqual([...expected].sort());
}

describe("declarations", () => {
  it("declares classes, records, enums, interfaces and annotation types with qualified nested names", async () => {
    const response = await analyzeOne(
      [
        "package demo;",
        "public class Outer {",
        "  static { init(); }",
        "  { setup(); }",
        "  int field = compute();",
        "  public Outer() {}",
        "  public Outer(int a) {}",
        "  void m() {}",
        "  void m(int a) {}",
        "  abstract void ab();",
        "  interface Inner { default void d() {} void e(); }",
        "  enum E implements Runnable { A, B(1) { void f() {} }; public void run() {} }",
        "  record R(int a) { R { } int twice() { return a * 2; } }",
        "  @interface Ann { String value() default \"\"; }",
        "  static class Deep { class Deeper { void x() {} } }",
        "}",
        "",
      ].join("\n"),
    );
    expectLines(nodeLines(response), [
      "Class demo.Outer",
      "Class demo.Outer.Deep",
      "Class demo.Outer.Deep.Deeper",
      "Class demo.Outer.E",
      "Class demo.Outer.R",
      "Interface demo.Outer.Ann",
      "Interface demo.Outer.Inner",
      "Method demo.Outer.Deep.Deeper.x",
      "Method demo.Outer.E.run",
      "Method demo.Outer.Inner.d",
      "Method demo.Outer.Inner.e",
      "Method demo.Outer.Outer",
      "Method demo.Outer.R.R",
      "Method demo.Outer.R.twice",
      "Method demo.Outer.ab",
      "Method demo.Outer.m",
    ]);
    // Overloads share one node; initializers, fields, enum constants and annotation elements have none.
    expect(names(response, "Method").filter((name) => name === "demo.Outer.m")).toHaveLength(1);
    expect(response.status).toBe("ready");
    expect(response.nodes.every((candidate) => candidate.language === "java")).toBe(true);
  });

  it("gives the node spans of the declaration lines", async () => {
    const response = await analyzeOne("package demo;\n\nclass A {\n  void f() {\n  }\n}\n");
    expect(node(response, "Class", "demo.A")?.span).toEqual({ startLine: 3, endLine: 6 });
    expect(node(response, "Method", "demo.A.f")?.span).toEqual({ startLine: 4, endLine: 5 });
  });

  it("analyzes at most 256 overloads of one name in a type and says so", async () => {
    const overloads = Array.from({ length: 300 }, (_, index) => `  void same(${"int a, ".repeat(index % 8)}int z) { if (z > 0) { run(); } }`).join("\n");
    const response = await analyzeOne(inClass(`${overloads}\n  void run() {}`));
    expect(cyclomatic(response, "Method", "demo.App.same")).toBe(1 + 256);
    expect(response.warnings).toEqual([
      "App.java: demo.App.same has more than 256 overloads; the overloads after the first 256 were not analyzed",
    ]);
    expect(edges(response, "CALLS", "demo.App.same", "demo.App.run")).toHaveLength(1);
  });

  it("has no top-level function nodes and no nodes inside anonymous classes", async () => {
    const response = await analyzeOne(
      inClass("  Runnable r = new Runnable() { public void run() { go(); } };\n  void owner() { new Thread() { void inner() { go(); } }; }"),
    );
    expectLines(nodeLines(response), ["Class demo.App", "Method demo.App.owner"]);
    // The call of the anonymous body belongs to the enclosing method.
    expectLines(edgeLines(response, "CALLS"), [
      "demo.App.owner -> Thread unresolved",
      "demo.App.owner -> go unresolved",
    ]);
  });

  it("works without a package declaration", async () => {
    const response = await analyzeOne("class Plain { void f() {} }\n");
    expectLines(nodeLines(response), ["Class Plain", "Method Plain.f"]);
  });

  it("produces no declaration from comments, string literals or text blocks", async () => {
    const response = await analyzeJava(NEGATIVE);
    expectLines(nodeLines(response), ["Class demo.Commented", "Method demo.Commented.real"]);
  });

  it("emits only the file node for an interface-only file of another shape (module declaration)", async () => {
    const response = await analyzeOne("module demo.mod { requires java.base; exports demo; }\n", "module-info.java");
    expectLines(nodeLines(response), []);
    expect(response.status).toBe("ready");
  });

  it("warns once about a file with syntax errors and still extracts the intact declarations", async () => {
    const response = await analyzeOne("package demo;\nclass Good { void f() {} }\nclass Broken { void g( { }\n");
    expect(names(response, "Class")).toContain("demo.Good");
    expect(response.warnings.some((warning) => warning.startsWith("App.java: the file has syntax errors"))).toBe(true);
  });
});

describe("CONTAINS", () => {
  it("links the file to its types, a type to its members and a type to its nested types", async () => {
    const response = await analyzeOne(
      "package demo;\nclass Outer {\n  void m() {}\n  class Inner { void n() {} }\n  interface Api { void a(); }\n}\n",
    );
    expectLines(edgeLines(response, "CONTAINS"), [
      "App.java -> demo.Outer verified",
      "demo.Outer -> demo.Outer.Api verified",
      "demo.Outer -> demo.Outer.Inner verified",
      "demo.Outer -> demo.Outer.m verified",
      "demo.Outer.Api -> demo.Outer.Api.a verified",
      "demo.Outer.Inner -> demo.Outer.Inner.n verified",
    ]);
    expect(edges(response, "CONTAINS", "App.java")[0]?.from.kind).toBe("File");
  });

  it("emits no CONTAINS for text that only looks like a declaration", async () => {
    const response = await analyzeJava(NEGATIVE);
    expectLines(edgeLines(response, "CONTAINS"), [
      "Commented.java -> demo.Commented verified",
      "demo.Commented -> demo.Commented.real verified",
    ]);
  });
});

describe("CALLS", () => {
  it("resolves the call ladder over the shop fixture", async () => {
    const response = await analyzeJava(SHOP);
    const calls = edgeLines(response, "CALLS");
    expect(calls).toEqual(
      [
        // same type, inherited, interface default, constructors
        // `Entity.kind()` and `Priced.cents()` are abstract/interface methods overridden by concrete subtypes in the shop fixture (JLS §15.12.4.4 virtual dispatch -> heuristic).
        "com.shop.model.Entity.describe -> com.shop.model.Entity.kind heuristic",
        "com.shop.model.Money.plus -> com.shop.model.Money.Money verified",
        "com.shop.model.Money.plus -> com.shop.model.Priced.cents heuristic",
        "com.shop.model.Money.Money -> IllegalArgumentException unresolved",
        "com.shop.model.Order.Order -> com.shop.model.Entity.Entity verified",
        "com.shop.model.Order.Order -> com.shop.model.Order.Order verified",
        "com.shop.model.Order.add -> java.util.List.add heuristic",
        "com.shop.model.Order.cents -> com.shop.model.Priced.cents heuristic",
        "com.shop.model.Order.cents -> com.shop.model.Status.cents heuristic",
        "com.shop.model.Order.compareTo -> Long.compare unresolved",
        "com.shop.model.Order.compareTo -> com.shop.model.Order.cents verified",
        // `Order` implements `Comparable`, outside the request: an inherited member is proven only below a closed supertype graph.
        "com.shop.model.Order.label -> com.shop.model.Entity.describe heuristic",
        "com.shop.model.Order.label -> status.name unresolved",
        "com.shop.model.Order.Line.cents -> com.shop.model.Priced.cents heuristic",
        "com.shop.model.Priced.free -> com.shop.model.Priced.cents heuristic",
        "com.shop.model.Priced.free -> com.shop.model.Priced.isGift verified",
        // static import, typed receivers, wildcard-imported types
        "com.shop.service.OrderService.open -> com.shop.model.Order.Order verified",
        "com.shop.service.OrderService.open -> com.shop.model.Order.add heuristic",
        "com.shop.service.OrderService.open -> com.shop.service.OrderRepository.save heuristic",
        "com.shop.service.OrderService.audit -> com.shop.model.Order.label heuristic",
        "com.shop.service.OrderService.audit -> order.label().length unresolved",
        "com.shop.service.OrderService.total -> com.shop.model.Order.cents heuristic",
        "com.shop.service.OrderService.total -> com.shop.model.Priced.free heuristic",
        "com.shop.service.OrderService.total -> com.shop.service.OrderRepository.find heuristic",
        "com.shop.service.OrderService.total -> com.shop.service.Rounding.round verified",
        "com.shop.service.OrderService.total -> org.slf4j.Logger.info heuristic",
        "com.shop.service.OrderService.totalOf -> com.shop.model.Order.cents heuristic",
        "com.shop.service.OrderService.totalOf -> com.shop.service.OrderService.audit verified",
        "com.shop.service.OrderService.totalOf -> com.shop.service.Rounding.round verified",
        // the test class calls into the production code
        "com.shop.service.OrderServiceTest.Opening.opensAnOrder -> com.shop.model.Money.Money verified",
        "com.shop.service.OrderServiceTest.Opening.opensAnOrder -> com.shop.service.OrderService.open heuristic",
        "com.shop.service.OrderServiceTest.sample -> com.shop.model.Money.Money verified",
        "com.shop.service.OrderServiceTest.sample -> com.shop.model.Order.Order verified",
        "com.shop.service.OrderServiceTest.sample -> com.shop.model.Order.add heuristic",
        "com.shop.service.OrderServiceTest.totalIsRounded -> com.shop.service.OrderService.total heuristic",
        "com.shop.service.OrderServiceTest.totalIsRounded -> com.shop.service.OrderService.totalOf heuristic",
        "com.shop.service.OrderServiceTest.totalIsRounded -> com.shop.service.OrderServiceTest.sample verified",
        "com.shop.service.OrderServiceTest.totalIsRounded -> org.junit.jupiter.api.Assertions.assertEquals heuristic",
        "com.shop.web.OrderController.open -> com.shop.service.OrderService.open heuristic",
        "com.shop.web.OrderController.total -> com.shop.service.OrderService.total heuristic",
        "com.shop.web.ReportResource.report -> com.shop.service.OrderService.total heuristic",
      ].sort(),
    );
    // A constructor that delegates with this(...) is a call of the other overload.
    expect(edges(response, "CALLS", "com.shop.model.Order.Order", "com.shop.model.Order.Order")).toHaveLength(1);
    // `compareTo` calls `cents()` (verified) and `other.cents()` (heuristic); both merge into one verified edge keeping both evidence spans.
    const compareToCents = edges(response, "CALLS", "com.shop.model.Order.compareTo", "com.shop.model.Order.cents");
    expect(compareToCents).toHaveLength(1);
    expect(compareToCents[0]?.resolution).toBe("verified");
    expect(compareToCents[0]?.ambiguity).toBeUndefined();
    expect(compareToCents[0]?.evidence).toHaveLength(2);
  });

  it("resolves this, super, this(...), super(...), new and a typed field receiver", async () => {
    const response = await analyzeOne(
      [
        "package demo;",
        "class Base { Base(int v) {} void hello() {} }",
        "class Helper { void help() {} static void util() {} }",
        "class Child extends Base {",
        "  private Helper helper;",
        "  Child() { this(1); }",
        "  Child(int v) { super(v); }",
        "  void run() { this.go(); super.hello(); this.helper.help(); Helper.util(); new Helper(); }",
        "  void go() {}",
        "}",
        "",
      ].join("\n"),
    );
    expectLines(edgeLines(response, "CALLS"), [
      "demo.Child.Child -> demo.Base.Base verified",
      "demo.Child.Child -> demo.Child.Child verified",
      "demo.Child.run -> demo.Base.hello verified",
      "demo.Child.run -> demo.Child.go verified",
      "demo.Child.run -> demo.Helper verified",
      "demo.Child.run -> demo.Helper.help heuristic",
      "demo.Child.run -> demo.Helper.util verified",
    ]);
  });

  it("resolves an inherited in-set method, an outer class method and a static import", async () => {
    const response = await analyzeJava([
      { path: "p/Base.java", content: "package p;\npublic class Base { protected void shared() {} }\n" },
      { path: "p/Util.java", content: "package p;\npublic final class Util { public static void tool(int a) {} }\n" },
      {
        path: "p/Use.java",
        content:
          "package p;\nimport static p.Util.tool;\nclass Use extends Base {\n  void outer() {}\n  class In { void go() { outer(); } }\n  void run() { shared(); tool(1); tool(1, 2); }\n}\n",
      },
    ]);
    expectLines(edgeLines(response, "CALLS"), [
      "p.Use.In.go -> p.Use.outer verified",
      "p.Use.run -> p.Base.shared verified",
      "p.Use.run -> p.Util.tool heuristic",
      "p.Use.run -> p.Util.tool verified",
    ]);
    // The call with two arguments matches no declared overload by argument count: the static import
    // names a member the request does not declare for that arity, so it is an external name.
  });

  it("does not count a method reference, a lambda parameter call, or a field initializer call", async () => {
    const response = await analyzeOne(
      inClass(
        [
          "  int seed = compute();",
          "  static { init(); }",
          "  void a() { Runnable r = this::b; java.util.function.Supplier<Object> s = App::new; }",
          "  void b() { Runnable q = () -> c(); }",
          "  void c() {}",
        ].join("\n"),
      ),
    );
    expectLines(edgeLines(response, "CALLS"), ["demo.App.b -> demo.App.c verified"]);
  });

  it("emits unresolved calls as UnknownExternal nodes without inventing a target", async () => {
    const response = await analyzeOne(inClass("  void f(Thing thing, int[] arr) { thing.go(); arr.clone(); mystery(); }"));
    expectLines(edgeLines(response, "CALLS"), [
      "demo.App.f -> arr.clone unresolved",
      "demo.App.f -> mystery unresolved",
      "demo.App.f -> thing.go unresolved",
    ]);
    expect(names(response, "UnknownExternal").sort()).toEqual(["arr.clone", "mystery", "thing.go"]);
  });

  it("treats `var`, a call result and a variable with two different types as untyped receivers", async () => {
    const response = await analyzeJava([
      { path: "Foo.java", content: "class Foo { void bar() {} }\n" },
      {
        path: "A.java",
        content: [
          "class A {",
          "  Foo make() { return null; }",
          "  void f() { var v = new Foo(); v.bar(); make().bar(); }",
          "  void g() { { Foo y = null; y.bar(); } { String y = null; y.length(); } }",
          "  void h(Foo z) { z.bar(); }",
          "}",
          "",
        ].join("\n"),
      },
    ]);
    expectLines(edgeLines(response, "CALLS"), [
      "A.f -> A.make verified",
      "A.f -> Foo verified",
      "A.f -> make().bar unresolved",
      "A.f -> v.bar unresolved",
      "A.g -> y.bar unresolved",
      "A.g -> y.length unresolved",
      "A.h -> Foo.bar heuristic",
    ]);
  });

  it("emits no CALLS for code in comments, strings or text blocks", async () => {
    const response = await analyzeJava(NEGATIVE);
    expectLines(edgeLines(response, "CALLS"), []);
  });
});

describe("IMPORTS", () => {
  it("links exact, static and wildcard imports to the declaring files and external ones to UnknownExternal", async () => {
    const response = await analyzeJava(SHOP);
    const lines = edgeLines(response, "IMPORTS");
    expect(lines).toEqual(
      [
        "src/main/java/com/shop/model/Order.java -> java.util.ArrayList heuristic",
        "src/main/java/com/shop/model/Order.java -> java.util.List heuristic",
        "src/main/java/com/shop/service/OrderRepository.java -> src/main/java/com/shop/model/Order.java verified",
        "src/main/java/com/shop/service/OrderService.java -> org.slf4j.Logger heuristic",
        "src/main/java/com/shop/service/OrderService.java -> src/main/java/com/shop/model/Money.java heuristic",
        "src/main/java/com/shop/service/OrderService.java -> src/main/java/com/shop/model/Order.java heuristic",
        "src/main/java/com/shop/service/OrderService.java -> src/main/java/com/shop/service/Rounding.java verified",
        "src/main/java/com/shop/web/OrderController.java -> org.springframework.web.bind.annotation.GetMapping heuristic",
        "src/main/java/com/shop/web/OrderController.java -> org.springframework.web.bind.annotation.PostMapping heuristic",
        "src/main/java/com/shop/web/OrderController.java -> org.springframework.web.bind.annotation.RequestMapping heuristic",
        "src/main/java/com/shop/web/OrderController.java -> org.springframework.web.bind.annotation.RestController heuristic",
        "src/main/java/com/shop/web/OrderController.java -> src/main/java/com/shop/model/Money.java verified",
        "src/main/java/com/shop/web/OrderController.java -> src/main/java/com/shop/service/OrderService.java verified",
        "src/main/java/com/shop/web/ReportResource.java -> jakarta.ws.rs.GET heuristic",
        "src/main/java/com/shop/web/ReportResource.java -> jakarta.ws.rs.Path heuristic",
        "src/main/java/com/shop/web/ReportResource.java -> src/main/java/com/shop/service/OrderService.java verified",
        "src/test/java/com/shop/service/OrderServiceTest.java -> org.junit.jupiter.api.Assertions.assertEquals heuristic",
        "src/test/java/com/shop/service/OrderServiceTest.java -> org.junit.jupiter.api.Disabled heuristic",
        "src/test/java/com/shop/service/OrderServiceTest.java -> org.junit.jupiter.api.Nested heuristic",
        "src/test/java/com/shop/service/OrderServiceTest.java -> org.junit.jupiter.api.Test heuristic",
        "src/test/java/com/shop/service/OrderServiceTest.java -> src/main/java/com/shop/model/Money.java verified",
        "src/test/java/com/shop/service/OrderServiceTest.java -> src/main/java/com/shop/model/Order.java verified",
      ].sort(),
    );
    // A wildcard import links only files whose names the importing file refers to.
    expect(lines.some((line) => line.endsWith("/Status.java heuristic") || line.endsWith("/Entity.java heuristic"))).toBe(false);
  });

  it("reports an import of a missing type of an in-set package as unresolved with a warning", async () => {
    const response = await analyzeJava([
      { path: "p/Real.java", content: "package p;\npublic class Real {}\n" },
      { path: "q/User.java", content: "package q;\nimport p.Missing;\nimport p.Real;\nclass User {}\n" },
    ]);
    expectLines(edgeLines(response, "IMPORTS"), ["q/User.java -> p.Missing unresolved", "q/User.java -> p/Real.java verified"]);
    expect(response.warnings.some((warning) => warning.includes("p.Missing") && warning.includes("package p"))).toBe(true);
  });

  it("resolves a static import to the declaring file and a static wildcard import to the type", async () => {
    const response = await analyzeJava([
      { path: "u/Tools.java", content: "package u;\npublic class Tools { public static void a() {} }\n" },
      { path: "v/Use.java", content: "package v;\nimport static u.Tools.*;\nimport static java.lang.Math.max;\nclass Use {}\n" },
    ]);
    expectLines(edgeLines(response, "IMPORTS"), ["v/Use.java -> java.lang.Math.max heuristic", "v/Use.java -> u/Tools.java verified"]);
  });

  it("ignores imports that appear only in comments, strings or text blocks", async () => {
    const response = await analyzeJava(NEGATIVE);
    expectLines(edgeLines(response, "IMPORTS"), []);
  });
});

describe("INHERITS and IMPLEMENTS", () => {
  it("emits extends as INHERITS and implements as IMPLEMENTS, with generic arguments unwrapped", async () => {
    const response = await analyzeJava(SHOP);
    expectLines(edgeLines(response, "INHERITS"), ["com.shop.model.Order -> com.shop.model.Entity verified"]);
    expectLines(edgeLines(response, "IMPLEMENTS"), [
      "com.shop.model.Money -> com.shop.model.Priced verified",
      "com.shop.model.Order -> Comparable heuristic",
      "com.shop.model.Order -> com.shop.model.Priced verified",
      "com.shop.model.Status -> com.shop.model.Priced verified",
    ]);
  });

  it("emits interface extends as INHERITS and enum and record interfaces as IMPLEMENTS", async () => {
    const response = await analyzeOne(
      "package d;\ninterface A {}\ninterface B {}\ninterface C extends A, B {}\nenum E implements A { X }\nrecord R(int v) implements B {}\nclass K<T extends A> extends java.util.ArrayList<T> implements A {}\n",
    );
    expectLines(edgeLines(response, "INHERITS"), [
      "d.C -> d.A verified",
      "d.C -> d.B verified",
      "d.K -> java.util.ArrayList heuristic",
    ]);
    expectLines(edgeLines(response, "IMPLEMENTS"), ["d.E -> d.A verified", "d.K -> d.A verified", "d.R -> d.B verified"]);
  });

  it("emits nothing for supertypes written in comments or strings, and ignores permits", async () => {
    const negative = await analyzeJava(NEGATIVE);
    expectLines(edgeLines(negative, "INHERITS"), []);
    expectLines(edgeLines(negative, "IMPLEMENTS"), []);
    const sealed = await analyzeOne("package d;\nsealed interface S permits P, Q {}\nfinal class P implements S {}\nfinal class Q implements S {}\n");
    expectLines(edgeLines(sealed, "IMPLEMENTS"), ["d.P -> d.S verified", "d.Q -> d.S verified"]);
    expectLines(edgeLines(sealed, "INHERITS"), []);
  });
});

describe("Test and TESTS", () => {
  it("turns annotated methods into Test nodes with the framework, merging overloads and keeping nested tests", async () => {
    const response = await analyzeJava(SHOP);
    const tests = response.nodes.filter((candidate) => candidate.kind === "Test");
    expect(tests.map((candidate) => `${candidate.qualifiedName} ${String(candidate.attributes["framework"])}`)).toEqual([
      "com.shop.service.OrderServiceTest.Opening.opensAnOrder junit5",
      "com.shop.service.OrderServiceTest.totalIsRounded junit5",
    ]);
    // The helper stays a Method and the test replaces the Method node of the same name.
    expect(node(response, "Method", "com.shop.service.OrderServiceTest.sample")).toBeDefined();
    expect(node(response, "Method", "com.shop.service.OrderServiceTest.totalIsRounded")).toBeUndefined();
    expect(edgeLines(response, "CONTAINS").filter((line) => line.includes("OrderServiceTest"))).toEqual(
      [
        "src/test/java/com/shop/service/OrderServiceTest.java -> com.shop.service.OrderServiceTest verified",
        "com.shop.service.OrderServiceTest -> com.shop.service.OrderServiceTest.Opening verified",
        "com.shop.service.OrderServiceTest -> com.shop.service.OrderServiceTest.sample verified",
        "com.shop.service.OrderServiceTest -> com.shop.service.OrderServiceTest.totalIsRounded verified",
        "com.shop.service.OrderServiceTest.Opening -> com.shop.service.OrderServiceTest.Opening.opensAnOrder verified",
      ].sort(),
    );
  });

  it("derives TESTS from test body calls to non-test in-set code, never to externals or other tests", async () => {
    const response = await analyzeJava(SHOP);
    expectLines(edgeLines(response, "TESTS"), [
      "com.shop.service.OrderServiceTest.Opening.opensAnOrder -> com.shop.model.Money.Money verified",
      "com.shop.service.OrderServiceTest.Opening.opensAnOrder -> com.shop.service.OrderService.open heuristic",
      "com.shop.service.OrderServiceTest.totalIsRounded -> com.shop.service.OrderService.total heuristic",
      "com.shop.service.OrderServiceTest.totalIsRounded -> com.shop.service.OrderService.totalOf heuristic",
      "com.shop.service.OrderServiceTest.totalIsRounded -> com.shop.service.OrderServiceTest.sample verified",
    ]);
    // Calls of the test bodies to the JUnit assertion are CALLS to an external name and have no TESTS edge.
    expect(edgeLines(response, "CALLS").some((line) => line.includes("totalIsRounded -> org.junit.jupiter.api.Assertions.assertEquals"))).toBe(true);
    expect(edgeLines(response, "TESTS").some((line) => line.includes("assertEquals"))).toBe(false);
  });

  it("classifies by import evidence: verified with the import, heuristic with the simple name only, none for a foreign Test", async () => {
    const verified = await analyzeOne(
      "package t;\nimport org.junit.jupiter.api.Test;\nclass T { @Test void a() {} void helper() {} }\n",
      "T.java",
    );
    expect(verified.nodes.find((candidate) => candidate.kind === "Test")?.attributes["framework"]).toBe("junit5");
    expect(edges(verified, "CONTAINS", "t.T", "t.T.a")[0]?.resolution).toBe("verified");
    expect(names(verified, "Method")).toEqual(["t.T.helper"]);

    const heuristic = await analyzeOne("package t;\nclass T { @Test void a() {} }\n", "T.java");
    expect(names(heuristic, "Test")).toEqual(["t.T.a"]);
    expect(edges(heuristic, "CONTAINS", "t.T", "t.T.a")[0]?.resolution).toBe("verified");
    expect(heuristic.nodes.find((candidate) => candidate.kind === "Test")?.attributes["framework"]).toBe("junit5");

    const foreign = await analyzeOne("package t;\nimport com.acme.Test;\nclass T { @Test void a() {} }\n", "T.java");
    expect(names(foreign, "Test")).toEqual([]);
    expect(names(foreign, "Method")).toEqual(["t.T.a"]);
  });

  it("recognizes JUnit 4, TestNG, parameterized, repeated, factory and template tests", async () => {
    const response = await analyzeJava([
      { path: "j4/Four.java", content: "package j4;\nimport org.junit.Test;\npublic class Four { @Test public void one() {} }\n" },
      { path: "tn/Ng.java", content: "package tn;\nimport org.testng.annotations.Test;\npublic class Ng { @Test public void two() {} }\n" },
      {
        path: "j5/Five.java",
        content:
          "package j5;\nimport org.junit.jupiter.api.*;\nimport org.junit.jupiter.params.ParameterizedTest;\nclass Five {\n  @ParameterizedTest void p(int a) {}\n  @RepeatedTest(3) void r() {}\n  @TestFactory Object f() { return null; }\n  @TestTemplate void t() {}\n  @Test void plain() {}\n}\n",
      },
    ]);
    const framework = (name: string): unknown => node(response, "Test", name)?.attributes["framework"];
    expect(framework("j4.Four.one")).toBe("junit4");
    expect(framework("tn.Ng.two")).toBe("testng");
    for (const name of ["p", "r", "f", "t", "plain"]) expect(framework(`j5.Five.${name}`)).toBe("junit5");
    expect(names(response, "Test")).toHaveLength(7);
    // The wildcard import of the jupiter package proves the annotation; the verified edge is kept.
    expect(edges(response, "CONTAINS", "j5.Five", "j5.Five.plain")[0]?.resolution).toBe("verified");
  });

  it("keeps a JUnit 4 method that the default runner would reject as a guess when the class names a runner of its own", async () => {
    const own = (runner: string): string =>
      `package t;\nimport org.junit.Test;\nimport org.junit.runner.RunWith;\n@RunWith(${runner}.class)\npublic class T {\n  @Test public void plain() { real(); }\n  @Test public void withArgument(int a) { real(); }\n  void real() {}\n}\n`;
    const custom = await analyzeOne(own("Parameterized"), "T.java");
    expect(names(custom, "Test")).toEqual(["t.T.plain", "t.T.withArgument"]);
    expect(edgeLines(custom, "TESTS").sort()).toEqual(["t.T.plain -> t.T.real verified", "t.T.withArgument -> t.T.real heuristic"]);
    // The default runner rejects the class: no method of it is a test.
    const standard = await analyzeOne(own("JUnit4"), "T.java");
    expect(names(standard, "Test")).toEqual([]);
  });

  it("keeps a disabled test a test and a non-test helper a method", async () => {
    const response = await analyzeOne(
      "package t;\nimport org.junit.jupiter.api.Disabled;\nimport org.junit.jupiter.api.Test;\nclass T {\n  @Disabled @Test void skipped() {}\n  void helper() {}\n  @Deprecated void old() {}\n}\n",
      "T.java",
    );
    expect(names(response, "Test")).toEqual(["t.T.skipped"]);
    expect(names(response, "Method").sort()).toEqual(["t.T.helper", "t.T.old"]);
  });

  it("emits no tests from annotations in comments, strings or text blocks", async () => {
    const response = await analyzeJava(NEGATIVE);
    expect(names(response, "Test")).toEqual([]);
    expectLines(edgeLines(response, "TESTS"), []);
  });

  it("makes the TESTS edge heuristic when the test annotation has no import evidence", async () => {
    const response = await analyzeOne("package t;\nclass T {\n  @Test void a() { real(); }\n  void real() {}\n}\n", "T.java");
    expect(edgeLines(response, "TESTS")).toEqual(["t.T.a -> t.T.real heuristic"]);
  });

  it("never links a test to another test", async () => {
    const response = await analyzeOne(
      "package t;\nimport org.junit.jupiter.api.Test;\nclass T {\n  @Test void a() { b(); real(); }\n  @Test void b() {}\n  void real() {}\n}\n",
      "T.java",
    );
    expectLines(edgeLines(response, "TESTS"), ["t.T.a -> t.T.real verified"]);
    expect(edgeLines(response, "CALLS")).toContain("t.T.a -> t.T.b verified");
  });
});

describe("routes", () => {
  it("emits Spring routes with the class prefix and a ROUTES_TO edge to the handler", async () => {
    const response = await analyzeJava(SHOP);
    const endpoints = response.nodes.filter((candidate) => candidate.kind === "Endpoint");
    expect(endpoints.map((candidate) => candidate.qualifiedName)).toEqual([
      "GET /api/orders/{id}/total",
      "GET /reports/{id}",
      "POST /api/orders",
    ]);
    expectLines(edgeLines(response, "ROUTES_TO"), [
      "GET /api/orders/{id}/total -> com.shop.web.OrderController.total verified",
      "GET /reports/{id} -> com.shop.web.ReportResource.report verified",
      "POST /api/orders -> com.shop.web.OrderController.open verified",
    ]);
    expect(endpoints[0]?.attributes).toEqual({ method: "GET", path: "/api/orders/{id}/total" });
  });

  it("reads value and path attributes, arrays of paths, and RequestMapping methods", async () => {
    const response = await analyzeOne(
      [
        "package w;",
        "import org.springframework.stereotype.Controller;",
        "import org.springframework.web.bind.annotation.*;",
        "@Controller @RequestMapping(path = {\"/a\", \"/b\"})",
        "class C {",
        "  @RequestMapping(value = \"/one\", method = RequestMethod.GET) void one() {}",
        "  @RequestMapping(\"/any\") void any() {}",
        "  @RequestMapping(path = {\"/x\", \"/y\"}, method = {RequestMethod.POST, RequestMethod.PUT}) void many() {}",
        "  @DeleteMapping void gone() {}",
        "  @PatchMapping(value = \"p\") void patch() {}",
        "}",
        "",
      ].join("\n"),
      "C.java",
    );
    expect(names(response, "Endpoint")).toEqual([
      "ANY /a/any",
      "ANY /b/any",
      "DELETE /a",
      "DELETE /b",
      "GET /a/one",
      "GET /b/one",
      "PATCH /a/p",
      "PATCH /b/p",
      "POST /a/x",
      "POST /a/y",
      "POST /b/x",
      "POST /b/y",
      "PUT /a/x",
      "PUT /a/y",
      "PUT /b/x",
      "PUT /b/y",
    ]);
    expect(edges(response, "ROUTES_TO")[0]?.resolution).toBe("verified");
  });

  it("makes the route heuristic when the framework is recognized by simple names only", async () => {
    const response = await analyzeOne(
      "package w;\n@RestController\nclass C {\n  @GetMapping(\"/h\") void h() {}\n}\n",
      "C.java",
    );
    expectLines(edgeLines(response, "ROUTES_TO"), ["GET /h -> w.C.h heuristic"]);
  });

  it("ignores a Controller annotation that is imported from another framework", async () => {
    const response = await analyzeOne(
      "package w;\nimport io.micronaut.http.annotation.Controller;\nimport org.springframework.web.bind.annotation.GetMapping;\n@Controller\nclass C {\n  @GetMapping(\"/m\") void m() {}\n}\n",
      "C.java",
    );
    expect(names(response, "Endpoint")).toEqual([]);
  });

  it("emits no Endpoint and a warning for a path that is not a literal", async () => {
    const response = await analyzeOne(
      "package w;\nimport org.springframework.web.bind.annotation.*;\n@RestController\nclass C {\n  static final String BASE = \"/b\";\n  @GetMapping(BASE + \"/x\") void a() {}\n  @GetMapping(\"/ok\") void b() {}\n}\n",
      "C.java",
    );
    expect(names(response, "Endpoint")).toEqual(["GET /ok"]);
    expect(response.warnings.some((warning) => warning.includes("w.C.a") && warning.includes("not a string literal"))).toBe(true);
    const blocked = await analyzeOne(
      "package w;\nimport org.springframework.web.bind.annotation.*;\n@RestController @RequestMapping(Paths.ROOT)\nclass C {\n  @GetMapping(\"/ok\") void b() {}\n}\n",
      "C.java",
    );
    expect(names(blocked, "Endpoint")).toEqual([]);
    expect(blocked.warnings.some((warning) => warning.includes("class-level path"))).toBe(true);
  });

  it("reads annotation arguments named like object properties as plain keys", async () => {
    const response = await analyzeOne(
      "package w;\nimport org.springframework.web.bind.annotation.*;\n@RestController\nclass C {\n  @GetMapping(__proto__ = \"/x\", constructor = \"/y\", toString = \"/z\", value = \"/ok\") void a() {}\n}\n",
      "C.java",
    );
    expect(names(response, "Endpoint")).toEqual(["GET /ok"]);
  });

  it("emits JAX-RS routes from @Path and the verb annotations", async () => {
    const response = await analyzeOne(
      "package w;\nimport javax.ws.rs.*;\n@Path(\"items\")\nclass Items {\n  @GET public void list() {}\n  @POST @Path(\"/{id}\") public void add() {}\n  void helper() {}\n}\n",
      "Items.java",
    );
    expectLines(edgeLines(response, "ROUTES_TO"), ["GET /items -> w.Items.list verified", "POST /items/{id} -> w.Items.add verified"]);
  });

  it("ignores a JAX-RS style Path that is imported from another framework", async () => {
    const response = await analyzeOne(
      "package w;\nimport javax.ws.rs.GET;\nimport com.acme.Path;\n@Path(\"/own\")\nclass R {\n  @GET void list() {}\n}\n",
      "R.java",
    );
    expect(names(response, "Endpoint")).toEqual([]);
  });

  it("emits no routes for annotations in comments, strings or text blocks", async () => {
    const response = await analyzeJava(NEGATIVE);
    expect(names(response, "Endpoint")).toEqual([]);
    expectLines(edgeLines(response, "ROUTES_TO"), []);
  });

  it("emits no route for a mapping annotation outside a controller type", async () => {
    const response = await analyzeOne(
      "package w;\nimport org.springframework.web.bind.annotation.GetMapping;\nclass Plain {\n  @GetMapping(\"/p\") void p() {}\n}\n",
      "Plain.java",
    );
    expect(names(response, "Endpoint")).toEqual([]);
  });
});

describe("complexity", () => {
  const CASES: readonly (readonly [string, string, number])[] = [
    ["a body without decisions", "void f() { a(); }", 1],
    ["if", "void f(boolean x) { if (x) { a(); } }", 2],
    ["else and else if (the else-if is a nested if)", "void f(int x) { if (x > 0) { a(); } else if (x < 0) { b(); } else { c(); } }", 3],
    ["ternary", "int f(boolean x) { return x ? 1 : 2; }", 2],
    ["for", "void f() { for (int i = 0; i < 3; i++) { a(); } }", 2],
    ["enhanced for", "void f(java.util.List<String> xs) { for (String x : xs) { a(); } }", 2],
    ["while", "void f() { while (a()) { b(); } }", 2],
    ["do while", "void f() { do { a(); } while (b()); }", 2],
    ["case labels except default", "int f(int x) { switch (x) { case 1: return 1; case 2: return 2; default: return 0; } }", 3],
    ["arrow rules, one label with several constants", "int f(int x) { return switch (x) { case 1, 2 -> 1; case 3 -> 2; default -> 0; }; }", 3],
    ["a switch guard", "int f(Object o) { return switch (o) { case String s when s.isEmpty() -> 1; default -> 0; }; }", 3],
    ["case null, default", "int f(Object o) { return switch (o) { case null, default -> 0; }; }", 1],
    ["catch", "void f() { try { a(); } catch (RuntimeException e) { b(); } finally { c(); } }", 2],
    ["multi-catch counts once, two catches count twice", "void f() { try { a(); } catch (IllegalStateException | IllegalArgumentException e) { b(); } catch (Exception e) { c(); } }", 3],
    ["&& and ||", "boolean f(boolean a, boolean b, boolean c) { return a && b || c; }", 3],
    ["other binary operators", "int f(int a, int b) { return a + b * 2 - (a & b) | b; }", 1],
    ["try, finally and break do not count", "void f() { for (;;) { try { a(); break; } finally { b(); } } }", 2],
    ["a lambda counts for the enclosing method", "void f(java.util.List<String> xs) { xs.forEach(x -> { if (x.isEmpty()) { a(); } }); }", 2],
    ["an anonymous class body counts for the enclosing method", "void f() { new Runnable() { public void run() { if (x()) { a(); } } }; }", 2],
    ["try with resources and a nested decision", "void f() throws Exception { try (java.io.Closeable c = open()) { if (c != null) { a(); } } }", 2],
  ];

  for (const [label, body, expected] of CASES) {
    it(`counts ${label}`, async () => {
      const response = await analyzeOne(inClass(`  ${body}`));
      expect(cyclomatic(response, "Method", "demo.App.f"), body).toBe(expected);
    });
  }

  it("counts constructors, default methods and Test nodes, and sums overloads", async () => {
    const response = await analyzeOne(
      "package c;\nimport org.junit.jupiter.api.Test;\ninterface I { void abs(); default int d(boolean x) { return x ? 1 : 2; } }\nclass T {\n  T(boolean x) { if (x) { go(); } }\n  void m(boolean x) { if (x) { a(); } }\n  void m(boolean x, boolean y) { if (x && y) { a(); } }\n  @Test void t(int n) { while (n-- > 0) { a(); } }\n  abstract void ab();\n  native void nat();\n}\n",
      "T.java",
    );
    expect(cyclomatic(response, "Method", "c.I.d")).toBe(2);
    expect(cyclomatic(response, "Method", "c.T.T")).toBe(2);
    expect(cyclomatic(response, "Method", "c.T.m")).toBe(4);
    expect(cyclomatic(response, "Test", "c.T.t")).toBe(2);
  });

  it("gives abstract, interface and native members no cyclomatic key, and types never have one", async () => {
    const response = await analyzeOne(
      "package c;\ninterface I { void abs(); }\nabstract class A { abstract void ab(); native void nat(); void real() {} }\n",
      "A.java",
    );
    for (const name of ["c.I.abs", "c.A.ab", "c.A.nat"]) {
      expect(node(response, "Method", name)?.attributes, name).toEqual({});
    }
    expect(cyclomatic(response, "Method", "c.A.real")).toBe(1);
    for (const candidate of response.nodes.filter((entry) => entry.kind === "Class" || entry.kind === "Interface")) {
      expect("cyclomatic" in candidate.attributes).toBe(false);
    }
  });

  it("does not count decisions that are written in comments, strings or text blocks", async () => {
    const response = await analyzeJava(NEGATIVE);
    expect(cyclomatic(response, "Method", "demo.Commented.real")).toBe(1);
  });

  it("counts the shop fixture bodies", async () => {
    const response = await analyzeJava(SHOP);
    expect(cyclomatic(response, "Method", "com.shop.model.Order.cents")).toBe(2);
    expect(cyclomatic(response, "Method", "com.shop.service.OrderService.total")).toBe(3);
    expect(cyclomatic(response, "Method", "com.shop.model.Priced.free")).toBe(2);
    expect(cyclomatic(response, "Method", "com.shop.model.Money.Money")).toBe(2);
  });
});

describe("contract of the response", () => {
  it("is deterministic and independent of the order of the files", async () => {
    const first = await analyzeJava(SHOP);
    const second = await analyzeJava(SHOP);
    const reversed = await analyzeJava([...SHOP].reverse());
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(first));
    expect(first.status).toBe("ready");
  });

  it("lists exactly the constructs that are not modelled", async () => {
    const response = await analyzeOne("class A {}\n");
    expect(response.unsupportedConstructs).toEqual([
      "reflection-and-dynamic-dispatch",
      "annotation-processors-and-generated-sources (Lombok, MapStruct, Dagger)",
      "overload-resolution-beyond-argument-count",
      "local-variable-type-inference (var, lambda parameter types, generic return types)",
      "calls-outside-method-and-constructor-bodies (field initializers, initializer blocks, enum constant arguments)",
      "junit3-naming-convention-tests (extends TestCase)",
      "route-paths-built-from-constants-or-expressions",
      "spring-functional-endpoints (RouterFunction)",
      "composed-route-annotations-declared-outside-the-request (meta-annotations)",
      "jaxrs-sub-resource-locators",
      "route-paths-with-escaped-regular-expression-segments",
      "jaxrs-custom-http-method-annotations (@HttpMethod)",
      "spring-composed-annotations-overriding-a-meta-attribute-by-name (Spring 6.2 and Spring 7 differ)",
      "testng-ignore-on-a-package-and-enabled-given-by-a-constant",
      "spring-inherited-mappings-with-generic-parameter-types",
      "testng-ignore-on-a-subclass-of-a-concrete-test-class (TestNG decides it by the order of the classes)",
      "overrides-whose-parameter-types-cannot-be-compared (type aliases, names the request does not declare)",
      "spring-several-request-mapping-annotations-on-one-declaration (Spring uses the first one it finds)",
      "testng-class-level-test-methods-of-interfaces (default and static interface methods of the implemented interfaces)",
      "testng-main-with-an-array-of-a-type-variable-bounded-by-another-type-variable",
      "junit-jupiter-nested-classes-of-an-abstract-class-that-no-concrete-class-of-the-request-extends",
      "junit-jupiter-composed-test-annotations-in-classes-that-jupiter-may-not-run (the composition is proven by the simple name only)",
    ]);
    expect([...JAVA_UNSUPPORTED_CONSTRUCTS]).toEqual(response.unsupportedConstructs);
    expect(response.worker).toEqual({ analyzerId: "java-worker", analyzerVersion: "0.1.0" });
    expect(response.capabilities).toMatchObject({ routeDetection: "java-spring-and-jaxrs-annotation-routes", frameworkLinkers: false });
  });

  it("cuts a small response budget in the documented order: declarations, then CALLS and TESTS, then IMPORTS and supertypes", async () => {
    const full = await analyzeJava(SHOP);
    const count = (response: typeof full, kind: Parameters<typeof edges>[1]): number => edges(response, kind).length;
    const fullSize = JSON.stringify(full).length;
    let cutInsideCalls = false;
    for (const share of [0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85]) {
      const cut = await analyzeJava(SHOP, {}, Math.floor(fullSize * share));
      expect(cut.status).toBe("partial");
      expect(cut.diagnostics.at(-1)?.code).toBe("RESPONSE_TRUNCATED");
      if (count(cut, "IMPORTS") + count(cut, "INHERITS") + count(cut, "IMPLEMENTS") > 0) {
        for (const kind of ["CONTAINS", "ROUTES_TO", "CALLS", "TESTS"] as const) expect(count(cut, kind), `${String(share)} ${kind}`).toBe(count(full, kind));
      }
      if (count(cut, "INHERITS") + count(cut, "IMPLEMENTS") > 0) expect(count(cut, "IMPORTS"), `${String(share)} IMPORTS`).toBe(count(full, "IMPORTS"));
      if (count(cut, "CALLS") > 0 && count(cut, "CALLS") < count(full, "CALLS")) {
        cutInsideCalls = true;
        expect(count(cut, "IMPORTS") + count(cut, "INHERITS") + count(cut, "IMPLEMENTS")).toBe(0);
      }
      for (const edge of cut.edges) {
        const known = new Set(cut.nodes.map((candidate) => `${candidate.kind}\u0000${candidate.qualifiedName}\u0000${candidate.relativePath ?? ""}`));
        expect(known.has(`${edge.from.kind}\u0000${edge.from.qualifiedName}\u0000${edge.from.relativePath ?? ""}`)).toBe(true);
        expect(known.has(`${edge.to.kind}\u0000${edge.to.qualifiedName}\u0000${edge.to.relativePath ?? ""}`)).toBe(true);
      }
    }
    expect(cutInsideCalls).toBe(true);
    const small = await analyzeJava(SHOP, { maxNodes: 40 });
    expect(small.status).toBe("partial");
    expect(small.nodes).toHaveLength(40);
    expect(small.diagnostics.at(-1)?.code).toBe("RESPONSE_TRUNCATED");
  });
});

describe("production bundle", () => {
  it("answers the shop fixture through the built worker with the production command line", async () => {
    const run = await runProductionWorker(SHOP);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.responses).toHaveLength(1);
    const response = run.responses[0] as unknown as Awaited<ReturnType<typeof analyzeJava>>;
    expect(response.status).toBe("ready");
    const inProcess = await analyzeJava(SHOP);
    expect(response.nodes).toEqual(JSON.parse(JSON.stringify(inProcess.nodes)));
    expect(response.edges).toEqual(JSON.parse(JSON.stringify(inProcess.edges)));
    expect(response.unsupportedConstructs).toEqual(inProcess.unsupportedConstructs);
    expect(run.stdoutLines.every((line) => line.startsWith("{"))).toBe(true);
  }, 120_000);
});
