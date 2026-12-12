/**
 * Spec-grounded edge-case mock project tests for Java calls, visibility, imports,
 * inheritance, and language constructs (JLS SE 21 / SE 23).
 *
 * Tests prefixed `GAP-nn:` assert the spec-correct honest behaviour for confirmed
 * defects (they are expected to fail red until fixed in production code).
 * Tests prefixed `NG-nn:` assert documented syntactic-L2 non-goal degradation.
 * Remaining tests provide spec regression coverage.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines, edges, names, nodeLines } from "./fixtures/java/harness.js";

describe("Java calls, virtual dispatch and constructor access — GAP defects", () => {
  // Spec: JLS SE 23 §8.4.8.1 (Overriding) & §15.12.4.4 (Locate Method to Invoke — invokevirtual)
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-15.html#jls-15.12.4.4
  // Paper: Reif et al., ISSTA 2019 (Judge), https://doi.org/10.1145/3293882.3330555
  it("GAP-01: virtual dispatch on this.m() / unqualified m() overridden in subclass must be heuristic covering both targets, while final/private/static stay verified", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/Base.java",
        content: [
          "package app;",
          "public class Base {",
          "  public String render() {",
          "    return format() + this.format() + locked() + secret() + staticHelper();",
          "  }",
          "  public String format() { return \"base\"; }",
          "  public final String locked() { return \"locked\"; }",
          "  private String secret() { return \"secret\"; }",
          "  public static String staticHelper() { return \"static\"; }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/main/java/app/Child.java",
        content: [
          "package app;",
          "public class Child extends Base {",
          "  @Override",
          "  public String format() { return \"child\"; }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/main/java/app/FinalBox.java",
        content: [
          "package app;",
          "public final class FinalBox {",
          "  public String run() { return work(); }",
          "  public String work() { return \"done\"; }",
          "}",
        ].join("\n"),
      },
    ]);

    const formatEdges = edges(response, "CALLS", "app.Base.render").filter(
      (edge) => edge.to.qualifiedName === "app.Base.format" || edge.to.qualifiedName === "app.Child.format",
    );
    expect(
      formatEdges.some((edge) => edge.resolution === "verified"),
      "GAP-01: overridden virtual dispatch app.Base.render -> format() must not be verified",
    ).toBe(false);
    const coveredTargets = new Set<string>();
    for (const edge of formatEdges) {
      coveredTargets.add(edge.to.qualifiedName);
      for (const candidate of edge.ambiguity?.candidates ?? []) coveredTargets.add(candidate);
    }
    expect(coveredTargets.has("app.Base.format")).toBe(true);
    expect(coveredTargets.has("app.Child.format")).toBe(true);

    // Non-overridable targets remain verified.
    expect(edges(response, "CALLS", "app.Base.render", "app.Base.locked")[0]?.resolution).toBe("verified");
    expect(edges(response, "CALLS", "app.Base.render", "app.Base.secret")[0]?.resolution).toBe("verified");
    expect(edges(response, "CALLS", "app.Base.render", "app.Base.staticHelper")[0]?.resolution).toBe("verified");
    expect(edges(response, "CALLS", "app.FinalBox.run", "app.FinalBox.work")[0]?.resolution).toBe("verified");
  });

  // Spec: JLS SE 23 §8.8.3 (Constructor Modifiers) & §6.6.1 (Determining Accessibility)
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-6.html#jls-6.6.1
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-8.html#jls-8.8.3
  it("GAP-05: cross-package call to private or package-private constructor must be unresolved, never verified", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/a/Token.java",
        content: [
          "package a;",
          "public class Token {",
          "  private Token() {}",
          "  Token(String pkgOnly) {}",
          "  public Token(int a, int b) {}",
          "}",
        ].join("\n"),
      },
      {
        path: "src/main/java/b/Caller.java",
        content: [
          "package b;",
          "import a.Token;",
          "public class Caller {",
          "  Token badPrivate() { return new Token(); }",
          "  Token badPackage() { return new Token(\"x\"); }",
          "  Token goodPublic() { return new Token(1, 2); }",
          "}",
        ].join("\n"),
      },
    ]);

    const privCalls = edges(response, "CALLS", "b.Caller.badPrivate");
    expect(
      privCalls.every((edge) => edge.resolution === "unresolved"),
      `GAP-05: private constructor call must be unresolved, got: ${privCalls.map((e) => `${e.to.qualifiedName} (${e.resolution})`).join(", ")}`,
    ).toBe(true);

    const pkgCalls = edges(response, "CALLS", "b.Caller.badPackage");
    expect(
      pkgCalls.every((edge) => edge.resolution === "unresolved"),
      `GAP-05: cross-package default constructor call must be unresolved, got: ${pkgCalls.map((e) => `${e.to.qualifiedName} (${e.resolution})`).join(", ")}`,
    ).toBe(true);

    expect(edges(response, "CALLS", "b.Caller.goodPublic", "a.Token.Token")[0]?.resolution).toBe("verified");
  });

  // Spec: JLS SE 23 §8.2 (Class Members) & §8.4.8 (Inheritance, Overriding, and Hiding)
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-8.html#jls-8.4.8
  it("GAP-15: package-private member is not re-inherited across a foreign intermediate package (p.A -> q.B -> p.C)", async () => {
    const response = await analyzeJava([
      { path: "src/main/java/p/A.java", content: "package p;\npublic class A { void help() {} }\n" },
      { path: "src/main/java/q/B.java", content: "package q;\npublic class B extends p.A {}\n" },
      { path: "src/main/java/p/Util.java", content: "package p;\npublic class Util { public static void help() {} }\n" },
      {
        path: "src/main/java/p/C.java",
        content: [
          "package p;",
          "import static p.Util.help;",
          "public class C extends q.B {",
          "  void run() { help(); }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(
      edgeLines(response, "CALLS").filter((line) => line.startsWith("p.C.run")),
      "GAP-15: p.C does not inherit p.A.help() through q.B; unqualified help() must resolve to p.Util.help",
    ).toEqual(["p.C.run -> p.Util.help verified"]);
  });

  // Spec: JLS SE 23 §7.5.2 (Type-Import-on-Demand — enclosing class/interface wildcard import p.Outer.*)
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-7.html#jls-7.5.2
  it("GAP-20: import p.Outer.* wildcard nested-type import must link to p/Outer.java, not UnknownExternal", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/p/Outer.java",
        content: [
          "package p;",
          "public class Outer {",
          "  public static class Inner { public void ping() {} }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/main/java/q/Use.java",
        content: [
          "package q;",
          "import p.Outer.*;",
          "public class Use {",
          "  void run(Inner x) { x.ping(); }",
          "}",
        ].join("\n"),
      },
    ]);

    const imports = edges(response, "IMPORTS", "src/main/java/q/Use.java");
    expect(
      imports.some((edge) => edge.to.kind === "UnknownExternal" && edge.to.qualifiedName === "p.Outer.*"),
      "GAP-20: import p.Outer.* must not emit UnknownExternal(\"p.Outer.*\") when p.Outer is in the workspace",
    ).toBe(false);
    expect(
      imports.some((edge) => edge.to.kind === "File" && edge.to.qualifiedName === "src/main/java/p/Outer.java"),
      "GAP-20: import p.Outer.* must emit an IMPORTS edge to src/main/java/p/Outer.java",
    ).toBe(true);
  });

  // Newly discovered defect GAP-25!
  // Spec: JLS SE 23 §8.1.3 (Static nested classes have no enclosing instance) & §15.12.3 (Compile-time error to call instance method from static context)
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-8.html#jls-8.1.3
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-15.html#jls-15.12.3
  it("GAP-25: static nested class and static method must not resolve unqualified calls to enclosing instance methods as verified", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/Outer.java",
        content: [
          "package app;",
          "public class Outer {",
          "  void instancePing() {}",
          "  static void staticPing() {}",
          "  static class StaticNested {",
          "    void go() { instancePing(); staticPing(); }",
          "  }",
          "  public static void main(String[] args) { instancePing(); staticPing(); }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(
      edges(response, "CALLS", "app.Outer.StaticNested.go", "app.Outer.instancePing"),
      "GAP-25: static nested class has no enclosing Outer instance and must not link to Outer.instancePing",
    ).toEqual([]);
    expect(
      edges(response, "CALLS", "app.Outer.main", "app.Outer.instancePing"),
      "GAP-25: static method main() must not link unqualified call to instance method Outer.instancePing",
    ).toEqual([]);
    expect(edges(response, "CALLS", "app.Outer.StaticNested.go", "app.Outer.staticPing")[0]?.resolution).toBe("verified");
    expect(edges(response, "CALLS", "app.Outer.main", "app.Outer.staticPing")[0]?.resolution).toBe("verified");
  });
});

describe("Java documented syntactic-L2 non-goals (NG-01, NG-02)", () => {
  // Spec: JLS SE 23 §10.6 / §14.4.1 (var LVTI) & §15.12 (chained expression receiver)
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-15.html
  it("NG-01: var LVTI and chained method return receivers degrade honestly to unresolved", async () => {
    const response = await analyzeJava([
      { path: "src/app/Repo.java", content: "package app;\npublic class Repo { public void save() {} }\n" },
      {
        path: "src/app/Service.java",
        content: [
          "package app;",
          "public class Service {",
          "  Repo getRepo() { return new Repo(); }",
          "  void run() {",
          "    var r = getRepo();",
          "    r.save();",
          "    getRepo().save();",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    const calls = edgeLines(response, "CALLS").filter((line) => line.startsWith("app.Service.run"));
    expect(calls).toContain("app.Service.run -> r.save unresolved");
    expect(calls).toContain("app.Service.run -> getRepo().save unresolved");
    expect(calls).toContain("app.Service.run -> app.Service.getRepo verified");
    expect(response.unsupportedConstructs).toContain(
      "local-variable-type-inference (var, lambda parameter types, generic return types)",
    );
  });

  // Spec: JLS SE 23 §15.12.2 (3-phase type-based overload selection)
  // URL: https://docs.oracle.com/javase/specs/jls/se23/html/jls-15.html#jls-15.12.2
  it("NG-02: same-arity overloads merge cleanly and never guess by argument type across hierarchy", async () => {
    const response = await analyzeJava([
      {
        path: "src/app/Base.java",
        content: "package app;\npublic class Base { public void f(int x) {} }\n",
      },
      {
        path: "src/app/Sub.java",
        content: [
          "package app;",
          "public class Sub extends Base {",
          "  public void f(String s) {}",
          "  public void run() { f(\"a\"); }",
          "}",
        ].join("\n"),
      },
    ]);

    // Overloaded across inheritance with same arity: must not falsely pick Sub.f as verified.
    const calls = edges(response, "CALLS", "app.Sub.run");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.resolution).toBe("heuristic");
    expect(response.unsupportedConstructs).toContain("overload-resolution-beyond-argument-count");
  });
});

describe("Java extra spec edge cases (shadowing, obscuring, inner/anon/local, sealed, records, enums, static imports, varargs)", () => {
  // Spec: JLS SE 23 §6.4.2 (Obscuring) & §6.5 (Variable > Type > Package)
  it("caps Type.m() to heuristic when an in-scope field may obscure the type name", async () => {
    const response = await analyzeJava([
      { path: "src/app/K.java", content: "package app;\npublic class K { public static void f() {} }\n" },
      {
        path: "src/app/Holder.java",
        content: [
          "package app;",
          "public class Holder {",
          "  K K;",
          "  void run() { K.f(); }",
          "}",
        ].join("\n"),
      },
    ]);

    const call = edges(response, "CALLS", "app.Holder.run")[0];
    expect(call?.resolution).not.toBe("verified");
  });

  // Spec: JLS SE 23 §8.1.3 (Inner classes), §14.3 (Local classes), §15.9.5 (Anonymous classes)
  it("handles anonymous class shadowing, inner class outer access, and local class declarations honestly", async () => {
    const response = await analyzeJava([
      { path: "src/app/Task.java", content: "package app;\npublic interface Task { void run(); }\n" },
      {
        path: "src/app/Outer.java",
        content: [
          "package app;",
          "public class Outer {",
          "  void ping() {}",
          "  class Inner { void go() { ping(); } }",
          "  void makeAnon() {",
          "    Task t = new Task() {",
          "      public void run() { this.toString(); ping(); }",
          "    };",
          "    class Local { void act() { ping(); } }",
          "    new Local().act();",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    // Inner class accesses outer instance method.
    expect(edgeLines(response, "CALLS")).toContain("app.Outer.Inner.go -> app.Outer.ping verified");
    // Unqualified call inside anonymous class body is capped to heuristic (anonymous object may shadow).
    const anonPing = edges(response, "CALLS", "app.Outer.makeAnon", "app.Outer.ping")[0];
    expect(anonPing?.resolution).toBe("heuristic");
  });

  // Spec: JLS SE 23 §8.1.1.2 (Sealed), §8.9 (Enums), §8.10 (Records)
  it("models sealed classes, records (compact ctor & implicit accessors), and enums (values/valueOf)", async () => {
    const response = await analyzeJava([
      {
        path: "src/app/Domain.java",
        content: [
          "package app;",
          "public sealed interface Shape permits Circle {}",
          "final record Circle(int radius) implements Shape {",
          "  Circle { if (radius < 0) radius = 0; }",
          "  int diameter() { return radius() * 2; }",
          "}",
          "enum Color { RED, BLUE; }",
          "public class Use {",
          "  void run() {",
          "    Circle c = new Circle(5);",
          "    c.radius();",
          "    c.diameter();",
          "    Color.values();",
          "    Color.valueOf(\"RED\");",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(nodeLines(response)).toEqual(
      expect.arrayContaining(["Interface app.Shape", "Class app.Circle", "Class app.Color", "Method app.Circle.Circle"]),
    );
    expect(edgeLines(response, "IMPLEMENTS")).toContain("app.Circle -> app.Shape verified");
    // Compact canonical constructor is a verified constructor call; implicit record accessor & enum values() are unresolved (not graph nodes).
    expect(edgeLines(response, "CALLS")).toContain("app.Use.run -> app.Circle.Circle verified");
    expect(edgeLines(response, "CALLS")).toContain("app.Use.run -> app.Circle.diameter heuristic");
    expect(edgeLines(response, "CALLS")).toContain("app.Use.run -> Color.values unresolved");
    expect(edgeLines(response, "CALLS")).toContain("app.Use.run -> Color.valueOf unresolved");
    expect(edgeLines(response, "CALLS")).toContain("app.Use.run -> c.radius unresolved");
  });

  // Spec: JLS SE 23 §7.5.3–§7.5.4 (Static imports), §9.4.1 (Interface default/static methods), §15.12.2.4 (Varargs)
  it("handles static imports, non-inherited interface static methods, default methods, Interface.super.m(), and varargs", async () => {
    const response = await analyzeJava([
      {
        path: "src/app/Greeter.java",
        content: [
          "package app;",
          "public interface Greeter {",
          "  default String greet() { return \"hi\"; }",
          "  static String tag() { return \"greeter\"; }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/app/Fmt.java",
        content: [
          "package app;",
          "public class Fmt {",
          "  public static String join(String sep, String... parts) { return sep; }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/app/Impl.java",
        content: [
          "package app;",
          "import static app.Fmt.join;",
          "public class Impl implements Greeter {",
          "  @Override public String greet() { return Greeter.super.greet(); }",
          "  void run() {",
          "    tag();",
          "    Greeter.tag();",
          "    join(\",\");",
          "    join(\",\", \"a\", \"b\", \"c\");",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    // Static interface method is NOT inherited by Impl, but callable via Greeter.tag().
    expect(edgeLines(response, "CALLS")).toContain("app.Impl.run -> tag unresolved");
    expect(edgeLines(response, "CALLS")).toContain("app.Impl.run -> app.Greeter.tag verified");
    // Varargs accepts 1 arg (0 varargs) and 4 args (3 varargs).
    expect(edgeLines(response, "CALLS")).toContain("app.Impl.run -> app.Fmt.join verified");
    // Qualified Interface.super.greet() is capped at heuristic per PROTOCOL.md §9.
    const superCall = edges(response, "CALLS", "app.Impl.greet", "app.Greeter.greet")[0];
    expect(superCall?.resolution).toBe("heuristic");
    expect(names(response, "Interface")).toContain("app.Greeter");
  });
});
