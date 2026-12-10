/**
 * Java: records, the bodies of anonymous classes and qualified creation (JLS 8.10.3, 8.10.4, 6.3, 15.9.1, 15.9.5, 15.12.2.4).
 * - A record has an implicit accessor for every component, a variable arity one included, and an implicit canonical constructor that is variable arity when
 *   its last component is: it takes every number of arguments from one less than the components up, so a declared constructor that takes the arguments is
 *   not the only one a call may bind.
 * - The scope of a member of a class is the entire body of the class: the member types of an anonymous class body or of an enum constant body hide a type of
 *   the package from the code written before their declaration too.
 * - The supertype of an anonymous class is read where its `new` expression stands: inside the body of another anonymous class, the member types that
 *   class inherits are in scope there.
 * - In `primary.new Inner()` the name is a member type of the type of the primary; it is never looked up in the scope around the expression.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

type Response = Awaited<ReturnType<typeof analyzeJava>>;

const java = (...files: readonly (readonly [string, string])[]): Promise<Response> => analyzeJava(files.map(([path, content]) => ({ path, content })));
const from = (response: Response, caller: string): string[] => edgeLines(response, "CALLS").filter((line) => line.startsWith(`${caller} ->`));
const capped = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => !line.endsWith(" verified"));
/** True when a call is proven to the type `K` of the package `p` (its constructor or its static method). */
const bindsPackageK = (response: Response): boolean => edgeLines(response, "CALLS").some((line) => line.endsWith(" -> p.K.K verified") || line.endsWith(" -> p.K.s verified"));
const onlyVerified = (lines: readonly string[], target: string): boolean => lines.some((line) => line === target);

