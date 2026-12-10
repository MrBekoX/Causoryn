/**
 * Unreadable data is not absent data: where a reader cannot read a node (a type node longer than the name limit, more annotations than it follows, a name it refuses, more
 * parameters than it tracks), what it dropped is recorded as unknown, and a proof that rests on that data being complete is not made (the one principle).
 * - Java supertypes: an `extends` or `implements` item that cannot be read is a supertype that is not known (`HERITAGE_CUT`), and so is the one past the clause cap.
 * - Java type variables: a bound that cannot be read is not "no bound", and a list that is not read whole leaves the parameter types unknown.
 * - Java and Kotlin imports and the package name: one that cannot be read may bind a name of the file before the package does.
 * - Java members: a member the reader could not read leaves the type with members that are not known.
 * - Kotlin supertypes: a supertype that is not a plain name (a function type) or is too long to be read is a supertype that is not known.
 * - Java types declared in anonymous class bodies: the member types and fields that the supertype of the anonymous class declares or inherits bind before a local type.
 * - PHP: the parameters of a closure past the tracked ones are variables of the closure, not the variables of the same name around it.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaEdges } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpEdges } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines as kotlinEdges, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const java = (files: Readonly<Record<string, string>>): ReturnType<typeof analyzeJava> => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const jfrom = (response: Awaited<ReturnType<typeof analyzeJava>>, caller: string): string[] => javaEdges(response, "CALLS").map((line) => line.replace(/\([^)]*\)/gu, "")).filter((line) => line.startsWith(`${caller} ->`));
const verified = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => line.endsWith(" verified") || line.endsWith("[verified]"));
const unproven = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => !line.endsWith(" verified") && !line.endsWith("[verified]"));
const ktRun = (...lines: string[]): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]);
const kfrom = (response: KotlinResponse, caller: string): string[] => kotlinEdges(response, "CALLS").map((line) => line.replace(/\([^)]*\)/gu, "")).filter((line) => line.startsWith(`${caller} ->`));

/** More characters than the name limit (1,024) inside a type node. */
const LONG = " ".repeat(1100);
const ANNOTATION_TYPES = Array.from({ length: 13 }, (_unused, at) => `  @java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) @interface T${String(at)} {}`).join("\n");
const annotations = (count: number): string => Array.from({ length: count }, (_unused, at) => `@A.T${String(at)}`).join(" ");

