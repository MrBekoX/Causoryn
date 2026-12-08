/**
 * Review fixes of the Java, Kotlin and PHP analyzers. Each case feeds the failure scenario of a
 * finding to the real worker code (same request validation, parser runtime, outline extraction and
 * assembly as the worker process) and pins the corrected facts.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, attributesOf, edgeLines, names } from "./fixtures/kotlin/session.js";
import { analyzeOne as analyzeJava, edgeLines as javaEdgeLines, names as javaNames } from "./fixtures/java/harness.js";
import { analyzeOne as analyzePhp, edgeLines as phpEdgeLines, names as phpNames } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

function kt(content: string, name = "Sample.kt") {
  return kotlin.analyze([{ path: `src/main/kotlin/${name}`, content }]);
}

describe("Kotlin constructor parameter defaults", () => {
  const SOURCE = [
    "package p",
    "",
    "open class Shape(val sides: Int)",
    'class Order(val id: Int, val note: String = "") : Shape(4)',
    "fun make() = Order(1)",
    "fun makeBoth() = Order(1, \"x\")",
    "",
  ].join("\n");

  it("matches a call with fewer arguments to the primary constructor, not to the supertype constructor", async () => {
    const response = await kt(SOURCE);
    const calls = edgeLines(response, "CALLS");
    expect(calls).toContain("Function:p.make -> Method:p.Order.Order [verified]");
    expect(calls).toContain("Function:p.makeBoth -> Method:p.Order.Order [verified]");
    expect(calls.some((line) => line.includes("p.Shape.Shape"))).toBe(false);
  });

  it("keeps the secondary-constructor defaults working", async () => {
    const response = await kt(
      ["package p", "class Box {", "  constructor(a: Int, b: Int = 0)", "}", "fun open() = Box(1)", ""].join("\n"),
    );
    expect(edgeLines(response, "CALLS")).toContain("Function:p.open -> Method:p.Box.Box [verified]");
  });
});

describe("Kotest BehaviorSpec capitalised builders", () => {
  const SPEC = [
    "package p",
    "import io.kotest.core.spec.style.BehaviorSpec",
    "class Cart { fun add(n: Int) {} }",
    "class CartSpec : BehaviorSpec({",
    '  Given("a cart") {',
    "    val cart = Cart()",
    '    When("adding") {',
    '      Then("total grows") { cart.add(1) }',
    "    }",
    '    And("more") {',
    '      Then("again") { cart.add(2) }',
    "    }",
    "  }",
    "})",
    "",
  ].join("\n");

  it("makes Test nodes and nests the suite path like the lowercase forms", async () => {
    const response = await kt(SPEC);
    expect(names(response, "Test")).toEqual(["p.CartSpec.a cart > adding > total grows", "p.CartSpec.a cart > more > again"]);
    expect(attributesOf(response, "Test", "p.CartSpec.a cart > adding > total grows")).toMatchObject({ framework: "kotest" });
  });

  it("attributes the calls to the test, not to the class constructor", async () => {
    const response = await kt(SPEC);
    const calls = edgeLines(response, "CALLS");
    // The builders are not calls; `Cart()` in the suite body is a real call of the spec itself.
    expect(calls.filter((line) => /Given|When|Then|And/u.test(line))).toEqual([]);
    expect(calls.some((line) => line.startsWith("Method:p.CartSpec.CartSpec") && line.includes("Cart.add"))).toBe(false);
    expect(edgeLines(response, "TESTS")).toContain("Test:p.CartSpec.a cart > adding > total grows -> Method:p.Cart.add [heuristic]");
  });

  it("reads Context and the disabled capitalised forms", async () => {
    const response = await kt(
      [
        "package p",
        "import io.kotest.core.spec.style.BehaviorSpec",
        "class S : BehaviorSpec({",
        '  Context("c") { xGiven("g") { xWhen("w") { xThen("t") { } } } }',
        "})",
        "",
      ].join("\n"),
    );
    // `xGiven` is disabled: one leaf whose body is closed, so nothing below it is a test (rows KST-DESC-02, KST-FUN-02).
    expect(names(response, "Test")).toEqual(["p.S.c > g"]);
  });
});

describe("Kotlin builder-shaped calls outside a spec", () => {
  it("keeps them ordinary calls in an init block of a class whose supertype is not a spec", async () => {
    const response = await kt(
      [
        "package p",
        "open class Base",
        "class Boot : Base() {",
        "  fun expect(n: String, b: () -> Unit) {}",
        "  fun warm() {}",
        '  init { expect("warm") { warm() } }',
        "}",
        "",
      ].join("\n"),
    );
    expect(names(response, "Test")).toEqual([]);
    const calls = edgeLines(response, "CALLS");
    expect(calls).toContain("Method:p.Boot.Boot -> Method:p.Boot.expect [verified]");
    // `warm()` sits in a lambda, where a lambda receiver may bind the name: a member match is heuristic.
    expect(calls).toContain("Method:p.Boot.Boot -> Method:p.Boot.warm [heuristic]");
    expect(calls.some((line) => line.startsWith("Method:p.Boot.warm ->"))).toBe(false);
  });

  it("keeps them ordinary calls in a constructor lambda of a class whose supertype is not a spec", async () => {
    const response = await kt(
      [
        "package p",
        "open class Base(val run: () -> Unit)",
        "class Boot : Base({ expect(\"go\") { warm() } }) {",
        "  fun expect(n: String, b: () -> Unit) {}",
        "  fun warm() {}",
        "}",
        "",
      ].join("\n"),
    );
    expect(names(response, "Test")).toEqual([]);
    // Both calls are inside the constructor lambda, so each member match is heuristic.
    expect(edgeLines(response, "CALLS")).toEqual([
      "Method:p.Boot.Boot -> Method:p.Boot.expect [heuristic]",
      "Method:p.Boot.Boot -> Method:p.Boot.warm [heuristic]",
    ]);
  });

  it("still reads the init block of a spec that reaches its style through a local base class", async () => {
    const response = await kt(
      [
        "package p",
        "import io.kotest.core.spec.style.FunSpec",
        "abstract class BaseSpec : FunSpec()",
        "class S : BaseSpec() {",
        '  init { test("works") { } }',
        "}",
        "",
      ].join("\n"),
    );
    expect(names(response, "Test")).toEqual(["p.S.works"]);
  });

  it("still reads the init block of a spec whose base class lies in another file", async () => {
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/Base.kt", content: "package p\nimport io.kotest.core.spec.style.FunSpec\nabstract class BaseSpec : FunSpec()\n" },
      { path: "src/main/kotlin/S.kt", content: 'package p\nclass S : BaseSpec() {\n  init { test("works") { } }\n}\n' },
    ]);
    expect(names(response, "Test")).toEqual(["p.S.works"]);
  });
});

describe("Symfony route methods as a string", () => {
  const route = (attribute: string): string =>
    [
      "<?php",
      "namespace App\\Controller;",
      "use Symfony\\Component\\Routing\\Attribute\\Route;",
      "class BlogController {",
      `  ${attribute}`,
      "  public function create() {}",
      "}",
      "",
    ].join("\n");

  it("reads methods: 'POST' as POST", async () => {
    const response = await analyzePhp(route("#[Route('/blog/new', methods: 'POST')]"));
    expect(phpNames(response, "Endpoint")).toEqual(["POST /blog/new"]);
    expect(phpEdgeLines(response, "ROUTES_TO")).toHaveLength(1);
  });

  it("upper-cases a lower-case string and keeps the array form", async () => {
    expect(phpNames(await analyzePhp(route("#[Route('/a', methods: 'post')]")), "Endpoint")).toEqual(["POST /a"]);
    expect(phpNames(await analyzePhp(route("#[Route('/b', methods: ['GET', 'POST'])]")), "Endpoint").sort()).toEqual(["GET /b", "POST /b"]);
  });

  it("stays ANY for a string that is not a literal", async () => {
    expect(phpNames(await analyzePhp(route("#[Route('/c', methods: self::VERB)]")), "Endpoint")).toEqual(["ANY /c"]);
  });
});

describe("Java annotation argument depth", () => {
  const HEAD = ["package w;", "import org.springframework.web.bind.annotation.*;", "@RestController", "class C {", ""].join("\n");
  const TAIL = " void f() {}\n}\n";

  it("reads a deeply nested array initializer as dynamic instead of overflowing the stack", async () => {
    const depth = 20_000;
    const response = await analyzeJava(`${HEAD}  @GetMapping(${"{".repeat(depth)}"/x"${"}".repeat(depth)})${TAIL}`, "C.java");
    expect(response.diagnostics.map((item) => item.code)).not.toContain("ADAPTER_INTERNAL");
    expect(javaNames(response, "Method")).toContain("w.C.f");
    expect(javaNames(response, "Endpoint")).toEqual([]);
  });

  it("still reads a flat path array", async () => {
    const response = await analyzeJava(`${HEAD}  @GetMapping({"/a", "/b"})${TAIL}`, "C.java");
    expect(javaNames(response, "Endpoint").sort()).toEqual(["GET /a", "GET /b"]);
    expect(javaEdgeLines(response, "ROUTES_TO").sort()).toEqual(["GET /a -> w.C.f verified", "GET /b -> w.C.f verified"]);
  });
});

describe("Kotlin imports of top-level properties, constants, type aliases and extensions", () => {
  const UTIL = [
    "package com.shop.util",
    "",
    "const val MAX = 3",
    "typealias Money = Long",
    "val Int.double get() = this * 2",
    "fun String.toMoney(): Long = 0",
    "",
  ].join("\n");
  const USER = [
    "package com.shop",
    "",
    "import com.shop.util.MAX",
    "import com.shop.util.Money",
    "import com.shop.util.double",
    "import com.shop.util.toMoney",
    "import com.shop.util.nope",
    "",
    "fun use(): Long = 0",
    "",
  ].join("\n");

  it("resolves all four to the declaring file and warns only for the name nobody declares", async () => {
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/util/Util.kt", content: UTIL },
      { path: "src/main/kotlin/shop/Use.kt", content: USER },
    ]);
    const imports = edgeLines(response, "IMPORTS");
    expect(imports).toContain("File:src/main/kotlin/shop/Use.kt -> File:src/main/kotlin/util/Util.kt [verified]");
    expect(imports.filter((line) => line.endsWith("[unresolved]"))).toEqual(["File:src/main/kotlin/shop/Use.kt -> UnknownExternal:com.shop.util.nope [unresolved]"]);
    expect(response.warnings.filter((warning) => warning.includes("was not found"))).toEqual([
      "src/main/kotlin/shop/Use.kt: import com.shop.util.nope was not found in the package com.shop.util of the request",
    ]);
  });
});
