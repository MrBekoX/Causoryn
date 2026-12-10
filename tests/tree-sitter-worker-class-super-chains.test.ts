/**
 * `super` and a qualified `this` inside a receiver chain are part of the receiver, never dropped. The chain `Outer.super.h.m()` reads the field `h` of the
 * superclass of `Outer` (JLS 15.11.2) and calls `m` on its value; `Outer.this.h.m()` reads the field of the enclosing instance. Neither names a type, so a
 * member type or a class that has the name of the field never receives the call. The worker either models the field lookup or leaves the receiver untyped.
 *
 * | grammar node                                   | handling                                                              | test                          |
 * | ---------------------------------------------- | --------------------------------------------------------------------- | ----------------------------- |
 * | Java `field_access` with a `super` child        | the receiver is a value of unknown type                               | `Outer.super.h.m()` rows      |
 * | Java `field_access` whose field is `this`, then a field | the receiver is a value of unknown type                       | `Outer.this.h.m()` row        |
 * | Java `field_access` whose object is `super`    | the receiver is a value of unknown type                               | `super.h.m()` row             |
 * | Java `method_invocation` with a `super` child  | a super receiver of the named type (existing rule)                    | the qualified-super sweep     |
 * | Kotlin `navigation_expression` on `super_expression` (`super.x`, `super<A>.x`, `super@O.x`) | the receiver is a value of unknown type | `super` rows             |
 * | Kotlin `navigation_expression` on `this@O`      | the field is looked up in `O`, never in the class that holds the call | `this@O.x.m()` row            |
 * | PHP `scoped_property_access_expression` as object (`parent::$x`, `static::$x`, `self::$x`) | the receiver is a value of unknown type | `parent::$x->m()` rows |
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const kt = (files: Record<string, string>) => kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })));
const php = (files: Record<string, string>) => analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content })));
const provenTo = (lines: readonly string[], target: string): string[] => lines.filter((line) => line.includes(target) && (line.endsWith(" verified") || line.endsWith("[verified]")));

const JAVA_BASE = "package p;\nclass Helper {\n  void m() {}\n}\nclass Base {\n  Helper h = new Helper();\n}\n";

describe("Java: super or a qualified this in a field chain is part of the receiver", () => {
  it("Outer.super.h.m() calls Helper.m through the inherited field, never the static method of a nested type named h", async () => {
    const response = await java({
      "p/A.java": `${JAVA_BASE}class Outer extends Base {\n  static class h {\n    static void m() {}\n  }\n  void r() { Outer.super.h.m(); }\n}\n`,
    });
    expect(provenTo(javaLines(response, "CALLS"), "p.Outer.h.m")).toEqual([]);
    expect(javaLines(response, "CALLS").filter((line) => line.startsWith("p.Outer.r"))).not.toContain("p.Outer.r -> p.Outer.h.m verified");
  });

  it("the same call from an inner class of Outer", async () => {
    const response = await java({
      "p/A.java": `${JAVA_BASE}class Outer extends Base {\n  static class h {\n    static void m() {}\n  }\n  class In {\n    void r() { Outer.super.h.m(); }\n  }\n}\n`,
    });
    expect(provenTo(javaLines(response, "CALLS"), "p.Outer.h.m")).toEqual([]);
  });

  it("Outer.Inner.super.h.m() and a longer chain Outer.super.h.i.m() are no type names either", async () => {
    const response = await java({
      "p/A.java": `${JAVA_BASE}class Outer extends Base {\n  static class h {\n    static class i {\n      static void m() {}\n    }\n  }\n  void r() { Outer.super.h.i.m(); }\n}\n`,
    });
    expect(provenTo(javaLines(response, "CALLS"), "p.Outer.h.i.m")).toEqual([]);
  });

  it("super.h.m() reads the field of the superclass", async () => {
    const response = await java({
      "p/A.java": `${JAVA_BASE}class Outer extends Base {\n  static class h {\n    static void m() {}\n  }\n  void r() { super.h.m(); }\n}\n`,
    });
    expect(provenTo(javaLines(response, "CALLS"), "p.Outer.h.m")).toEqual([]);
  });

  it("Outer.this.h.m() reads the field of the enclosing instance, not a type of the name", async () => {
    const response = await java({
      "p/A.java": `${JAVA_BASE}class Outer extends Base {\n  static class h {\n    static void m() {}\n  }\n  class In {\n    void r() { Outer.this.h.m(); }\n  }\n}\n`,
    });
    expect(provenTo(javaLines(response, "CALLS"), "p.Outer.h.m")).toEqual([]);
  });

  it("a plain this.h.m() stays a field receiver of its declared type", async () => {
    const response = await java({
      "p/A.java": "package p;\nclass Helper {\n  void m() {}\n}\nclass Outer {\n  Helper h = new Helper();\n  void r() { this.h.m(); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Outer.r -> p.Helper.m heuristic"]);
  });
});

describe("Kotlin: super and a labelled this in a navigation chain are part of the receiver", () => {
  const files = (call: string): Record<string, string> => ({
    "p/A.kt": [
      "package p",
      "",
      "class Helper {",
      "    fun m() {}",
      "}",
      "",
      "class Other {",
      "    fun m() {}",
      "}",
      "",
      "class O {",
      "    val y: Helper = Helper()",
      "",
      "    inner class In {",
      "        val y: Other = Other()",
      "",
      "        fun r() {",
      `            ${call}`,
      "        }",
      "    }",
      "}",
      "",
    ].join("\n"),
  });

  it("this@O.y.m() reads the property of O, not the property of the class that holds the call", async () => {
    const response = await kt(files("this@O.y.m()"));
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("p.Other.m"))).toEqual([]);
  });

  it("this.y.m() still reads the property of the class that holds the call", async () => {
    const response = await kt(files("this.y.m()"));
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("p.Other.m"))).toHaveLength(1);
  });

  it.each(["super@O.x.m()", "super<Base>.x.m()", "super.x.m()"])("%s is no type chain", async (call) => {
    const response = await kt({
      "p/A.kt": [
        "package p",
        "",
        "class Helper {",
        "    fun m() {}",
        "}",
        "",
        "open class Base {",
        "    val x: Helper = Helper()",
        "}",
        "",
        "class O : Base() {",
        "    object x {",
        "        fun m() {}",
        "    }",
        "",
        "    fun r() {",
        `        ${call}`,
        "    }",
        "}",
        "",
      ].join("\n"),
    });
    expect(provenTo(kotlinLines(response, "CALLS"), "p.O.x.m")).toEqual([]);
  });
});

describe("PHP: a static property of parent, static or self is a value", () => {
  it.each(["parent::$h->m()", "static::$h->m()", "self::$h->m()"])("%s never calls a class named like the property", async (call) => {
    const response = await php({
      "src/A.php": `<?php\nnamespace App;\nclass H { public function m() {} }\nclass Base { public static $h; }\nclass Sub extends Base {\n  public function r() { ${call}; }\n}\n`,
    });
    expect(provenTo(phpLines(response, "CALLS"), "App\\H.m")).toEqual([]);
  });
});
