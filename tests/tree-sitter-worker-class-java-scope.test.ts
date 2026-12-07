/**
 * Java: the enclosing scope of types and bodies. One scope chain (named type, local type, anonymous class body,
 * lambda, method body, initializer, field initializer, enum constant) decides the owner of a call, its enclosing
 * types, which type names it sees and when it is capped (JLS 6.3, 6.4, 8.1.3, 14.3, 15.9.5, 15.12.1).
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

const ANONYMOUS = "the call is inside an anonymous class body or an object expression, whose own members and supertypes may bind the name instead of the enclosing type";

type Response = Awaited<ReturnType<typeof analyzeJava>>;

const java = (content: string): Promise<Response> => analyzeJava([{ path: "p/A.java", content }]);

function reasons(response: Response): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

function calls(response: Response): string[] {
  return edgeLines(response, "CALLS");
}

/** The CALLS lines without the unresolved constructor calls of library types (`new Object()`). */
function known(response: Response): string[] {
  return calls(response).filter((line) => !line.endsWith(" unresolved"));
}

describe("Java scope chain: the code of a type's initializers is not a method body", () => {
  const HEAD = "package p;\nclass A {\n  static void foo() {}\n  static int bar() { return 0; }\n";

  it("a local class: initializer block and field initializer have no owner, so they bind nothing", async () => {
    const response = await java(`${HEAD}  void m() {\n    class L {\n      void foo() {}\n      { foo(); }\n      int x = bar();\n      int bar() { return 1; }\n    }\n  }\n}\n`);
    expect(calls(response)).toEqual([]);
  });

  it("a local enum: the arguments of a constant have no owner", async () => {
    const response = await java(`${HEAD}  void m() {\n    enum E {\n      X(foo());\n      E(int v) {}\n      static int foo() { return 1; }\n    }\n  }\n}\n`);
    expect(calls(response)).toEqual([]);
  });

  it("a local class: a static-looking initializer block and an anonymous class in a field initializer have no owner", async () => {
    const response = await java(`${HEAD}  void m() {\n    class L {\n      Runnable r = new Runnable() { public void run() { foo(); } };\n      Runnable q = () -> foo();\n      { Runnable s = () -> bar(); }\n    }\n  }\n}\n`);
    expect(calls(response)).toEqual([]);
  });

  it("a local record: the compact constructor body keeps its owner and the outer member is verified", async () => {
    const response = await java(`${HEAD}  void m() {\n    record R(int a) {\n      R { foo(); }\n    }\n  }\n}\n`);
    expect(calls(response)).toEqual(["p.A.m(p/A.java).R.R -> p.A.foo verified"]);
  });

  it("a method of a local class keeps its own owner and resolves to the local class first", async () => {
    const response = await java(`${HEAD}  void m() {\n    class L {\n      void foo() {}\n      void q() { foo(); bar(); }\n    }\n  }\n}\n`);
    expect(calls(response)).toEqual(["p.A.m(p/A.java).L.q -> p.A.bar verified", "p.A.m(p/A.java).L.q -> p.A.m(p/A.java).L.foo verified"]);
  });

  it("member types: enum constant body, static and instance initializers still have no owner", async () => {
    const response = await java(`${HEAD}  enum Mode {\n    ON { void f() { foo(); } },\n    OFF;\n    void f() {}\n  }\n  static { foo(); }\n  { foo(); }\n  int x = bar();\n}\n`);
    expect(calls(response)).toEqual([]);
  });
});

