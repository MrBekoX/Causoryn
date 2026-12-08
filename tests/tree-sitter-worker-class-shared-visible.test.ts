/**
 * The memos that make a shape of many classes cheap answer exactly what the walks they replace answered, for every caller (a shared helper is tested through each of its callers):
 * - the set of the declarations of a name that a supertype graph holds, kept once for the graph and shared by the types that extend it (`SharedVisible`), through its three callers:
 *   a PHP call on `$this`, a PHP `parent::` call and a Java or Kotlin call on a class that has one supertype. What only some types reach (a private member, a package-access
 *   or static member of Java, an internal member of another module) is asked of each type, never shared.
 * - the nearest class of a chain that declares a member type of a name (`LocalHiding`), through its two callers: the classes that enclose a read of a type name
 *   (`enclosingScopes`) and a local class that a member type hides (`hiddenBy`).
 * - the order of the levels of a supertype graph, which is made when a reader first asks for it: the answers do not depend on the order of the files of the request.
 * Each memo has an adversarial input (a hostile shape) that is cut by the work budget within seconds, and a realistic one that uses a small part of it.
 */
import { describe, expect, it } from "vitest";
import { BUDGET_DIAGNOSTIC, MAX_REQUEST_WORK } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import type { ShapeFile } from "./fixtures/tree-sitter/budget-shapes.js";
import { GOLDEN_STEPS, measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const calls = (response: BuiltResponse, prefix = ""): string[] =>
  response.edges
    .filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName.startsWith(prefix))
    .map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}${edge.ambiguity === undefined ? "" : ` [${edge.ambiguity.candidates.join(",")}]`}`)
    .sort();
const php = (...rows: string[]): ShapeFile[] => [{ path: "src/a.php", content: lines("<?php", ...rows) }];

describe("PHP: the shared set through a call on $this and a parent:: call", () => {
  it("a private method of a trait that the parent uses is not a declaration that a subclass sees; a subclass that uses the trait itself does", async () => {
    const { response } = await measureWork(
      "php",
      php(
        "trait T { private function m() {} }",
        "class B { use T; public function m() {} }",
        "class C extends B { public function g() { $this->m(); } }",
        "class D extends B { use T; public function g() { $this->m(); } }",
        "class E extends C { public function g() { $this->m(); parent::m(); } }",
        "class F extends B { public function m() {} public function g() { parent::m(); $this->m(); } }",
      ),
    );
    expect(calls(response)).toEqual(["C.g -> B.m verified", "D.g -> T.m heuristic [T.m,B.m]", "E.g -> B.m verified", "F.g -> B.m verified", "F.g -> F.m verified"]);
  });

  it("a private method of the parent is no member of a subclass, and the other methods of it are", async () => {
    const { response } = await measureWork(
      "php",
      php(
        "class A { private function m() {} public function n() {} }",
        "class B extends A { public function g() { $this->m(); $this->n(); } }",
        "class C extends B { public function g() { $this->m(); $this->n(); parent::n(); } }",
        "class D extends A { private function m() {} public function g() { parent::m(); $this->m(); } }",
      ),
    );
    expect(calls(response)).toEqual(["B.g -> $this->m unresolved", "B.g -> A.n verified", "C.g -> $this->m unresolved", "C.g -> A.n verified", "D.g -> D.m verified", "D.g -> parent::m unresolved"]);
  });

  it("several declarations of the name in the graph make the call heuristic, in every subclass, whichever asks first", async () => {
    const rows = [
      "trait T1 { public function m() {} }",
      "trait T2 { use T1; public function m() {} }",
      "trait T3 { public function n() {} }",
      "class B { use T2, T3; public function m() {} }",
      "class C extends B { public function g() { $this->m(); $this->n(); static::m(); self::n(); } }",
      "class D extends B implements I { public function g() { $this->m(); parent::m(); } }",
      "interface I { public function m(); }",
      "class E { use T1; public function g() { $this->m(); } }",
      "class G extends E { public function g() { $this->m(); parent::m(); } }",
    ];
    const expected = [
      "C.g -> B.m heuristic [B.m,T1.m,T2.m]",
      "C.g -> T3.n verified",
      "D.g -> B.m heuristic [B.m,I.m,T1.m,T2.m]",
      "E.g -> T1.m verified",
      "G.g -> T1.m verified",
    ];
    expect(calls((await measureWork("php", php(...rows))).response)).toEqual(expected);
    // The subclasses come first and last: the answers do not depend on which one asks the shared set first.
    const reordered = [...rows.slice(0, 4), ...rows.slice(4).reverse()];
    expect(calls((await measureWork("php", php(...reordered))).response)).toEqual(expected);
  });
});

describe("Java: the shared set through a call on a class that has one supertype", () => {
  const FILES: ShapeFile[] = [
    { path: "p/B.java", content: lines("package p;", "public class B implements I { void pk() {} public void pub() {} private void pv() {} protected void pr() {} public static void st() {} }") },
    { path: "p/I.java", content: lines("package p;", "public interface I { static void sm() {} default void dm() {} void pub(); }") },
    { path: "p/C.java", content: lines("package p;", "public class C extends B { void g() { pk(); pub(); pv(); pr(); st(); sm(); dm(); } }") },
    { path: "q/E.java", content: lines("package q;", "public class E extends p.B { void g() { pk(); pub(); pr(); st(); sm(); dm(); } }") },
    { path: "q/F.java", content: lines("package q;", "public class F extends E { void g() { pk(); pub(); pr(); st(); super.pub(); super.st(); } }") },
  ];

  it("a package-access member is reached from the package only, a private member and a static method of an interface by no subclass", async () => {
    const { response } = await measureWork("java", FILES);
    expect(calls(response, "p.C")).toEqual([
      "p.C.g -> p.B.pk verified",
      "p.C.g -> p.B.pr verified",
      "p.C.g -> p.B.pub heuristic [p.B.pub,p.I.pub]",
      "p.C.g -> p.B.st verified",
      "p.C.g -> p.I.dm verified",
      "p.C.g -> pv unresolved",
      "p.C.g -> sm unresolved",
    ]);
    expect(calls(response, "q.E")).toEqual([
      "q.E.g -> p.B.pr verified",
      "q.E.g -> p.B.pub heuristic [p.B.pub,p.I.pub]",
      "q.E.g -> p.B.st verified",
      "q.E.g -> p.I.dm verified",
      "q.E.g -> pk unresolved",
      "q.E.g -> sm unresolved",
    ]);
  });

  it("the answers do not depend on the order of the files", async () => {
    const forward = calls((await measureWork("java", FILES)).response);
    const backward = calls((await measureWork("java", [...FILES].reverse())).response);
    expect(backward).toEqual(forward);
  });
});

describe("Kotlin: the shared set through a call on a class that has one supertype", () => {
  it("a private member is reached by no subclass, an internal one by the subclasses of its module only", async () => {
    const { response } = await measureWork("kotlin", [
      { path: "src/main/kotlin/p/A.kt", content: lines("package p", "open class A { private fun pv() {}; internal fun intl() {}; fun pub() {}; protected open fun pr() {} }") },
      { path: "src/main/kotlin/p/B.kt", content: lines("package p", "open class B : A() { fun g() { pv(); intl(); pub(); pr(); super.pub(); super.pr() } }") },
      { path: "other/src/main/kotlin/q/C.kt", content: lines("package q", "import p.*", "class C : B() { fun g() { pv(); intl(); pub(); pr(); super.pub() } }") },
      { path: "src/main/kotlin/p/D.kt", content: lines("package p", "class D : B() { fun g() { pv(); intl(); pub(); pr() } }") },
    ]);
    expect(calls(response, "p.B")).toEqual(["p.B.g -> p.A.intl verified", "p.B.g -> p.A.pr verified", "p.B.g -> p.A.pub verified", "p.B.g -> pv unresolved"]);
    expect(calls(response, "p.D")).toEqual(["p.D.g -> p.A.intl verified", "p.D.g -> p.A.pr verified", "p.D.g -> p.A.pub verified", "p.D.g -> pv unresolved"]);
    expect(calls(response, "q.C")).toEqual(["q.C.g -> intl unresolved", "q.C.g -> p.A.pr verified", "q.C.g -> p.A.pub verified", "q.C.g -> pv unresolved"]);
  });
});

describe("Java: the nearest class that declares a member type, through the two callers of LocalHiding", () => {
  const FILES: ShapeFile[] = [
    {
      path: "p/A.java",
      content: lines(
        "package p;",
        "public class A { public static class Builder { public A build() { return new A(); } } private static class Hidden {} public static Builder b() { return new Builder(); } class In { Builder x() { return new Builder(); } } }",
      ),
    },
    {
      path: "p/B.java",
      content: lines(
        "package p;",
        "public class B { public static class Builder { } private static class Hidden {} void f() { Builder b = new Builder(); Hidden h = new Hidden(); }",
        "  class In { class Deeper { Builder z() { return new Builder(); } Hidden y() { return new Hidden(); } } } }",
      ),
    },
    { path: "p/C.java", content: lines("package p;", "public class C extends B { void f() { Builder b = new Builder(); new A.Builder().build(); } void loc() { class Builder {} new Builder(); } }") },
  ];

  it("a read in a class reaches the nearest member type of the name, a private one of another class is skipped, and a local class hides the member type", async () => {
    const { response } = await measureWork("java", FILES);
    expect(calls(response)).toEqual([
      "p.A.Builder.build -> p.A verified",
      "p.A.In.x -> p.A.Builder verified",
      "p.A.b -> p.A.Builder verified",
      "p.B.In.Deeper.y -> p.B.Hidden verified",
      "p.B.In.Deeper.z -> p.B.Builder verified",
      "p.B.f -> p.B.Builder verified",
      "p.B.f -> p.B.Hidden verified",
      "p.C.f -> ....build unresolved",
      "p.C.f -> p.A.Builder verified",
      "p.C.f -> p.B.Builder verified",
      "p.C.loc -> p.C.loc(p/C.java).Builder verified",
    ]);
  });

  it("a private member type of an outer class that the reader cannot reach does not stop the walk: the next outer class that declares one is used", async () => {
    const { response } = await measureWork("java", [
      { path: "p/O.java", content: lines("package p;", "public class O { public static class Builder { } public static class Mid extends X { } }") },
      { path: "p/X.java", content: lines("package p;", "public class X { private static class Builder { } }") },
      { path: "p/R.java", content: lines("package p;", "public class R { public static class Builder { } class In extends X { Builder make() { return new Builder(); } } }") },
    ]);
    // `In` extends X, whose private Builder is no member of `In`: the read reaches the Builder of R.
    expect(calls(response, "p.R")).toEqual(["p.R.In.make -> p.R.Builder verified"]);
  });
});

describe("the order of the levels of a graph is made when a reader asks for it", () => {
  it("the same request in another order of the files gives the same edges (PHP, a graph that is composed and one that is not)", async () => {
    const files: ShapeFile[] = [];
    for (let at = 0; at < 24; at += 1) files.push({ path: `src/t${String(at)}.php`, content: lines("<?php", `trait T${String(at)} { use U${String(at)}a, U${String(at)}b; public function m() {} }`, `trait U${String(at)}a { public function m() {} }`, `trait U${String(at)}b { public function n() {} }`) });
    files.push({ path: "src/b.php", content: lines("<?php", `class B { use ${Array.from({ length: 24 }, (_unused, at) => `T${String(at)}`).join(", ")}; public function m() {} }`, "interface I {}", "class C extends B implements I { public function g() { $this->m(); $this->n(); } }") });
    const forward = calls((await measureWork("php", files)).response);
    const backward = calls((await measureWork("php", [...files].reverse())).response);
    expect(backward).toEqual(forward);
    expect(forward.length).toBeGreaterThan(0);
  });
});

describe("hostile shapes of every memo are cut by the work budget within seconds", () => {
  const SECONDS = 1000;

  /** `wide` traits that each use `deep` traits, every one declaring a private `m`, a class that uses them all and declares a public `m`, and `subclasses` classes that call it. */
  function privateTraits(wide: number, deep: number, subclasses: number): ShapeFile[] {
    const rows: string[] = [];
    for (let at = 0; at < wide; at += 1) {
      rows.push(`trait T${String(at)} { use ${Array.from({ length: deep }, (_unused, inner) => `U${String(at)}_${String(inner)}`).join(", ")}; private function m() {} }`);
      for (let inner = 0; inner < deep; inner += 1) rows.push(`trait U${String(at)}_${String(inner)} { private function m() {} }`);
    }
    rows.push(`class B { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")}; public function m() {} }`);
    for (let at = 0; at < subclasses; at += 1) rows.push(`class C${String(at)} extends B { public function g() { $this->m(); } }`);
    return php(...rows);
  }

  /** The same graph, and `subclasses` classes that override `m` and call `parent::m()`. */
  function parentCalls(wide: number, deep: number, subclasses: number): ShapeFile[] {
    const rows: string[] = [];
    for (let at = 0; at < wide; at += 1) {
      rows.push(`trait T${String(at)} { use ${Array.from({ length: deep }, (_unused, inner) => `U${String(at)}_${String(inner)}`).join(", ")}; public function m() {} }`);
      for (let inner = 0; inner < deep; inner += 1) rows.push(`trait U${String(at)}_${String(inner)} { public function m() {} }`);
    }
    rows.push(`class B { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")}; public function m() {} }`);
    for (let at = 0; at < subclasses; at += 1) rows.push(`class C${String(at)} extends B { public function m() {} public function g() { parent::m(); } }`);
    return php(...rows);
  }

  it("PHP, restricted members: a private method in every trait costs each subclass a step for each of them, and the work budget cuts it", async () => {
    const started = Date.now();
    const { response, steps } = await measureWork("php", privateTraits(64, 16, 1600));
    expect(Date.now() - started).toBeLessThan(30 * SECONDS);
    expect(steps).toBeLessThanOrEqual(MAX_REQUEST_WORK + 1000);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(true);
    // Every call is the public method of B or has been capped by the budget: nothing else is verified.
    for (const entry of calls(response, "C")) expect(entry === `${entry.split(" -> ")[0] ?? ""} -> B.m verified` || !entry.includes(" verified")).toBe(true);
  }, 60_000);

  it("PHP, parent:: calls: 2,000 subclasses that call parent::m() of a class with a large graph use a small part of the budget", async () => {
    const started = Date.now();
    const { response, steps } = await measureWork("php", parentCalls(256, 16, 2000));
    expect(Date.now() - started).toBeLessThan(30 * SECONDS);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    const found = calls(response, "C").filter((entry) => entry.endsWith(" heuristic") || entry.includes("heuristic ["));
    expect(found).toHaveLength(2000);
  }, 120_000);

  it("Java, nearest declaring class: 1,500 levels of nesting where only the outermost declares the type, read at every level, cost a walk of the chain once", async () => {
    const depth = 1500;
    const open = Array.from({ length: depth }, (_unused, at) => `class L${String(at)} { Builder read${String(at)}() { return new Builder(); } `).join("");
    const source = `package p;\npublic class Top { static class Builder { }\n${open}${"}".repeat(depth)}\n}\n`;
    const started = Date.now();
    const { response, steps } = await measureWork("java", [{ path: "p/Top.java", content: source }]);
    expect(Date.now() - started).toBeLessThan(30 * SECONDS);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(calls(response).filter((entry) => entry.endsWith("p.Top.Builder verified"))).toHaveLength(depth);
  }, 120_000);
});
