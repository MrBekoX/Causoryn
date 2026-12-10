/**
 * A field beats a member type in every segment of a qualified name, not in its first one only.
 * - Java (JLS 6.5.2, 6.4.2): in `T.f.m()` the name `T.f` is an AmbiguousName, and when the type `T` has a field `f`, declared or inherited (an interface constant and an
 *   enum constant included), it is an ExpressionName: the call is an instance call on the value of the field, never the static method of a member type `f`. The rule applies
 *   to every segment after the head: `Outer.Inner.f.m()` asks `Outer.Inner` for the field, and `p.Outer.f.m()` asks the class `p.Outer`. A type bound so far whose chain is
 *   open (a supertype outside the request) may inherit a field of the name, and a type whose members were not all read may declare one.
 * - Kotlin `A.B.m()`: a value of the static scope of `A` named `B` (a property of its companion object or of the object `A`, an enum entry) binds before a nested classifier of
 *   the same name, as a value binds before a type of the same name for the first segment, so the call is capped.
 * - PHP has no member types: `A::B` is a constant of the class `A`, and a name is a class only at the head of a `::` expression, so the chain `A::B::m()` binds no class by its second
 *   segment, and no declaration is proven for it.
 */
import { describe, expect, it } from "vitest";
import { FIELD_RECEIVER_REASON, VALUE_RECEIVER_REASON } from "../adapters/jvm-php/src/worker/common/edge-fact.js";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
type Files = Record<string, string>;
const run = async (language: "java" | "kotlin" | "php", files: Files): Promise<BuiltResponse> => (await measureWork(language, Object.entries(files).map(([path, content]) => ({ path: language === "kotlin" ? `src/main/kotlin/${path}` : path, content })))).response;
const calls = (response: BuiltResponse, caller: string): { readonly to: string; readonly resolution: string; readonly reason: string | undefined }[] =>
  response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === caller).map((edge) => ({ to: edge.to.qualifiedName, resolution: edge.resolution, reason: edge.ambiguity?.reason }));

const HELPER = lines("package p;", "class Helper { void m() {} }");
const capped = (target: string, reason: string): { to: string; resolution: string; reason: string }[] => [{ to: target, resolution: "heuristic", reason }];
const proven = (target: string): { to: string; resolution: string; reason: undefined }[] => [{ to: target, resolution: "verified", reason: undefined }];

