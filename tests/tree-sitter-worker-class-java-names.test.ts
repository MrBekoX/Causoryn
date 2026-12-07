/**
 * Java: what a simple name stands for (JLS 6.4.2, 6.5.2, 7.5.2, 7.5.4).
 * - A simple name that a variable in scope declares is an expression name, and the variable obscures a type of the same name: a field the class inherits (a
 *   class field or an interface constant), a field a static import brings in, the parameter of a lambda (inferred or typed), a variable of a type pattern and
 *   of a record pattern.
 * - An import on demand brings in only the types that are accessible from the importing file, and a static import on demand only the static members that are
 *   accessible (a member type that is not static, a private one, or one of package access in another package is not imported), so such a type never hides
 *   `java.lang` or another on-demand import.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

type Response = Awaited<ReturnType<typeof analyzeJava>>;

const java = (...files: readonly (readonly [string, string])[]): Promise<Response> => analyzeJava(files.map(([path, content]) => ({ path, content })));
const calls = (response: Response): string[] => edgeLines(response, "CALLS");
const verifiedTo = (response: Response, target: string): boolean => calls(response).some((line) => line.endsWith(` -> ${target} verified`));
const mentions = (response: Response, text: string): boolean => calls(response).some((line) => line.includes(text));

describe("Java: a field that is in scope obscures a type of the same name", () => {
  const K = ["p/K.java", "package p; class K { static void s() {} }"] as const;
  const HELPER = ["p/Helper.java", "package p; class Helper { void s() {} }"] as const;

  it("a field of a superclass", async () => {
    const response = await java(K, HELPER, ["p/Base.java", "package p; class Base { Helper K = new Helper(); }"], ["p/A.java", "package p; class A extends Base { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(false);
  });

  it("a field that an enclosing class inherits", async () => {
    const response = await java(K, HELPER, ["p/Base.java", "package p; class Base { Helper K = new Helper(); }"], ["p/Outer.java", "package p; class Outer extends Base { class In { void a() { K.s(); } } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(false);
  });

  it("a constant of an interface", async () => {
    const response = await java(K, HELPER, ["p/I.java", "package p; interface I { Helper K = new Helper(); }"], ["p/A.java", "package p; class A implements I { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(false);
  });

  it("a field that a subclass inherits through two classes", async () => {
    const response = await java(K, HELPER, ["p/Base.java", "package p; class Base { Helper K = new Helper(); }"], ["p/Mid.java", "package p; class Mid extends Base { }"], ["p/A.java", "package p; class A extends Mid { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(false);
  });

  it("a field that the superclass of an anonymous class declares", async () => {
    const response = await java(K, HELPER, ["p/Base.java", "package p; class Base { Helper K = new Helper(); }"], ["p/A.java", "package p; class A { void m() { new Base() { void a() { K.s(); } }; } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(false);
  });

  it("a constant of an enum", async () => {
    const response = await java(K, ["p/A.java", "package p; class A { enum E { K; void s() {} void a() { K.s(); } } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(false);
  });

  it("a field brought in by a single static import", async () => {
    const response = await java(K, ["q/Helper.java", "package q; public class Helper { public void s() {} }"], ["q/Consts.java", "package q; public class Consts { public static final Helper K = new Helper(); }"], ["p/A.java", "package p; import static q.Consts.K; class A { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(false);
  });

  it("a field brought in by a static import on demand, over a type that a single import brings in", async () => {
    const response = await java(["q/Helper.java", "package q; public class Helper { public void s() {} }"], ["q/Consts.java", "package q; public class Consts { public static final Helper K = new Helper(); }"], ["r/K.java", "package r; public class K { public static void s() {} }"], ["p/A.java", "package p; import static q.Consts.*; import r.K; class A { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "r.K.s")).toBe(false);
  });

  it("a field that a static import on demand of a class outside the request may bring", async () => {
    const response = await java(K, ["p/A.java", "package p; import static org.lib.Consts.*; class A { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(false);
  });

  it("a private field of the superclass is not inherited, so the type binds (control)", async () => {
    const response = await java(K, HELPER, ["p/Base.java", "package p; class Base { private Helper K = new Helper(); }"], ["p/A.java", "package p; class A extends Base { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(true);
  });

  it("a field of a class that is not a supertype does not obscure (control)", async () => {
    const response = await java(K, HELPER, ["p/Other.java", "package p; class Other { Helper K = new Helper(); }"], ["p/A.java", "package p; class A { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(true);
  });

  it("a single static import of a method of the name does not obscure a type (control)", async () => {
    const response = await java(K, ["q/Consts.java", "package q; public class Consts { public static void K() {} }"], ["p/A.java", "package p; import static q.Consts.K; class A { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(true);
  });

  it("a static import on demand of a class of the request that has no field of the name (control)", async () => {
    const response = await java(K, ["q/Consts.java", "package q; public class Consts { public static void other() {} }"], ["p/A.java", "package p; import static q.Consts.*; class A { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(true);
  });

  it("an import that is not static does not bring in a field (control)", async () => {
    const response = await java(K, ["q/Consts.java", "package q; public class Consts { public static final Object K = null; }"], ["p/A.java", "package p; import q.Consts; class A { void a() { K.s(); } }"]);
    expect(verifiedTo(response, "p.K.s")).toBe(true);
  });
});

describe("Java: the variables of lambdas and patterns obscure a type of the same name", () => {
  const K = ["p/K.java", "package p; class K { static void s() {} }"] as const;
  const HELPER = ["p/Helper.java", "package p; class Helper { void s() {} }"] as const;
  const use = (body: string): Promise<Response> => java(K, HELPER, ["p/Box.java", "package p; record Box(Helper h) {}"], ["p/A.java", `package p; import java.util.function.Consumer; import java.util.function.BiConsumer; class A { void m(Object o) { ${body} } }`]);

  it("an inferred lambda parameter", async () => {
    expect(verifiedTo(await use("Consumer<Helper> c = K -> K.s();"), "p.K.s")).toBe(false);
  });

  it("a parenthesized inferred lambda parameter", async () => {
    expect(verifiedTo(await use("Consumer<Helper> c = (K) -> K.s();"), "p.K.s")).toBe(false);
  });

  it("one of several inferred lambda parameters", async () => {
    expect(verifiedTo(await use("BiConsumer<Helper, Helper> c = (a, K) -> K.s();"), "p.K.s")).toBe(false);
  });

  it("a variable of a type pattern in a switch", async () => {
    expect(verifiedTo(await use("switch (o) { case Helper K -> K.s(); default -> {} }"), "p.K.s")).toBe(false);
  });

  it("a variable of a record pattern", async () => {
    expect(verifiedTo(await use("if (o instanceof Box(Helper K)) { K.s(); }"), "p.K.s")).toBe(false);
  });

  it("a variable of a nested record pattern", async () => {
    expect(verifiedTo(await use("if (o instanceof Box(Box(Helper K))) { K.s(); }"), "p.K.s")).toBe(false);
  });

  it("a variable of a record pattern in a switch", async () => {
    expect(verifiedTo(await use("switch (o) { case Box(Helper K) -> K.s(); default -> {} }"), "p.K.s")).toBe(false);
  });

  it("a typed lambda parameter (control: already read)", async () => {
    expect(verifiedTo(await use("Consumer<Helper> c = (Helper K) -> K.s();"), "p.K.s")).toBe(false);
  });

  it("a name that no lambda parameter declares binds the type (control)", async () => {
    expect(verifiedTo(await use("Consumer<Helper> c = h -> K.s();"), "p.K.s")).toBe(true);
  });
});

describe("Java: an import on demand brings in only what the importing file can reach", () => {
  it("a type of package access in another package is not imported and does not hide java.lang", async () => {
    const response = await java(["q/Thread.java", "package q; class Thread { Thread() {} static void sleep(long ms) {} }"], ["q/Pub.java", "package q; public class Pub { }"], ["p/C.java", "package p; import q.*; class C { void go() { new Thread(); Thread.sleep(1L); } }"]);
    expect(mentions(response, "q.Thread")).toBe(false);
  });

  it("a type of package access in another package is not imported over another on-demand import", async () => {
    const response = await java(["q/Node.java", "package q; class Node { Node() {} }"], ["q/Pub.java", "package q; public class Pub { }"], ["p/C.java", "package p; import q.*; import org.lib.*; class C { void go() { new Node(); } }"]);
    expect(mentions(response, "q.Node")).toBe(false);
  });

  it("a private member type is not imported by an import of the type on demand", async () => {
    const response = await java(["q/A.java", "package q; public class A { private static class Node { Node() {} } }"], ["p/C.java", "package p; import q.A.*; import org.lib.*; class C { void go() { new Node(); } }"]);
    expect(mentions(response, "q.A.Node")).toBe(false);
  });

  it("a private member type is not imported by a static import on demand", async () => {
    const response = await java(["q/A.java", "package q; public class A { private static class Node { Node() {} } public static void util() {} }"], ["p/C.java", "package p; import static q.A.*; import org.lib.*; class C { void go() { new Node(); } }"]);
    expect(mentions(response, "q.A.Node")).toBe(false);
  });

  it("a protected member type of another package is not imported by a static import on demand", async () => {
    const response = await java(["q/A.java", "package q; public class A { protected static class Node { public Node() {} } }"], ["p/C.java", "package p; import static q.A.*; import org.lib.*; class C { void go() { new Node(); } }"]);
    expect(mentions(response, "q.A.Node")).toBe(false);
  });

  it("a member type that is not static is not imported by a static import on demand", async () => {
    const response = await java(["q/A.java", "package q; public class A { public class Thread { public Thread() {} } public static void util() {} }"], ["p/C.java", "package p; import static q.A.*; class C { void go() { new Thread(); } }"]);
    expect(mentions(response, "q.A.Thread")).toBe(false);
  });

  it("a public member type of a type of package access is not imported", async () => {
    const response = await java(["q/Hidden.java", "package q; class Hidden { public static class Node { public Node() {} } }"], ["p/C.java", "package p; import q.Hidden.*; import org.lib.*; class C { void go() { new Node(); } }"]);
    expect(mentions(response, "q.Hidden.Node")).toBe(false);
  });

  it("a public type of another package is imported (control)", async () => {
    const response = await java(["q/Node.java", "package q; public class Node { public Node() {} }"], ["p/C.java", "package p; import q.*; class C { void go() { new Node(); } }"]);
    expect(verifiedTo(response, "q.Node.Node")).toBe(true);
  });

  it("a member type that is not static is imported by an import of the type on demand (control)", async () => {
    const response = await java(["q/A.java", "package q; public class A { public class Inner { public Inner() {} } }"], ["p/C.java", "package p; import q.A.*; class C { void go() { new Inner(); } }"]);
    expect(verifiedTo(response, "q.A.Inner.Inner")).toBe(true);
  });

  it("a public static member type is imported by a static import on demand (control)", async () => {
    const response = await java(["q/A.java", "package q; public class A { public static class Node { public Node() {} } }"], ["p/C.java", "package p; import static q.A.*; class C { void go() { new Node(); } }"]);
    expect(verifiedTo(response, "q.A.Node.Node")).toBe(true);
  });

  it("a type of package access of the package of the importing file is imported (control)", async () => {
    const response = await java(["p/Node.java", "package p; class Node { Node() {} }"], ["p/C.java", "package p; import p.*; class C { void go() { new Node(); } }"]);
    expect(verifiedTo(response, "p.Node.Node")).toBe(true);
  });

  it("a protected member type of the package of the importing file is imported (control)", async () => {
    const response = await java(["p/A.java", "package p; public class A { protected static class Node { public Node() {} } }"], ["p/C.java", "package p; import static p.A.*; class C { void go() { new Node(); } }"]);
    expect(verifiedTo(response, "p.A.Node.Node")).toBe(true);
  });
});
