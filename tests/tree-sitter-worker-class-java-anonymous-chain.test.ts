/**
 * Java: the member types that the supertype of an anonymous class declares or inherits are in scope in the whole body of the class, nearer than a local class of the
 * enclosing method and a type of the package (JLS 6.3, 6.4.1, 8.5, 15.9.5).
 * - Every anonymous body between the local class and the code counts, whatever named type holds the body: the list of the bodies that a type records is reset at every
 *   named type, so it is not a prefix of the list of a type that another named type holds.
 * - The supertype of an anonymous class is written where the creation stands, in the body of the type that holds it: that type's own member types come first, and a
 *   holder that is itself declared in an anonymous body is read the same way.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

type Response = Awaited<ReturnType<typeof analyzeJava>>;

/** The CALLS lines of the method `caller` (a suffix of its name). */
function from(response: Response, caller: string): string[] {
  return edgeLines(response, "CALLS").filter((line) => line.includes(`${caller} ->`));
}

const capped = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => !line.endsWith(" verified"));
const proven = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => line.endsWith(" verified"));

const BASE = { path: "p/Base.java", content: "package p; class Base { }\n" };
const BASE2_K = { path: "p/Base2.java", content: "package p; class Base2 { static class K { K() {} } }\n" };

describe("Java: an anonymous body held by another named type than the local class still hides it", () => {
  const run = (source: string, ...others: readonly { path: string; content: string }[]): Promise<Response> => analyzeJava([...others, { path: "p/A.java", content: source }]);

  it("the anonymous body is held by a local class declared after the local class (a1)", async () => {
    const response = await run("package p; class A { void m() { new Base() { void h() { class K { K() {} } class M { void i() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } } }; } }\n", BASE, BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("the anonymous body is held by the local class itself (a2)", async () => {
    const response = await run("package p; class A { void m() { new Base() { void h() { class K { K() {} void i() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } } }; } }\n", BASE, BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("the anonymous body is held by a member class of the local class", async () => {
    const response = await run("package p; class A { void m() { new Base() { void h() { class K { K() {} class N { void i() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } } } }; } }\n", BASE, BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("two holders deep: the bodies of both named types count", async () => {
    const response = await run(
      "package p; class A { void m() { new Base() { void h() { class K { K() {} } class M { void i() { new Base() { void h2() { class N { void k() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } } }; } } } }; } }\n",
      BASE,
      BASE2_K,
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("control: both bodies are held by the same named type (b7)", async () => {
    const response = await run("package p; class A { void m() { new Base() { void h() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }; } }\n", BASE, BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("control: no anonymous body around the local class (a3)", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } class M { void i() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } } }\n", BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("control: both bodies are written in a method of the same class and the supertype has no member type of that name", async () => {
    const response = await run("package p; class A { void m() { new Base() { void h() { class K { K() {} } new Base() { void j() { class L { void g() { new K(); } } } }; } }; } }\n", BASE);
    expect(proven(from(response, "L.g"))).toBe(true);
  });

  it("control: a body that lies outside the scope of the local class does not hide it", async () => {
    const response = await run(
      "package p; class A { void m() { new Base2() { void h() { class M { void i() { class K { K() {} } class L { void g() { new K(); } } } } } }; } }\n",
      BASE2_K,
    );
    expect(proven(from(response, "L.g"))).toBe(true);
  });

  it("the member type is a field of the supertype: the name of a call receiver (a4)", async () => {
    const response = await run(
      "package p; class A { void m() { new Base() { void h() { class K { static void s() {} } class M { void i() { new Base2() { void j() { class L { void g() { K.s(); } } } }; } } } }; } }\n",
      BASE,
      { path: "p/Helper.java", content: "package p; class Helper { void s() {} }\n" },
      { path: "p/Base2.java", content: "package p; class Base2 { Helper K = new Helper(); }\n" },
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("a member type that the supertype inherits from its own supertype", async () => {
    const response = await run(
      "package p; class A { void m() { new Base() { void h() { class K { K() {} } class M { void i() { new Mid() { void j() { class L { void g() { new K(); } } } }; } } } }; } }\n",
      BASE,
      { path: "p/Mid.java", content: "package p; class Mid extends Base2 { }\n" },
      BASE2_K,
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });
});

describe("Java: the supertype of an anonymous class is read in the body of the type that holds the creation", () => {
  const run = (source: string, ...others: readonly { path: string; content: string }[]): Promise<Response> => analyzeJava([...others, { path: "p/A.java", content: source }]);
  const BASE2_EMPTY = { path: "p/Base2.java", content: "package p; class Base2 { }\n" };

  it("a member class of the holder has the name of the supertype (d1)", async () => {
    const response = await run("package p; class A { static class Base2 { static class K { } } void m() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }\n", BASE2_EMPTY);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("a member class that the holder inherits has the name of the supertype", async () => {
    const response = await run(
      "package p; class A extends Holder { void m() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }\n",
      BASE2_EMPTY,
      { path: "p/Holder.java", content: "package p; class Holder { static class Base2 { static class K { } } }\n" },
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("the holder is declared in an anonymous body and has a member class of that name (c1)", async () => {
    const response = await run(
      "package p; class A { void m() { class K { K() {} } new Base() { void h() { class M { class Base2 { class K { } } void i() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } } }; } }\n",
      BASE,
      BASE2_EMPTY,
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("the holder is a member class of an anonymous body (c3)", async () => {
    const response = await run(
      "package p; class A { void m() { class K { K() {} } new Base() { class M { class Base2 { class K { } } void i() { new Base2() { void j() { class L { void g() { new K(); } } } }; } } }; } }\n",
      BASE,
      BASE2_EMPTY,
    );
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("a type variable of the holder has the name of the supertype", async () => {
    const response = await run("package p; class A<Base2> { void m() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }\n", BASE2_EMPTY);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("control: the holder has no member type of that name, the package type has none of the hidden name (d3)", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }\n", BASE2_EMPTY);
    expect(proven(from(response, "L.g"))).toBe(true);
  });

  it("control: the package type of that name has the member type (the holder has none)", async () => {
    const response = await run("package p; class A { void m() { class K { K() {} } new Base2() { void j() { class L { void g() { new K(); } } } }; } }\n", BASE2_K);
    expect(capped(from(response, "L.g"))).toBe(true);
  });

  it("control: the call is written directly in the anonymous body (d2)", async () => {
    const response = await run("package p; class A { static class Base2 { static class K { } } void m() { class K { K() {} } new Base2() { void j() { new K(); } }; } }\n", BASE2_EMPTY);
    expect(capped(from(response, "A.m").filter((line) => line.includes("K.K")))).toBe(true);
  });
});