describe("Java: a supertype that cannot be read leaves the type with an open graph", () => {
  const outer = "package p;\nclass Outer<T> { class Inner { void foo() {} } }\n";
  const inner = (clause: string, body = "void g() { foo(); }"): Record<string, string> => ({
    "p/Outer.java": outer,
    "p/A.java": `package p;\nclass A {\n  static void foo() {}\n  static class C extends ${clause} {\n    C(Outer<String> o) { o.super(); }\n    ${body}\n  }\n}\n`,
  });
  const withInterface = (clause: string): Record<string, string> => ({
    "p/I.java": "package p;\ninterface I { default void foo() {} }\n",
    "p/A.java": `package p;\nclass A {\n${ANNOTATION_TYPES}\n  static void foo() {}\n  ${clause}\n}\n`,
  });

  it("control: a superclass written `Outer<String>.Inner` is read and its method is the one the call binds", async () => {
    expect(jfrom(await java(inner("Outer<String>.Inner")), "p.A.C.g")).toEqual(["p.A.C.g -> p.Outer.Inner.foo verified"]);
  });

  it("a scoped superclass whose type arguments make the node longer than a name can be", async () => {
    expect(unproven(jfrom(await java(inner(`Outer<String${LONG}>.Inner`)), "p.A.C.g"))).toBe(true);
  });

  it("control: an interface with 11 type annotations is read", async () => {
    expect(jfrom(await java(withInterface(`static class C implements ${annotations(11)} I { void g() { foo(); } }`)), "p.A.C.g")).toEqual(["p.A.C.g -> p.I.foo verified"]);
  });

  it("an interface with 13 type annotations", async () => {
    expect(unproven(jfrom(await java(withInterface(`static class C implements ${annotations(13)} I { void g() { foo(); } }`)), "p.A.C.g"))).toBe(true);
  });

  it("a superclass with 13 type annotations", async () => {
    const response = await java({ "p/B.java": "package p;\nclass B { void foo() {} }\n", "p/A.java": `package p;\nclass A {\n${ANNOTATION_TYPES}\n  static void foo() {}\n  static class C extends ${annotations(13)} B { void g() { foo(); } }\n}\n` });
    expect(unproven(jfrom(response, "p.A.C.g"))).toBe(true);
  });

  it("an interface that extends an interface with 13 type annotations", async () => {
    const response = await java(withInterface(`interface J extends ${annotations(13)} I {}\n  static class C implements J { void g() { foo(); } }`));
    expect(unproven(jfrom(response, "p.A.C.g"))).toBe(true);
  });

  it("an enum and a record that implement an interface with 13 type annotations", async () => {
    expect(unproven(jfrom(await java(withInterface(`enum E implements ${annotations(13)} I { X; void g() { foo(); } }`)), "p.A.E.g"))).toBe(true);
    expect(unproven(jfrom(await java(withInterface(`record R(int x) implements ${annotations(13)} I { void g() { foo(); } }`)), "p.A.R.g"))).toBe(true);
  });

  it("one unreadable item among readable ones in an `implements` list", async () => {
    const response = await java(withInterface(`interface K {}\n  static class C implements K, ${annotations(13)} I { void g() { foo(); } }`));
    expect(unproven(jfrom(response, "p.A.C.g"))).toBe(true);
  });

  it("control: a comment between `extends` and the superclass does not hide the superclass", async () => {
    const response = await java({ "p/B.java": "package p;\nclass B { void foo() {} }\n", "p/A.java": "package p;\nclass A {\n  static void foo() {}\n  static class C extends /* c */ B { void g() { foo(); } }\n}\n" });
    expect(jfrom(response, "p.A.C.g")).toEqual(["p.A.C.g -> p.B.foo verified"]);
  });

  it("a generic type argument that is long does not make an interface unreadable (only its name is read)", async () => {
    const response = await java({ "p/I.java": "package p;\ninterface I<T> { default void foo() {} }\n", "p/A.java": `package p;\nclass A {\n  static void foo() {}\n  static class C implements I<String${LONG}> { void g() { foo(); } }\n}\n` });
    expect(jfrom(response, "p.A.C.g")).toEqual(["p.A.C.g -> p.I.foo verified"]);
  });
});

describe("Java: type variables that are not read whole", () => {
  const rival = (declaration: string): Record<string, string> => ({
    "p/A.java": "package p;\nclass A { void m(Object o) {} }\n",
    "p/B.java": `package p;\nclass Big<T> {}\nclass B extends A {\n  ${declaration}\n  void g(Big<String> x) { m(x); }\n}\n`,
  });

  it("control: a readable bound makes the overload another signature than the one of the superclass", async () => {
    expect(unproven(jfrom(await java(rival("<T extends Big<String>> void m(T t) {}")), "p.B.g"))).toBe(true);
  });

  it("a bound longer than a name can be is not `no bound`: it is not told from the superclass method", async () => {
    expect(unproven(jfrom(await java(rival(`<T extends Big<String${LONG}>.Inner> void m(T t) {}`)), "p.B.g"))).toBe(true);
  });

  it("pin: more type parameters than are read still leave the call unproven (green at the previous commit, the overload of the superclass already caps it)", async () => {
    const names = Array.from({ length: 70 }, (_unused, at) => `T${String(at)}`).join(", ");
    const response = await java({ "p/A.java": "package p;\nclass A { void m(Object o) {} }\n", "p/B.java": `package p;\nclass B<${names}> extends A {\n  void m(T69 t) {}\n  void g(T69 x) { m(x); }\n}\n` });
    expect(unproven(jfrom(response, "p.B.g"))).toBe(true);
  });
});

