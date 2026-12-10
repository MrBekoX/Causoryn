/**
 * Java: a call is bound by the visibility and receiver rules of the language, not by every declaration
 * of the name. A private member is a member of its own class only (JLS 8.2), reachable inside the top-level
 * class body (JLS 6.6.1); a package-access member is inherited only inside its package; a static method of
 * an interface is never inherited (JLS 8.4.8, 9.4.1). A declaration that is not a candidate does not stop
 * the search, and a member found on an enclosing type beats every import (JLS 15.12.1, 6.4.1).
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

const SEVERAL = "several declarations of this name are visible; overriding is not modelled";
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

describe("Java: a static import brings in only the accessible static members of its type (JLS 7.5.3, 7.5.4, 6.6)", () => {
  const SEVERAL_MATCHES = "more than one declaration matches the name and argument count";
  const other = { path: "q/Other.java", content: "package q;\npublic class Other { public static void log() {} }\n" };
  const user = { path: "r/C.java", content: "package r;\nimport static p.Util.*;\nimport static q.Other.*;\nclass C { void go() { log(); } }\n" };

  it("does not take a private member of the first on-demand import, and binds the next import", async () => {
    const util = { path: "p/Util.java", content: "package p;\npublic class Util { private static void log() {} public static void run() { log(); } }\n" };
    for (const extra of MODES) {
      const response = await analyzeJava([util, other, user], extra);
      // An on-demand import is the nearest declaration only if no file that was not analyzed declares one nearer.
      expect(edgeLines(response, "CALLS").filter((line) => line.startsWith("r.C"))).toEqual([`r.C.go -> q.Other.log ${extra.incomplete === true ? "heuristic" : "verified"}`]);
    }
  });

  it("does not take a package-access member of another package", async () => {
    const util = { path: "p/Util.java", content: "package p;\npublic class Util { static void log() {} }\n" };
    expect(edgeLines(await analyzeJava([util, other, user]), "CALLS")).toEqual(["r.C.go -> q.Other.log verified"]);
  });

  it("does not take an instance member, because only static members are imported", async () => {
    const util = { path: "p/Util.java", content: "package p;\npublic class Util { public void log() {} }\n" };
    const caller = { path: "r/C.java", content: "package r;\nimport static p.Util.*;\nclass C { void go() { log(); } }\n" };
    expect(edgeLines(await analyzeJava([util, caller]), "CALLS")).toEqual(["r.C.go -> log unresolved"]);
  });

  it("imports an inherited static member", async () => {
    const files = [
      { path: "p/Base.java", content: "package p;\npublic class Base { public static void hi() {} }\n" },
      { path: "p/Sub.java", content: "package p;\npublic class Sub extends Base {}\n" },
      { path: "r/C.java", content: "package r;\nimport static p.Sub.*;\nclass C { void go() { hi(); } }\n" },
    ];
    for (const extra of MODES) expect(edgeLines(await analyzeJava(files, extra), "CALLS")).toEqual([`r.C.go -> p.Base.hi ${extra.incomplete === true ? "heuristic" : "verified"}`]);
  });

  it("does not prove either member when two on-demand imports both supply an accessible one", async () => {
    const util = { path: "p/Util.java", content: "package p;\npublic class Util { public static void log() {} }\n" };
    const response = await analyzeJava([util, other, user]);
    expect(edgeLines(response, "CALLS")).toEqual(["r.C.go -> p.Util.log heuristic", "r.C.go -> q.Other.log heuristic"]);
    expect(reasons(response)).toEqual([SEVERAL_MATCHES, SEVERAL_MATCHES]);
  });

  it("does not bind a single static import of a private member, and leaves the call to the import outside the request", async () => {
    const util = { path: "p/Util.java", content: "package p;\npublic class Util { private static void log() {} }\n" };
    const caller = { path: "r/C.java", content: "package r;\nimport static p.Util.log;\nclass C { void go() { log(); } }\n" };
    expect(edgeLines(await analyzeJava([util, caller]), "CALLS")).toEqual(["r.C.go -> p.Util.log heuristic"]);
  });
});

describe("Java: the implicit members of an enum and of a record bind before an outer member (JLS 8.9.3, 8.10.3, 15.12.1)", () => {
  const lines = (response: Awaited<ReturnType<typeof analyzeJava>>, from: string): string[] => edgeLines(response, "CALLS").filter((line) => line.startsWith(`${from} `));

  it("binds the implicit values() of an enum, not a method of the outer class with that name", async () => {
    const source = "package p;\nimport java.util.List;\nclass Config {\n  List<String> values() { return null; }\n  enum Mode { A, B; static Mode first() { return values()[0]; } }\n}\n";
    for (const extra of MODES) expect(lines(await analyzeJava([{ path: "p/Config.java", content: source }], extra), "p.Config.Mode.first")).toEqual(["p.Config.Mode.first -> values unresolved"]);
  });

  it("binds the name() that an enum inherits from java.lang.Enum", async () => {
    const source = "package p;\nclass Outer {\n  String name() { return \"\"; }\n  enum E { A; String label() { return name(); } }\n}\n";
    expect(lines(await analyzeJava([{ path: "p/Outer.java", content: source }]), "p.Outer.E.label")).toEqual(["p.Outer.E.label -> name unresolved"]);
  });

  it("binds the accessor of a record component, not a method of the outer class with that name", async () => {
    const source = "package p;\nclass Outer {\n  int x() { return 0; }\n  record P(int x) { int twice() { return 2 * x(); } }\n}\n";
    expect(lines(await analyzeJava([{ path: "p/Outer.java", content: source }]), "p.Outer.P.twice")).toEqual(["p.Outer.P.twice -> x unresolved"]);
  });

  it("binds a record accessor that the record declares itself to that declaration", async () => {
    const source = "package p;\nclass Outer {\n  int x() { return 0; }\n  record P(int x) { public int x() { return 1; } int twice() { return 2 * x(); } }\n}\n";
    expect(lines(await analyzeJava([{ path: "p/Outer.java", content: source }]), "p.Outer.P.twice")).toEqual(["p.Outer.P.twice -> p.Outer.P.x verified"]);
  });

  it("binds the implicit valueOf of an enum before a static import of that name", async () => {
    const files = [
      { path: "p/Util.java", content: "package p;\npublic class Util { public static int valueOf(String s) { return 0; } }\n" },
      { path: "p/E.java", content: "package p;\nimport static p.Util.valueOf;\nenum E { A; static E parse(String s) { return valueOf(s); } }\n" },
    ];
    expect(lines(await analyzeJava(files), "p.E.parse")).toEqual(["p.E.parse -> valueOf unresolved"]);
  });

  it("does not give a plain class the implicit members of an enum", async () => {
    const source = "package p;\nclass Outer {\n  int values() { return 0; }\n  class In { int run() { return values(); } }\n}\n";
    expect(lines(await analyzeJava([{ path: "p/Outer.java", content: source }]), "p.Outer.In.run")).toEqual(["p.Outer.In.run -> p.Outer.values verified"]);
  });
});
