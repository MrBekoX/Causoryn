/**
 * Java: a decision that turns a call `verified` is proven from what the worker models exactly, never from a spelling. The class has one
 * mechanism: the name of a type is bound by the scope that declares it, the head of a qualified name first and its tail as a member type of
 * what the head is bound to (JLS 6.4.1, 6.5.5.2), and two parameter types are the same type only when both are read, each in its own
 * scope, to the same type (JLS 4.6, 8.4.2). Each finding of the class is one test group: a bound or a type variable is not rewritten by its
 * name (a package type, a single-type import, a member type, a local class or a type variable shadows or is shadowed per scope), inherited
 * member types follow membership per direct supertype (JLS 8.5), a head that is bound stays bound whatever its tail is, and a
 * single-static-import of a member type binds before the types of the package and the imports on demand (JLS 7.5.3). The compile proof of
 * each scenario is javac; the controls keep their level.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));

/** The CALLS lines whose caller starts with `caller`, as `caller -> callee level`. */
async function calls(files: Record<string, string>, caller: string): Promise<string[]> {
  return javaLines(await java(files), "CALLS").filter((line) => line.startsWith(`${caller} ->`));
}

const NUMBER = "package p;\npublic class Number {}\n";
const BASE_NUMBER = "package q;\npublic class Base {\n  public void put(Number n) {}\n}\n";