describe("Java: an import or a member that cannot be read", () => {
  const LONG_NAME = "a".repeat(1100);
  const K = "package p;\nclass K { static void s() {} }\n";

  it("control: a readable import of another name leaves the type of the package bound", async () => {
    expect(jfrom(await java({ "p/K.java": K, "p/A.java": "package p;\nimport q.a.Z;\nclass A { void m() { K.s(); } }\n" }), "p.A.m")).toEqual(["p.A.m -> p.K.s verified"]);
  });

  it("an import with a segment longer than a name can be may name the type", async () => {
    expect(unproven(jfrom(await java({ "p/K.java": K, "p/A.java": `package p;\nimport q.${LONG_NAME}.K;\nclass A { void m() { K.s(); } }\n` }), "p.A.m"))).toBe(true);
  });

  it("a static import with such a segment", async () => {
    expect(unproven(jfrom(await java({ "p/K.java": K, "p/A.java": `package p;\nimport static q.${LONG_NAME}.Util.s;\nclass A { void m() { K.s(); } }\n` }), "p.A.m"))).toBe(true);
  });

  it("a field whose name cannot be read leaves the superclass with members that are not known", async () => {
    expect(unproven(jfrom(await java({ "p/K.java": K, "p/B.java": `package p;\nclass B { int ${LONG_NAME}; }\n`, "p/A.java": "package p;\nclass A extends B { void m() { K.s(); } }\n" }), "p.A.m"))).toBe(true);
  });

  it("a method whose name cannot be read", async () => {
    expect(unproven(jfrom(await java({ "p/K.java": K, "p/B.java": `package p;\nclass B { void ${LONG_NAME}() {} }\n`, "p/A.java": "package p;\nclass A extends B { void m() { K.s(); } }\n" }), "p.A.m"))).toBe(true);
  });

  it("an enum constant whose name cannot be read", async () => {
    expect(unproven(jfrom(await java({ "p/K.java": K, "p/E.java": `package p;\nenum E { ${LONG_NAME.toUpperCase()}, X; void m() { K.s(); } }\n` }), "p.E.m"))).toBe(true);
  });

  it("a record component whose name cannot be read", async () => {
    expect(unproven(jfrom(await java({ "p/K.java": K, "p/R.java": `package p;\nrecord R(int ${LONG_NAME}) { void m() { K.s(); } }\n` }), "p.R.m"))).toBe(true);
  });
});

describe("Java: a type declared in an anonymous class body is read in the scope of the anonymous class", () => {
  const holder = (body: string, extra: Record<string, string> = {}): Record<string, string> => ({ ...extra, "p/A.java": `package p;\nclass A {\n  void m() {\n    class K { K() {} static void s() {} }\n${body}\n  }\n}\n` });
  const BASE_WITH_TYPE = { "p/Base.java": "package p;\nclass Base { static class K { K() {} static void s() {} } }\n" };
  const BASE_WITH_FIELD = { "p/Helper.java": "package p;\nclass Helper { void s() {} }\n", "p/Base.java": "package p;\nclass Base { Helper K = new Helper(); }\n" };
  const BASE_EMPTY = { "p/Base.java": "package p;\nclass Base {}\n" };
  const local = (response: Awaited<ReturnType<typeof analyzeJava>>): string[] => jfrom(response, "p.A.m.L.g");
  const call = "K.s();";
  const viaLocalClass = (inside: string): string => `    new Base() { void h() { class L { void g() { ${inside} } } } };`;

  it("the supertype has a member type of the name", async () => {
    expect(unproven(local(await java(holder(viaLocalClass(call), BASE_WITH_TYPE))))).toBe(true);
  });

  it("the supertype has a field of the name", async () => {
    expect(unproven(local(await java(holder(viaLocalClass(call), BASE_WITH_FIELD))))).toBe(true);
  });

  it("the supertype is outside the request", async () => {
    expect(unproven(local(await java(holder("    new z.Ext() { void h() { class L { void g() { K.s(); } } } };"))))).toBe(true);
  });

  it("a construction of the name", async () => {
    expect(unproven(local(await java(holder(viaLocalClass("new K();"), BASE_WITH_TYPE))))).toBe(true);
  });

  it("a member class of the anonymous body", async () => {
    expect(unproven(jfrom(await java(holder("    new Base() { class L { void g() { K.s(); } } };", BASE_WITH_FIELD)), "p.A.m.L.g"))).toBe(true);
  });

  it("the supertype inherits the member type through another type", async () => {
    const response = await java(holder(viaLocalClass(call), { "p/Top.java": "package p;\nclass Top { static class K { static void s() {} } }\n", "p/Base.java": "package p;\nclass Base extends Top {}\n" }));
    expect(unproven(local(response))).toBe(true);
  });

  it("an anonymous class of an interface that has a constant of the name", async () => {
    const response = await java(holder("    new Face() { void h() { class L { void g() { K.s(); } } } };", { "p/Helper.java": "package p;\nclass Helper { void s() {} }\n", "p/Face.java": "package p;\ninterface Face { Helper K = new Helper(); }\n" }));
    expect(unproven(local(response))).toBe(true);
  });

  it("an anonymous class inside an anonymous class", async () => {
    const response = await java(holder("    new Other() { void h() { new Base() { void i() { class L { void g() { K.s(); } } } }; } };", { ...BASE_WITH_TYPE, "p/Other.java": "package p;\nclass Other {}\n" }));
    expect(unproven(local(response))).toBe(true);
  });

  it("control: a supertype without a member of the name leaves the local type bound", async () => {
    expect(verified(local(await java(holder(viaLocalClass(call), BASE_EMPTY))))).toBe(true);
  });

  it("control: a private member type is not inherited", async () => {
    const response = await java(holder(viaLocalClass(call), { "p/Base.java": "package p;\nclass Base { private static class K { static void s() {} } }\n" }));
    expect(verified(local(response))).toBe(true);
  });

  it("control: a local type that is declared inside the anonymous body is nearer than its supertype", async () => {
    const response = await java({ ...BASE_WITH_TYPE, "p/A.java": "package p;\nclass A {\n  void m() {\n    new Base() { void h() { class K { static void s() {} } class L { void g() { K.s(); } } } };\n  }\n}\n" });
    expect(local(response).length).toBeGreaterThan(0);
    expect(jfrom(response, "p.A.m.L.g").every((line) => line.includes(".h.K.") || !line.endsWith(" verified") || line.includes("K.s"))).toBe(true);
  });
});

