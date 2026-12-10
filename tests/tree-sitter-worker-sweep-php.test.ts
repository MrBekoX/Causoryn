/**
 * PHP sweep: every construct that introduces a name or a receiver is either modelled, capped with a
 * fixed reason, or never reaches a `verified` edge (manual: Namespaces, Classes and Objects, Visibility,
 * Overloading, Traits, Enumerations, Late Static Bindings, Anonymous functions). Each test names the
 * construct in its title.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

const CLOSURE = "the call is inside a closure, whose $this and class scope may be rebound with Closure::bind, bindTo or call";
const DAMAGED = "the call is in a part of the file that the parser could not read, so the declaration that holds it may be missing or misplaced";

function reasons(response: { edges: readonly { kind: string; ambiguity?: { reason: string } }[] }): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
}

const php = (content: string): Promise<Awaited<ReturnType<typeof analyzePhp>>> => analyzePhp([{ path: "src/A.php", content }]);

describe("PHP sweep: constructs that bind a name or a receiver", () => {
  it("self, static and parent in a method bind the class and its parents (verified)", async () => {
    const source = "<?php\nclass P { public static function ps() {} public function pm() {} }\nclass A extends P {\n  public function own() {}\n  public function run() {\n    $this->own();\n    self::ps();\n    static::ps();\n    parent::pm();\n  }\n}\n";
    expect(edgeLines(await php(source), "CALLS")).toEqual(["A.run -> A.own verified", "A.run -> P.pm verified", "A.run -> P.ps verified"]);
  });

  it("closure: $this, self, parent, new self and new static are capped, because the closure may be rebound", async () => {
    const source = "<?php\nclass P { public function __construct() {} public function pm() {} public static function ps() {} }\nclass A extends P {\n  public function own() {}\n  public function run() {\n    $f = function () {\n      $this->own();\n      self::ps();\n      parent::pm();\n      new self();\n      new static();\n    };\n  }\n}\n";
    const response = await php(source);
    expect(edgeLines(response, "CALLS")).toEqual([
      "A.run -> A.own heuristic",
      "A.run -> P.__construct heuristic",
      "A.run -> P.pm heuristic",
      "A.run -> P.ps heuristic",
    ]);
    expect(new Set(reasons(response))).toEqual(new Set([CLOSURE]));
  });

  it("arrow function: $this is capped like a closure", async () => {
    const source = "<?php\nclass A {\n  public function own() {}\n  public function run() {\n    $f = fn() => $this->own();\n  }\n}\n";
    const response = await php(source);
    expect(edgeLines(response, "CALLS")).toEqual(["A.run -> A.own heuristic"]);
    expect(reasons(response)).toEqual([CLOSURE]);
  });

  it("a call by name inside a closure is not capped: the function scope does not change", async () => {
    const source = "<?php\nfunction helper() {}\nclass A {\n  public function run() {\n    $f = function () {\n      helper();\n    };\n  }\n}\n";
    expect(edgeLines(await php(source), "CALLS")).toEqual(["A.run -> helper verified"]);
  });

  it("anonymous class: $this, self and parent are not the enclosing class, so they are unresolved", async () => {
    const source = "<?php\nclass P { public function pm() {} public static function ps() {} }\nclass A extends P {\n  public function run() {\n    $o = new class extends P {\n      public function m() {\n        $this->pm();\n        self::ps();\n        parent::pm();\n      }\n    };\n  }\n}\n";
    expect(edgeLines(await php(source), "CALLS")).toEqual(["A.run -> $this->pm unresolved", "A.run -> parent::pm unresolved", "A.run -> self::ps unresolved"]);
  });

  it("trait conflict and adaptation: a class that adapts its traits never gets a verified inherited call", async () => {
    const source = "<?php\ntrait T { public function both() {} }\ntrait U { public function both() {} }\nclass A {\n  use T, U { T::both insteadof U; U::both as protected other; }\n  public function run() {\n    $this->both();\n    $this->other();\n  }\n}\n";
    const lines = edgeLines(await php(source), "CALLS");
    expect(lines.every((line) => !line.endsWith(" verified"))).toBe(true);
    expect(lines).toEqual(["A.run -> $this->other unresolved", "A.run -> T.both heuristic", "A.run -> U.both heuristic"]);
  });

  it("abstract method: a call binds the declaration of the class, and static:: does too", async () => {
    const source = "<?php\nabstract class Ab {\n  abstract protected function a();\n  public function go() {\n    $this->a();\n    static::a();\n  }\n}\n";
    expect(edgeLines(await php(source), "CALLS")).toEqual(["Ab.go -> Ab.a verified"]);
  });

  it("first-class callable syntax creates no call edge", async () => {
    const source = "<?php\nfunction helper() {}\nclass A {\n  public function own() {}\n  public function run() {\n    $f = $this->own(...);\n    $g = helper(...);\n  }\n}\n";
    expect(edgeLines(await php(source), "CALLS")).toEqual([]);
  });

  it("function namespace fallback: a name in a namespace binds the function of the namespace first, then the global one", async () => {
    const files = [
      { path: "src/G.php", content: "<?php\nfunction both() {}\nfunction onlyGlobal() {}\n" },
      { path: "src/N.php", content: "<?php\nnamespace App;\nfunction both() {}\nfunction run() {\n  both();\n  onlyGlobal();\n}\n" },
    ];
    expect(edgeLines(await analyzePhp(files), "CALLS")).toEqual(["App\\run -> App\\both verified", "App\\run -> onlyGlobal verified"]);
  });

  it("function namespace fallback: the global function is only heuristic in an incomplete request", async () => {
    const files = [
      { path: "src/G.php", content: "<?php\nfunction onlyGlobal() {}\n" },
      { path: "src/N.php", content: "<?php\nnamespace App;\nfunction run() {\n  onlyGlobal();\n}\n" },
    ];
    expect(edgeLines(await analyzePhp(files, { incomplete: true }), "CALLS")).toEqual(["App\\run -> onlyGlobal heuristic"]);
  });

  it("use function: an imported function binds before the global one, and an import outside the request is heuristic", async () => {
    const files = [{ path: "src/N.php", content: "<?php\nnamespace App;\nuse function Lib\\helper;\nfunction run() {\n  helper();\n}\n" }];
    expect(edgeLines(await analyzePhp(files), "CALLS")).toEqual(["App\\run -> Lib\\helper heuristic"]);
  });

  it("a part of the file that the parser could not read caps its calls", async () => {
    const source = "<?php\nfunction ok() {}\nfunction run() {\n  try {\n    ok();\n  } catch {\n    ok();\n  }\n}\n";
    const response = await php(source);
    expect(edgeLines(response, "CALLS")).toEqual(["run -> ok heuristic"]);
    expect(reasons(response)).toEqual([DAMAGED]);
  });
});