describe("Java: a record with a variable arity component", () => {
  it("a call that only the implicit canonical constructor takes is not proven to a declared constructor", async () => {
    const response = await java(["p/R.java", "package p; public record R(String... xs) { public R(int a, int b) { this(); } }"], ["p/C.java", "package p; class C { R go() { return new R(\"a\", \"b\"); } }"]);
    expect(capped(from(response, "p.C.go").filter((line) => line.includes("p.R.R")))).toBe(true);
  });

  it("this(...) with the arguments of the canonical constructor is no self call", async () => {
    const response = await java(["p/R.java", "package p; public record R(String... xs) { public R(int a, int b) { this(\"x\", \"y\"); } }"]);
    expect(from(response, "p.R.R").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("an arity below the component count is taken by the implicit canonical constructor too", async () => {
    const response = await java(["p/R.java", "package p; public record R(int n, String... xs) { public R(String s) { this(1); } }"], ["p/C.java", "package p; class C { R go() { return new R(1); } }"]);
    expect(capped(from(response, "p.C.go").filter((line) => line.includes("p.R.R")))).toBe(true);
  });

  it("a declared canonical constructor of variable arity takes the call (control)", async () => {
    const response = await java(["p/R.java", "package p; public record R(String... xs) { public R(String... xs) { this.xs = xs; } }"], ["p/C.java", "package p; class C { R go() { return new R(\"a\", \"b\"); } }"]);
    expect(from(response, "p.C.go").filter((line) => line.includes("p.R.R"))).toEqual(["p.C.go -> p.R.R verified"]);
  });

  it("a compact canonical constructor is the declaration of the node (control)", async () => {
    const response = await java(["p/R.java", "package p; public record R(String... xs) { public R { } public R(int a, int b) { this(); } }"], ["p/C.java", "package p; class C { R go() { return new R(\"a\", \"b\"); } }"]);
    expect(from(response, "p.C.go").filter((line) => line.includes("p.R.R"))).toEqual(["p.C.go -> p.R.R verified"]);
  });

  it("a record without a variable arity component keeps its exact arity (control)", async () => {
    const response = await java(["p/R.java", "package p; public record R(String a) { public R(int a, int b) { this(\"x\"); } }"], ["p/C.java", "package p; class C { R go() { return new R(1, 2); } }"]);
    expect(from(response, "p.C.go").filter((line) => line.includes("p.R.R"))).toEqual(["p.C.go -> p.R.R verified"]);
  });

  it("the overloads of a class are one node, so a variable arity constructor of a class stays proven (control)", async () => {
    const response = await java(["p/R.java", "package p; public class R { public R(String... xs) {} public R(int a, int b) { this(); } }"], ["p/C.java", "package p; class C { R go() { return new R(\"a\", \"b\"); } }"]);
    expect(from(response, "p.C.go").filter((line) => line.includes("p.R.R"))).toEqual(["p.C.go -> p.R.R verified"]);
  });
});

describe("Java: the implicit accessor of a variable arity record component", () => {
  it("is a member of the record, so it binds before a method of the enclosing class", async () => {
    const response = await java(["p/Outer.java", "package p; public class Outer { static void xs() {} record R(int... xs) { void go() { xs(); } } }"]);
    expect(from(response, "p.Outer.R.go").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("an accessor the record declares takes its place (control)", async () => {
    const response = await java(["p/Outer.java", "package p; public class Outer { static void xs() {} record R(int... xs) { public int[] xs() { return xs; } void go() { xs(); } } }"]);
    expect(from(response, "p.Outer.R.go")).toEqual(["p.Outer.R.go -> p.Outer.R.xs verified"]);
  });

  it("a plain component gives the same answer (control)", async () => {
    const response = await java(["p/Outer.java", "package p; public class Outer { static void xs() {} record R(int xs) { void go() { xs(); } } }"]);
    expect(from(response, "p.Outer.R.go").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("the component is a field of the record: its declared type types a receiver", async () => {
    const response = await java(["p/H.java", "package p; class H { void run() {} }"], ["p/R.java", "package p; record R(H... hs) { void go() { hs.run(); } }"]);
    expect(from(response, "p.R.go").filter((line) => line.endsWith(" verified"))).toEqual([]);
  });
});

describe("Java: the member types of an anonymous class body are in scope in the whole body", () => {
  const K = ["p/K.java", "package p; class K { K() {} static void s() {} }"] as const;
  const BASE = ["p/Base.java", "package p; class Base { }"] as const;

  it("a type declared after the creation that uses it", async () => {
    const response = await java(K, BASE, ["p/A.java", "package p; class A { void m() { new Base() { void a() { new K(); } class K { K() {} } }; } }"]);
    expect(bindsPackageK(response)).toBe(false);
  });

  it("a type declared after the static call that uses it", async () => {
    const response = await java(K, BASE, ["p/A.java", "package p; class A { void m() { new Base() { void a() { K.s(); } class K { K() {} static void s() {} } }; } }"]);
    expect(bindsPackageK(response)).toBe(false);
  });

  it("a type declared before the use is the type of the body (control)", async () => {
    const response = await java(K, BASE, ["p/A.java", "package p; class A { void m() { new Base() { class K { K() {} } void a() { new K(); } }; } }"]);
    expect(bindsPackageK(response)).toBe(false);
  });

  it("a type of an enum constant body, declared after the use", async () => {
    const response = await java(K, ["p/A.java", "package p; class A { enum Mode { ON { void a() { new K(); } class K { K() {} } }, OFF; void a() {} } }"]);
    expect(bindsPackageK(response)).toBe(false);
  });

  it("a type used by another type of the same body that is declared after it", async () => {
    const response = await java(K, ["p/A.java", "package p; class A { void m() { new Object() { class X { void g() { new K(); } } class K { K() {} } }; } }"]);
    expect(bindsPackageK(response)).toBe(false);
  });

  it("a member type of a second anonymous body does not hide the type outside it (control)", async () => {
    const response = await java(K, BASE, ["p/A.java", "package p; class A { void m() { new Base() { class K { K() {} } }; new Base() { void a() { new K(); } }; } }"]);
    expect(from(response, "p.A.m").some((line) => line === "p.A.m -> p.K.K verified")).toBe(true);
  });

  it("a local class of a method inside the body is visible after its declaration only (control)", async () => {
    const response = await java(K, BASE, ["p/A.java", "package p; class A { void m() { new Base() { void a() { new K(); class K { K() {} } } }; } }"]);
    expect(edgeLines(response, "CALLS").some((line) => line === "p.A.m -> p.K.K verified")).toBe(true);
  });
});

describe("Java: the supertype of an anonymous class is read where its creation stands", () => {
  const INNER = ["p/Inner.java", "package p; class Inner { Inner() {} }"] as const;
  const K = ["p/K.java", "package p; class K { K() {} static void s() {} }"] as const;
  const BASE = ["p/Base.java", "package p; class Base { static class Inner { static class K { K() {} static void s() {} } } }"] as const;

  it("a creation in the body of an anonymous class whose supertype declares the supertype of the inner one", async () => {
    const response = await java(INNER, K, BASE, ["p/A.java", "package p; class A { void m() { new Base() { void a() { new Inner() { void b() { new K(); } }; } }; } }"]);
    expect(from(response, "p.A.m").some((line) => line === "p.A.m -> p.K.K verified")).toBe(false);
  });

  it("the same for a static call", async () => {
    const response = await java(INNER, K, BASE, ["p/A.java", "package p; class A { void m() { new Base() { void a() { new Inner() { void b() { K.s(); } }; } }; } }"]);
    expect(from(response, "p.A.m").some((line) => line === "p.A.m -> p.K.s verified")).toBe(false);
  });

  it("a qualified creation with a body", async () => {
    const response = await java(["p/Outer.java", "package p; class Outer { class Inner { class K { K() {} } } }"], ["p/Inner.java", "package p; class Inner { }"], ["p/K.java", "package p; class K { K() {} }"], ["p/A.java", "package p; class A { void m(Outer o) { o.new Inner() { void b() { new K(); } }; } }"]);
    expect(from(response, "p.A.m").some((line) => line === "p.A.m -> p.K.K verified")).toBe(false);
  });

  it("a local class that extends a class with a member type, around an anonymous class", async () => {
    const response = await java(K, ["p/Base.java", "package p; class Base { static class K { K() {} } }"], ["p/A.java", "package p; class A { void m() { class L extends Base { void g() { new Object() { void h() { new K(); } }; } } } }"]);
    expect(from(response, "p.A.m(p/A.java).L.g").some((line) => line.endsWith("p.K.K verified"))).toBe(false);
  });

  it("an anonymous class around an anonymous class that have no member type of the name (control)", async () => {
    const response = await java(INNER, K, ["p/Base.java", "package p; class Base { }"], ["p/A.java", "package p; class A { void m() { new Base() { void a() { new Inner() { void b() { new K(); } }; } }; } }"]);
    expect(from(response, "p.A.m").filter((line) => line.includes("p.K.K"))).toEqual(["p.A.m -> p.K.K verified"]);
  });
});

describe("Java: a qualified class instance creation names a member type of its qualifier", () => {
  const OUTER = ["p/Outer.java", "package p; class Outer { class Inner { Inner() {} } }"] as const;
  const PACKAGE_INNER = ["p/Inner.java", "package p; class Inner { Inner() {} }"] as const;

  it("a variable of a declared type is the qualifier", async () => {
    const response = await java(OUTER, PACKAGE_INNER, ["p/A.java", "package p; class A { void m(Outer o) { o.new Inner(); } }"]);
    expect(from(response, "p.A.m").some((line) => line === "p.A.m -> p.Inner.Inner verified")).toBe(false);
    expect(from(response, "p.A.m").filter((line) => line.includes("p.Outer.Inner"))).toEqual(["p.A.m -> p.Outer.Inner.Inner heuristic"]);
  });

  it("a field of this is the qualifier", async () => {
    const response = await java(OUTER, PACKAGE_INNER, ["p/A.java", "package p; class A { Outer o = new Outer(); void m() { this.o.new Inner(); } }"]);
    expect(from(response, "p.A.m").some((line) => line === "p.A.m -> p.Inner.Inner verified")).toBe(false);
  });

  it("a qualifier that has no declared type binds nothing", async () => {
    const response = await java(OUTER, PACKAGE_INNER, ["p/A.java", "package p; class A { Outer make() { return null; } void m() { make().new Inner(); } }"]);
    expect(from(response, "p.A.m").some((line) => line === "p.A.m -> p.Inner.Inner verified")).toBe(false);
  });

  it("an inherited member type of the qualifier's type", async () => {
    const response = await java(["p/Base.java", "package p; class Base { class Inner { Inner() {} } }"], ["p/Outer.java", "package p; class Outer extends Base { }"], PACKAGE_INNER, ["p/A.java", "package p; class A { void m(Outer o) { o.new Inner(); } }"]);
    expect(from(response, "p.A.m").some((line) => line === "p.A.m -> p.Inner.Inner verified")).toBe(false);
  });

  it("this is the qualifier: the member type of the class around the call, never a type of the package", async () => {
    const response = await java(["p/Outer.java", "package p; class Outer { class Inner { Inner() {} } void make() { this.new Inner(); } }"], PACKAGE_INNER);
    expect(from(response, "p.Outer.make")).toEqual(["p.Outer.make -> p.Outer.Inner.Inner heuristic"]);
  });

  it("a plain creation still reads the name in the scope around it (control)", async () => {
    const response = await java(OUTER, PACKAGE_INNER, ["p/A.java", "package p; class A { void m() { new Inner(); } }"]);
    expect(onlyVerified(from(response, "p.A.m"), "p.A.m -> p.Inner.Inner verified")).toBe(true);
  });
});
