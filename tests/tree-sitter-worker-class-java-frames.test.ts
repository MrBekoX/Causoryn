/**
 * Java: the scopes of a name and the declarations a source does not show. A type variable of a generic method or constructor is in scope in its whole
 * declaration, local classes included, and hides a package type, an imported type and a member type of the outer class (JLS 6.3, 6.4.1). A
 * single-static-import imports the accessible static members of the name only (JLS 7.5.3). An anonymous class inherits the member types of its
 * supertype, which hide a package type in its body (JLS 15.9.5, 8.5, 6.4.1). A record without a canonical or compact constructor has the implicit
 * canonical constructor (JLS 8.10.4). Every enum inherits the member types of `java.lang.Enum` (JLS 8.5; `EnumDesc` since Java 12).
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const calls = (response: Awaited<ReturnType<typeof java>>, caller: string): string[] =>
  edgeLines(response, "CALLS").filter((line) => line.startsWith(`${caller} ->`));

const PKG_T = "package p;\npublic class T {\n  public T() {}\n}\n";

describe("Java: the type variables of every enclosing declaration are in scope", () => {
  it("a type variable of a generic method hides the package type in its local class", async () => {
    const response = await java({
      "p/T.java": PKG_T,
      "p/Base.java": "package p;\npublic class Base {\n  public void put(T t) {}\n}\n",
      "p/Box.java": "package p;\npublic class Box {\n  <T> void m() {\n    class L extends Base {\n      public void put(T t) {}\n      void go() { put(new p.T()); }\n    }\n  }\n}\n",
    });
    expect(calls(response, "p.Box.m(p/Box.java).L.go").filter((line) => line.includes(".put "))).toEqual(["p.Box.m(p/Box.java).L.go -> p.Box.m(p/Box.java).L.put heuristic"]);
  });

  it("a type variable of a generic constructor hides the package type in its local class", async () => {
    const response = await java({
      "p/T.java": PKG_T,
      "p/Base.java": "package p;\npublic class Base {\n  public void put(T t) {}\n}\n",
      "p/Box.java": "package p;\npublic class Box {\n  <T> Box() {\n    class L extends Base {\n      public void put(T t) {}\n      void go() { put(new p.T()); }\n    }\n  }\n}\n",
    });
    expect(calls(response, "p.Box.Box(p/Box.java).L.go").filter((line) => line.includes(".put "))).toEqual(["p.Box.Box(p/Box.java).L.go -> p.Box.Box(p/Box.java).L.put heuristic"]);
  });

  it("a type variable of a generic method hides a member type of the outer class", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public void put(Box.K k) {}\n}\n",
      "p/Box.java": "package p;\npublic class Box {\n  static class K {\n    K() {}\n  }\n  <K> void m() {\n    class L extends Base {\n      public void put(K k) {}\n      void go() { put(new Box.K()); }\n    }\n  }\n}\n",
    });
    expect(calls(response, "p.Box.m(p/Box.java).L.go").filter((line) => line.includes(".put "))).toEqual(["p.Box.m(p/Box.java).L.go -> p.Box.m(p/Box.java).L.put heuristic"]);
  });

  it("a method without a type variable of the name keeps the signature rule", async () => {
    const response = await java({
      "p/T.java": PKG_T,
      "p/Base.java": "package p;\npublic class Base {\n  public void put(T t) {}\n}\n",
      "p/Box.java": "package p;\npublic class Box {\n  <U> void m() {\n    class L extends Base {\n      public void put(T t) {}\n      void go() { put(new T()); }\n    }\n  }\n}\n",
    });
    expect(calls(response, "p.Box.m(p/Box.java).L.go").filter((line) => line.includes(".put "))).toEqual(["p.Box.m(p/Box.java).L.go -> p.Box.m(p/Box.java).L.put verified"]);
  });

  it("a local class of a local class sees the type variable of the outer method", async () => {
    const response = await java({
      "p/T.java": PKG_T,
      "p/Base.java": "package p;\npublic class Base {\n  public void put(T t) {}\n}\n",
      "p/Box.java": "package p;\npublic class Box {\n  <T> void m() {\n    class L {\n      void n() {\n        class L2 extends Base {\n          public void put(T t) {}\n          void go() { put(new p.T()); }\n        }\n      }\n    }\n  }\n}\n",
    });
    const lines = calls(response, "p.Box.m(p/Box.java).L.n(p/Box.java).L2.go").filter((line) => line.includes(".put "));
    expect(lines.length).toBe(1);
    expect(lines[0]?.endsWith(" heuristic")).toBe(true);
  });
});

describe("Java: a single static import binds an accessible static member type only", () => {
  const files = (member: string): Record<string, string> => ({
    "q/A.java": `package q;\npublic class A {\n  public static int K = 1;\n  ${member}\n}\n`,
    "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
    "p/C.java": "package p;\nimport static q.A.K;\nclass C {\n  void go() { new K(); }\n}\n",
  });

  it("an inner (non-static) class is not imported", async () => {
    const response = await java(files("public class K {\n    public K() {}\n  }"));
    expect(calls(response, "p.C.go")).toEqual(["p.C.go -> p.K.K verified"]);
  });

  it("a private static class is not imported", async () => {
    const response = await java(files("private static class K {\n    K() {}\n  }"));
    expect(calls(response, "p.C.go")).toEqual(["p.C.go -> p.K.K verified"]);
  });

  it("a package-access static class of another package is not imported", async () => {
    const response = await java(files("static class K {\n    K() {}\n  }"));
    expect(calls(response, "p.C.go")).toEqual(["p.C.go -> p.K.K verified"]);
  });

  it("a public static class is imported", async () => {
    const response = await java(files("public static class K {\n    public K() {}\n  }"));
    expect(calls(response, "p.C.go")).toEqual(["p.C.go -> q.A.K.K verified"]);
  });

  it("a static member class of an interface is imported", async () => {
    const response = await java({
      "q/A.java": "package q;\npublic interface A {\n  class K {\n    public K() {}\n  }\n}\n",
      "p/C.java": "package p;\nimport static q.A.K;\nclass C {\n  void go() { new K(); }\n}\n",
    });
    expect(calls(response, "p.C.go")).toEqual(["p.C.go -> q.A.K.K verified"]);
  });
});

describe("Java: an anonymous class inherits member types", () => {
  it("new K() in the body of an anonymous class of a supertype with a member type K", async () => {
    const response = await java({
      "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
      "p/Base.java": "package p;\nclass Base {\n  static class K {\n    K() {}\n  }\n}\n",
      "p/A.java": "package p;\nclass A {\n  void m() {\n    Object o = new Base() {\n      void bar() { new K(); }\n    };\n  }\n}\n",
    });
    expect(calls(response, "p.A.m").filter((line) => line.includes("K.K"))).toEqual(["p.A.m -> p.K.K heuristic"]);
  });

  it("K.foo() in the body of an anonymous class", async () => {
    const response = await java({
      "p/K.java": "package p;\nclass K {\n  static void foo() {}\n}\n",
      "p/Base.java": "package p;\nclass Base {\n  static class K {\n    static void foo() {}\n  }\n}\n",
      "p/A.java": "package p;\nclass A {\n  void m() {\n    Object o = new Base() {\n      void bar() { K.foo(); }\n    };\n  }\n}\n",
    });
    expect(calls(response, "p.A.m").filter((line) => line.includes("K.foo"))).toEqual(["p.A.m -> p.K.foo heuristic"]);
  });

  it("a supertype outside the request may declare the member type", async () => {
    const response = await java({
      "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
      "p/A.java": "package p;\nclass A {\n  void m() {\n    Object o = new java.util.ArrayList<String>() {\n      void bar() { new K(); }\n    };\n  }\n}\n",
    });
    expect(calls(response, "p.A.m").filter((line) => line.includes("K.K"))).toEqual(["p.A.m -> p.K.K heuristic"]);
  });

  it("an anonymous class of a supertype without member types keeps the type proven", async () => {
    const response = await java({
      "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
      "p/Base.java": "package p;\nclass Base {\n  void hi() {}\n}\n",
      "p/A.java": "package p;\nclass A {\n  void m() {\n    Object o = new Base() {\n      void bar() { new K(); }\n    };\n  }\n}\n",
    });
    expect(calls(response, "p.A.m").filter((line) => line.includes("K.K"))).toEqual(["p.A.m -> p.K.K verified"]);
  });
});

describe("Java: a record has an implicit canonical constructor", () => {
  it("new Id(5L) binds the implicit canonical constructor, not a declared one of the same arity", async () => {
    const response = await java({
      "p/Id.java": "package p;\npublic record Id(long v) {\n  public Id(String s) { this(Long.parseLong(s)); }\n}\n",
      "p/C.java": "package p;\nclass C {\n  Id go() { return new Id(5L); }\n}\n",
    });
    expect(calls(response, "p.C.go").every((line) => !line.endsWith(" verified"))).toBe(true);
    expect(calls(response, "p.Id.Id").every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("a record that declares the canonical constructor binds it", async () => {
    const response = await java({
      "p/Id.java": "package p;\npublic record Id(long v) {\n  public Id(long v) { this.v = v; }\n}\n",
      "p/C.java": "package p;\nclass C {\n  Id go() { return new Id(5L); }\n}\n",
    });
    expect(calls(response, "p.C.go")).toEqual(["p.C.go -> p.Id.Id verified"]);
  });

  it("a record with a compact constructor binds it", async () => {
    const response = await java({
      "p/Id.java": "package p;\npublic record Id(long v) {\n  public Id {\n    if (v < 0) throw new IllegalArgumentException();\n  }\n}\n",
      "p/C.java": "package p;\nclass C {\n  Id go() { return new Id(5L); }\n}\n",
    });
    expect(calls(response, "p.C.go")).toEqual(["p.C.go -> p.Id.Id verified"]);
  });

  it("a constructor of another arity is still proven", async () => {
    const response = await java({
      "p/Id.java": "package p;\npublic record Id(long v) {\n  public Id() { this(0L); }\n}\n",
      "p/C.java": "package p;\nclass C {\n  Id go() { return new Id(); }\n}\n",
    });
    expect(calls(response, "p.C.go")).toEqual(["p.C.go -> p.Id.Id verified"]);
  });
});

describe("Java: an enum inherits the member types of java.lang.Enum", () => {
  it("EnumDesc in an enum is not the package type", async () => {
    const response = await java({
      "p/EnumDesc.java": "package p;\npublic class EnumDesc {\n  public EnumDesc() {}\n}\n",
      "p/I.java": "package p;\npublic interface I {\n  default void put(EnumDesc d) {}\n}\n",
      "p/E.java": "package p;\npublic enum E implements I {\n  X;\n  public void put(EnumDesc d) {}\n  void go() { put(new p.EnumDesc()); }\n}\n",
    });
    expect(calls(response, "p.E.go").filter((line) => line.includes(".put "))).toEqual(["p.E.go -> p.E.put heuristic"]);
  });

  it("a name that java.lang.Enum declares no member type of stays proven", async () => {
    const response = await java({
      "p/Key.java": "package p;\npublic class Key {\n  public Key() {}\n}\n",
      "p/I.java": "package p;\npublic interface I {\n  default void put(Key d) {}\n}\n",
      "p/E.java": "package p;\npublic enum E implements I {\n  X;\n  public void put(Key d) {}\n  void go() { put(new Key()); }\n}\n",
    });
    expect(calls(response, "p.E.go").filter((line) => line.includes(".put "))).toEqual(["p.E.go -> p.E.put verified"]);
  });

  it("an anonymous class inside an anonymous class reads the member types of its own supertype", async () => {
    const response = await java({
      "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
      "p/Base.java": "package p;\nclass Base {\n  static class K {\n    K() {}\n  }\n}\n",
      "p/Plain.java": "package p;\nclass Plain {\n  void hi() {}\n}\n",
      "p/A.java": "package p;\nclass A {\n  void m() {\n    Object o = new Plain() {\n      void bar() {\n        Object q = new Base() {\n          void baz() { new K(); }\n        };\n      }\n    };\n  }\n}\n",
    });
    expect(calls(response, "p.A.m").filter((line) => line.includes(".K "))).toEqual(["p.A.m -> p.K.K heuristic"]);
  });

  it("a local class in a method of an anonymous class is read past the anonymous supertype", async () => {
    const response = await java({
      "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
      "p/Base.java": "package p;\nclass Base {\n  static class K {\n    K() {}\n  }\n}\n",
      "p/A.java": "package p;\nclass A {\n  void m() {\n    Object o = new Base() {\n      void bar() {\n        class L {\n          void go() { new K(); }\n        }\n      }\n    };\n  }\n}\n",
    });
    const lines = edgeLines(response, "CALLS").filter((line) => line.includes("p.K.K"));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => line.endsWith(" heuristic"))).toBe(true);
  });

  it("a static import on demand does not bring in a non-static member type", async () => {
    const response = await java({
      "q/A.java": "package q;\npublic class A {\n  public class K {\n    public K() {}\n  }\n}\n",
      "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
      "p/C.java": "package p;\nimport static q.A.*;\nclass C {\n  void go() { new K(); }\n}\n",
    });
    expect(calls(response, "p.C.go").filter((line) => line.includes(".K "))).toEqual(["p.C.go -> p.K.K verified"]);
  });
});