describe("Java scope chain: a type declared in an anonymous class body is reached past the anonymous object", () => {
  const HEAD = "package p;\nclass A {\n  void foo() {}\n  void start() {}\n";

  it("a member class of the anonymous body: the outer member is capped", async () => {
    const response = await java(`${HEAD}  void go() {\n    Object o = new Object() {\n      void foo() {}\n      class Inner { void q() { foo(); } }\n    };\n  }\n}\n`);
    expect(known(response)).toEqual(["p.A.go(p/A.java).Inner.q -> p.A.foo heuristic"]);
    expect(reasons(response)).toEqual([ANONYMOUS]);
  });

  it("a local class in a method of the anonymous body: the outer member is capped", async () => {
    const response = await java(`${HEAD}  void go() {\n    Runnable r = new Runnable() {\n      void foo() {}\n      public void run() { class L { void q() { foo(); } } }\n    };\n  }\n}\n`);
    expect(known(response)).toEqual(["p.A.go(p/A.java).L.q -> p.A.foo heuristic"]);
    expect(reasons(response)).toEqual([ANONYMOUS]);
  });

  it("a member class of an anonymous body that only inherits the name: the outer member is capped", async () => {
    const response = await java(`${HEAD}  void go() {\n    Thread t = new Thread() {\n      class Inner { void q() { start(); } }\n    };\n  }\n}\n`);
    expect(known(response)).toEqual(["p.A.go(p/A.java).Inner.q -> p.A.start heuristic"]);
  });

  it("an enum constant body: a class declared in it is reached past the constant body", async () => {
    const response = await java(`${HEAD}  enum Mode {\n    ON {\n      class Inner { void q() { foo(); } }\n    };\n  }\n}\n`);
    const lines = known(response);
    expect(lines.filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("a member of the nested class itself is not capped by the gap behind it", async () => {
    const response = await java(`${HEAD}  void go() {\n    Object o = new Object() {\n      class Inner {\n        void own() {}\n        void q() { own(); }\n      }\n    };\n  }\n}\n`);
    expect(known(response)).toEqual(["p.A.go(p/A.java).Inner.q -> p.A.go(p/A.java).Inner.own verified"]);
  });

  it("a static import is capped behind the anonymous object, the top-level fallback of Java", async () => {
    const files = [
      { path: "u/Util.java", content: "package u;\npublic class Util {\n  public static void helper() {}\n}\n" },
      { path: "p/A.java", content: "package p;\nimport static u.Util.helper;\nclass A {\n  void go() {\n    Object o = new Object() {\n      class Inner { void q() { helper(); } }\n    };\n  }\n}\n" },
    ];
    const response = await analyzeJava(files);
    expect(known(response)).toEqual(["p.A.go(p/A.java).Inner.q -> u.Util.helper heuristic"]);
  });

  it("control: a local class in a plain method keeps the outer member verified", async () => {
    const response = await java(`${HEAD}  void go() {\n    class L { void q() { foo(); } }\n  }\n}\n`);
    expect(known(response)).toEqual(["p.A.go(p/A.java).L.q -> p.A.foo verified"]);
  });

  it("control: a local class in a lambda keeps the outer member verified (a Java lambda has no receiver)", async () => {
    const response = await java(`${HEAD}  void go() {\n    Runnable r = () -> {\n      class L { void q() { foo(); } }\n    };\n  }\n}\n`);
    expect(known(response)).toEqual(["p.A.go(p/A.java).L.q -> p.A.foo verified"]);
  });
});

describe("Java scope chain: a local type is visible in its own block only", () => {
  it("a local class does not shadow a top-level class of the same name in another method", async () => {
    const files = [
      { path: "p/Local.java", content: "package p;\nclass Local {}\n" },
      { path: "p/A.java", content: "package p;\nclass A {\n  Object a() {\n    class Local {}\n    return new Local();\n  }\n  Object b() { return new Local(); }\n}\n" },
    ];
    const response = await analyzeJava(files);
    expect(calls(response)).toEqual(["p.A.a -> p.A.a(p/A.java).Local verified", "p.A.b -> p.Local verified"]);
  });

  it("a local class does not hide an imported class from another method", async () => {
    const files = [
      { path: "q/Local.java", content: "package q;\npublic class Local {}\n" },
      { path: "p/A.java", content: "package p;\nimport q.Local;\nclass A {\n  Object a() {\n    class Local {}\n    return new Local();\n  }\n  Object b() { return new Local(); }\n}\n" },
    ];
    const response = await analyzeJava(files);
    expect(calls(response)).toEqual(["p.A.a -> p.A.a(p/A.java).Local verified", "p.A.b -> q.Local verified"]);
  });

  it("two methods that declare a local class of the same name each reach their own", async () => {
    const response = await java("package p;\nclass A {\n  Object a() {\n    class Local {}\n    return new Local();\n  }\n  Object b() {\n    class Local {}\n    return new Local();\n  }\n}\n");
    expect(calls(response)).toEqual(["p.A.a -> p.A.a(p/A.java).Local verified", "p.A.b -> p.A.b(p/A.java).Local verified"]);
  });

  it("a local class is not visible after its block ends", async () => {
    const files = [
      { path: "p/Local.java", content: "package p;\nclass Local {}\n" },
      { path: "p/A.java", content: "package p;\nclass A {\n  void a(boolean x) {\n    if (x) {\n      class Local {}\n      new Local();\n    }\n    new Local();\n  }\n}\n" },
    ];
    const response = await analyzeJava(files);
    expect(calls(response)).toEqual(["p.A.a -> p.A.a(p/A.java).Local verified", "p.A.a -> p.Local verified"]);
  });

  it("a local class is not visible before its declaration", async () => {
    const files = [
      { path: "p/Local.java", content: "package p;\nclass Local {}\n" },
      { path: "p/A.java", content: "package p;\nclass A {\n  void a() {\n    new Local();\n    class Local {}\n    new Local();\n  }\n}\n" },
    ];
    const response = await analyzeJava(files);
    expect(calls(response)).toEqual(["p.A.a -> p.A.a(p/A.java).Local verified", "p.A.a -> p.Local verified"]);
  });

  it("a local class sees itself in its own body", async () => {
    const response = await java("package p;\nclass A {\n  void a() {\n    class Local {\n      Object mk() { return new Local(); }\n    }\n  }\n}\n");
    expect(calls(response)).toEqual(["p.A.a(p/A.java).Local.mk -> p.A.a(p/A.java).Local verified"]);
  });

  it("a static receiver named like a local class of another method is not the local class", async () => {
    const files = [
      { path: "p/Local.java", content: "package p;\nclass Local {\n  static void make() {}\n}\n" },
      { path: "p/A.java", content: "package p;\nclass A {\n  void a() { class Local {} }\n  void b() { Local.make(); }\n}\n" },
    ];
    const response = await analyzeJava(files);
    expect(calls(response)).toEqual(["p.A.b -> p.Local.make verified"]);
  });
});
