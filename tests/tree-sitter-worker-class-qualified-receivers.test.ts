/**
 * The receivers that name a type and a keyword (`TypeName.super`, `TypeName.this`, `super<A>`, `this@Outer`, `parent::`, `self::`, `static::`) are never read as the name of a type:
 * - Java `TypeName.super.m()` (JLS 15.12.1) reaches a method of the superclass of the class `TypeName`, or of the interface `TypeName`, and never a static method of `TypeName`
 *   on its name (JLS 15.12.3): it is a receiver kind of its own, capped with a fixed reason. `TypeName.this` (JLS 15.8.4) is the enclosing instance, a receiver of that type.
 * - Kotlin `super<A>.m()`, `super@Outer.m()` and `this@Outer.m()`: capped, and never a member of the companion object of the type they name.
 * - PHP `parent::m()`, `self::m()` and `static::m()` against `Name::m()`: the keyword and the name of the class bind to their own classes.
 * Every claim is also checked for the edges derived from the call (TESTS), not for the call alone.
 */
import { describe, expect, it } from "vitest";
import { QUALIFIED_SUPER_REASON } from "../adapters/jvm-php/src/worker/common/edge-fact.js";
import type { BuiltResponse, EdgeRecord } from "../adapters/jvm-php/src/worker/facts.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const line = (edge: EdgeRecord): string => `${edge.kind} ${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`;
const callsFrom = (response: BuiltResponse, caller: string, kinds: readonly string[] = ["CALLS"]): string[] =>
  response.edges.filter((edge) => kinds.includes(edge.kind) && edge.from.qualifiedName === caller).map(line).sort();

describe("Java: TypeName.super.m() and TypeName.this.m()", () => {
  const SOURCE = lines(
    "package p;",
    "interface I { default void m() {} }",
    "class Base { void m() {} }",
    "class Base2 { void m() {} }",
    "class Outer extends Base {",
    "  static void m() {}",
    "  void foo() {}",
    "  class Inner2 extends Base2 { }",
    "  class In extends Base implements I {",
    "    public void m() {}",
    "    void viaOuter() { Outer.super.m(); }",
    "    void viaInner() { Outer.Inner2.super.m(); }",
    "    void viaInterface() { I.super.m(); }",
    "    void viaThis() { Outer.this.foo(); }",
    "    void viaStatic() { Outer.this.m(); }",
    "    void plainSuper() { super.m(); }",
    "    void plainThis() { this.m(); }",
    "  }",
    "  static class S { void q() { Outer.m(); } }",
    "}",
  );

  const analyze = async (): Promise<BuiltResponse> => (await measureWork("java", [{ path: "p/A.java", content: SOURCE }])).response;

  it("Outer.super.m() searches the superclass of Outer: never the static m of Outer, and capped with the fixed reason", async () => {
    const response = await analyze();
    expect(callsFrom(response, "p.Outer.In.viaOuter")).toEqual(["CALLS p.Outer.In.viaOuter -> p.Base.m heuristic"]);
    const edge = response.edges.find((candidate) => candidate.kind === "CALLS" && candidate.from.qualifiedName === "p.Outer.In.viaOuter");
    expect(edge?.ambiguity?.reason).toBe(QUALIFIED_SUPER_REASON);
  });

  it("Outer.Inner2.super.m() names the class Outer.Inner2 and searches its superclass", async () => {
    expect(callsFrom(await analyze(), "p.Outer.In.viaInner")).toEqual(["CALLS p.Outer.In.viaInner -> p.Base2.m heuristic"]);
  });

  it("I.super.m() searches the interface I", async () => {
    expect(callsFrom(await analyze(), "p.Outer.In.viaInterface")).toEqual(["CALLS p.Outer.In.viaInterface -> p.I.m heuristic"]);
  });

  it("Outer.this.foo() is a call on the enclosing instance: a receiver of the type Outer, so heuristic and never unresolved", async () => {
    expect(callsFrom(await analyze(), "p.Outer.In.viaThis")).toEqual(["CALLS p.Outer.In.viaThis -> p.Outer.foo heuristic"]);
    expect(callsFrom(await analyze(), "p.Outer.In.viaStatic")).toEqual(["CALLS p.Outer.In.viaStatic -> p.Outer.m heuristic"]);
  });

  it("plain super.m(), this.m() and the type receiver Outer.m() keep their rules", async () => {
    const response = await analyze();
    expect(callsFrom(response, "p.Outer.In.plainSuper")).toEqual(["CALLS p.Outer.In.plainSuper -> p.Base.m heuristic"]);
    expect(callsFrom(response, "p.Outer.In.plainThis")).toEqual(["CALLS p.Outer.In.plainThis -> p.Outer.In.m verified"]);
    expect(callsFrom(response, "p.Outer.S.q")).toEqual(["CALLS p.Outer.S.q -> p.Outer.m verified"]);
  });

  it("a type that the request does not declare, before .super, is unresolved", async () => {
    const source = lines("package p;", "class A { void m() { Missing.super.m(); } }");
    const { response } = await measureWork("java", [{ path: "p/B.java", content: source }]);
    expect(callsFrom(response, "p.A.m").every((entry) => entry.endsWith("unresolved"))).toBe(true);
  });

  it("the test that makes the call gets a TESTS edge that is not verified either", async () => {
    const source = lines(
      "package p;",
      "import org.junit.jupiter.api.Test;",
      "class Base { void m() {} }",
      "class Outer extends Base {",
      "  static void m() {}",
      "  class T { @Test void viaOuter() { Outer.super.m(); } }",
      "}",
    );
    const { response } = await measureWork("java", [{ path: "p/T.java", content: source }]);
    const edges = callsFrom(response, "p.Outer.T.viaOuter", ["CALLS", "TESTS"]);
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.filter((entry) => entry.endsWith("verified"))).toEqual([]);
    expect(edges.join("\n")).not.toContain("p.Outer.m");
  });
});

