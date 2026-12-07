/**
 * PHP: which method a call through `self::` or `$this->` inside a trait reaches, and what a class that is declared at run time can bind.
 * - Inside a trait these names stand for the class that uses the trait. The method that runs is the one that class resolves the name to: its own method, then
 *   its traits' methods after `insteadof` and `as` (a clash is a fatal error without them), then the inherited ones (manual, Traits, Precedence; Zend
 *   `zend_add_trait_method`: an abstract trait method is satisfied by an inherited one or replaced by another trait's concrete one).
 * - An anonymous class is a class: its own method overrides the trait's, and it may use a trait.
 * - A class declared inside an `if` exists only when no other class of the name does, so everything reached through it is conditional: the constructor and the
 *   methods it inherits, the trait members, and the classes on the way.
 * - The users of a trait are collected in a bounded, linear walk; a cut answers "unknown".
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

type Response = Awaited<ReturnType<typeof analyzePhp>>;

const php = (...sources: string[]): Promise<Response> => analyzePhp(sources.map((content, at) => ({ path: `src/F${String(at)}.php`, content })));
const src = (...lines: string[]): string => ["<?php", ...lines].join("\n");
const from = (response: Response, caller: string): string[] => edgeLines(response, "CALLS").filter((line) => line.startsWith(`${caller} ->`));
const notVerified = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => !line.endsWith(" verified"));

describe("PHP: an anonymous class that uses the trait", () => {
  it("overrides the method of the trait when it declares the name (instance)", async () => {
    const response = await php(src("trait T {", "    public function m() { echo 'T'; }", "    public function go() { $this->m(); }", "}", "class K {", "    public function make() { return new class { use T; public function m() { echo 'anon'; } }; }", "}"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("overrides the method of the trait when it declares the name (static self::)", async () => {
    const response = await php(src("trait T {", "    public static function m() {}", "    public static function go() { self::m(); }", "}", "class K {", "    public function make() { return new class { use T; public static function m() {} }; }", "}"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("uses the trait through another trait", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "trait U { use T; }", "$o = new class { use U; public function m() {} };"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("an anonymous class that uses another trait leaves the trait proven", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "trait Other { public function x() {} }", "class C { use T; }", "$o = new class { use Other; };"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m verified"]);
  });
});

describe("PHP: the class that uses a trait resolves the name by the order of the language", () => {
  it("U::m insteadof T makes the method of U run (static)", async () => {
    const response = await php(src("trait T {", "    public static function m() {}", "    public static function go() { self::m(); }", "}", "trait U { public static function m() {} }", "final class C { use T, U { U::m insteadof T; } }"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("U::m insteadof T makes the method of U run ($this)", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "trait U { public function m() {} }", "final class C { use T, U { U::m insteadof T; } }"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("an alias with as is an adaptation", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "class C { use T { m as protected hidden; } }"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("a method that another trait of the class declares is a clash, not proof", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "trait U { public function m() {} }", "class C { use T, U; }"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("a method that a trait on the way declares overrides the trait", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "trait U { use T; public function m() {} }", "class C { use U; }"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("an abstract trait method is satisfied by the parent's concrete method (static)", async () => {
    const response = await php(src("trait T {", "    abstract public static function m();", "    public static function go() { self::m(); }", "}", "class P { public static function m() {} }", "class C extends P { use T; }"));
    expect(notVerified(from(response, "T.go"))).toBe(true);
  });

  it("an abstract trait method is satisfied by a sibling trait's concrete method", async () => {
    const response = await php(src("trait T {", "    abstract public static function m();", "    public static function go() { self::m(); }", "}", "trait U { public static function m() {} }", "class C { use T, U; }"));
    expect(notVerified(from(response, "T.go"))).toBe(true);
  });

  it("an abstract trait method is satisfied by a sibling trait ($this)", async () => {
    const response = await php(src("trait T {", "    abstract public function m();", "    public function go() { $this->m(); }", "}", "trait U { public function m() {} }", "class C { use T, U; }"));
    expect(notVerified(from(response, "T.go"))).toBe(true);
  });

  it("an abstract trait method is satisfied by the class itself", async () => {
    const response = await php(src("trait T {", "    abstract public function m();", "    public function go() { $this->m(); }", "}", "class C { use T; public function m() {} }"));
    expect(notVerified(from(response, "T.go"))).toBe(true);
  });

  it("a trait outside the request may declare the name", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "class C { use T, \\Vendor\\Extra; }"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("an inherited method of the same name does not override the trait's (control)", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "class P { public function m() {} }", "class C extends P { use T; }"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m verified"]);
  });

  it("an unrelated trait on the class does not cap (control)", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function go() { $this->m(); }", "}", "trait U { public function other() {} }", "class C { use T, U; }"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m verified"]);
  });

  it("a method found in a trait the trait uses is proven only when no class declares it itself", async () => {
    const proven = await php(src("trait V { public function m() {} }", "trait T {", "    use V;", "    public function go() { $this->m(); }", "}", "class C { use T; }"));
    expect(from(proven, "T.go")).toEqual(["T.go -> V.m verified"]);
    const capped = await php(src("trait V { public function m() {} }", "trait T {", "    use V;", "    public function go() { $this->m(); }", "}", "class C { use T; public function m() {} }"));
    expect(from(capped, "T.go")).toEqual(["T.go -> V.m heuristic"]);
  });
});

describe("PHP: a member reached through a class that is declared at run time", () => {
  it("an inherited constructor", async () => {
    const response = await php(src("class P { public function __construct() {} public static function m() {} }", "if (!class_exists('C')) { class C extends P {} }", "function f() { new C(); C::m(); }"));
    expect(from(response, "f")).toEqual(["f -> P.__construct heuristic", "f -> P.m heuristic"]);
  });

  it("a trait member", async () => {
    const response = await php(src("trait T { public static function m() {} }", "if (!class_exists('C')) { class C { use T; } }", "function f() { C::m(); }"));
    expect(from(response, "f")).toEqual(["f -> T.m heuristic"]);
  });

  it("a method inherited from a grandparent through a guarded parent class", async () => {
    const response = await php(src("class G { public static function m() {} }", "if (!class_exists('P')) { class P extends G {} }", "class C extends P {}", "function f() { C::m(); }"));
    expect(from(response, "f")).toEqual(["f -> G.m heuristic"]);
  });

  it("a guarded interface is on the path of an inherited constant method (control: the class itself)", async () => {
    const response = await php(src("class P { public static function m() {} }", "if (!class_exists('C')) { class C extends P { public static function m() {} } }", "function f() { C::m(); }"));
    expect(from(response, "f")).toEqual(["f -> C.m heuristic"]);
  });

  it("a type name through a typed receiver", async () => {
    const response = await php(src("class P { public function m() {} }", "if (!class_exists('C')) { class C extends P {} }", "function f(C $c) { $c->m(); }"));
    expect(notVerified(from(response, "f"))).toBe(true);
  });

  it("an unconditional class that extends an unconditional class stays proven (control)", async () => {
    const response = await php(src("class P { public function __construct() {} public static function m() {} }", "class C extends P {}", "function f() { new C(); C::m(); }"));
    expect(from(response, "f")).toEqual(["f -> P.__construct verified", "f -> P.m verified"]);
  });

  it("new self inside a guarded class is not capped by the guard (control)", async () => {
    const response = await php(src("if (!class_exists('C')) { class C { public function __construct() {} public static function make() { return new self(); } } }"));
    expect(from(response, "C.make")).toEqual(["C.make -> C.__construct heuristic"]);
  });
});

describe("PHP: the users of a trait are collected in a bounded walk", () => {
  const chain = (length: number, call: number): string => {
    const lines = ["<?php"];
    for (let at = 0; at < length; at += 1) {
      const body = at === call ? " public function m() {} public function go() { $this->m(); }" : "";
      lines.push(`trait T${String(at)} ${at + 1 < length ? `{ use T${String(at + 1)};${body} }` : `{${body} }`}`);
    }
    return lines.join("\n");
  };

  it("a chain of 8000 traits is analyzed in linear time", async () => {
    const started = performance.now();
    const response = await analyzePhp([{ path: "src/chain.php", content: chain(8000, 0) }]);
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(from(response, "T0.go")).toEqual(["T0.go -> T0.m verified"]);
  }, 60_000);

  it("a trait that more than the hop cap of traits use is not proven", async () => {
    const lines = ["<?php", "trait Base { public function m() {} public function go() { $this->m(); } }"];
    for (let at = 0; at < 40; at += 1) lines.push(`trait L${String(at)} { use ${at === 0 ? "Base" : `L${String(at - 1)}`}; }`);
    lines.push("class C { use L39; }");
    const response = await analyzePhp([{ path: "src/deep.php", content: lines.join("\n") }]);
    expect(from(response, "Base.go")).toEqual(["Base.go -> Base.m heuristic"]);
  });

  it("a trait used through a few traits is proven", async () => {
    const response = await php(src("trait Base { public function m() {} public function go() { $this->m(); } }", "trait L0 { use Base; }", "trait L1 { use L0; }", "class C { use L1; }"));
    expect(from(response, "Base.go")).toEqual(["Base.go -> Base.m verified"]);
  });
});
