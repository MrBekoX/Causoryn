/**
 * Java: the variables that a name read in a local class can be, and the fields that a class around the call may inherit.
 * - The scope of a local variable, a parameter, a lambda, catch, loop or pattern variable includes the bodies of the local classes declared after it, and the
 *   local class may use it (JLS 6.3, 8.1.3). A name that is a variable and a type is read as the variable (JLS 6.4.2, 6.5.2), so `K.s()` in such a body calls
 *   a method of the type of the variable, never the static method of a type `K`.
 * - A class around the call whose supertype is outside the request may inherit a field of the name, which obscures a type of the name wherever the type comes
 *   from, also a member type that the class itself declares (javac `Resolve.findIdent` looks for a variable before a type).
 * The same names in a body that holds no such variable stay proven, and so do the classes whose supertypes are all in the request.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

type Response = Awaited<ReturnType<typeof analyzeJava>>;

const java = (files: Record<string, string>): Promise<Response> => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
/** Every edge that reaches the static method of the type `K` or of its member `K.J`. */
const toK = (response: Response): string[] => edgeLines(response, "CALLS").filter((line) => /-> p\.K(\.J)?\.s /u.test(line));
const noProof = (lines: readonly string[]): boolean => lines.every((line) => !line.endsWith(" verified"));

const K = "package p;\nclass K {\n  static void s() {}\n  static class J { static void s() {} }\n}\n";
const HELPER = "package p;\nclass Helper {\n  void s() {}\n  Helper J = null;\n}\n";
const inA = (body: string, imports = ""): Record<string, string> => ({ "p/K.java": K, "p/Helper.java": HELPER, "p/A.java": `package p;\n${imports}class A {\n${body}\n}\n` });