describe("a bound or a type variable is not rewritten by its spelling (JLS 4.6, 6.4.1)", () => {
  it("a bound named Number is p.Number when the package declares it", async () => {
    const files = {
      "p/Number.java": NUMBER,
      "q/Base.java": BASE_NUMBER,
      "p/Sub.java": "package p;\npublic class Sub extends q.Base {\n  public <T extends Number> void put(T t) {}\n  void go() { put(Integer.valueOf(1)); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("a bound written p.Number is the package type", async () => {
    const files = {
      "p/Number.java": NUMBER,
      "q/Base.java": BASE_NUMBER,
      "p/Sub.java": "package p;\npublic class Sub extends q.Base {\n  public <T extends p.Number> void put(T t) {}\n  void go() { put(Integer.valueOf(1)); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("a bound named Number is the type a single-type import names", async () => {
    const files = {
      "q/Base.java": BASE_NUMBER,
      "p/Sub.java": "package p;\nimport x.Number;\npublic class Sub extends q.Base {\n  public <T extends Number> void put(T t) {}\n  void go() { put(Integer.valueOf(1)); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("a bound of a method type parameter named Number is the member type of the class", async () => {
    const files = {
      "q/Base.java": BASE_NUMBER,
      "p/Sub.java": "package p;\npublic class Sub extends q.Base {\n  static class Number {}\n  public <T extends Number> void put(T t) {}\n  void go() { put(Integer.valueOf(1)); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("a bound of a class type parameter named Number is the package type", async () => {
    const files = {
      "p/Number.java": NUMBER,
      "q/Base.java": BASE_NUMBER,
      "p/Sub.java": "package p;\npublic class Sub<T extends Number> extends q.Base {\n  public void put(T t) {}\n  void go() { put(Integer.valueOf(1)); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("control: a bound that no declaration or import binds is java.lang.Number in a complete request, so the override is proven", async () => {
    const files = {
      "q/Base.java": "package q;\npublic class Base {\n  public <T extends Number> void put(T t) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends q.Base {\n  @Override public <U extends Number> void put(U u) {}\n  void go() { put(Integer.valueOf(1)); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put verified"]);
  });

  it("control: a type variable with no bound is Object, and a type variable of the class is read where the class declares it", async () => {
    const files = {
      "q/Base.java":
        "package q;\npublic class Base<X> {\n  public <T> void a(T t) {}\n  public <T extends Comparable<T>> void b(T t) {}\n  public void c(X x) {}\n}\n",
      "p/Sub.java":
        "package p;\npublic class Sub<Y> extends q.Base<Y> {\n  @Override public <U> void a(U u) {}\n  @Override public <V extends Comparable<V>> void b(V v) {}\n  @Override public void c(Y y) {}\n  void go() { a(null); b(null); c(null); }\n}\n",
    };
    expect(await calls(files, "p.Sub.go")).toEqual(["p.Sub.go -> p.Sub.a verified", "p.Sub.go -> p.Sub.b verified", "p.Sub.go -> p.Sub.c verified"]);
  });

  it("a member type of an inner class shadows the type variable of the outer class", async () => {
    const files = {
      "p/Base.java": "package p;\npublic class Base {\n  public void put(Object o) {}\n}\n",
      "p/Box.java":
        "package p;\npublic class Box<T> {\n  public class Inner extends Base {\n    public class T {}\n    public void put(T t) {}\n    void go() { put(\"x\"); }\n  }\n}\n",
    };
    expect((await calls(files, "p.Box.Inner.go")).filter((line) => line.includes(".put "))).toEqual(["p.Box.Inner.go -> p.Box.Inner.put heuristic"]);
  });

  it("a local class shadows the type variable of the enclosing class", async () => {
    const files = {
      "p/Base.java": "package p;\npublic class Base {\n  public void put(Object o) {}\n}\n",
      "p/Box.java":
        "package p;\npublic class Box<T> {\n  void m() {\n    class T {}\n    class L extends Base {\n      public void put(T t) {}\n      void go() { put(\"x\"); }\n    }\n  }\n}\n",
    };
    const lines = javaLines(await java(files), "CALLS").filter((line) => line.includes("L.go") && line.includes(".put "));
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith(" heuristic")).toBe(true);
  });

  it("control: the type variable of the outer class is read as its bound where nothing shadows it", async () => {
    const files = {
      "p/Base.java": "package p;\npublic class Base<X> {\n  public void put(X x) {}\n}\n",
      "p/Box.java": "package p;\npublic class Box<T> {\n  public class Inner extends Base<T> {\n    @Override public void put(T t) {}\n    void go() { put(null); }\n  }\n}\n",
    };
    expect((await calls(files, "p.Box.Inner.go")).filter((line) => line.includes(".put "))).toEqual(["p.Box.Inner.go -> p.Box.Inner.put verified"]);
  });

  it("control: a type variable of the class comes before the member types the class inherits under its name", async () => {
    const files = {
      "p/Base.java": "package p;\npublic class Base<X> {\n  public static class T {}\n  public void put(X x) {}\n}\n",
      "p/Box.java": "package p;\npublic class Box<T> extends Base<T> {\n  @Override public void put(T t) {}\n  void go() { put(null); }\n}\n",
    };
    expect((await calls(files, "p.Box.go")).filter((line) => line.includes(".put "))).toEqual(["p.Box.go -> p.Box.put verified"]);
  });
});

describe("inherited member types follow membership per direct supertype (JLS 8.5)", () => {
  const types = {
    "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
    "p/Base.java": "package p;\nclass Base {\n  static class K {\n    K() {}\n  }\n}\n",
  };

  it("a private member type of an intermediate class hides the member type of its superclass and is not inherited", async () => {
    const files = {
      ...types,
      "p/Mid.java": "package p;\nclass Mid extends Base {\n  private static class K {\n    K() {}\n  }\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Mid {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "p.Sub.go")).toEqual(["p.Sub.go -> p.K.K verified"]);
  });

  it("the same hiding decides the identity of a parameter type", async () => {
    const files = {
      ...types,
      "p/Base.java": "package p;\nclass Base {\n  static class K {\n    K() {}\n  }\n  public void put(K k) {}\n}\n",
      "p/Mid.java": "package p;\nclass Mid extends Base {\n  private static class K {\n    K() {}\n  }\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Mid {\n  public void put(K k) {}\n  void go() { put(new Base.K()); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("control: an intermediate class that declares no member type of the name passes the superclass one on", async () => {
    const files = {
      ...types,
      "p/Mid.java": "package p;\nclass Mid extends Base {}\n",
      "p/Sub.java": "package p;\nclass Sub extends Mid {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "p.Sub.go")).toEqual(["p.Sub.go -> p.Base.K.K verified"]);
  });

  it("control: a member type of the intermediate class that is inherited hides the farther one", async () => {
    const files = {
      ...types,
      "p/Mid.java": "package p;\nclass Mid extends Base {\n  static class K {\n    K() {}\n  }\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends Mid {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "p.Sub.go")).toEqual(["p.Sub.go -> p.Mid.K.K verified"]);
  });

  it("a member type of the intermediate class from another package with package access is not inherited and still hides", async () => {
    const files = {
      ...types,
      "m/Mid.java": "package m;\npublic class Mid extends p.Base {\n  static class K {}\n}\n",
      "p/Sub.java": "package p;\nclass Sub extends m.Mid {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "p.Sub.go")).toEqual(["p.Sub.go -> p.K.K verified"]);
  });

  it("a member type found through an interface that an unseen class may also declare is not proven", async () => {
    const files = {
      ...types,
      "p/Sub.java": "package p;\nclass Sub extends Base implements z.Unseen {\n  void go() { new K(); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });
});

describe("a head that is bound stays bound, and its tail is a member type of it (JLS 6.5.5.2)", () => {
  it("a tail inherited by the type the head is bound to is that member, not one of a farther head", async () => {
    const files = {
      "p/K.java": "package p;\nclass K {\n  static class J {\n    J() {}\n  }\n}\n",
      "p/Base2.java": "package p;\nclass Base2 {\n  static class J {\n    J() {}\n  }\n}\n",
      "p/Outer.java": "package p;\nclass Outer {\n  static class K extends Base2 {}\n  void go() { new K.J(); }\n}\n",
    };
    expect(await calls(files, "p.Outer.go")).toEqual(["p.Outer.go -> p.Base2.J.J verified"]);
  });

  it("the same holds for a local class as the head", async () => {
    const files = {
      "p/K.java": "package p;\nclass K {\n  static class J {\n    J() {}\n  }\n}\n",
      "p/Base2.java": "package p;\nclass Base2 {\n  static class J {\n    J() {}\n  }\n}\n",
      "p/A.java": "package p;\nclass A {\n  void m() {\n    class K extends Base2 {}\n    new K.J();\n  }\n}\n",
    };
    expect(await calls(files, "p.A.m")).toEqual(["p.A.m -> p.Base2.J.J verified"]);
  });

  it("a package type shadows the import on demand as a head, and its inherited member type is the tail", async () => {
    const files = {
      "p/Base.java": "package p;\nclass Base {\n  static class Inner {\n    Inner() {}\n  }\n}\n",
      "p/Outer.java": "package p;\nclass Outer extends Base {}\n",
      "q/Outer.java": "package q;\npublic class Outer {\n  public static class Inner {\n    public Inner() {}\n  }\n}\n",
      "p/C.java": "package p;\nimport q.*;\nclass C {\n  void go() { new Outer.Inner(); }\n}\n",
    };
    expect(await calls(files, "p.C.go")).toEqual(["p.C.go -> p.Base.Inner.Inner verified"]);
  });

  it("a head that is bound to a type with an unseen supertype leaves the tail unknown", async () => {
    const files = {
      "p/K.java": "package p;\nclass K {\n  static class J {\n    J() {}\n  }\n}\n",
      "p/Outer.java": "package p;\nclass Outer {\n  static class K extends z.Unseen {}\n  void go() { new K.J(); }\n}\n",
    };
    expect((await calls(files, "p.Outer.go")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("control: a tail that the head declares itself is that member", async () => {
    const files = {
      "p/K.java": "package p;\nclass K {\n  static class J {\n    J() {}\n  }\n}\n",
      "p/Outer.java": "package p;\nclass Outer {\n  static class K {\n    static class J {\n      J() {}\n    }\n  }\n  void go() { new K.J(); }\n}\n",
    };
    expect(await calls(files, "p.Outer.go")).toEqual(["p.Outer.go -> p.Outer.K.J.J verified"]);
  });
});

describe("a single-static-import of a member type binds before the package and the imports on demand (JLS 7.5.3, 6.4.1)", () => {
  const pk = "package p;\nclass K {\n  K() {}\n  static class J {\n    J() {}\n  }\n}\n";
  const qa = "package q;\npublic class A {\n  public static class K {\n    public K() {}\n    public static class J {\n      public J() {}\n    }\n  }\n}\n";

  it("new K() is the imported member type", async () => {
    const files = { "p/K.java": pk, "q/A.java": qa, "p/C.java": "package p;\nimport static q.A.K;\nclass C {\n  void go() { new K(); }\n}\n" };
    expect(await calls(files, "p.C.go")).toEqual(["p.C.go -> q.A.K.K verified"]);
  });

  it("the tail of a qualified name is read in the imported member type", async () => {
    const files = { "p/K.java": pk, "q/A.java": qa, "p/C.java": "package p;\nimport static q.A.K;\nclass C {\n  void go() { new K.J(); }\n}\n" };
    expect(await calls(files, "p.C.go")).toEqual(["p.C.go -> q.A.K.J.J verified"]);
  });

  it("a parameter type that is the imported member type is not the package type", async () => {
    const files = {
      "p/K.java": pk,
      "q/A.java": qa,
      "p/Base.java": "package p;\npublic class Base {\n  public void put(K k) {}\n}\n",
      "p/Sub.java": "package p;\nimport static q.A.K;\npublic class Sub extends Base {\n  public void put(K k) {}\n  void go() { put(new p.K()); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("a single static import of a type outside the request is not proven to be the package type", async () => {
    const files = { "p/K.java": pk, "p/C.java": "package p;\nimport static z.Z.K;\nclass C {\n  void go() { new K(); }\n}\n" };
    expect((await calls(files, "p.C.go")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("control: without the import the package type binds, and an import on demand does not shadow it", async () => {
    const files = {
      "p/K.java": pk,
      "q/A.java": qa,
      "p/C.java": "package p;\nimport static q.A.*;\nclass C {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "p.C.go")).toEqual(["p.C.go -> p.K.K verified"]);
  });
});

describe("the scope rules that the mechanism relies on, each tried from another side (JLS 6.3, 6.4.1, 8.1.2, 8.5)", () => {
  it("a type variable of the method is nearer than a member type of the class", async () => {
    const files = {
      "q/Base.java": "package q;\npublic class Base {\n  public <X> void put(X x) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends q.Base {\n  static class T {}\n  @Override public <T> void put(T t) {}\n  void go() { put(null); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put verified"]);
  });

  it("a bound that names another type variable is read through it", async () => {
    const files = {
      "p/Number.java": NUMBER,
      "q/Base.java": "package q;\npublic class Base {\n  public void put(Number n) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub extends q.Base {\n  public <T extends U, U extends Number> void put(T t) {}\n  void go() { put(Integer.valueOf(1)); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put heuristic"]);
  });

  it("the member types of the class are not in scope in the bound of its own type parameter", async () => {
    const files = {
      "p/Base.java": "package p;\npublic class Base<X extends Number> {\n  public void put(X x) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub<T extends Number> extends Base<T> {\n  static class Number {}\n  @Override public void put(T t) {}\n  void go() { put(null); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put verified"]);
  });

  it("a type variable and an array of it are read to the erasure of the bound with the same dims", async () => {
    const files = {
      "q/Base.java": "package q;\npublic class Base {\n  public <X> void a(X[] x) {}\n  public <X extends Number> void b(X... x) {}\n}\n",
      "p/Sub.java":
        "package p;\npublic class Sub extends q.Base {\n  @Override public <T> void a(T[] t) {}\n  @Override public <U extends Number> void b(U... u) {}\n  void go() { a(null); b(); }\n}\n",
    };
    expect(await calls(files, "p.Sub.go")).toEqual(["p.Sub.go -> p.Sub.a verified", "p.Sub.go -> p.Sub.b verified"]);
  });

  it("a type variable named like a type of the package is the type variable", async () => {
    const files = {
      "p/Item.java": "package p;\npublic class Item {}\n",
      "p/Base.java": "package p;\npublic class Base<X> {\n  public void put(X x) {}\n}\n",
      "p/Sub.java": "package p;\npublic class Sub<Item> extends Base<Item> {\n  @Override public void put(Item i) {}\n  void go() { put(null); }\n}\n",
    };
    expect((await calls(files, "p.Sub.go")).filter((line) => line.includes(".put "))).toEqual(["p.Sub.go -> p.Sub.put verified"]);
  });

  it("a member type that two interfaces inherit from one parent is one type", async () => {
    const files = {
      "p/I.java": "package p;\npublic interface I {\n  class K {\n    public K() {}\n  }\n}\n",
      "p/A.java": "package p;\npublic interface A extends I {}\n",
      "p/B.java": "package p;\npublic interface B extends I {}\n",
      "p/Sub.java": "package p;\npublic class Sub implements A, B {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "p.Sub.go")).toEqual(["p.Sub.go -> p.I.K.K verified"]);
  });

  it("the member types an inner class inherits come before the ones its outer class inherits", async () => {
    const files = {
      "p/Base.java": "package p;\nclass Base {\n  static class K {\n    K() {}\n  }\n}\n",
      "p/Other.java": "package p;\nclass Other {\n  static class K {\n    K() {}\n  }\n}\n",
      "p/Outer.java": "package p;\nclass Outer extends Base {\n  class Inner extends Other {\n    void go() { new K(); }\n  }\n}\n",
    };
    expect(await calls(files, "p.Outer.Inner.go")).toEqual(["p.Outer.Inner.go -> p.Other.K.K verified"]);
  });

  it("a member type that the outer class inherits is in scope of its inner class", async () => {
    const files = {
      "p/Base.java": "package p;\nclass Base {\n  static class K {\n    K() {}\n  }\n}\n",
      "p/Outer.java": "package p;\nclass Outer extends Base {\n  class Inner {\n    void go() { new K(); }\n  }\n}\n",
    };
    expect(await calls(files, "p.Outer.Inner.go")).toEqual(["p.Outer.Inner.go -> p.Base.K.K verified"]);
  });

  it("a head bound to a type whose tail is an inherited and a declared member is read in two steps", async () => {
    const files = {
      "p/Base2.java": "package p;\nclass Base2 {\n  static class K {\n    static class J {\n      J() {}\n    }\n  }\n}\n",
      "p/Outer.java": "package p;\nclass Outer extends Base2 {\n  void go() { new Outer.K.J(); }\n}\n",
    };
    expect(await calls(files, "p.Outer.go")).toEqual(["p.Outer.go -> p.Base2.K.J.J verified"]);
  });

  it("a member type with package access is not inherited by a class of another package", async () => {
    const files = {
      "p/Base.java": "package p;\npublic class Base {\n  static class K {\n    K() {}\n  }\n}\n",
      "m/K.java": "package m;\nclass K {\n  K() {}\n}\n",
      "m/Sub.java": "package m;\nclass Sub extends p.Base {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "m.Sub.go")).toEqual(["m.Sub.go -> m.K.K verified"]);
  });

  it("a member type of an interface is public, so a class of another package inherits it", async () => {
    const files = {
      "p/I.java": "package p;\npublic interface I {\n  class K {\n    public K() {}\n  }\n}\n",
      "m/K.java": "package m;\nclass K {\n  K() {}\n}\n",
      "m/Sub.java": "package m;\nclass Sub implements p.I {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "m.Sub.go")).toEqual(["m.Sub.go -> p.I.K.K verified"]);
  });

  it("a single static import of a type outside the request leaves a qualified name unknown", async () => {
    const files = {
      "p/K.java": "package p;\nclass K {\n  static class J {\n    J() {}\n  }\n}\n",
      "p/C.java": "package p;\nimport static z.Z.K;\nclass C {\n  void go() { new K.J(); }\n}\n",
    };
    expect((await calls(files, "p.C.go")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("a single static import that names a member type through a subclass of its declaring class", async () => {
    const files = {
      "p/K.java": "package p;\nclass K {\n  K() {}\n}\n",
      "q/A.java": "package q;\npublic class A {\n  public static class K {\n    public K() {}\n  }\n}\n",
      "q/B.java": "package q;\npublic class B extends A {}\n",
      "p/C.java": "package p;\nimport static q.B.K;\nclass C {\n  void go() { new K(); }\n}\n",
    };
    expect(await calls(files, "p.C.go")).toEqual(["p.C.go -> q.A.K.K verified"]);
  });

  it("a local class declared in a method is the head of a name whose tail it declares", async () => {
    const files = {
      "p/K.java": "package p;\nclass K {\n  static class J {\n    J() {}\n  }\n}\n",
      "p/A.java": "package p;\nclass A {\n  void m() {\n    class K {\n      class J {\n        J() {}\n      }\n    }\n    new K().new J();\n  }\n}\n",
    };
    expect((await calls(files, "p.A.m")).filter((line) => line.includes("p.K.J"))).toEqual([]);
  });
});

describe("a name that is a type variable where it is read is no type of the package (JLS 6.4.1, 4.4)", () => {
  const files = {
    "p/T.java": "package p;\npublic class T {\n  public void run() {}\n}\n",
    "p/Box.java": "package p;\npublic class Box<T extends Runnable> {\n  void m(T t) { t.run(); }\n  <U extends Runnable> void n(U u) { u.run(); }\n}\n",
  };

  it("the receiver typed with a type variable of the class is not the package type of that name", async () => {
    expect((await calls(files, "p.Box.m")).filter((line) => line.includes("p.T.run"))).toEqual([]);
  });

  it("the receiver typed with a type variable of the method is not the package type of that name", async () => {
    const own = { ...files, "p/U.java": "package p;\npublic class U {\n  public void run() {}\n}\n" };
    expect((await calls(own, "p.Box.n")).filter((line) => line.includes("p.U.run"))).toEqual([]);
  });

  it("control: a receiver typed with a type of the package is that type (a declared receiver type stays heuristic)", async () => {
    const plain = {
      "p/T.java": "package p;\npublic class T {\n  public void run() {}\n}\n",
      "p/Box.java": "package p;\npublic class Box {\n  void m(T t) { t.run(); }\n}\n",
    };
    expect(await calls(plain, "p.Box.m")).toEqual(["p.Box.m -> p.T.run heuristic"]);
  });
});

describe("the search of inherited member types is bounded", () => {
  it("a chain of supertypes longer than the heritage cap is not followed, and the name is not proven", async () => {
    const files: Record<string, string> = { "p/Base.java": "package p;\nclass Base {\n  static class K {\n    K() {}\n  }\n}\n" };
    for (let at = 0; at < 40; at += 1) files[`p/C${String(at)}.java`] = `package p;\nclass C${String(at)} extends ${at === 0 ? "Base" : `C${String(at - 1)}`} {}\n`;
    files["p/Sub.java"] = "package p;\nclass Sub extends C39 {\n  void go() { new K(); }\n}\n";
    expect((await calls(files, "p.Sub.go")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("a type name of very many segments is unknown and costs no walk", async () => {
    const name = Array.from({ length: 200 }, (_unused, at) => `s${String(at)}`).join(".");
    const files = { "p/C.java": `package p;\nclass C {\n  void go() { new ${name}(); }\n}\n` };
    expect((await calls(files, "p.C.go")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });
});