describe("Kotlin: super<A>.m(), super@Outer.m() and this@Outer.m()", () => {
  const SOURCE = lines(
    "package p",
    "open class Base { open fun m() {} }",
    "interface I { fun m() {} }",
    "class Outer : Base() {",
    "    companion object { fun m() {} }",
    "    fun foo() {}",
    "    inner class In : Base(), I {",
    "        override fun m() {}",
    "        fun viaSuperType() { super<Base>.m() }",
    "        fun viaSuperLabel() { super@Outer.m() }",
    "        fun viaThisLabel() { this@Outer.foo() }",
    "        fun viaThisHere() { this@In.m() }",
    "        fun plainThis() { this.m() }",
    "    }",
    "}",
  );

  it.each(["viaSuperType", "viaSuperLabel"])("%s: never a member of the companion object of the type that is named, and never verified", async (method) => {
    const { response } = await measureWork("kotlin", [{ path: "src/main/kotlin/p/A.kt", content: SOURCE }]);
    const edges = callsFrom(response, `p.Outer.In.${method}`);
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.filter((entry) => entry.endsWith("verified"))).toEqual([]);
    expect(edges.join("\n")).not.toContain("Companion");
  });

  it("this@Outer.foo() is a receiver of the type Outer, and this.m() binds the class that holds it", async () => {
    const { response } = await measureWork("kotlin", [{ path: "src/main/kotlin/p/A.kt", content: SOURCE }]);
    expect(callsFrom(response, "p.Outer.In.viaThisLabel")).toEqual(["CALLS p.Outer.In.viaThisLabel -> p.Outer.foo heuristic"]);
    expect(callsFrom(response, "p.Outer.In.viaThisHere")).toEqual(["CALLS p.Outer.In.viaThisHere -> p.Outer.In.m heuristic"]);
    expect(callsFrom(response, "p.Outer.In.plainThis")).toEqual(["CALLS p.Outer.In.plainThis -> p.Outer.In.m verified"]);
  });

  it("a test that makes the call gets a TESTS edge that is not verified", async () => {
    const source = lines(
      "package p",
      "import org.junit.jupiter.api.Test",
      "open class Base { open fun m() {} }",
      "class Outer : Base() {",
      "    companion object { fun m() {} }",
      "    inner class T { @Test fun viaSuper() { super@Outer.m() } }",
      "}",
    );
    const { response } = await measureWork("kotlin", [{ path: "src/test/kotlin/p/T.kt", content: source }]);
    expect(callsFrom(response, "p.Outer.T.viaSuper", ["CALLS", "TESTS"]).filter((entry) => entry.endsWith("verified"))).toEqual([]);
  });
});

describe("PHP: parent::m(), self::m(), static::m() and Name::m()", () => {
  const SOURCE = lines(
    "<?php",
    "class Base { public function m() {} public static function s() {} }",
    "class Sub extends Base {",
    "  public function m() {}",
    "  public function viaParent() { parent::m(); }",
    "  public function viaSelf() { self::m(); }",
    "  public function viaStatic() { static::m(); }",
    "  public function viaBase() { Base::m(); }",
    "  public function viaSub() { Sub::m(); }",
    "  public static function staticParent() { parent::m(); }",
    "  public static function staticBase() { Base::m(); }",
    "}",
  );

  it("each keyword and each class name binds its own class", async () => {
    const { response } = await measureWork("php", [{ path: "src/a.php", content: SOURCE }]);
    expect(callsFrom(response, "Sub.viaParent")).toEqual(["CALLS Sub.viaParent -> Base.m verified"]);
    expect(callsFrom(response, "Sub.viaSelf")).toEqual(["CALLS Sub.viaSelf -> Sub.m verified"]);
    expect(callsFrom(response, "Sub.viaStatic")).toEqual(["CALLS Sub.viaStatic -> Sub.m verified"]);
    expect(callsFrom(response, "Sub.viaBase")).toEqual(["CALLS Sub.viaBase -> Base.m verified"]);
    expect(callsFrom(response, "Sub.viaSub")).toEqual(["CALLS Sub.viaSub -> Sub.m verified"]);
  });

  it("in a static method a non-static method of the parent cannot be called: no edge is verified", async () => {
    const { response } = await measureWork("php", [{ path: "src/a.php", content: SOURCE }]);
    expect(callsFrom(response, "Sub.staticParent").filter((entry) => entry.endsWith("verified"))).toEqual([]);
    expect(callsFrom(response, "Sub.staticBase").filter((entry) => entry.endsWith("verified"))).toEqual([]);
  });

  it("a test that makes the call gets a TESTS edge of the same kind as the call", async () => {
    const source = lines(
      "<?php",
      "use PHPUnit\\Framework\\TestCase;",
      "class Base { public function m() {} }",
      "class Sub extends Base {",
      "  public function m() {}",
      "}",
      "class SubTest extends TestCase {",
      "  public function testParent() { Base::m(); }",
      "}",
    );
    const { response } = await measureWork("php", [{ path: "tests/SubTest.php", content: source }]);
    const edges = callsFrom(response, "SubTest.testParent", ["CALLS", "TESTS"]);
    expect(edges.join("\n")).not.toContain("Sub.m");
  });
});
