/**
 * The members of the universal root of a language: `java.lang.Object` and `kotlin.Any`. A type has them without declaring them, so a call that finds a declaration of one of these names
 * is proven only when that declaration really is the member the receiver has. Three rules decide it, and each is read from the spec, never from the spelling of a name.
 *
 * - Type identity (Java, JLS 6.4.1, 7.5.2, 8.4.2, 8.4.8.1; Kotlin specification, Scopes and identifiers, Packages and imports): `equals(Object o)` overrides `java.lang.Object.equals` only
 *   when the written `Object` is `java.lang.Object` where it is written. A type of the package, a member type and a single-type import of the name all shadow the on-demand import of
 *   `java.lang`, so the declaration is an overload and the call (`equals(s)` with a `String`) binds the member of `Object`. The same holds for a Kotlin `class Any` in the package.
 * - Inheritance (JLS 8.4.8; Kotlin specification, Inheritance, Inheriting: "if a derived class type inherits a declaration from its superclass, no other matching abstract declarations from
 *   its superinterfaces are inherited"): a class always has a superclass (`Object`, `Any`), so an interface that redeclares one of these members is no replacement of it for a class,
 *   an abstract class, a value class, an enum or an object. Inside an interface the redeclaration is the member.
 * - Generation (Kotlin specification, Declarations, Data class declaration): a data class and a data object generate `equals`, `hashCode` and `toString`. The generated function overrides an
 *   open or abstract function of a supertype "as if it was generated with an override modifier", so the call binds the generated member, which is no node. The member is not generated when
 *   the body declares it, or when a supertype provides a `final` one with the same signature. A data object always has its generated `equals` and `hashCode`.
 *
 * Siblings: PHP has no universal root class (the manual's Classes and Objects: a class has only the members it declares, inherits or takes from a trait), and it implements `Stringable`
 * implicitly for a class that declares `__toString` (manual, Predefined interfaces, Stringable). A call by the name finds the declaration of the class itself, so nothing is replaced.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines as kotlinLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const IMPLICIT =
  "the type has a member of this name and argument count that its declaration does not show (an enum method, a record accessor, or a method of Object or Any), so the declaration found may be an overload of it or the one it implements, and the call may select either";

type Reasoned = { edges: readonly { kind: string; ambiguity?: { reason: string } }[] };
const reasons = (response: Reasoned): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

const java = (files: Record<string, string>, extra: Record<string, unknown> = {}) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })), extra);
const kt = (files: Record<string, string>): Promise<KotlinResponse> =>
  kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })));
const php = (files: Record<string, string>) => analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content })));
const from = (lines: readonly string[], caller: string): string[] => lines.filter((line) => line.includes(caller));
const verified = (lines: readonly string[]): string[] => lines.filter((line) => line.endsWith(" verified") || line.endsWith("[verified]"));

describe("Java: equals(Object o) overrides Object.equals only when the written Object is java.lang.Object (JLS 6.4.1, 8.4.2, 8.4.8.1)", () => {
  const C = (object: string, extra = ""): string =>
    `package p;\n${extra}class C {\n  public boolean equals(${object} o) { return false; }\n  boolean r(String s) { return equals(s); }\n  boolean t(C c) { return this.equals("x"); }\n}\n`;

  it("a class Object of the package shadows java.lang.Object: equals(p.Object) is an overload, and equals(s) binds Object.equals (javac 17: C.equals is never entered)", async () => {
    const response = await java({ "p/Object.java": "package p;\nclass Object {}\n", "p/C.java": C("Object") });
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
    expect(javaLines(response, "CALLS")).toEqual(["p.C.r -> p.C.equals heuristic", "p.C.t -> p.C.equals heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT, IMPLICIT]);
  });

  it("a member type Object of the class shadows it as well", async () => {
    const response = await java({ "p/C.java": "package p;\nclass C {\n  static class Object {}\n  public boolean equals(Object o) { return false; }\n  boolean r(String s) { return equals(s); }\n}\n" });
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
    expect(javaLines(response, "CALLS")).toEqual(["p.C.r -> p.C.equals heuristic"]);
  });

  it("a single-type import of another Object shadows it", async () => {
    const response = await java({ "q/Object.java": "package q;\npublic class Object {}\n", "p/C.java": C("Object", "import q.Object;\n") });
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
  });

  it("a member type that the class inherits from its superclass shadows it too", async () => {
    const response = await java({
      "p/B.java": "package p;\nclass B {\n  static class Object {}\n}\n",
      "p/C.java": "package p;\nclass C extends B {\n  public boolean equals(Object o) { return false; }\n  boolean r(String s) { return equals(s); }\n}\n",
    });
    expect(verified(javaLines(response, "CALLS")).filter((line) => line.startsWith("p.C.r"))).toEqual([]);
  });

  it("an import on demand of another package does not make the name unproven when java.lang is the only owner of it: control, no other Object anywhere", async () => {
    const response = await java({ "p/C.java": C("Object", "import java.util.*;\n") });
    expect(javaLines(response, "CALLS")).toEqual(["p.C.r -> p.C.equals verified", "p.C.t -> p.C.equals verified"]);
  });

  it("an on-demand import of a package that declares Object does not shadow the type of java.lang (both are on demand: the name is ambiguous, and javac rejects it), so it is not proven either", async () => {
    const response = await java({ "q/Object.java": "package q;\npublic class Object {}\n", "p/C.java": C("Object", "import q.*;\n") });
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
  });

  it("controls: java.lang.Object written in full, and the plain name when nothing else is named Object, keep the override", async () => {
    const full = await java({ "p/C.java": C("java.lang.Object") });
    expect(javaLines(full, "CALLS")).toEqual(["p.C.r -> p.C.equals verified", "p.C.t -> p.C.equals verified"]);
    const plain = await java({ "p/Other.java": "package p;\nclass Other {}\n", "p/C.java": C("Object") });
    expect(javaLines(plain, "CALLS")).toEqual(["p.C.r -> p.C.equals verified", "p.C.t -> p.C.equals verified"]);
  });

  it("an array of Object is another type: equals(Object[]) is an overload", async () => {
    const response = await java({ "p/C.java": "package p;\nclass C {\n  public boolean equals(Object[] o) { return false; }\n  boolean r(String s) { return equals(s); }\n}\n" });
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
  });

  it("in an incomplete request a file that was not analyzed may declare Object in the package, so the override is not proven", async () => {
    const response = await java({ "p/C.java": C("Object") }, { incomplete: true });
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
  });

  it("a Java record, an enum and an interface method are read the same way (the receiver kinds of the lookup)", async () => {
    const response = await java({
      "p/Object.java": "package p;\nclass Object {}\n",
      "p/R.java": "package p;\nrecord R(int a) {\n  public boolean equals(Object o) { return false; }\n  boolean r(String s) { return equals(s); }\n}\n",
      "p/E.java": "package p;\nenum E {\n  A;\n  public boolean equals(Object o) { return false; }\n  boolean r(String s) { return equals(s); }\n}\n",
      "p/I.java": "package p;\ninterface I {\n  boolean equals(Object o);\n  default boolean r(String s) { return equals(s); }\n}\n",
    });
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
  });
});

describe("Kotlin: a class Any of the package is not kotlin.Any, so equals(other: Any?) is an overload of the member of kotlin.Any", () => {
  it("a class Any in the package", async () => {
    const response = await kt({
      "p/Any.kt": "package p\nclass Any\n",
      "p/C.kt": "package p\nclass C {\n  fun equals(other: Any?): Boolean = false\n  fun r(s: String) = equals(s)\n}\n",
    });
    expect(verified(kotlinLines(response, "CALLS")).filter((line) => line.includes("C.r"))).toEqual([]);
  });

  it("a nested class Any and an explicit import of another Any", async () => {
    const nested = await kt({ "p/C.kt": "package p\nclass C {\n  class Any\n  fun equals(other: Any?): Boolean = false\n  fun r(s: String) = equals(s)\n}\n" });
    expect(verified(kotlinLines(nested, "CALLS")).filter((line) => line.includes("C.r"))).toEqual([]);
    const imported = await kt({ "q/Any.kt": "package q\nclass Any\n", "p/C.kt": "package p\nimport q.Any\nclass C {\n  override fun equals(other: Any?): Boolean = false\n  fun r(s: String) = equals(s)\n}\n" });
    expect(verified(kotlinLines(imported, "CALLS")).filter((line) => line.includes("C.r"))).toEqual([]);
  });

  it("controls: Any, kotlin.Any, and a nullable parameter keep the override; a non-null Any is another type", async () => {
    const response = await kt({
      "p/A.kt": "package p\nclass A {\n  override fun equals(other: Any?): Boolean = false\n  fun r(s: String) = equals(s)\n}\n",
      "p/B.kt": "package p\nclass B {\n  override fun equals(other: kotlin.Any?): Boolean = false\n  fun r(s: String) = equals(s)\n}\n",
      "p/D.kt": "package p\nclass D {\n  fun equals(other: Any): Boolean = false\n  fun r(s: String) = equals(s)\n}\n",
    });
    const lines = kotlinLines(response, "CALLS");
    expect(from(lines, "A.r")).toEqual(["Method:p.A.r -> Method:p.A.equals [verified]"]);
    expect(from(lines, "B.r")).toEqual(["Method:p.B.r -> Method:p.B.equals [verified]"]);
    expect(verified(from(lines, "D.r"))).toEqual([]);
  });
});

describe("Kotlin: an interface that redeclares a member of Any is no replacement of it for a class (Kotlin specification, Inheritance, Inheriting)", () => {
  const I = "package p\ninterface I {\n  override fun toString(): String\n  override fun hashCode(): Int\n  override fun equals(other: Any?): Boolean\n}\n";

  it("class C : I", async () => {
    const response = await kt({ "p/I.kt": I, "p/C.kt": "package p\nclass C : I {\n  fun y() = toString()\n  fun z() = hashCode()\n  fun w(o: Any?) = equals(o)\n}\n" });
    expect(verified(kotlinLines(response, "CALLS"))).toEqual([]);
    expect(from(kotlinLines(response, "CALLS"), "C.y")).toEqual(["Method:p.C.y -> Method:p.I.toString [heuristic]"]);
    expect(reasons(response)).toEqual([IMPLICIT, IMPLICIT, IMPLICIT]);
  });

  it("abstract class A : I, a value class, an enum class and an object", async () => {
    const response = await kt({
      "p/I.kt": I,
      "p/A.kt": "package p\nabstract class A : I {\n  fun y() = hashCode()\n}\n",
      "p/V.kt": "package p\n@JvmInline\nvalue class V(val a: Int) : I {\n  fun y() = toString()\n}\n",
      "p/E.kt": "package p\nenum class E : I {\n  X;\n  fun y() = toString()\n}\n",
      "p/O.kt": "package p\nobject O : I {\n  fun y() = toString()\n}\n",
    });
    expect(verified(kotlinLines(response, "CALLS"))).toEqual([]);
  });

  it("per caller of the lookup: this., a receiver typed as the class, one typed as the interface, and a call from an inner class", async () => {
    const response = await kt({
      "p/I.kt": I,
      "p/C.kt":
        "package p\nclass C : I {\n  inner class In {\n    fun a() = toString()\n  }\n  fun b() = this.toString()\n  fun c(other: C) = other.toString()\n  fun d(other: I) = other.toString()\n}\n",
    });
    const lines = kotlinLines(response, "CALLS");
    expect(verified(from(lines, "C.b"))).toEqual([]);
    expect(verified(from(lines, "C.c"))).toEqual([]);
    expect(verified(from(lines, "C.In.a"))).toEqual([]);
    // A receiver typed by a declaration may be a subtype at run time, so the call is heuristic, as for any other method; what it must not be is capped as an implicit member.
    expect(from(lines, "C.d")).toEqual(["Method:p.C.d -> Method:p.I.toString [heuristic]"]);
    expect(response.edges.filter((edge) => edge.from.qualifiedName === "p.C.d").map((edge) => edge.ambiguity?.reason)).not.toContain(IMPLICIT);
  });

  it("controls: inside an interface the redeclaration is the member; a class that declares it itself, or inherits it from a class, binds that declaration", async () => {
    const response = await kt({
      "p/I.kt": I,
      "p/J.kt": "package p\ninterface J : I {\n  fun y() = toString()\n}\n",
      "p/C.kt": "package p\nclass C : I {\n  override fun toString(): String = \"c\"\n  fun y() = toString()\n}\n",
      "p/B.kt": "package p\nopen class B {\n  override fun toString(): String = \"b\"\n}\n",
      "p/D.kt": "package p\nclass D : B(), I {\n  fun y() = toString()\n}\n",
    });
    const lines = kotlinLines(response, "CALLS");
    expect(from(lines, "J.y")).toEqual(["Method:p.J.y -> Method:p.I.toString [verified]"]);
    expect(from(lines, "C.y")).toEqual(["Method:p.C.y -> Method:p.C.toString [verified]"]);
    expect(from(lines, "D.y")).toEqual(["Method:p.D.y -> Method:p.B.toString [heuristic]"]);
  });
});

describe("Kotlin data class and data object: the generated equals, hashCode and toString override an open or abstract member of a supertype (Declarations, Data class declaration)", () => {
  const BASE = "package p\nopen class Base {\n  override fun toString(): String = \"base\"\n  override fun hashCode(): Int = 1\n  override fun equals(other: Any?): Boolean = false\n}\n";

  it("a data class over an open base: the generated members are the targets, so the declarations of the base are not proven", async () => {
    const response = await kt({ "p/Base.kt": BASE, "p/D.kt": "package p\ndata class D(val a: Int) : Base() {\n  fun y() = toString()\n  fun z() = this.hashCode()\n  fun w(o: Any?) = equals(o)\n}\n" });
    expect(verified(kotlinLines(response, "CALLS"))).toEqual([]);
    expect(from(kotlinLines(response, "CALLS"), "D.y")).toEqual(["Method:p.D.y -> Method:p.Base.toString [heuristic]"]);
    expect(reasons(response)).toEqual([IMPLICIT, IMPLICIT, IMPLICIT]);
  });

  it("an abstract base, an interface that redeclares the member, a grandparent through an open class, and a base in another file", async () => {
    const response = await kt({
      "p/Abs.kt": "package p\nabstract class Abs {\n  abstract override fun toString(): String\n}\n",
      "p/I.kt": "package p\ninterface I {\n  override fun toString(): String\n}\n",
      "p/Mid.kt": "package p\nopen class Mid : Base()\n",
      "p/Base.kt": BASE,
      "p/A.kt": "package p\ndata class A(val a: Int) : Abs() {\n  override fun toString() = \"a\"\n  fun y() = toString()\n}\n",
      "p/B.kt": "package p\ndata class B(val a: Int) : I {\n  fun y() = toString()\n}\n",
      "p/G.kt": "package p\ndata class G(val a: Int) : Mid() {\n  fun y() = toString()\n}\n",
      "p/Z.kt": "package p\ndata class Z(val a: Int) : Abs() {\n  fun y() = toString()\n}\n",
    });
    const lines = kotlinLines(response, "CALLS");
    // A declares toString in its body, so nothing is generated and the declaration of the body is the member.
    expect(from(lines, "A.y")).toEqual(["Method:p.A.y -> Method:p.A.toString [verified]"]);
    expect(verified(from(lines, "B.y"))).toEqual([]);
    expect(verified(from(lines, "G.y"))).toEqual([]);
    expect(verified(from(lines, "Z.y"))).toEqual([]);
  });

  it("a local data class is read the same way", async () => {
    const response = await kt({ "p/Base.kt": BASE, "p/F.kt": "package p\nfun f() {\n  data class L(val a: Int) : Base() {\n    fun y() = toString()\n  }\n}\n" });
    expect(verified(kotlinLines(response, "CALLS"))).toEqual([]);
  });

  it("a data object: toString, equals and hashCode are generated, from the object itself and from a call through its name", async () => {
    const response = await kt({
      "p/Base.kt": BASE,
      "p/O.kt": "package p\ndata object O : Base() {\n  fun y() = toString()\n}\nfun use() = O.toString()\n",
    });
    expect(verified(kotlinLines(response, "CALLS"))).toEqual([]);
  });

  it("a data object declares toString itself: the declaration is the member; equals and hashCode are always generated", async () => {
    const response = await kt({
      "p/Base.kt": BASE,
      "p/O.kt": "package p\ndata object O : Base() {\n  override fun toString() = \"o\"\n  fun y() = toString()\n  fun z() = hashCode()\n}\n",
    });
    const lines = kotlinLines(response, "CALLS");
    expect(from(lines, "O.y")).toEqual(["Method:p.O.y -> Method:p.O.toString [verified]"]);
    expect(verified(from(lines, "O.z"))).toEqual([]);
  });

  it("controls: a final member of the base is not generated over, and a body declaration is the member", async () => {
    const response = await kt({
      "p/Base.kt": "package p\nopen class Base {\n  final override fun toString(): String = \"base\"\n  override fun hashCode(): Int = 1\n}\n",
      "p/D.kt": "package p\ndata class D(val a: Int) : Base() {\n  fun y() = toString()\n}\n",
      "p/E.kt": "package p\ndata class E(val a: Int) : Base() {\n  override fun hashCode() = 2\n  fun y() = hashCode()\n}\n",
    });
    const lines = kotlinLines(response, "CALLS");
    expect(from(lines, "D.y")).toEqual(["Method:p.D.y -> Method:p.Base.toString [verified]"]);
    expect(from(lines, "E.y")).toEqual(["Method:p.E.y -> Method:p.E.hashCode [verified]"]);
  });

  it("control: a data class with no supertype and no declaration is not verified to anything, and its own overload is capped", async () => {
    const response = await kt({
      "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun toString(x: Int) = \"\"\n  fun y() = toString()\n  fun z() = toString(1)\n}\n",
    });
    const lines = kotlinLines(response, "CALLS");
    expect(verified(from(lines, "D.y"))).toEqual([]);
    expect(from(lines, "D.z")).toEqual(["Method:p.D.z -> Method:p.D.toString [verified]"]);
  });

  it("a super.toString() call is a call of the base, not of the generated member", async () => {
    const response = await kt({ "p/Base.kt": BASE, "p/D.kt": "package p\ndata class D(val a: Int) : Base() {\n  fun y() = super.toString()\n}\n" });
    expect(from(kotlinLines(response, "CALLS"), "D.y")).toEqual(["Method:p.D.y -> Method:p.Base.toString [verified]"]);
  });

  it("a plain class over an open base keeps the declaration of the base: nothing is generated", async () => {
    const response = await kt({ "p/Base.kt": BASE, "p/C.kt": "package p\nclass C : Base() {\n  fun y() = toString()\n}\n" });
    expect(from(kotlinLines(response, "CALLS"), "C.y")).toEqual(["Method:p.C.y -> Method:p.Base.toString [verified]"]);
  });
});

describe("Java siblings: a record, an enum and an interface take no generated member over a superclass (their supertypes cannot declare one)", () => {
  it("a record that implements an interface redeclaring toString: the interface is no replacement for the class-like receiver", async () => {
    const response = await java({
      "p/I.java": "package p;\ninterface I {\n  String toString();\n}\n",
      "p/R.java": "package p;\nrecord R(int a) implements I {\n  void y() { toString(); }\n}\n",
    });
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
  });
});

describe("PHP: no universal root, and Stringable is implemented implicitly by a class that declares __toString (manual, Predefined interfaces)", () => {
  it("a class that declares __toString binds its own declaration whether or not a type named Stringable is in the request", async () => {
    const response = await php({
      "src/Stringable.php": "<?php\nnamespace App;\ninterface Stringable { public function __toString(): string; }\n",
      "src/C.php": "<?php\nnamespace App;\nclass C {\n  public function __toString(): string { return ''; }\n  public function y() { return $this->__toString(); }\n}\n",
    });
    expect(phpLines(response, "CALLS")).toEqual(["App\\C.y -> App\\C.__toString verified"]);
  });

  it("a class that does not declare __toString has no such member: the call is never proven to a user interface of that name", async () => {
    const response = await php({
      "src/Stringable.php": "<?php\nnamespace App;\ninterface Stringable { public function __toString(): string; }\n",
      "src/C.php": "<?php\nnamespace App;\nclass C implements Stringable {\n  public function __toString(): string { return ''; }\n}\n",
      "src/D.php": "<?php\nnamespace App;\nclass D {\n  public function y() { return $this->__toString(); }\n}\n",
    });
    expect(phpLines(response, "CALLS").filter((line) => line.startsWith("App\\D.y") && line.endsWith(" verified"))).toEqual([]);
  });
});