describe("Java: T.f.m() where T has a field f and a member type f (JLS 6.5.2)", () => {
  it("a field the type declares", async () => {
    const response = await run("java", {
      "p/Helper.java": HELPER,
      "p/Outer.java": lines("package p;", "class Outer {", "  static class h { static void m() {} }", "  static Helper h = new Helper();", "  void r() { Outer.h.m(); }", "}"),
    });
    expect(calls(response, "p.Outer.r")).toEqual(capped("p.Outer.h.m", FIELD_RECEIVER_REASON));
  });

  it("a field the type inherits from its superclass", async () => {
    const response = await run("java", {
      "p/Helper.java": HELPER,
      "p/Base.java": lines("package p;", "class Base { static Helper h = new Helper(); }"),
      "p/Outer.java": lines("package p;", "class Outer extends Base {", "  static class h { static void m() {} }", "  void r() { Outer.h.m(); }", "}"),
    });
    expect(calls(response, "p.Outer.r")).toEqual(capped("p.Outer.h.m", FIELD_RECEIVER_REASON));
  });

  it("an interface constant", async () => {
    const response = await run("java", {
      "p/Helper.java": HELPER,
      "p/K.java": lines("package p;", "interface K { Helper h = new Helper(); }"),
      "p/Outer.java": lines("package p;", "class Outer implements K {", "  static class h { static void m() {} }", "  void r() { Outer.h.m(); }", "}"),
    });
    expect(calls(response, "p.Outer.r")).toEqual(capped("p.Outer.h.m", FIELD_RECEIVER_REASON));
  });

  it("an enum constant, read from another class", async () => {
    const response = await run("java", {
      "p/E.java": lines("package p;", "enum E { h; void m() {} static class h { static void m() {} } }"),
      "p/Use.java": lines("package p;", "class Use { void r() { E.h.m(); } }"),
    });
    expect(calls(response, "p.Use.r")).toEqual(capped("p.E.h.m", FIELD_RECEIVER_REASON));
  });

  it("a class that an import brings in, from another package", async () => {
    const response = await run("java", {
      "q/Helper.java": lines("package q;", "public class Helper { public void m() {} }"),
      "q/Outer.java": lines("package q;", "public class Outer {", "  public static class h { public static void m() {} }", "  public static Helper h = new Helper();", "}"),
      "p/Use.java": lines("package p;", "import q.Outer;", "class Use { void r() { Outer.h.m(); } }"),
    });
    expect(calls(response, "p.Use.r")).toEqual(capped("q.Outer.h.m", FIELD_RECEIVER_REASON));
  });

  it("a name written with its package", async () => {
    const response = await run("java", {
      "p/Helper.java": HELPER,
      "p/Outer.java": lines("package p;", "class Outer {", "  static class h { static void m() {} }", "  static Helper h = new Helper();", "}"),
      "q/Use.java": lines("package q;", "class Use { void r() { p.Outer.h.m(); } }"),
    });
    expect(calls(response, "q.Use.r").filter((call) => call.resolution === "verified")).toEqual([]);
  });

  it("a deeper segment: Outer.Inner.h.m() asks Outer.Inner for the field", async () => {
    const response = await run("java", {
      "p/Helper.java": HELPER,
      "p/Outer.java": lines("package p;", "class Outer {", "  static class Inner {", "    static class h { static void m() {} }", "    static Helper h = new Helper();", "  }", "  void r() { Outer.Inner.h.m(); }", "}"),
    });
    expect(calls(response, "p.Outer.r")).toEqual(capped("p.Outer.Inner.h.m", FIELD_RECEIVER_REASON));
  });

  it("a middle segment: the field is of the type bound by the segment before it", async () => {
    const response = await run("java", {
      "p/Helper.java": HELPER,
      "p/Outer.java": lines("package p;", "class Outer {", "  static class Inner {", "    static Helper g = new Helper();", "    static class g { static class h { static void m() {} } }", "  }", "  void r() { Outer.Inner.g.h.m(); }", "}"),
    });
    expect(calls(response, "p.Outer.r").filter((call) => call.resolution === "verified")).toEqual([]);
  });

  it("a type bound so far whose chain is open may inherit a field of the name", async () => {
    const response = await run("java", {
      "p/Outer.java": lines("package p;", "class Outer extends ext.Base {", "  static class h { static void m() {} }", "}"),
      "p/Use.java": lines("package p;", "class Use { void r() { Outer.h.m(); } }"),
    });
    expect(calls(response, "p.Use.r")).toEqual(capped("p.Outer.h.m", FIELD_RECEIVER_REASON));
  });

  it("a type with members the reader could not keep (more overloads of a name than the cap) may declare a field of the name", async () => {
    const types = Array.from({ length: 300 }, (_unused, at) => `class T${String(at)} {}`);
    const overloads = Array.from({ length: 300 }, (_unused, at) => `  void g(T${String(at)} a) {}`);
    const response = await run("java", {
      "p/Types.java": lines("package p;", ...types),
      "p/Outer.java": lines("package p;", "class Outer {", "  static class h { static void m() {} }", ...overloads, "}"),
      "p/Use.java": lines("package p;", "class Use { void r() { Outer.h.m(); } }"),
    });
    expect(calls(response, "p.Use.r")).toEqual(capped("p.Outer.h.m", FIELD_RECEIVER_REASON));
  });

  it("control: no field of the name anywhere, the member type is proven", async () => {
    const response = await run("java", {
      "p/Outer.java": lines("package p;", "class Outer {", "  static class h { static void m() {} }", "  void r() { Outer.h.m(); }", "}"),
    });
    expect(calls(response, "p.Outer.r")).toEqual(proven("p.Outer.h.m"));
  });

  it("control: a field of the name in a class that the bound type does not inherit from does not obscure", async () => {
    const response = await run("java", {
      "p/Helper.java": HELPER,
      "p/Other.java": lines("package p;", "class Other { static Helper h = new Helper(); }"),
      "p/Outer.java": lines("package p;", "class Outer {", "  static class h { static void m() {} }", "  void r() { Outer.h.m(); }", "}"),
    });
    expect(calls(response, "p.Outer.r")).toEqual(proven("p.Outer.h.m"));
  });

  it("control: a private field of another class is not accessible, so the member type is chosen (javac findIdentInType)", async () => {
    const response = await run("java", {
      "p/Helper.java": HELPER,
      "p/Outer.java": lines("package p;", "class Outer {", "  static class h { static void m() {} }", "  private static Helper h = new Helper();", "}"),
      "p/Use.java": lines("package p;", "class Use { void r() { Outer.h.m(); } }"),
    });
    expect(calls(response, "p.Use.r")).toEqual(proven("p.Outer.h.m"));
  });
});

describe("Kotlin: A.B.m() where the static scope of A has a value B next to a nested classifier B", () => {
  const USE = lines("class U {", "  fun r() {", "    A.B.m()", "  }", "}");
  const HELPER_KT = lines("class Helper {", "  fun m() {}", "}");

  it("a property of the companion object of A", async () => {
    const response = await run("kotlin", {
      "p/A.kt": `package p\n${HELPER_KT}${lines("class A {", "  companion object {", "    val B = Helper()", "  }", "  class B {", "    companion object {", "      fun m() {}", "    }", "  }", "}")}${USE}`,
    });
    expect(calls(response, "p.U.r")).toEqual(capped("p.A.B.Companion.m", VALUE_RECEIVER_REASON));
  });

  it("a property of the object A", async () => {
    const response = await run("kotlin", {
      "p/A.kt": `package p\n${HELPER_KT}${lines("object A {", "  val B = Helper()", "  object B {", "    fun m() {}", "  }", "}")}${USE}`,
    });
    expect(calls(response, "p.U.r")).toEqual(capped("p.A.B.m", VALUE_RECEIVER_REASON));
  });

  it("an entry of the enum class A", async () => {
    const response = await run("kotlin", {
      "p/A.kt": `package p\n${lines("enum class A {", "  B;", "  fun m() {}", "  class B {", "    companion object {", "      fun m() {}", "    }", "  }", "}")}${USE}`,
    });
    expect(calls(response, "p.U.r").filter((call) => call.resolution === "verified")).toEqual([]);
  });

  it("control: only a nested object, no value of the name", async () => {
    const response = await run("kotlin", { "p/A.kt": `package p\n${lines("class A {", "  object B {", "    fun m() {}", "  }", "}")}${USE}` });
    expect(calls(response, "p.U.r")).toEqual(proven("p.A.B.m"));
  });
});

describe("PHP: A::B::m() binds no class by its second segment", () => {
  it("a class constant named like a class is no class: nothing is proven for the chain", async () => {
    const response = await run("php", {
      "a.php": lines("<?php", "class A { const B = 'x'; }", "class B { public static function m() {} }", "class U { function r() { A::B::m(); } }"),
    });
    expect(calls(response, "U.r").filter((call) => call.resolution === "verified")).toEqual([]);
  });
});
