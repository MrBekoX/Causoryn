/**
 * Java: a call is bound by the visibility and receiver rules of the language, not by every declaration
 * of the name. A private member is a member of its own class only (JLS 8.2), reachable inside the top-level
 * class body (JLS 6.6.1); a package-access member is inherited only inside its package; a static method of
 * an interface is never inherited (JLS 8.4.8, 9.4.1). A declaration that is not a candidate does not stop
 * the search, and a member found on an enclosing type beats every import (JLS 15.12.1, 6.4.1).
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

const SEVERAL = "several declarations of this name are visible; overriding and visibility are not modelled";
const IMPLICIT = "every nearer receiver inherits a member of this name from Object or Any, which binds first";

const MODES: readonly Record<string, unknown>[] = [{}, { incomplete: true }];

function reasons(response: { edges: readonly { kind: string; ambiguity?: { reason: string } }[] }): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

describe("Java: a private member is not inherited, and an import it hid binds the call", () => {
  const privateB = { path: "p/B.java", content: "package p;\nclass B { private void foo() {} }\n" };

  it("does not bind a call to a private superclass method when a static import names the method", async () => {
    const files = [privateB, { path: "p/C.java", content: "package p;\nimport static org.lib.Util.foo;\nclass C extends B { void run() { foo(); } }\n" }];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(edgeLines(response, "CALLS")).toEqual(["p.C.run -> org.lib.Util.foo heuristic"]);
    }
  });

  it("binds the static import of the request, not the private superclass method", async () => {
    const files = [
      privateB,
      { path: "p/Util.java", content: "package p;\npublic class Util { public static void foo() {} }\n" },
      { path: "p/C.java", content: "package p;\nimport static p.Util.foo;\nclass C extends B { void run() { foo(); } }\n" },
    ];
    for (const extra of MODES) expect(edgeLines(await analyzeJava(files, extra), "CALLS")).toEqual(["p.C.run -> p.Util.foo verified"]);
  });

  it("leaves a call unresolved when the only declaration is a private method of the superclass", async () => {
    const files = [privateB, { path: "p/C.java", content: "package p;\nclass C extends B { void run() { foo(); } }\n" }];
    expect(edgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.C.run -> foo unresolved"]);
  });

  it("binds the default method of an interface when the private superclass method is not a candidate", async () => {
    const files = [privateB, { path: "p/I.java", content: "package p;\ninterface I { default void foo() {} }\n" }, { path: "p/C.java", content: "package p;\nclass C extends B implements I { void run() { foo(); } }\n" }];
    for (const extra of MODES) expect(edgeLines(await analyzeJava(files, extra), "CALLS")).toEqual(["p.C.run -> p.I.foo verified"]);
  });

  it("calls a private method from a nested class of the same top-level class", async () => {
    const files = [{ path: "p/Outer.java", content: "package p;\nclass Outer { private void foo() {} class In { void run() { foo(); } } }\n" }];
    expect(edgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.Outer.In.run -> p.Outer.foo verified"]);
  });

  it("does not call a private method of another top-level class on a typed receiver", async () => {
    const files = [privateB, { path: "p/C.java", content: "package p;\nclass C { void run(B b) { b.foo(); } }\n" }];
    expect(edgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.C.run -> b.foo unresolved"]);
  });
});

describe("Java: a package-access member is inherited only inside its package", () => {
  const base = { path: "p/B.java", content: "package p;\npublic class B { void foo() {} protected void bar() {} }\n" };

  it("does not inherit a package-access method in a subclass of another package", async () => {
    const files = [base, { path: "q/C.java", content: "package q;\nimport p.B;\nclass C extends B { void run() { foo(); } }\n" }];
    for (const extra of MODES) expect(edgeLines(await analyzeJava(files, extra), "CALLS")).toEqual(["q.C.run -> foo unresolved"]);
  });

  it("inherits a protected method in a subclass of another package", async () => {
    const files = [base, { path: "q/C.java", content: "package q;\nimport p.B;\nclass C extends B { void run() { bar(); } }\n" }];
    expect(edgeLines(await analyzeJava(files), "CALLS")).toEqual(["q.C.run -> p.B.bar verified"]);
  });

  it("inherits a package-access method in a subclass of the same package", async () => {
    const files = [base, { path: "p/C.java", content: "package p;\nclass C extends B { void run() { foo(); } }\n" }];
    for (const extra of MODES) expect(edgeLines(await analyzeJava(files, extra), "CALLS")).toEqual(["p.C.run -> p.B.foo verified"]);
  });
});

describe("Java: a static method of an interface is not inherited", () => {
  const iface = { path: "p/I.java", content: "package p;\ninterface I { static void foo() {} default void bar() { foo(); } }\n" };

  it("does not bind a call in an implementing class to the static interface method", async () => {
    const files = [iface, { path: "p/C.java", content: "package p;\nclass C implements I { void run() { foo(); } }\n" }];
    expect(edgeLines(await analyzeJava(files), "CALLS").filter((line) => line.startsWith("p.C.run"))).toEqual(["p.C.run -> foo unresolved"]);
  });

  it("binds a call inside the interface itself to its static method", async () => {
    expect(edgeLines(await analyzeJava([iface]), "CALLS")).toEqual(["p.I.bar -> p.I.foo verified"]);
  });

  it("binds the static import, not the static interface method, in an implementing class", async () => {
    const files = [
      iface,
      { path: "p/Util.java", content: "package p;\npublic class Util { public static void foo() {} }\n" },
      { path: "p/C.java", content: "package p;\nimport static p.Util.foo;\nclass C implements I { void run() { foo(); } }\n" },
    ];
    expect(edgeLines(await analyzeJava(files), "CALLS").filter((line) => line.startsWith("p.C.run"))).toEqual(["p.C.run -> p.Util.foo verified"]);
  });

  it("binds the method of the outer class in a nested class that implements the interface", async () => {
    const files = [
      { path: "p/I.java", content: "package p;\ninterface I { static void foo() {} }\n" },
      { path: "p/Outer.java", content: "package p;\nclass Outer { static void foo() {} class In implements I { void run() { foo(); } } }\n" },
    ];
    expect(edgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.Outer.In.run -> p.Outer.foo verified"]);
  });
});

describe("Java: a member of an enclosing type beats an import, and what is still not modelled caps it", () => {
  it("binds an inherited member of the class over a static import of the same name", async () => {
    const files = [
      { path: "p/B.java", content: "package p;\nclass B { public void foo() {} }\n" },
      { path: "p/Util.java", content: "package p;\npublic class Util { public static void foo() {} }\n" },
      { path: "p/C.java", content: "package p;\nimport static p.Util.foo;\nclass C extends B { void run() { foo(); } }\n" },
    ];
    for (const extra of MODES) expect(edgeLines(await analyzeJava(files, extra), "CALLS")).toEqual(["p.C.run -> p.B.foo verified"]);
  });

  it("still caps an inherited method that a sub-interface may override", async () => {
    const files = [
      { path: "p/J.java", content: "package p;\ninterface J { default void foo() {} }\n" },
      { path: "p/L.java", content: "package p;\ninterface L extends J { default void foo() {} }\n" },
      { path: "p/K.java", content: "package p;\ninterface K extends L {}\n" },
      { path: "p/C.java", content: "package p;\nclass C implements J, K { void run() { foo(); } }\n" },
    ];
    const response = await analyzeJava(files);
    expect(edgeLines(response, "CALLS")).toEqual(["p.C.run -> p.J.foo heuristic"]);
    expect(reasons(response)).toEqual([SEVERAL]);
  });

  it("caps a method of an outer class when every nearer class has the member of Object of that name", async () => {
    const files = [{ path: "p/Outer.java", content: "package p;\nclass Outer { public String toString() { return \"\"; } class In { void run() { toString(); } } }\n" }];
    const response = await analyzeJava(files);
    expect(edgeLines(response, "CALLS")).toEqual(["p.Outer.In.run -> p.Outer.toString heuristic"]);
    expect(reasons(response)).toEqual([IMPLICIT]);
  });
});
