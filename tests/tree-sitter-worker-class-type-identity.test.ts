/**
 * Type-name identity. A name written in a class body is bound to a member type that the class DECLARES or INHERITS before the
 * package, an import or an outer scope (JLS 8.5, 6.3, 6.4.1); a supertype outside the request may declare a member type of the
 * name, so the answer is then "maybe" (the call is capped). A qualified name whose first segment may come from an on-demand import
 * outside the request is not shown to stand for itself (JLS 7.5.2). A member type of a local class that is declared where a local
 * type of the name is in scope hides it throughout the body of the local class (JLS 6.4.1, 6.3). The erasure of a type variable is
 * a type, not a name that a scope can bind again (JLS 4.6). A local type is named by the path of its file, so files of one name in
 * other modules do not share local types.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const kt = (files: Record<string, string>): Promise<KotlinResponse> => kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path, content })));
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const callsFrom = (response: Awaited<ReturnType<typeof java>>, caller: string): string[] => javaLines(response, "CALLS").map(plain).filter((line) => line.startsWith(`${caller} ->`)).sort();

describe("Java: a member type that a class inherits hides the package type and the import (JLS 8.5, 6.4.1)", () => {
  const KEY = "package p;\npublic class Key {}\n";
  const HAS_KEY = "package p;\npublic interface HasKey {\n  class Key {}\n}\n";
  const BASE = "package p;\npublic class Base {\n  public void put(Key k) {}\n}\n";

  it("(a) Sub.put(HasKey.Key) is an overload of Base.put(p.Key), not an override", async () => {
    const response = await java({
      "p/Key.java": KEY,
      "p/HasKey.java": HAS_KEY,
      "p/Base.java": BASE,
      "p/Sub.java": "package p;\npublic class Sub extends Base implements HasKey {\n  public void put(Key k) {}\n  void go() { put(new p.Key()); }\n}\n",
    });
    expect(callsFrom(response, "p.Sub.go").filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("(b) the same with an import of the name in both files", async () => {
    const response = await java({
      "x/Key.java": "package x;\npublic class Key {}\n",
      "p/HasKey.java": HAS_KEY,
      "p/Base.java": "package p;\nimport x.Key;\npublic class Base {\n  public void put(Key k) {}\n}\n",
      "p/Sub.java": "package p;\nimport x.Key;\npublic class Sub extends Base implements HasKey {\n  public void put(Key k) {}\n  void go() { put(new x.Key()); }\n}\n",
    });
    expect(callsFrom(response, "p.Sub.go").filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("(c) new Key() constructs the inherited member type, not the type of the package", async () => {
    const response = await java({
      "p/Key.java": KEY,
      "p/HasKey.java": HAS_KEY,
      "p/Sub.java": "package p;\npublic class Sub implements HasKey {\n  void go() { new Key(); }\n}\n",
    });
    expect(callsFrom(response, "p.Sub.go")).toEqual(["p.Sub.go -> p.HasKey.Key verified"]);
  });

  it("(d) a supertype outside the request may declare the member type, so the call is capped", async () => {
    const response = await java({
      "p/Key.java": KEY,
      "p/Base.java": BASE,
      "p/Outer.java": "package p;\npublic class Outer extends org.lib.Thing {\n  class Sub extends Base {\n    public void put(Key k) {}\n    void go() { put(null); }\n  }\n}\n",
    });
    expect(callsFrom(response, "p.Outer.Sub.go").filter((line) => line.includes(".put "))).toEqual(["p.Outer.Sub.go -> p.Outer.Sub.put heuristic"]);
  });

  it("(d) new Key() in a class with a supertype outside the request is capped", async () => {
    const response = await java({
      "p/Key.java": KEY,
      "p/Sub.java": "package p;\npublic class Sub extends org.lib.Thing {\n  void go() { new Key(); }\n}\n",
    });
    expect(callsFrom(response, "p.Sub.go")).toEqual(["p.Sub.go -> p.Key heuristic"]);
  });

  it("control: a member type that the superclass declares is the one both sides name, so the override is proven", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base {\n  public static class Key {}\n  public void put(Key k) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  public void put(Key k) {}\n  void go() { put(null); }\n}\n",
    });
    expect(callsFrom(response, "p.Sub.go").filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put verified"]);
  });

  it("control: a private member type is not inherited", async () => {
    const response = await java({
      "p/Key.java": KEY,
      "p/Base.java": "package p;\npublic class Base {\n  private static class Key {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  void go() { new Key(); }\n}\n",
    });
    expect(callsFrom(response, "p.Sub.go")).toEqual(["p.Sub.go -> p.Key verified"]);
  });

  it("control: a class whose supertypes are all in the request and declare no such member type keeps the package type proven", async () => {
    const response = await java({
      "p/Key.java": KEY,
      "p/Base.java": "package p;\npublic class Base {}\n",
      "p/Sub.java": "package p;\npublic class Sub extends Base {\n  void go() { new Key(); }\n}\n",
    });
    expect(callsFrom(response, "p.Sub.go")).toEqual(["p.Sub.go -> p.Key verified"]);
  });
});

describe("Java: a qualified name whose first segment may come from an on-demand import outside the request (JLS 7.5.2)", () => {
  it("Map.Entry with different on-demand imports is not one type", async () => {
    const response = await java({
      "a/Base.java": "package a;\nimport java.util.*;\npublic class Base {\n  public void put(Map.Entry e) {}\n}\n",
      "b/Sub.java": "package b;\nimport c.*;\npublic class Sub extends a.Base {\n  public void put(Map.Entry e) {}\n  void go(java.util.Map.Entry x) { put(x); }\n}\n",
    });
    expect(callsFrom(response, "b.Sub.go").filter((line) => line.includes(".put "))).toEqual(["b.Sub.go -> b.Sub.put heuristic"]);
  });

  it("control: a fully qualified name stands for itself", async () => {
    const response = await java({
      "a/Base.java": "package a;\npublic class Base {\n  public void put(java.util.Map.Entry e) {}\n}\n",
      "b/Sub.java": "package b;\npublic class Sub extends a.Base {\n  public void put(java.util.Map.Entry e) {}\n  void go(java.util.Map.Entry x) { put(x); }\n}\n",
    });
    expect(callsFrom(response, "b.Sub.go").filter((line) => line.includes(".put "))).toEqual(["b.Sub.go -> b.Sub.put verified"]);
  });

  it("control: a qualified name of a java.lang type is one type on both sides", async () => {
    const response = await java({
      "a/Base.java": "package a;\npublic class Base {\n  public void put(Thread.State s) {}\n}\n",
      "b/Sub.java": "package b;\npublic class Sub extends a.Base {\n  public void put(Thread.State s) {}\n  void go() { put(null); }\n}\n",
    });
    expect(callsFrom(response, "b.Sub.go").filter((line) => line.includes(".put "))).toEqual(["b.Sub.go -> b.Sub.put verified"]);
  });
});

describe("Java: a member type of a local class hides the local type of the same name in its body (JLS 6.4.1, 6.3)", () => {
  it("(a) the heritage clause of a member class names the member type of the local class", async () => {
    const response = await java({
      "p/A.java": "package p;\nclass A {\n  void m() {\n    class K { void hi() {} }\n    class L {\n      class K { void hi() {} }\n      class In extends K { void r() { hi(); } }\n    }\n  }\n}\n",
    });
    expect(callsFrom(response, "p.A.m.L.In.r")).toEqual(["p.A.m.L.In.r -> p.A.m.L.K.hi verified"]);
  });

  it("(b) new K() in the local class constructs its member type", async () => {
    const response = await java({
      "p/A.java": "package p;\nclass A {\n  void m() {\n    class K {}\n    class L {\n      class K {}\n      void q() { new K(); }\n    }\n  }\n}\n",
    });
    expect(callsFrom(response, "p.A.m.L.q")).toEqual(["p.A.m.L.q -> p.A.m.L.K verified"]);
  });

  it("(c) put(K) of the local class is an overload of the inherited put(K of the outer local class)", async () => {
    const response = await java({
      "p/A.java":
        "package p;\nclass A {\n  void m() {\n    class K {}\n    class Base { K f; void put(K k) {} }\n    class L extends Base {\n      class K {}\n      void put(K k) {}\n      void q() { put(f); }\n    }\n  }\n}\n",
    });
    expect(callsFrom(response, "p.A.m.L.q").filter((line) => line.includes(".put "))).toEqual(["p.A.m.L.q -> p.A.m.L.put heuristic"]);
  });

  it("control: a local type still hides a member type of the class that holds the method", async () => {
    const response = await java({
      "p/A.java": "package p;\nclass A {\n  class K {}\n  void m() {\n    class K {}\n    new K();\n  }\n}\n",
    });
    expect(callsFrom(response, "p.A.m")).toEqual(["p.A.m -> p.A.m.K verified"]);
  });
});

describe("Java: the erasure of a type variable is a type, not a name to bind again (JLS 4.6)", () => {
  it("a member class named Object does not make put(Object) the erasure of put(T)", async () => {
    const response = await java({
      "p/Base.java":
        "package p;\npublic class Base<T> {\n  public static class Object {}\n  public void put(T t) {}\n  public static class Sub extends Base<String> {\n    public void put(Object o) {}\n    void go() { put(\"x\"); }\n  }\n}\n",
    });
    expect(callsFrom(response, "p.Base.Sub.go").filter((line) => line.includes(".put "))).toEqual(["p.Base.Sub.go -> p.Base.Sub.put heuristic"]);
  });

  it("control: put(T) of a generic subclass and put(Object) written as java.lang.Object are the same signature", async () => {
    const response = await java({
      "p/Base.java": "package p;\npublic class Base<T> {\n  public void put(T t) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub<T> extends Base<T> {\n  public void put(T t) {}\n  void go(T t) { put(t); }\n}\n",
      "p/Sub2.java": "package p;\npublic class Sub2 extends Base<Object> {\n  public void put(Object t) {}\n  void go() { put(null); }\n}\n",
    });
    expect(callsFrom(response, "p.Sub.go").filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put verified"]);
    expect(callsFrom(response, "p.Sub2.go").filter((line) => line.includes(".put "))).toEqual(["p.Sub2.go -> p.Sub2.put verified"]);
  });
});

describe("Kotlin: a local type is named by the path of its file", () => {
  const A = "a/src/main/kotlin/p/Util.kt";
  const B = "b/src/main/kotlin/p/Util.kt";

  it("two files of one base name in two modules do not share a local class", async () => {
    const response = await kt({
      [A]: "package p\nfun log() {}\nfun make(): Any {\n    class L {\n        fun run() {\n            log()\n        }\n    }\n    return L()\n}\n",
      [B]: "package p\nfun make(x: Int): Any {\n    class L {\n        fun log() {}\n    }\n    return L()\n}\n",
    });
    const lines = kotlinLines(response, "CALLS").filter((line) => line.includes(".L.run ->"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("-> Function:p.log [verified]");
    expect(lines[0]).toContain(`p.make(${A}).L.run`);
  });

  it("the property initializer form of the same shape", async () => {
    const response = await kt({
      [A]: "package p\nfun log() {}\nval x = run {\n    class L {\n        fun run() {\n            log()\n        }\n    }\n    L()\n}\n",
      [B]: "package p\nval y = run {\n    class L {\n        fun log() {}\n    }\n    L()\n}\n",
    });
    const lines = kotlinLines(response, "CALLS").filter((line) => line.includes(".L.run ->"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("-> Function:p.log");
    expect(lines[0]).toContain(`(${A})`);
  });

  it("a class of one name in two source sets: the members of its local classes stay apart", async () => {
    const response = await kt({
      "core/src/jvmMain/kotlin/p/Platform.kt": "package p\nfun log() {}\nclass C {\n    fun f(): Any {\n        class L {\n            fun run() {\n                log()\n            }\n        }\n        return L()\n    }\n}\n",
      "core/src/jsMain/kotlin/p/Platform.kt": "package p\nclass C {\n    fun f(): Any {\n        class L {\n            fun log() {}\n        }\n        return L()\n    }\n}\n",
    });
    const lines = kotlinLines(response, "CALLS").filter((line) => line.includes(".L.run ->"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("-> Function:p.log");
  });
});

describe("Java: a local type is named by the path of its file", () => {
  it("a class of one name in two modules: the local classes of its methods stay apart", async () => {
    const response = await java({
      "a/src/main/java/p/C.java": "package p;\npublic class C {\n  void helper() {}\n  Object f() {\n    class L { void run() { helper(); } }\n    return new L();\n  }\n}\n",
      "b/src/main/java/p/C.java": "package p;\npublic class C {\n  Object f() {\n    class L { void helper() {} }\n    return new L();\n  }\n}\n",
    });
    const lines = javaLines(response, "CALLS").filter((line) => line.includes(".L.run ->"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("-> p.C.helper");
    expect(lines[0]).not.toContain("L.helper");
  });
});
