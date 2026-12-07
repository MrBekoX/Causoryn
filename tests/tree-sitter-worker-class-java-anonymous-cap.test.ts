/**
 * Java: a type name read where an anonymous class body encloses the reader is open (never proves a call, an INHERITS edge or an obscuring decision) unless every
 * anonymous body around it passes three checks. The supertype of the body, written at the creation, resolves with the normal lookup to a type of the request whose
 * supertype graph is closed; no other declaration of that name exists anywhere in the file (a local class, a member type, a type variable); and the member types and the
 * fields that supertype declares or inherits have no name of the one that is read (JLS 6.3, 6.4.1, 6.4.2, 6.5.2, 8.5, 15.9.5).
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

type Response = Awaited<ReturnType<typeof analyzeJava>>;
type SourceFile = { path: string; content: string };

/** The CALLS lines of the method `caller` (a suffix of its name). */
function from(response: Response, caller: string): string[] {
  return edgeLines(response, "CALLS").filter((line) => line.includes(`${caller} ->`));
}

const capped = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => !line.endsWith(" verified"));
const proven = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => line.endsWith(" verified"));
const run = (source: string, ...others: readonly SourceFile[]): Promise<Response> => analyzeJava([...others, { path: "p/A.java", content: source }]);

const BASE = { path: "p/Base.java", content: "package p; class Base { }\n" };
const BASE2 = { path: "p/Base2.java", content: "package p; class Base2 { }\n" };
const BASE2_K = { path: "p/Base2.java", content: "package p; class Base2 { static class K { K() {} } }\n" };
const X_BASE2_K = { path: "p/X.java", content: "package p; class X { static class Base2 { static class K { K() {} } } }\n" };
const X_BASE2_FOO = { path: "p/X.java", content: "package p; class X { static class Base2 { void foo() {} } }\n" };
const X = { path: "p/X.java", content: "package p; class X { }\n" };

describe("a declaration of the supertype's name inside the anonymous body is not the supertype", () => {
  it("a local class of the name, declared in the body after the creation (f1)", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } new Base2() { void j() { class Base2 { } class L { void g() { new K(); } } } }; } }\n", BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("a member class of the anonymous body with the name of the supertype (f1b)", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } new Base2() { class Base2 { } void j() { class L { void g() { new K(); } } } }; } }\n", BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("control: no declaration of the name inside the body (f1c)", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }\n", BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("a type variable of another declaration in the file has the name of the supertype", async () => {
    const response = await run("package p; class A { <Base2> void n(Base2 b) { } void m() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }\n", BASE2);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("a local class of the name declared in another method of the file", async () => {
    const response = await run("package p; class A { void n() { class Base2 { } } void m() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }\n", BASE2);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("the head of a qualified supertype is declared again in the file", async () => {
    const response = await run(
      "package p; class A { void n() { class Outer { } } void m() { class K { K() {} } new Outer.In() { void j() { class L { void g() { new K(); } } } }; } }\n",
      { path: "p/Outer.java", content: "package p; class Outer { static class In { } }\n" },
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });
});

describe("the holder's member type or an anonymous body around the holder hides the local class", () => {
  it("a member class of the holder has the name of the supertype and an outer local class has it too (f2s)", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } class Base2 { } class M { class Base2 { static class K { K() {} } } void i() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } } }\n");
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("the holder is declared in an anonymous body whose supertype has the member class of that name (k2)", async () => {
    const response = await run(
      "package p; class A { void m() { class K { K() {} } class Base2 { } new X() { void h() { class M { void i() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } } }; } }\n",
      X_BASE2_K,
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("an anonymous body of a supertype outside the request holds the local class", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } new Runnable() { public void run() { class L { void g() { new K(); } } } }; } }\n");
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("a supertype whose own supertype is outside the request", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } new Mid() { void j() { class L { void g() { new K(); } } } }; } }\n", { path: "p/Mid.java", content: "package p; class Mid extends java.util.ArrayList<String> { }\n" });
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("a qualified creation, whose supertype is not written", async () => {
    const response = await run("package p; class A { class Inner { } void m() { class K { K() {} } new A().new Inner() { void j() { class L { void g() { new K(); } } } }; } }\n");
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("control: the local class is declared inside the body that the supertype is written for (it shadows what the body inherits)", async () => {
    const response = await run("package p; class A { void m() { new Base2() { void j() { class K { K() {} } class L { void g() { new K(); } } } }; } }\n", BASE2_K);
    expect(proven(from(response, "L.g"))).toBe(true);
  });

  it("two bodies: the supertype of the inner one is a member type of the outer supertype", async () => {
    const response = await run(
      "package p; class A { void m() { class K { K() {} } new X() { void h() { new Base2() { void j() { class L { void g() { new K(); } } } }; } }; } }\n",
      { path: "p/X.java", content: "package p; class X { static class Base2 { } }\n" },
      BASE2_K,
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("the member type is the field of an interface the supertype implements", async () => {
    const response = await run(
      "package p; class A { void m() { class K { static void s() {} } new Impl() { void j() { class L { void g() { K.s(); } } } }; } }\n",
      { path: "p/Impl.java", content: "package p; class Impl implements Consts { }\n" },
      { path: "p/Consts.java", content: "package p; interface Consts { Helper K = new Helper(); }\n" },
      { path: "p/Helper.java", content: "package p; class Helper { void s() {} }\n" },
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("control: closed supertypes, none has a member type or a field of the name", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } new Base() { void h() { new Base2() { void j() { class L { void g() { new K(); } } } }; } }; } }\n", BASE, BASE2);
    expect(proven(from(response, "L.g"))).toBe(true);
  });

  it("control: the supertype is a member class of the holder, declared once", async () => {
    const response = await run("package p; class A { static class Base { } void m() { class K { K() {} } new Base() { void j() { class L { void g() { new K(); } } } }; } }\n");
    expect(proven(from(response, "L.g"))).toBe(true);
  });

  it("control: a body that lies outside the scope of the local class", async () => {
    const response = await run("package p; class A { void m() { new Base2() { void h() { class K { K() {} } class L { void g() { new K(); } } } }; } }\n", BASE2_K);
    expect(proven(from(response, "L.g"))).toBe(true);
  });
});

describe("the header of a local class declared in an anonymous body is read past the supertype's member types", () => {
  it("the local class extends a name that the anonymous supertype declares as a member (k1)", async () => {
    const response = await run(
      "package p; class A { void m() { class Base2 { void foo() { } } new X() { void h() { class M extends Base2 { void g() { foo(); } } } }; } }\n",
      X_BASE2_FOO,
    );
    expect(capped(from(response, "M.g"))).toBe(true);
    expect(edgeLines(response, "INHERITS").filter((line) => line.includes("M ->")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("the local class implements a name that the anonymous supertype inherits", async () => {
    const response = await run(
      "package p; class A { void m() { class Base2 { } new Mid() { void h() { class M implements Base2 { } } }; } }\n",
      { path: "p/Mid.java", content: "package p; class Mid extends X { }\n" },
      X_BASE2_FOO,
    );
    expect(edgeLines(response, "IMPLEMENTS").filter((line) => line.includes("M ->")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("control: the anonymous supertype declares no member of that name", async () => {
    const response = await run("package p; class A { void m() { class Base2 { void foo() { } } new X() { void h() { class M extends Base2 { void g() { foo(); } } } }; } }\n", X);
    expect(proven(from(response, "M.g"))).toBe(true);
    expect(edgeLines(response, "INHERITS").filter((line) => line.includes("M ->")).every((line) => line.endsWith(" verified"))).toBe(true);
  });
});
