/**
 * A member that a type inherits (or takes from a trait, or from the companion of a superclass) is
 * `verified` only when it is the single declaration of its name that the language could bind in the
 * whole search (every implicit receiver with its supertype closure and companions, and the rungs
 * for imported and package-level names), every closure of the search is closed, and, in PHP, no
 * trait adaptation applies. The worker does not model access modifiers, overriding or trait
 * conflict resolution, so it never claims to know which of several declarations wins. The target of
 * a `heuristic` result still follows the lookup order of the language. A member that the receiver
 * type declares itself keeps its level.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinEdgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaEdgeLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpEdgeLines } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const INCOMPLETE_REASON = "the request is incomplete; a closer declaration may be in a file that was not analyzed";
const SEVERAL = "several declarations of this name are visible; overriding is not modelled";
const OPEN_CHAIN =
  "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer";
const ADAPTED = "a trait adaptation (insteadof/as) applies";

interface Ambiguous {
  readonly edges: readonly { kind: string; ambiguity?: { reason: string; candidates: string[] } }[];
}

function ambiguities(response: Ambiguous): { reason: string; candidates: string[] }[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => edge.ambiguity as { reason: string; candidates: string[] });
}

const kt = (files: { path: string; content: string }[], extra: Record<string, unknown> = {}): Promise<KotlinResponse> =>
  kotlin.analyze(
    files.map((file) => ({ ...file, path: `src/main/kotlin/${file.path}` })),
    extra,
  );

const MODES: readonly Record<string, unknown>[] = [{}, { incomplete: true }];

describe("Kotlin: the companion objects of the superclasses are implicit receivers", () => {
  const top = "package p\nfun make(): Int = 0\n";
  const base = "open class Base {\n  companion object {\n    fun make(): Int = 1\n  }\n}\n";
  const user = { path: "p/C.kt", content: "package p\nclass C : Base() {\n  fun run() { make() }\n}\n" };

  it("binds a superclass companion member that a package function of the same name does not compete with, because an implicit receiver comes first", async () => {
    const source = `${top}${base}class C : Base() {\n  fun run() { make() }\n}\n`;
    const response = await kt([{ path: "p/C.kt", content: source }]);
    expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.C.run -> Method:p.Base.Companion.make [verified]"]);
    expect(ambiguities(response)).toEqual([]);
    // An extension on the class, declared in a file that was not analyzed, would come before the companion.
    const incomplete = await kt([{ path: "p/C.kt", content: source }], { incomplete: true });
    expect(kotlinEdgeLines(incomplete, "CALLS")).toEqual(["Method:p.C.run -> Method:p.Base.Companion.make [heuristic]"]);
    expect(ambiguities(incomplete).map((entry) => entry.reason)).toEqual([INCOMPLETE_REASON]);
  });

  it("does the same when the superclass is in another file", async () => {
    const other = { path: "p/Base.kt", content: `package p\n${base}` };
    const response = await kt([{ path: "p/Top.kt", content: top }, other, user]);
    expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.C.run -> Method:p.Base.Companion.make [verified]"]);
    expect(ambiguities(response)).toEqual([]);
  });

  it("proves the member of a superclass companion that nothing else competes with", async () => {
    const source = `package p\n${base}class C : Base() {\n  fun run() { make() }\n}\n`;
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: source }]), "CALLS")).toEqual(["Method:p.C.run -> Method:p.Base.Companion.make [verified]"]);
    const incomplete = await kt([{ path: "p/C.kt", content: source }], { incomplete: true });
    expect(kotlinEdgeLines(incomplete, "CALLS")).toEqual(["Method:p.C.run -> Method:p.Base.Companion.make [heuristic]"]);
    expect(ambiguities(incomplete).map((entry) => entry.reason)).toEqual([INCOMPLETE_REASON]);
  });

  it("caps the package function when the companion of a superclass has a supertype outside the request", async () => {
    const source = `${top}open class Base {\n  companion object : org.lib.Factory()\n}\nclass C : Base() {\n  fun run() { make() }\n}\n`;
    for (const extra of MODES) {
      const response = await kt([{ path: "p/C.kt", content: source }], extra);
      expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.C.run -> Function:p.make [heuristic]"]);
      expect(ambiguities(response).map((entry) => entry.reason)).toEqual([OPEN_CHAIN]);
    }
  });

  it("takes the companion of the class itself before the one of the superclass, and keeps its own member verified", async () => {
    const source = `${top}${base}class C : Base() {\n  companion object {\n    fun make(): Int = 2\n  }\n  fun run() { make() }\n}\n`;
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: source }]), "CALLS")).toEqual(["Method:p.C.run -> Method:p.C.Companion.make [verified]"]);
  });
});

describe("Kotlin: an abstract interface member and an implementation of the class chain are not told apart", () => {
  const iface = { path: "p/I.kt", content: "package p\ninterface I {\n  fun foo()\n}\n" };

  it("caps the interface member when a class of the chain has a supertype outside the request", async () => {
    const files = [
      iface,
      { path: "p/B.kt", content: "package p\nopen class B : org.lib.Base()\n" },
      { path: "p/C.kt", content: "package p\nclass C : B(), I {\n  fun run() { foo() }\n}\n" },
    ];
    for (const extra of MODES) {
      const response = await kt(files, extra);
      expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.C.run -> Method:p.I.foo [heuristic]"]);
      expect(ambiguities(response).map((entry) => entry.reason)).toEqual([OPEN_CHAIN]);
    }
  });

  it("aims at the implementation of the class chain, and says that several declarations are visible", async () => {
    const files = [
      iface,
      { path: "p/A.kt", content: "package p\nopen class A {\n  open fun foo() {}\n}\n" },
      { path: "p/B.kt", content: "package p\nopen class B : A()\n" },
      { path: "p/C.kt", content: "package p\nclass C : B(), I {\n  fun run() { foo() }\n}\n" },
    ];
    for (const extra of MODES) {
      const response = await kt(files, extra);
      expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.C.run -> Method:p.A.foo [heuristic]"]);
      expect(ambiguities(response)).toEqual([{ reason: SEVERAL, candidates: ["p.A.foo", "p.I.foo"] }]);
    }
  });

  it("proves an interface member that is the only declaration of the name", async () => {
    const files = [
      iface,
      { path: "p/B.kt", content: "package p\nopen class B\n" },
      { path: "p/C.kt", content: "package p\nabstract class C : B(), I {\n  fun run() { foo() }\n}\n" },
    ];
    for (const extra of MODES) {
      expect(kotlinEdgeLines(await kt(files, extra), "CALLS")).toEqual(["Method:p.C.run -> Method:p.I.foo [verified]"]);
    }
  });
});

describe("Java: a private or static member is not inherited, and an overridden default does not make a verified target", () => {
  const user = { path: "p/C.java", content: "package p;\nclass C extends B implements I { void run() { foo(); } }\n" };

  it("binds the default method of an interface when the private superclass method is not a member of the subclass", async () => {
    const files = [
      { path: "p/B.java", content: "package p;\nclass B { private void foo() {} }\n" },
      { path: "p/I.java", content: "package p;\ninterface I { default void foo() {} }\n" },
      user,
    ];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.I.foo verified"]);
      expect(ambiguities(response)).toEqual([]);
    }
  });

  it("binds the statically imported method when the private superclass method is not a member of the subclass", async () => {
    const files = [
      { path: "p/B.java", content: "package p;\nclass B { private void foo() {} }\n" },
      { path: "p/Util.java", content: "package p;\npublic class Util { public static void foo() {} }\n" },
      { path: "p/C.java", content: "package p;\nimport static p.Util.foo;\nclass C extends B { void run() { foo(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.Util.foo verified"]);
      expect(ambiguities(response)).toEqual([]);
    }
  });

  it("does not prove a default method that a sub-interface overrides", async () => {
    const files = [
      { path: "p/J.java", content: "package p;\ninterface J { default void foo() {} }\n" },
      { path: "p/L.java", content: "package p;\ninterface L extends J { default void foo() {} }\n" },
      { path: "p/K.java", content: "package p;\ninterface K extends L {}\n" },
      { path: "p/C.java", content: "package p;\nclass C implements J, K { void run() { foo(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.J.foo heuristic"]);
      expect(ambiguities(response)).toEqual([{ reason: SEVERAL, candidates: ["p.J.foo", "p.L.foo"] }]);
    }
  });

  it("caps the default method when the file of the overriding sub-interface is missing", async () => {
    const files = [
      { path: "p/J.java", content: "package p;\ninterface J { default void foo() {} }\n" },
      { path: "p/K.java", content: "package p;\ninterface K extends L {}\n" },
      { path: "p/C.java", content: "package p;\nclass C implements J, K { void run() { foo(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.J.foo heuristic"]);
      expect(ambiguities(response).map((entry) => entry.reason)).toEqual([OPEN_CHAIN]);
    }
  });

  it("binds the statically imported method, because a static interface method is not inherited", async () => {
    const files = [
      { path: "p/I.java", content: "package p;\ninterface I { static void foo() {} }\n" },
      { path: "p/Util.java", content: "package p;\npublic class Util { public static void foo() {} }\n" },
      { path: "p/C.java", content: "package p;\nimport static p.Util.foo;\nclass C implements I { void run() { foo(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.Util.foo verified"]);
      expect(ambiguities(response)).toEqual([]);
    }
  });

  it("binds the method of the outer class, because a static interface method is not inherited", async () => {
    const files = [
      { path: "p/I.java", content: "package p;\ninterface I { static void foo() {} }\n" },
      { path: "p/Outer.java", content: "package p;\nclass Outer { static void foo() {} class In implements I { void run() { foo(); } } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.Outer.In.run -> p.Outer.foo verified"]);
      expect(ambiguities(response)).toEqual([]);
    }
  });

  it("keeps a member of the type itself verified, and an inherited member that is the only declaration", async () => {
    const own = [{ path: "p/C.java", content: "package p;\nclass B { void foo() {} }\nclass C extends B { void foo() {} void run() { foo(); this.foo(); } }\n" }];
    expect(javaEdgeLines(await analyzeJava(own), "CALLS")).toEqual(["p.C.run -> p.C.foo verified"]);
    const inherited = [{ path: "p/C.java", content: "package p;\nclass B { void foo() {} }\nclass C extends B { void run() { foo(); } }\n" }];
    for (const extra of MODES) {
      expect(javaEdgeLines(await analyzeJava(inherited, extra), "CALLS")).toEqual(["p.C.run -> p.B.foo verified"]);
    }
  });
});

describe("PHP: an abstract trait method, a trait adaptation and the argument count", () => {
  const parent = { path: "src/P.php", content: "<?php\nclass P { function foo() {} }\n" };

  it("does not prove an abstract trait method next to the inherited method", async () => {
    const files = [
      parent,
      { path: "src/T.php", content: "<?php\ntrait T { abstract function foo(); }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { use T; function run() { $this->foo(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzePhp(files, extra);
      expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> T.foo heuristic"]);
      expect(ambiguities(response)).toEqual([{ reason: SEVERAL, candidates: ["T.foo", "P.foo"] }]);
    }
  });

  it("does the same through a grandparent", async () => {
    const files = [
      parent,
      { path: "src/B.php", content: "<?php\nclass B extends P { use T; }\n" },
      { path: "src/T.php", content: "<?php\ntrait T { abstract function foo(); }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends B { function run() { $this->foo(); } }\n" },
    ];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["C.run -> T.foo heuristic"]);
  });

  it("does not prove an abstract trait constructor next to the inherited one", async () => {
    const files = [
      { path: "src/P.php", content: "<?php\nclass P { function __construct() {} }\n" },
      { path: "src/T.php", content: "<?php\ntrait T { abstract public function __construct(); }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { use T; }\n" },
      { path: "src/M.php", content: "<?php\nclass M { function make() { return new C(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzePhp(files, extra);
      expect(phpEdgeLines(response, "CALLS")).toEqual(["M.make -> T.__construct heuristic"]);
      expect(ambiguities(response).map((entry) => entry.reason)).toEqual([SEVERAL]);
    }
  });

  it("does not prove the abstract method of one trait next to a concrete method of the trait another trait uses", async () => {
    const files = [
      { path: "src/X.php", content: "<?php\ntrait X { function foo() {} }\n" },
      { path: "src/T1.php", content: "<?php\ntrait T1 { abstract function foo(); }\n" },
      { path: "src/T2.php", content: "<?php\ntrait T2 { use X; }\n" },
      { path: "src/C.php", content: "<?php\nclass C { use T1, T2; function run() { $this->foo(); } }\n" },
    ];
    const response = await analyzePhp(files);
    expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> T1.foo heuristic"]);
    expect(ambiguities(response).map((entry) => entry.reason)).toEqual([SEVERAL]);
  });

  it("caps a parent method that an alias of a trait may shadow", async () => {
    const files = [
      { path: "src/P.php", content: "<?php\nclass P { function bar() {} }\n" },
      { path: "src/T.php", content: "<?php\ntrait T { function foo() {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { use T { foo as bar; } function run() { $this->bar(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzePhp(files, extra);
      expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> P.bar heuristic"]);
      expect(ambiguities(response).map((entry) => entry.reason)).toEqual([ADAPTED]);
    }
  });

  it("does not prove a trait method when insteadof may pick the one of a trait that trait uses", async () => {
    const files = [
      { path: "src/X.php", content: "<?php\ntrait X { function foo() {} }\n" },
      { path: "src/T1.php", content: "<?php\ntrait T1 { function foo() {} }\n" },
      { path: "src/T2.php", content: "<?php\ntrait T2 { use X; }\n" },
      { path: "src/C.php", content: "<?php\nclass C { use T1, T2 { T2::foo insteadof T1; } function run() { $this->foo(); } }\n" },
    ];
    const response = await analyzePhp(files);
    expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> T1.foo heuristic"]);
    expect(ambiguities(response).map((entry) => entry.reason)).toEqual([SEVERAL]);
  });

  it("caps a trait method that insteadof may redirect when no other declaration is visible", async () => {
    const files = [
      { path: "src/T1.php", content: "<?php\ntrait T1 { function foo() {} }\n" },
      { path: "src/T2.php", content: "<?php\ntrait T2 { use \\Lib\\X; }\n" },
      { path: "src/C.php", content: "<?php\nclass C { use T1, T2 { T2::foo insteadof T1; } function run() { $this->foo(); } }\n" },
    ];
    const response = await analyzePhp(files);
    expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> T1.foo heuristic"]);
    expect(ambiguities(response).map((entry) => entry.reason)).toEqual([OPEN_CHAIN]);
  });

  it("keeps a trait method verified when the use has no adaptation block", async () => {
    const files = [
      { path: "src/T.php", content: "<?php\ntrait T { function foo() {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C { use T; function run() { $this->foo(); } }\n" },
    ];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["C.run -> T.foo verified"]);
  });

  it("calls the member of the class even when the call has more arguments than it declares", async () => {
    const files = [
      { path: "src/T.php", content: "<?php\ntrait T { function log($a, $b) {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C { use T; function log() { $args = func_get_args(); } function run() { $this->log(1, 2); } }\n" },
    ];
    for (const extra of MODES) {
      expect(phpEdgeLines(await analyzePhp(files, extra), "CALLS").filter((line) => line.startsWith("C.run"))).toEqual(["C.run -> C.log verified"]);
    }
  });

  it("calls the member of the class over a private parent method with more parameters", async () => {
    const files = [
      { path: "src/P.php", content: "<?php\nclass P { private function log($a, $b) {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { function log() {} function run() { $this->log(1, 2); } }\n" },
    ];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["C.run -> C.log verified"]);
  });

  it("matches the inherited method by name whatever the argument count", async () => {
    const one = [
      { path: "src/P.php", content: "<?php\nclass P { function foo($a) {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { function run() { $this->foo(1, 2); } }\n" },
    ];
    for (const extra of MODES) {
      expect(phpEdgeLines(await analyzePhp(one, extra), "CALLS")).toEqual(["C.run -> P.foo verified"]);
    }
    const two = [
      { path: "src/P.php", content: "<?php\nclass P { function foo($a) {} }\n" },
      { path: "src/T.php", content: "<?php\ntrait T { function foo() {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { use T; function run() { $this->foo(1); } }\n" },
    ];
    const response = await analyzePhp(two);
    expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> T.foo heuristic"]);
    expect(ambiguities(response).map((entry) => entry.reason)).toEqual([SEVERAL]);
  });

  it("binds a function of the namespace before a global one that takes more arguments", async () => {
    const files = [
      { path: "src/a.php", content: "<?php\nnamespace A;\nfunction foo() {}\nfunction run() { foo(1); }\n" },
      { path: "src/g.php", content: "<?php\nfunction foo($a) {}\n" },
    ];
    for (const extra of MODES) {
      expect(phpEdgeLines(await analyzePhp(files, extra), "CALLS").filter((line) => line.startsWith("A\\run"))).toEqual(["A\\run -> A\\foo verified"]);
    }
  });
});

describe("PHP: names of methods and functions are compared without regard to case", () => {
  it("does not prove an inherited method that a method with another spelling of the name overrides", async () => {
    const files = [
      { path: "src/P.php", content: "<?php\nclass P { function foo() {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { function FOO() {} function run() { $this->foo(); } }\n" },
    ];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["C.run -> C.FOO verified"]);
  });

  it("reaches an inherited method written with another spelling of its name", async () => {
    const files = [
      { path: "src/P.php", content: "<?php\nclass P { function foo() {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { function run() { $this->FOO(); } }\n" },
    ];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["C.run -> P.foo verified"]);
  });

  it("binds a function of the namespace written with another spelling before the global function", async () => {
    const files = [
      { path: "src/a.php", content: "<?php\nnamespace A;\nfunction foo() {}\nfunction run() { Foo(); }\n" },
      { path: "src/g.php", content: "<?php\nfunction Foo() {}\n" },
    ];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS").filter((line) => line.startsWith("A\\run"))).toEqual(["A\\run -> A\\foo verified"]);
  });
});
