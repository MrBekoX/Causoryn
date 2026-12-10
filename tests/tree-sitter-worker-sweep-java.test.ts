/**
 * Java sweep: every construct that introduces a name or a receiver is either modelled, capped with a
 * fixed reason, or never reaches a `verified` edge (JLS 6.3, 6.4, 6.5, 7.5, 8.9, 8.10, 15.12.1).
 * Each test names the construct in its title.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines } from "./fixtures/java/harness.js";

const DAMAGED = "the call is in a part of the file that the parser could not read, so the declaration that holds it may be missing or misplaced";
const ANONYMOUS = "the call is inside an anonymous class body or an object expression, whose own members and supertypes may bind the name instead of the enclosing type";

const A = [
  "package p;",
  "import java.util.function.Supplier;",
  "class A {",
  "  static void foo() {}",
  "  void bar() {}",
  "  int baz;",
  "  void baz() {}",
  "  void anon() {",
  "    Runnable r = new Runnable() { public void run() { foo(); } };",
  "    Supplier<Integer> s = () -> { bar(); return 1; };",
  "    class Local { void run() { foo(); bar(); } }",
  "  }",
  "  static class Nested { void run() { foo(); } }",
  "  interface I { private void hid() {} static void st() {} default void d() { hid(); st(); foo(); } }",
  "  void field() { baz(); }",
  "}",
  "",
].join("\n");

async function from(prefix: string, source = A): Promise<string[]> {
  const response = await analyzeJava([{ path: "p/A.java", content: source }]);
  return edgeLines(response, "CALLS").filter((line) => line.startsWith(prefix));
}

describe("Java sweep: constructs that bind a name or a receiver", () => {
  it("anonymous class body: a member of the enclosing type is heuristic", async () => {
    const response = await analyzeJava([{ path: "p/A.java", content: A }]);
    expect(edgeLines(response, "CALLS").filter((line) => line.startsWith("p.A.anon -> p.A.foo"))).toEqual(["p.A.anon -> p.A.foo heuristic"]);
    const capped = response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
    expect(capped).toEqual([ANONYMOUS]);
  });

  it("lambda: a lambda has no receiver of its own, so the call stays verified", async () => {
    expect(await from("p.A.anon -> p.A.bar")).toEqual(["p.A.anon -> p.A.bar verified"]);
  });

  it("local class: the captured enclosing instance gives the members of the enclosing class", async () => {
    expect(await from("p.A.anon(p/A.java).Local.run")).toEqual(["p.A.anon(p/A.java).Local.run -> p.A.bar verified", "p.A.anon(p/A.java).Local.run -> p.A.foo verified"]);
  });

  it("static nested class: a static member of the enclosing class is reachable", async () => {
    expect(await from("p.A.Nested.run")).toEqual(["p.A.Nested.run -> p.A.foo verified"]);
  });

  it("interface: its own private and static methods and a static method of the enclosing class bind", async () => {
    expect(await from("p.A.I.d")).toEqual(["p.A.I.d -> p.A.I.hid verified", "p.A.I.d -> p.A.I.st verified", "p.A.I.d -> p.A.foo verified"]);
  });

  it("a field and a method of the same name do not shadow each other", async () => {
    expect(await from("p.A.field")).toEqual(["p.A.field -> p.A.baz verified"]);
  });

  it("enum constant body, static initializer and instance initializer: their calls have no owner, so there is no edge", async () => {
    const source = "package p;\nclass A {\n  enum Mode {\n    ON { void f() { foo(); } },\n    OFF;\n    void f() {}\n  }\n  static void foo() {}\n  static { foo(); }\n  { foo(); }\n}\n";
    expect(await from("p.A", source)).toEqual([]);
  });

  it("a part of the file that the parser could not read caps its calls and leaves the rest of the file alone", async () => {
    const source = "package p;\nclass A {\n  void ok() {}\n  static void foo() {}\n  void run() {\n    ok() foo();\n  }\n}\n";
    const response = await analyzeJava([{ path: "p/A.java", content: source }]);
    expect(edgeLines(response, "CALLS")).toEqual(["p.A.run -> p.A.foo verified", "p.A.run -> p.A.ok heuristic"]);
    const capped = response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
    expect(capped).toEqual([DAMAGED]);
  });

  it("qualified this and super: Outer.this is a typed receiver, TypeName.super is a super receiver capped with a fixed reason, and neither reaches a static method of the name", async () => {
    const source = "package p;\nclass Base { void toString2() {} }\nclass Outer extends Base {\n  void foo() {}\n  static void toString2(int i) {}\n  class In {\n    void foo() {}\n    void run() { Outer.this.foo(); this.foo(); Outer.super.toString2(); }\n  }\n}\n";
    expect(await from("p.Outer.In.run", source)).toEqual([
      "p.Outer.In.run -> p.Base.toString2 heuristic",
      "p.Outer.In.run -> p.Outer.In.foo verified",
      "p.Outer.In.run -> p.Outer.foo heuristic",
    ]);
  });
});
