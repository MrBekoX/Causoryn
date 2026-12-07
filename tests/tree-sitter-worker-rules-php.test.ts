/**
 * PHP: a private method is accessible only from the class that declares it (manual, Classes and Objects,
 * Visibility), a call that no accessible method matches goes to __call or __callStatic (Overloading),
 * `parent::` reaches the bodies of the parent chain, class, function and constant imports live in separate
 * namespaces (Namespaces, Using namespaces), and a constructor accepts more arguments than it declares.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

const MAGIC = "a magic __call/__callStatic may receive the call";
const MISMATCH = "the type declares constructors but none accepts this number of arguments; the call may reach a generated or inherited constructor";

function reasons(response: { edges: readonly { kind: string; ambiguity?: { reason: string } }[] }): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

const MODES: readonly Record<string, unknown>[] = [{}, { incomplete: true }];

describe("PHP: a private method of a parent is not callable from a subclass", () => {
  const base = { path: "src/Base.php", content: "<?php\nclass Base { private function hidden() {} protected function shown() {} }\n" };

  it("leaves a call to a private parent method unresolved when no magic method exists", async () => {
    const files = [base, { path: "src/Child.php", content: "<?php\nclass Child extends Base { function run() { $this->hidden(); } }\n" }];
    for (const extra of MODES) expect(edgeLines(await analyzePhp(files, extra), "CALLS")).toEqual(["Child.run -> $this->hidden unresolved"]);
  });

  it("binds a protected parent method", async () => {
    const files = [base, { path: "src/Child.php", content: "<?php\nclass Child extends Base { function run() { $this->shown(); } }\n" }];
    for (const extra of MODES) expect(edgeLines(await analyzePhp(files, extra), "CALLS")).toEqual(["Child.run -> Base.shown verified"]);
  });

  it("binds a private method from inside its own class", async () => {
    const files = [{ path: "src/A.php", content: "<?php\nclass A { private function hidden() {} function run() { $this->hidden(); } }\n" }];
    expect(edgeLines(await analyzePhp(files), "CALLS")).toEqual(["A.run -> A.hidden verified"]);
  });

  it("treats a private method of a used trait as a private method of the using class", async () => {
    const files = [
      { path: "src/T.php", content: "<?php\ntrait T { private function hidden() {} }\n" },
      { path: "src/A.php", content: "<?php\nclass A { use T; function run() { $this->hidden(); } }\n" },
      { path: "src/B.php", content: "<?php\nclass B extends A { function run() { $this->hidden(); } }\n" },
    ];
    expect(edgeLines(await analyzePhp(files), "CALLS")).toEqual(["A.run -> T.hidden verified", "B.run -> $this->hidden unresolved"]);
  });
});

describe("PHP: __call and __callStatic receive what no accessible method matches", () => {
  it("sends a call to a private parent method to __call, with a heuristic", async () => {
    const files = [
      { path: "src/Base.php", content: "<?php\nclass Base { private function hidden() {} }\n" },
      { path: "src/Child.php", content: "<?php\nclass Child extends Base { function __call($n, $a) {} function run() { $this->hidden(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzePhp(files, extra);
      expect(edgeLines(response, "CALLS")).toEqual(["Child.run -> Child.__call heuristic"]);
      expect(reasons(response)).toEqual([MAGIC]);
    }
  });

  it("sends a call to a missing method to the __call of a parent", async () => {
    const files = [
      { path: "src/Base.php", content: "<?php\nclass Base { function __call($n, $a) {} }\n" },
      { path: "src/Child.php", content: "<?php\nclass Child extends Base { function run() { $this->missing(); } }\n" },
    ];
    const response = await analyzePhp(files);
    expect(edgeLines(response, "CALLS")).toEqual(["Child.run -> Base.__call heuristic"]);
    expect(reasons(response)).toEqual([MAGIC]);
  });

  it("sends a static call to __callStatic, and an instance call never to it", async () => {
    const files = [
      { path: "src/A.php", content: "<?php\nclass A { static function __callStatic($n, $a) {} function go() { self::missing(); } function run() { $this->missing(); } }\n" },
    ];
    expect(edgeLines(await analyzePhp(files), "CALLS")).toEqual(["A.go -> A.__callStatic heuristic", "A.run -> $this->missing unresolved"]);
  });

  it("keeps an accessible, unique method at its level although the class has __call", async () => {
    const files = [{ path: "src/A.php", content: "<?php\nclass A { function __call($n, $a) {} function real() {} function run() { $this->real(); } }\n" }];
    expect(edgeLines(await analyzePhp(files), "CALLS")).toEqual(["A.run -> A.real verified"]);
  });
});

describe("PHP: parent:: searches the parent chain only", () => {
  it("does not reach an interface, and the uniqueness set is the search set", async () => {
    const files = [
      { path: "src/I.php", content: "<?php\ninterface I { function foo(); }\n" },
      { path: "src/A.php", content: "<?php\nclass A implements I { function foo() {} }\n" },
      { path: "src/B.php", content: "<?php\nclass B extends A implements I { function foo() { parent::foo(); } }\n" },
    ];
    for (const extra of MODES) expect(edgeLines(await analyzePhp(files, extra), "CALLS")).toEqual(["B.foo -> A.foo verified"]);
  });

  it("leaves parent::foo() unresolved when only an interface of the class has foo", async () => {
    const files = [
      { path: "src/I.php", content: "<?php\ninterface I { function foo(); }\n" },
      { path: "src/A.php", content: "<?php\nclass A {}\n" },
      { path: "src/B.php", content: "<?php\nclass B extends A implements I { function foo() { parent::foo(); } }\n" },
    ];
    expect(edgeLines(await analyzePhp(files), "CALLS")).toEqual(["B.foo -> parent::foo unresolved"]);
  });
});

describe("PHP: class, function and constant imports are separate namespaces", () => {
  const view = { path: "src/View.php", content: "<?php\nnamespace App;\nclass View { static function make() {} }\n" };
  const helpers = { path: "src/helpers.php", content: "<?php\nnamespace App;\nfunction view() {}\n" };

  it("does not capture view() with a class import named View", async () => {
    const files = [view, helpers, { path: "src/Use.php", content: "<?php\nnamespace App;\nuse App\\View;\nclass Use1 { function run() { view(); } }\n" }];
    for (const extra of MODES) expect(edgeLines(await analyzePhp(files, extra), "CALLS")).toEqual(["App\\Use1.run -> App\\view verified"]);
  });

  it("does not capture auth() with a class import named Auth that the request does not declare", async () => {
    const text = "<?php\nnamespace App\\Http;\nuse Illuminate\\Support\\Facades\\Auth;\nfunction auth() {}\nclass Home { function show() { return auth(); } }\n";
    const files = [{ path: "src/Home.php", content: text }];
    for (const extra of MODES) expect(edgeLines(await analyzePhp(files, extra), "CALLS")).toEqual(["App\\Http\\Home.show -> App\\Http\\auth verified"]);
  });

  it("does not capture View::make() with a function import named view", async () => {
    const files = [view, helpers, { path: "src/Use.php", content: "<?php\nnamespace Other;\nuse function App\\view;\nclass Use1 { function run() { return View::make(); } }\n" }];
    expect(edgeLines(await analyzePhp(files), "CALLS").filter((line) => line.includes("Use1.run"))).toEqual(["Other\\Use1.run -> View::make unresolved"]);
  });

  it("binds a function import case-insensitively, and does not bind a const import to a call", async () => {
    const lib = { path: "src/lib.php", content: "<?php\nnamespace Lib;\nfunction Helper() {}\nconst helper = 1;\n" };
    const caller = { path: "src/Use.php", content: "<?php\nnamespace App;\nuse function Lib\\Helper;\nuse const Lib\\helper;\nclass Use1 { function run() { HELPER(); } }\n" };
    expect(edgeLines(await analyzePhp([lib, caller]), "CALLS").filter((line) => line.includes("Use1.run"))).toEqual(["App\\Use1.run -> Lib\\Helper verified"]);
  });
});

describe("PHP: a constructor accepts extra arguments", () => {
  const cls = { path: "src/C.php", content: "<?php\nclass C { function __construct($a) {} }\n" };

  it("binds new C(1, 2) to the constructor", async () => {
    const files = [cls, { path: "src/U.php", content: "<?php\nclass U { function run() { return new C(1, 2); } }\n" }];
    expect(edgeLines(await analyzePhp(files), "CALLS").filter((line) => line.startsWith("U.run"))).toEqual(["U.run -> C.__construct verified"]);
  });

  it("keeps the mismatch when fewer arguments are given than the constructor requires", async () => {
    const files = [cls, { path: "src/U.php", content: "<?php\nclass U { function run() { return new C(); } }\n" }];
    const response = await analyzePhp(files);
    expect(edgeLines(response, "CALLS").filter((line) => line.startsWith("U.run"))).toEqual(["U.run -> C heuristic"]);
    expect(reasons(response)).toEqual([MISMATCH]);
  });
});
