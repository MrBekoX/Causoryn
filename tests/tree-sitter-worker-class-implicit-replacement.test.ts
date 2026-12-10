/**
 * An implicit member is replaced only by a declaration with the same signature. The language gives a type members that
 * its declaration does not show, and a declaration of the same name takes the member's place only under the rule of the
 * language; every other declaration of the name is an overload, and the call picks among them by its argument types
 * (JLS 15.12.2.2 to 15.12.2.4: the strict and loose phases come before the variable-arity phase; Kotlin specification,
 * Overload resolution: a function without variable arity or default arguments is more specific), so the implicit member
 * stays a rival and the call is capped with the implicit-declaration reason.
 *
 * | implicit member                            | replaced by                                                        | rule                                         |
 * | ------------------------------------------ | ------------------------------------------------------------------ | -------------------------------------------- |
 * | Java record accessor `x()`                 | a method `x` with no formal parameter that is not variable-arity, not generic and not static | JLS 8.10.3 (javac: public, not generic, not static) |
 * | Java record canonical constructor          | a canonical or compact constructor of the same erased parameters, not generic | JLS 8.10.4 (javac: no type variables) |
 * | Java enum `values()`, `valueOf(String)`    | nothing: the same signature is a compile-time error               | JLS 8.9.3                                    |
 * | Kotlin data class `componentN()`           | nothing: "cannot be explicified", so any declaration of the name that compiles is an overload (a generic one included) | Kotlin spec, Declarations, Data classes |
 * | Kotlin data class `copy`                   | nothing: any declaration of the name is an overload or an error    | Kotlin spec, Declarations, Data classes      |
 * | Kotlin data class `equals`/`hashCode`/`toString` | an override with the same parameter types that is not generic (`override` is required for the same signature) | Kotlin spec, Declarations, Data classes |
 * | Java `equals`, `hashCode`, `toString` ... of `Object` | a method of the same erased parameter types that is not generic and not static (an override), declared in a class; for a receiver that is no interface, an interface that redeclares the method does not replace it | JLS 8.4.8.1, 8.4.8.2, 8.4.8 (a class inherits no abstract method that a concrete one of the superclass has the signature of), 9.2 |
 * | Kotlin enum `values`, `valueOf`, `entries` | nothing: they are static members of the enum class                 | Kotlin spec, Declarations, Enum classes      |
 * | Kotlin enum entries                        | they are values: a value binds before a type of the same name     | Kotlin spec, Scopes and identifiers          |
 * | PHP enum `cases`, `from`, `tryFrom`        | nothing for a backed enum (redeclaring is a fatal error); a pure enum has no `from` | PHP manual, Enumerations         |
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

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const kt = (files: Record<string, string>): Promise<KotlinResponse> =>
  kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })));
const php = (files: Record<string, string>) => analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content })));
const callsFrom = (lines: readonly string[], caller: string): string[] => lines.filter((line) => line.includes(caller));

describe("Java record accessor: replaced only by a method with no formal parameter that is not variable-arity (JLS 8.10.3)", () => {
  it("an explicit accessor takes the place of the implicit one", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  public int x() { return 1; }\n  int y() { return x(); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.y -> p.R.x verified"]);
  });

  it("a variable-arity method of the name is an overload: x() binds to the implicit accessor in phase 1, never to x(int...)", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  int x(int... a) { return 0; }\n  int y() { return x(); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.y -> p.R.x heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });

  it("this.x() and the call from an inner class reach the same overload", async () => {
    const response = await java({
      "p/R.java": "package p;\nrecord R(int x) {\n  int x(int... a) { return 0; }\n  int y() { return this.x(); }\n  class In {\n    int z() { return x(); }\n  }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.In.z -> p.R.x heuristic", "p.R.y -> p.R.x heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT, IMPLICIT]);
  });

  it("a generic variable-arity method of the name is an overload as well", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(String name) {\n  <T> String name(T... a) { return \"\"; }\n  String y() { return name(); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.y -> p.R.name heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });

  it("a method of the name with one parameter is applicable to no call of x(): x(1) is proven, x() is not", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  int x(int a) { return a; }\n  int y() { return x(1); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.y -> p.R.x verified"]);
    const bare = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  int x(int a) { return a; }\n  int y() { return x(); }\n}\n" });
    expect(javaLines(bare, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("a method with a variable-arity parameter after a fixed one is an overload when called with one argument", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  int x(int a, int... rest) { return a; }\n  int y() { return x(1); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.y -> p.R.x verified"]);
  });

  it("an explicit accessor next to a variable-arity overload keeps its level for x(): phase 1 selects it", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  public int x() { return 1; }\n  int x(int... a) { return 0; }\n  int y() { return x(); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.y -> p.R.x verified"]);
  });

  it("a variable-arity component has an accessor of no parameters, so xs() reaches it and no overload", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int... xs) {\n  int y() { return xs().length; }\n}\n" });
    expect(javaLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });
});

describe("Java record canonical constructor and enum members are replaced only by the same signature", () => {
  it("a variable-arity constructor does not replace the canonical one: new R(1) is not proven", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  R(int... a) { this(1); }\n  static R make() { return new R(1); }\n}\n" });
    expect(javaLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("an enum method of the name of values() with variable arity is an overload of the implicit one", async () => {
    const response = await java({ "p/E.java": "package p;\nenum E {\n  A;\n  static E[] values(String... s) { return null; }\n  static E[] all() { return values(); }\n}\n" });
    expect(javaLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("an enum overload of valueOf(String) with another parameter type is an overload of the implicit one", async () => {
    const response = await java({ "p/E.java": "package p;\nenum E {\n  A;\n  static E valueOf(Object o) { return A; }\n  static E find() { return valueOf(\"A\"); }\n}\n" });
    expect(javaLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("an enum constant is a value and obscures a type of its name: A.m() is never the static method of the class A (JLS 6.4.2)", async () => {
    const response = await java({ "p/E.java": "package p;\nenum E {\n  A;\n  void m() {}\n  void f() { A.m(); }\n}\nclass A {\n  static void m() {}\n}\n" });
    expect(javaLines(response, "CALLS").filter((line) => line.endsWith(" verified") && line.includes("p.A.m"))).toEqual([]);
  });
});

describe("Kotlin data class: componentN and copy are never replaced, equals, hashCode and toString only by a non-generic override", () => {
  it("a variable-arity function of the name is an overload of the generated component1()", async () => {
    const response = await kt({ "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun component1(vararg x: Int): Int = 0\n  fun y() = component1()\n}\n" });
    expect(callsFrom(kotlinLines(response, "CALLS"), "D.y")).toEqual(["Method:p.D.y -> Method:p.D.component1 [heuristic]"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });

  it("a function whose parameter has a default value is an overload of the generated component1()", async () => {
    const response = await kt({ "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun component1(x: Int = 1): Int = x\n  fun y() = component1()\n}\n" });
    expect(callsFrom(kotlinLines(response, "CALLS"), "D.y")).toEqual(["Method:p.D.y -> Method:p.D.component1 [heuristic]"]);
  });

  it("a function of the name with a required parameter is no candidate of component1(), and the one-argument call is proven", async () => {
    const response = await kt({ "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun component1(x: Int): Int = x\n  fun y() = component1(1)\n}\n" });
    expect(callsFrom(kotlinLines(response, "CALLS"), "D.y")).toEqual(["Method:p.D.y -> Method:p.D.component1 [verified]"]);
  });

  it("a function named copy with other parameters is an overload of the generated copy", async () => {
    const response = await kt({ "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun copy(s: String): D = this\n  fun q() = copy(\"x\")\n}\n" });
    expect(callsFrom(kotlinLines(response, "CALLS"), "D.q").filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });

  it("an override of toString keeps its level, and an overload of it is capped", async () => {
    const response = await kt({
      "p/D.kt": "package p\ndata class D(val a: Int) {\n  override fun toString(): String = \"d\"\n  fun q() = toString()\n}\n",
      "p/E.kt": "package p\ndata class E(val a: Int) {\n  fun hashCode(x: Int): Int = x\n  fun q() = hashCode(1)\n}\n",
    });
    expect(callsFrom(kotlinLines(response, "CALLS"), "D.q")).toEqual(["Method:p.D.q -> Method:p.D.toString [verified]"]);
    expect(callsFrom(kotlinLines(response, "CALLS"), "E.q")).toEqual(["Method:p.E.q -> Method:p.E.hashCode [verified]"]);
  });
});

describe("Kotlin enum class: values, valueOf and entries are static members, and an entry is a value", () => {
  it("a function named values with other parameters is an overload of the generated one: values() is not proven", async () => {
    const response = await kt({ "p/Mode.kt": "package p\nenum class Mode {\n  A, B;\n  fun values(vararg x: Int): Int = 0\n  fun q() = values()\n}\n" });
    expect(callsFrom(kotlinLines(response, "CALLS"), "Mode.q").filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });

  it("an entry is a value and binds before an object of its name: A.m() is never the member of the object", async () => {
    const response = await kt({
      "p/Mode.kt": "package p\nenum class Mode {\n  A, B;\n  fun m() {}\n  fun q() { A.m() }\n}\n",
      "p/A.kt": "package p\nobject A {\n  fun m() {}\n}\n",
    });
    expect(callsFrom(kotlinLines(response, "CALLS"), "Mode.q").filter((line) => line.endsWith("[verified]") && line.includes("p.A.m"))).toEqual([]);
  });
});

describe("PHP enum: cases, from and tryFrom", () => {
  it("a pure enum has no from(): its own method of the name is the target of Suit::from()", async () => {
    const response = await php({
      "src/Suit.php": "<?php\nnamespace App;\nenum Suit {\n  case Hearts;\n  public static function from(int $i): self { return self::Hearts; }\n  public static function make(): self { return self::from(1); }\n}\n",
    });
    expect(phpLines(response, "CALLS")).toEqual(["App\\Suit.make -> App\\Suit.from verified"]);
  });

  it("the implicit cases() is no node: Suit::cases() has no edge and is never proven to another declaration", async () => {
    const response = await php({
      "src/Base.php": "<?php\nnamespace App;\nclass Base { public static function cases() {} }\n",
      "src/Suit.php": "<?php\nnamespace App;\nenum Suit {\n  case Hearts;\n  public static function all() { return self::cases(); }\n}\n",
    });
    expect(phpLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });
});

describe("a generic declaration of an implicit member's name is an overload of it, never its replacement", () => {
  const CALLS_OF = (response: KotlinResponse, caller: string): string[] => callsFrom(kotlinLines(response, "CALLS"), caller);

  it("Kotlin: fun <T> component1() next to the generated component1(): the plain call, this. and a call from an inner class are not proven", async () => {
    const response = await kt({
      "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun <T> component1(): T? = null\n  fun y() = component1()\n  fun z() = this.component1()\n  inner class In {\n    fun w() = component1()\n  }\n}\n",
    });
    expect(CALLS_OF(response, "D.y")).toEqual(["Method:p.D.y -> Method:p.D.component1 [heuristic]"]);
    expect(CALLS_OF(response, "D.z")).toEqual(["Method:p.D.z -> Method:p.D.component1 [heuristic]"]);
    expect(CALLS_OF(response, "D.In.w")).toEqual(["Method:p.D.In.w -> Method:p.D.component1 [heuristic]"]);
    expect(reasons(response)).toEqual([IMPLICIT, IMPLICIT, IMPLICIT]);
  });

  it("Kotlin: a bounded type parameter makes it generic as well", async () => {
    const response = await kt({ "p/D.kt": "package p\ndata class D(val a: String) {\n  fun <T : Any> component1(): T? = null\n  fun y(): String = component1()\n}\n" });
    expect(CALLS_OF(response, "D.y")).toEqual(["Method:p.D.y -> Method:p.D.component1 [heuristic]"]);
  });

  it("Kotlin: a local data class inside a function is read the same way", async () => {
    const response = await kt({ "p/F.kt": "package p\nfun f() {\n  data class L(val a: Int) {\n    fun <T> component1(): T? = null\n    fun y() = component1()\n  }\n}\n" });
    expect(kotlinLines(response, "CALLS").filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });

  it("Kotlin: a declaration of the same signature is never the replacement either (the specification: componentN cannot be explicified)", async () => {
    const response = await kt({ "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun component1(): Int = 0\n  fun y() = component1()\n}\n" });
    expect(CALLS_OF(response, "D.y")).toEqual(["Method:p.D.y -> Method:p.D.component1 [heuristic]"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });

  it("Kotlin: a generic declaration of equals, hashCode or toString is an overload of the one of Any, and an override of a generic class stays proven", async () => {
    const response = await kt({
      "p/A.kt": "package p\ndata class A(val a: Int) {\n  fun <T> hashCode(): Int = 1\n  fun q() = hashCode()\n}\n",
      "p/B.kt": "package p\ndata class B(val a: Int) {\n  fun <T> equals(o: Any?): Boolean = true\n  fun q(o: Any?) = equals(o)\n}\n",
      "p/G.kt": "package p\ndata class G<T>(val a: T) {\n  override fun toString(): String = \"g\"\n  fun q() = toString()\n}\n",
    });
    expect(CALLS_OF(response, "A.q")).toEqual(["Method:p.A.q -> Method:p.A.hashCode [heuristic]"]);
    expect(CALLS_OF(response, "B.q")).toEqual(["Method:p.B.q -> Method:p.B.equals [heuristic]"]);
    expect(CALLS_OF(response, "G.q")).toEqual(["Method:p.G.q -> Method:p.G.toString [verified]"]);
  });

  it("Java: a generic method of the name of a record accessor is an overload of the implicit accessor (javac rejects it as an accessor: it must not be generic)", async () => {
    const response = await java({
      "p/R.java": "package p;\nrecord R(int x) {\n  public <T> int x() { return 1; }\n  int y() { return x(); }\n  int z() { return this.x(); }\n  class In {\n    int w() { return x(); }\n  }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.In.w -> p.R.x heuristic", "p.R.y -> p.R.x heuristic", "p.R.z -> p.R.x heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT, IMPLICIT, IMPLICIT]);
  });

  it("Java: a static method of the name of an accessor is an overload of it as well (javac: an accessor must not be static)", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  public static int x() { return 1; }\n  int y() { return x(); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.y -> p.R.x heuristic"]);
  });

  it("Java: the explicit accessor of a generic record is no generic method, so it keeps its level", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R<T>(T x) {\n  public T x() { return x; }\n  T y() { return x(); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.y -> p.R.x verified"]);
  });

  it("Java: a generic or static method with the parameters of an Object method does not replace it", async () => {
    const response = await java({
      "p/A.java": "package p;\nclass A {\n  <T> boolean equals(Object o) { return true; }\n  boolean q(Object o) { return equals(o); }\n}\n",
      "p/B.java": "package p;\nclass B {\n  static boolean equals(Object o) { return true; }\n  boolean q(Object o) { return equals(o); }\n}\n",
      "p/C.java": "package p;\nclass C {\n  public boolean equals(Object o) { return true; }\n  boolean q(Object o) { return equals(o); }\n}\n",
    });
    expect(javaLines(response, "CALLS").filter((line) => line.startsWith("p.A.q") || line.startsWith("p.B.q"))).toEqual(["p.A.q -> p.A.equals heuristic", "p.B.q -> p.B.equals heuristic"]);
    expect(javaLines(response, "CALLS").filter((line) => line.startsWith("p.C.q"))).toEqual(["p.C.q -> p.C.equals verified"]);
  });

  it("Java: a generic canonical constructor is no canonical constructor (javac: it must not declare type variables), so new R(1) may reach the implicit one", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int x) {\n  <T> R(int x) { this.x = x; }\n  static R make() { return new R(1); }\n}\n" });
    expect(javaLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });
});

describe("Java: an interface that redeclares a method of Object does not replace it for a class (JLS 8.4.8, 9.2)", () => {
  const I = "package p;\ninterface I {\n  String toString();\n  boolean equals(Object o);\n}\n";
  it("a class that implements the interface binds Object.toString, which is no node: the call is capped, never verified to the interface", async () => {
    const response = await java({ "p/I.java": I, "p/C.java": "package p;\nclass C implements I {\n  void r() { toString(); equals(null); }\n}\n" });
    expect(javaLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
    expect(reasons(response)).toEqual([IMPLICIT, IMPLICIT]);
  });

  it("an abstract class and an enum are classes too", async () => {
    const response = await java({
      "p/I.java": I,
      "p/A.java": "package p;\nabstract class A implements I {\n  void r() { toString(); }\n}\n",
      "p/E.java": "package p;\nenum E implements I {\n  X;\n  void r() { hashCode(); toString(); }\n}\n",
    });
    expect(javaLines(response, "CALLS").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("control: a class that declares the method itself binds it; one that inherits it from a class binds the class method, capped because the interface declares it too (overriding is not modelled)", async () => {
    const response = await java({
      "p/I.java": I,
      "p/C.java": "package p;\nclass C implements I {\n  public String toString() { return \"\"; }\n  void r() { toString(); }\n}\n",
      "p/B.java": "package p;\nclass B {\n  public String toString() { return \"\"; }\n}\n",
      "p/D.java": "package p;\nclass D extends B implements I {\n  void r() { toString(); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.C.r -> p.C.toString verified", "p.D.r -> p.B.toString heuristic"]);
  });

  it("per caller of the lookup: this., a receiver typed as the class, one typed as the interface, and a call from an inner class", async () => {
    const response = await java({
      "p/I.java": I,
      "p/C.java": "package p;\nclass C implements I {\n  class In {\n    void a() { toString(); }\n  }\n  void b() { this.toString(); }\n  void c(C other) { other.toString(); }\n  void d(I other) { other.toString(); }\n}\n",
    });
    const lines = javaLines(response, "CALLS");
    expect(lines.filter((line) => line.endsWith(" verified"))).toEqual([]);
    expect(lines.filter((line) => line.startsWith("p.C.c ") || line.startsWith("p.C.b ") || line.startsWith("p.C.In.a "))).toHaveLength(3);
  });

  it("control: inside the interface (and in a sub-interface) the redeclaration is the member", async () => {
    const response = await java({
      "p/I.java": "package p;\ninterface I {\n  String toString();\n  default void r() { toString(); }\n}\n",
      "p/J.java": "package p;\ninterface J extends I {\n  default void s() { toString(); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.I.r -> p.I.toString verified", "p.J.s -> p.I.toString verified"]);
  });
});

describe("Java: the methods of Object are instance members, so a lookup of static members and an interface lookup of clone and finalize reach no implicit member (JLS 9.2, 8.4.8.2)", () => {
  const W = "package p;\ninterface W {\n  static Object clone() { return null; }\n  static int make() { return 1; }\n}\n";
  it("a qualified static call and a static import (single and on demand) of an interface method named like a protected method of Object", async () => {
    const response = await java({
      "p/W.java": W,
      "p/A.java": "package p;\ninterface A {\n  default void q() { W.clone(); W.make(); }\n}\n",
      "p/B.java": "package p;\nimport static p.W.clone;\ninterface B {\n  default void r() { clone(); }\n}\n",
      "p/D.java": "package p;\nimport static p.W.*;\ninterface D {\n  default void s() { clone(); make(); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual([
      "p.A.q -> p.W.clone verified",
      "p.A.q -> p.W.make verified",
      "p.B.r -> p.W.clone verified",
      "p.D.s -> p.W.clone verified",
      "p.D.s -> p.W.make verified",
    ]);
  });

  it("control: a class that declares a method of the name that is public in Object and takes the same parameters still replaces it", async () => {
    const response = await java({ "p/C.java": "package p;\nclass C {\n  public boolean equals(Object o) { return true; }\n  void r(C c) { equals(c); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.C.r -> p.C.equals verified"]);
  });
});