describe("Java: a local class reads the variables of the bodies around it", () => {
  it("a parameter of the method", async () => {
    const response = await java(inA("  void m(Helper K) {\n    class L {\n      void g() { K.s(); }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("-> p.Helper.s"))).toEqual(["p.A.m(p/A.java).L.g -> p.Helper.s heuristic"]);
  });

  it("a local variable", async () => {
    const response = await java(inA("  void m() {\n    Helper K = new Helper();\n    class L {\n      void g() { K.s(); }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a lambda parameter", async () => {
    const response = await java(inA("  void m() {\n    Consumer<Helper> c = K -> {\n      class L {\n        void g() { K.s(); }\n      }\n    };\n  }", "import java.util.function.Consumer;\n"));
    expect(toK(response)).toEqual([]);
  });

  it("a local variable of a constructor", async () => {
    const response = await java(inA("  A() {\n    Helper K = new Helper();\n    class L {\n      void g() { K.s(); }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a local variable of an instance initializer", async () => {
    const response = await java(inA("  {\n    Helper K = new Helper();\n    class L {\n      void g() { K.s(); }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a variable of a for-each loop", async () => {
    const response = await java(inA("  void m(java.util.List<Helper> hs) {\n    for (Helper K : hs) {\n      class L {\n        void g() { K.s(); }\n      }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a catch parameter", async () => {
    const response = await java(inA("  void m() {\n    try { } catch (RuntimeException K) {\n      class L {\n        void g() { K.s(); }\n      }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a pattern variable", async () => {
    const response = await java(inA("  void m(Object o) {\n    if (o instanceof Helper K) {\n      class L {\n        void g() { K.s(); }\n      }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a constructor of the local class", async () => {
    const response = await java(inA("  void m(Helper K) {\n    class L {\n      L() { K.s(); }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("an anonymous class in a method of the local class", async () => {
    const response = await java(inA("  void m(Helper K) {\n    class L {\n      void g() {\n        new Object() { void h() { K.s(); } };\n      }\n    }\n  }"));
    expect(noProof(toK(response))).toBe(true);
  });

  it("a member class of the local class", async () => {
    const response = await java(inA("  void m(Helper K) {\n    class L {\n      class M {\n        void g() { K.s(); }\n      }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a local class in a method of a local class", async () => {
    const response = await java(inA("  void m(Helper K) {\n    class L {\n      void n() {\n        class L2 {\n          void g() { K.s(); }\n        }\n      }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a qualified chain that starts with the variable", async () => {
    const response = await java(inA("  void m(Helper K) {\n    class L {\n      void g() { K.J.s(); }\n    }\n  }"));
    expect(toK(response)).toEqual([]);
  });

  it("a lambda of a field initializer", async () => {
    const response = await java(inA("  Consumer<Helper> c = K -> {\n    class L {\n      void g() { K.s(); }\n    }\n  };", "import java.util.function.Consumer;\n"));
    expect(toK(response)).toEqual([]);
  });

  it("control: a parameter of another name leaves the type proven", async () => {
    const response = await java(inA("  void m(Helper other) {\n    class L {\n      void g() { K.s(); }\n    }\n  }"));
    expect(toK(response)).toEqual(["p.A.m(p/A.java).L.g -> p.K.s verified"]);
  });

  it("control: a variable of another method is not in scope", async () => {
    const response = await java(inA("  void m(Helper K) {\n  }\n  void n() {\n    class L {\n      void g() { K.s(); }\n    }\n  }"));
    expect(toK(response)).toEqual(["p.A.n(p/A.java).L.g -> p.K.s verified"]);
  });

  it("control: a call in the body itself, after the variable and the local class, is a call on the variable", async () => {
    const response = await java(inA("  void m() {\n    class L {\n      void g() { }\n    }\n    Helper K = null;\n    K.s();\n  }"));
    expect(toK(response)).toEqual([]);
  });
});

describe("Java: a class around the call that has a supertype outside the request may inherit a field of the name", () => {
  const OUTSIDE = (extra: Record<string, string> = {}): Record<string, string> => ({ ...extra });
  const nested = "  static class K { static void s() {} }\n";

  it("a class that extends a class outside the request", async () => {
    const response = await java(OUTSIDE({ "p/A.java": `package p;\nimport z.Ext;\nclass A extends Ext {\n${nested}  void a() { K.s(); }\n}\n` }));
    expect(noProof(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s")))).toBe(true);
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s"))).toEqual(["p.A.a -> p.A.K.s heuristic"]);
  });

  it("a class that implements an interface outside the request", async () => {
    const response = await java(OUTSIDE({ "p/A.java": `package p;\nclass A implements z.Consts {\n${nested}  void a() { K.s(); }\n}\n` }));
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s"))).toEqual(["p.A.a -> p.A.K.s heuristic"]);
  });

  it("a class whose superclass in the request extends a class outside it", async () => {
    const response = await java(OUTSIDE({ "p/A.java": `package p;\nclass A extends Base {\n${nested}  void a() { K.s(); }\n}\n`, "p/Base.java": "package p;\nclass Base extends z.Ext {\n}\n" }));
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s"))).toEqual(["p.A.a -> p.A.K.s heuristic"]);
  });

  it("an inner class of such a class", async () => {
    const response = await java(OUTSIDE({ "p/A.java": `package p;\nclass A extends z.Ext {\n${nested}  class In { void a() { K.s(); } }\n}\n` }));
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s"))).toEqual(["p.A.In.a -> p.A.K.s heuristic"]);
  });

  it("a local class of a method of such a class", async () => {
    const response = await java(OUTSIDE({ "p/A.java": "package p;\nclass A extends z.Ext {\n  void m() {\n    class K { static void s() {} }\n    K.s();\n  }\n}\n" }));
    expect(noProof(edgeLines(response, "CALLS").filter((line) => line.includes(".K.s")))).toBe(true);
  });

  it("a qualified chain through the member type", async () => {
    const response = await java(OUTSIDE({ "p/A.java": "package p;\nclass A extends z.Ext {\n  static class K { static class J { static void s() {} } }\n  void a() { K.J.s(); }\n}\n" }));
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.J.s"))).toEqual(["p.A.a -> p.A.K.J.s heuristic"]);
  });

  it("a class that implements an interface of the platform", async () => {
    const response = await java(OUTSIDE({ "p/A.java": `package p;\nclass A implements java.io.Serializable {\n${nested}  void a() { K.s(); }\n}\n` }));
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s"))).toEqual(["p.A.a -> p.A.K.s heuristic"]);
  });

  it("the outer class has the outside supertype and the inner class the call", async () => {
    const response = await java(OUTSIDE({ "p/A.java": `package p;\nclass A extends z.Ext {\n${nested}  static class In { void a() { K.s(); } }\n}\n` }));
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s"))).toEqual(["p.A.In.a -> p.A.K.s heuristic"]);
  });

  it("control: every supertype is in the request", async () => {
    const response = await java(OUTSIDE({ "p/A.java": `package p;\nclass A extends Base {\n${nested}  void a() { K.s(); }\n}\n`, "p/Base.java": "package p;\nclass Base {\n}\n" }));
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s"))).toEqual(["p.A.a -> p.A.K.s verified"]);
  });

  it("control: a class with no supertype", async () => {
    const response = await java(OUTSIDE({ "p/A.java": `package p;\nclass A {\n${nested}  void a() { K.s(); }\n}\n` }));
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("p.A.K.s"))).toEqual(["p.A.a -> p.A.K.s verified"]);
  });
});
