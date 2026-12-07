/**
 * PHP class scope. The class scope of a call decides which private and protected methods it may reach and
 * whether `$this` exists for the magic method choice (manual: Classes and Objects, Visibility; Overloading;
 * Anonymous classes; Closure::bind). The scope is the class that holds the code: inside `new class { ... }` it
 * is the anonymous class, and inside a closure it may be any class (`Closure::bind`, `bindTo`, `call`). A
 * call in a part of the file the parser could not read is capped whatever its form is.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

const CLOSURE = "the call is inside a closure, whose $this and class scope may be rebound with Closure::bind, bindTo or call";
const ANONYMOUS =
  "the call is inside an anonymous class body or an object expression, whose own members and supertypes may bind the name instead of the enclosing type";
const DAMAGED = "the call is in a part of the file that the parser could not read, so the declaration that holds it may be missing or misplaced";

type Response = Awaited<ReturnType<typeof analyzePhp>>;

function reasons(response: Response): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

const php = (content: string): Promise<Response> => analyzePhp([{ path: "src/A.php", content }]);

const HOLDER =
  "<?php\nclass B {}\nclass A {\n  private static function priv() {}\n  protected static function prot() {}\n  public static function pub() {}\n  public static function __callStatic($n, $a) {}\n";

describe("PHP class scope: a call inside an anonymous class", () => {
  it("Name::priv() is capped: the scope is the anonymous class, not A", async () => {
    const response = await php(`${HOLDER}  public function run() { return new class { public function m() { return A::priv(); } }; }\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.priv heuristic"]);
    expect(reasons(response)).toEqual([ANONYMOUS]);
  });

  it("Name::priv() is capped when the anonymous class extends the named class: a private method is not inherited", async () => {
    const response = await php(`${HOLDER}  public function run() { return new class extends A { public function m() { return A::priv(); } }; }\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.priv heuristic"]);
    expect(reasons(response)).toEqual([ANONYMOUS]);
  });

  it("Name::prot() is capped: the anonymous class is not known to be a subclass", async () => {
    const response = await php(`${HOLDER}  public function run() { return new class { public function m() { return A::prot(); } }; }\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.prot heuristic"]);
    expect(reasons(response)).toEqual([ANONYMOUS]);
  });

  it("a typed receiver is never verified: the parameters of an anonymous class method are not tracked", async () => {
    const response = await php(`${HOLDER}  private function hidden() {}
  public function run(A $o) { return new class { public function m(A $x) { return $x->hidden(); } }; }
}
`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> $x->hidden unresolved"]);
  });

  it("a public method named with Name:: stays verified", async () => {
    const response = await php(`${HOLDER}  public function run() { return new class { public function m() { return A::pub(); } }; }\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.pub verified"]);
  });

  it("U::missing() reaches both magic methods: $this of the anonymous class decides, not the enclosing method", async () => {
    const source = "<?php\nclass U {\n  public function __call($n, $a) {}\n  public static function __callStatic($n, $a) {}\n  public function run() { return new class { public function m() { return U::missing(); } }; }\n}\n";
    const response = await php(source);
    expect(edgeLines(response, "CALLS")).toEqual(["U.run -> U.__call heuristic", "U.run -> U.__callStatic heuristic"]);
  });

  it("new T() with a private constructor is capped", async () => {
    const source = "<?php\nclass T { private function __construct() {} public static function make() { return new class { public function m() { return new T(); } }; } }\n";
    const response = await php(source);
    const lines = edgeLines(response, "CALLS");
    expect(lines.filter((line) => line.endsWith(" verified"))).toEqual([]);
    expect(lines).toContain("T.make -> T.__construct heuristic");
  });
});

describe("PHP class scope: a call inside a closure", () => {
  it("Name::priv() is capped, because Closure::bind may change the scope", async () => {
    const response = await php(`${HOLDER}  public function run() { $f = function () { return A::priv(); }; return Closure::bind($f, null, B::class)(); }\n}\n`);
    expect(edgeLines(response, "CALLS")).toContain("A.run -> A.priv heuristic");
    expect(reasons(response)).toContain(CLOSURE);
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("A.priv"))).toEqual(["A.run -> A.priv heuristic"]);
  });

  it("Name::prot() is capped in a closure", async () => {
    const response = await php(`${HOLDER}  public function run() { $f = function () { return A::prot(); }; }\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.prot heuristic"]);
    expect(reasons(response)).toEqual([CLOSURE]);
  });

  it("a typed receiver is capped for a private method in a closure", async () => {
    const response = await php(`${HOLDER}  private function hidden() {}\n  public function run() { $f = function (A $x) { return $x->hidden(); }; }\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.hidden heuristic"]);
    expect(reasons(response)).toEqual([CLOSURE]);
  });

  it("a public method stays verified in a closure", async () => {
    const response = await php(`${HOLDER}  public function run() { $f = function () { return A::pub(); }; }\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.pub verified"]);
  });

  it("a static closure: U::missing() reaches both magic methods", async () => {
    const source = "<?php\nclass U {\n  public function __call($n, $a) {}\n  public static function __callStatic($n, $a) {}\n  public function run() { $f = static function () { return U::missing(); }; }\n}\n";
    const response = await php(source);
    expect(edgeLines(response, "CALLS")).toEqual(["U.run -> U.__call heuristic", "U.run -> U.__callStatic heuristic"]);
  });

  it("an arrow function is a closure too", async () => {
    const response = await php(`${HOLDER}  public function run() { $f = fn() => A::priv(); }\n}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.priv heuristic"]);
  });
});

describe("PHP damaged region: every call form is capped", () => {
  const source = "<?php\nfunction ok() {}\nclass C { public static function make() {} public function inst() {} }\nfunction run(C $c) { try { ok(); } catch { ok(); C::make(); new C(); $c->inst(); } }\n";

  it("a bare call, Name::m(), new T() and a typed receiver are all heuristic with the damaged reason", async () => {
    const response = await php(source);
    const lines = edgeLines(response, "CALLS");
    expect(lines.filter((line) => line.endsWith(" verified"))).toEqual([]);
    expect(lines).toEqual(expect.arrayContaining(["run -> C heuristic", "run -> C.inst heuristic", "run -> C.make heuristic", "run -> ok heuristic"]));
    expect(new Set(reasons(response))).toEqual(new Set([DAMAGED]));
  });
});