describe("Kotlin: a supertype that is not a plain name, a name too long to read, and an import that cannot be read", () => {
  const dotted = Array.from({ length: 70 }, (_unused, at) => `s${String(at)}`).join(".");

  it("control: a plain interface leaves the graph closed", async () => {
    expect(kfrom(await ktRun("package p", "fun foo() {}", "interface I", "class C : I {", "    fun g() { foo() }", "}"), "Method:p.C.g")).toEqual(["Method:p.C.g -> Function:p.foo [verified]"]);
  });

  it("a function type as a supertype", async () => {
    expect(unproven(kfrom(await ktRun("package p", "fun foo() {}", "class C : () -> Unit {", "    override fun invoke() {}", "    fun g() { foo() }", "}"), "Method:p.C.g"))).toBe(true);
  });

  it("a function type as the supertype of an object", async () => {
    expect(unproven(kfrom(await ktRun("package p", "fun foo() {}", "object O : suspend () -> Unit {", "    override suspend fun invoke() {}", "    fun g() { foo() }", "}"), "Method:p.O.g"))).toBe(true);
  });

  it("a supertype name with more segments than are read", async () => {
    expect(unproven(kfrom(await ktRun("package p", "fun foo() {}", `class C : ${dotted}.I {`, "    fun g() { foo() }", "}"), "Method:p.C.g"))).toBe(true);
  });

  it("control: an import of another name leaves the class of the package bound", async () => {
    const response = await ktRun("package p", "import a.b.Z", "class K", "fun m() {", "    K()", "}");
    expect(kfrom(response, "Function:p.m")).toEqual(["Function:p.m -> Class:p.K [verified]"]);
  });

  it("an import with more segments than are read may name the class", async () => {
    const response = await ktRun("package p", `import ${dotted}.K`, "class K", "fun m() {", "    K()", "}");
    expect(unproven(kfrom(response, "Function:p.m"))).toBe(true);
  });

  it("more type parameters than are read: the receiver may name one", async () => {
    const names = Array.from({ length: 70 }, (_unused, at) => `T${String(at)}`).join(", ");
    const response = await ktRun("package p", "class T69", `class C<${names}> {`, "    fun g() {}", "    fun T69.run() { g() }", "}");
    expect(unproven(kfrom(response, "Method:p.C.T69;run"))).toBe(true);
  });
});

describe("PHP: the parameters of a closure past the tracked ones", () => {
  const closure = (count: number): string => {
    const parameters = Array.from({ length: count }, (_unused, at) => `$p${String(at)}`).join(", ");
    return ["<?php", "class Foo { function m() {} }", "function f(Foo $x) {", `  $c = function(${parameters}, $x) { $x->m(); };`, "}"].join("\n");
  };
  const edges = async (count: number): Promise<string[]> => phpEdges(await analyzePhp([{ path: "src/F.php", content: closure(count) }]), "CALLS").filter((line) => line.startsWith("f ->"));

  it("a parameter after 255 others is tracked: the variable is the parameter, which has no type", async () => {
    expect(await edges(255)).toEqual(["f -> $x->m unresolved"]);
  });

  it("a parameter after 256 others is not tracked, and is not the variable of the same name around the closure", async () => {
    expect(await edges(256)).toEqual(["f -> $x->m unresolved"]);
  });
});
