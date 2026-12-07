/**
 * PHP: every path that a call takes to a declaration, and every type that can use a trait.
 * - An enum has `cases`, and for a backed enum `from` and `tryFrom`, as methods of its own from the moment it is compiled (`zend_enum_register_funcs` sets the scope of
 *   the function to the enum); `zend_add_trait_method` leaves a method of the class in place, so a trait method of that name is never added to an enum.
 * - A named class, enum or trait declared in a function is a type like any other, also when the function is declared inside a method of an anonymous class.
 * - A class declared at run time (an `if` guard) may be another class of the name, so everything reached through it is conditional. That holds for `Name::m()`,
 *   `new Name`, and also for the paths that start at the class of the code: `self::`, `static::`, `parent::`, `$this->`, `parent::__construct()` and the trait chain.
 * - A type with more clauses than the reader keeps (`MAX_HERITAGE_PER_OWNER`) has clauses that were dropped: its graph is open and it may use any trait.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

type Response = Awaited<ReturnType<typeof analyzePhp>>;

const php = (...sources: string[]): Promise<Response> => analyzePhp(sources.map((content, at) => ({ path: `src/F${String(at)}.php`, content })));
const src = (...lines: string[]): string => ["<?php", ...lines].join("\n");
const from = (response: Response, caller: string): string[] => edgeLines(response, "CALLS").filter((line) => line.startsWith(`${caller} ->`));
const capped = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => !line.endsWith(" verified"));
const proven = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => line.endsWith(" verified"));

describe("PHP: an enum that uses a trait keeps its implicit methods", () => {
  it("cases() of a pure enum, through $this and self", async () => {
    const response = await php(src("trait T {", "    public static function cases(): array { return []; }", "    public function go() { return $this->cases(); }", "    public static function gs() { return self::cases(); }", "}", "enum E { use T; case A; }"));
    expect(capped(from(response, "T.go"))).toBe(true);
    expect(capped(from(response, "T.gs"))).toBe(true);
  });

  it("tryFrom() of a backed enum", async () => {
    const response = await php(src("trait T {", "    public static function tryFrom($v) { return null; }", "    public static function go() { return self::tryFrom('a'); }", "}", "enum E: string { use T; case A = 'a'; }"));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("from() of a backed enum, through static", async () => {
    const response = await php(src("trait T {", "    public static function from($v) { return null; }", "    public static function go() { return static::from('a'); }", "}", "enum E: string { use T; case A = 'a'; }"));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("the name is read without regard to case", async () => {
    const response = await php(src("trait T {", "    public static function CASES(): array { return []; }", "    public static function go() { return self::Cases(); }", "}", "enum E { use T; case A; }"));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("an enum that uses the trait through another trait", async () => {
    const response = await php(src("trait T {", "    public static function cases(): array { return []; }", "    public static function go() { return self::cases(); }", "}", "trait T2 { use T; }", "enum E { use T2; case A; }"));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("an enum and a class use the same trait", async () => {
    const response = await php(src("trait T {", "    public static function cases(): array { return []; }", "    public static function go() { return self::cases(); }", "}", "class K { use T; }", "enum E { use T; case A; }"));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("control: a trait method with another name is the method the enum runs", async () => {
    const response = await php(src("trait T {", "    public static function make() { return 1; }", "    public static function go() { return self::make(); }", "}", "enum E { use T; case A; }"));
    expect(proven(from(response, "T.go"))).toBe(true);
  });

  it("control: a class that uses a trait with a method named cases keeps it", async () => {
    const response = await php(src("trait T {", "    public static function cases(): array { return []; }", "    public static function go() { return self::cases(); }", "}", "class K { use T; }"));
    expect(proven(from(response, "T.go"))).toBe(true);
  });
});

describe("PHP: a named type declared in a function inside a method of an anonymous class is a user of the trait", () => {
  const hosted = (declaration: string): string => `$o = new class { public function build() { function mk() { ${declaration} } return mk(); } };`;

  it("a class that overrides the method ($this)", async () => {
    const response = await php(src("trait T { public function m() { echo 'T'; } public function go() { $this->m(); } }", hosted("class Inner { use T; public function m() { echo 'inner'; } } return new Inner();")));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("a class that overrides the method (self::)", async () => {
    const response = await php(src("trait T { public static function m() {} public static function go() { self::m(); } }", hosted("class Inner { use T; public static function m() {} } return new Inner();")));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("an enum that declares a method of the trait's name through the trait", async () => {
    const response = await php(src("trait T { public static function cases() { return []; } public static function go() { return self::cases(); } }", hosted("enum Inner { use T; case A; } return Inner::A;")));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("a class in a closure in the method", async () => {
    const response = await php(src("trait T { public function m() {} public function go() { $this->m(); } }", "$o = new class { public function build() { $f = function () { function mk2() { class Inner2 { use T; public function m() {} } } }; } };"));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("a class in a function in a method of a named class", async () => {
    const response = await php(src("trait T { public function m() {} public function go() { $this->m(); } }", "class N { public function run() { function mk4() { class Inner4 { use T; public function m() {} } } } }"));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("an anonymous class inside the named class that sits inside an anonymous class", async () => {
    const response = await php(src("trait T { public function m() {} public function go() { $this->m(); } }", hosted("class Inner { public function z() { return new class { use T; public function m() {} }; } }")));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("control: a class there that does not use the trait", async () => {
    const response = await php(src("trait T { public function m() {} public function go() { $this->m(); } }", "class User { use T; }", hosted("class Inner { public function m() {} }")));
    expect(proven(from(response, "T.go"))).toBe(true);
  });

  it("control: a class there that uses the trait and declares nothing of the name is the method of the trait", async () => {
    const response = await php(src("trait T { public function m() {} public function go() { $this->m(); } }", hosted("class Inner { use T; }")));
    expect(proven(from(response, "T.go"))).toBe(true);
  });
});

describe("PHP: a conditional type on the way of self::, static::, parent::, $this->, parent::__construct() and the trait chain caps", () => {
  const GUARD = "if (!class_exists('P')) { class P extends G {} }";

  it("self:: and static:: of a static method through a guarded parent", async () => {
    const response = await php(src("class G { public static function m() {} }", GUARD, "class C extends P { public static function f() { self::m(); static::m(); } }"));
    expect(capped(from(response, "C.f"))).toBe(true);
  });

  it("$this-> and parent:: through a guarded parent", async () => {
    const response = await php(src("class G { public function m() {} }", GUARD, "class C extends P { public function g() { $this->m(); parent::m(); } }"));
    expect(capped(from(response, "C.g"))).toBe(true);
  });

  it("parent::__construct() through a guarded parent", async () => {
    const response = await php(src("class G { public function __construct() {} }", GUARD, "class C extends P { public function __construct() { parent::__construct(); } }"));
    expect(capped(from(response, "C.__construct"))).toBe(true);
  });

  it("new self through a guarded parent", async () => {
    const response = await php(src("class G { public function __construct() {} }", GUARD, "class C extends P { public function h() { return new self(); } }"));
    expect(capped(from(response, "C.h"))).toBe(true);
  });

  it("a guarded class in the middle of a chain", async () => {
    const response = await php(src("class G { public static function m() {} }", "class P1 extends G {}", "if (!class_exists('P2')) { class P2 extends P1 {} }", "class P3 extends P2 {}", "class C extends P3 { public static function f() { self::m(); } }"));
    expect(capped(from(response, "C.f"))).toBe(true);
  });

  it("a trait of a guarded parent", async () => {
    const response = await php(src("trait TT { public function m() {} }", "if (!class_exists('P')) { class P { use TT; } }", "class C extends P { public function g() { $this->m(); parent::m(); } }"));
    expect(capped(from(response, "C.g"))).toBe(true);
  });

  it("a guarded trait that a trait of the chain uses, from a class and from a trait", async () => {
    const chain = ["trait T3 { function m() {} }", "if (!trait_exists('T2')) { trait T2 { use T3; } }"];
    const fromClass = await php(src(...chain, "class C { use T2; function go() { $this->m(); } }"));
    expect(capped(from(fromClass, "C.go"))).toBe(true);
    const fromTrait = await php(src(...chain, "trait T { use T2; function go() { $this->m(); } }", "class C { use T; }"));
    expect(capped(from(fromTrait, "T.go"))).toBe(true);
  });

  it("a guarded trait that a parent uses", async () => {
    const response = await php(src("trait TT { public function m() {} }", "if (!trait_exists('TU')) { trait TU { use TT; } }", "class P { use TU; }", "class C extends P { public function g() { $this->m(); } }"));
    expect(capped(from(response, "C.g"))).toBe(true);
  });

  it("a guarded interface on the way of an abstract method", async () => {
    const response = await php(src("interface I { public function im(); }", "if (!interface_exists('J')) { interface J extends I {} }", "abstract class C implements J { public function g() { $this->im(); } }"));
    expect(capped(from(response, "C.g"))).toBe(true);
  });

  it("control: no conditional type on the way", async () => {
    const response = await php(src("class G { public static function m() {} public function n() {} }", "class P extends G {}", "class C extends P { public static function f() { self::m(); static::m(); } public function g() { $this->n(); parent::n(); } }"));
    expect(proven(from(response, "C.f"))).toBe(true);
    expect(proven(from(response, "C.g"))).toBe(true);
  });

  it("control: the class of the code is itself guarded, the code that runs is its own", async () => {
    const response = await php(src("class G { public static function m() {} }", "class P extends G {}", "if (!class_exists('C')) { class C extends P { public static function f() { self::m(); } } }"));
    expect(proven(from(response, "C.f"))).toBe(true);
  });

  it("control: a guarded class that is not on the way", async () => {
    const response = await php(src("class G { public static function m() {} }", "class P extends G {}", "if (!class_exists('Q')) { class Q {} }", "class C extends P { public static function f() { self::m(); } }"));
    expect(proven(from(response, "C.f"))).toBe(true);
  });
});

describe("PHP: a type with more clauses than the reader keeps has an open graph", () => {
  const interfaces = (count: number): string => Array.from({ length: count }, (_, at) => `interface I${String(at)} {}`).join("\n");
  const names = (count: number): string => Array.from({ length: count }, (_, at) => `I${String(at)}`).join(", ");
  const TRAIT = "trait T { public function m() {} public function go() { $this->m(); } }";

  it("a trait used after 256 interfaces is used", async () => {
    const response = await php(src(TRAIT, interfaces(256), `class C implements ${names(256)} { use T; public function m() {} }`));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("a trait used after 300 interfaces is used", async () => {
    const response = await php(src(TRAIT, interfaces(300), `class C implements ${names(300)} { use T; public function m() {} }`));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("a trait that is the last of 301 traits of one use clause", async () => {
    const traits = Array.from({ length: 300 }, (_, at) => `trait U${String(at)} {}`).join("\n");
    const uses = Array.from({ length: 300 }, (_, at) => `U${String(at)}`).join(", ");
    const response = await php(src(TRAIT, traits, `class C { use ${uses}, T; public function m() {} }`));
    expect(capped(from(response, "T.go"))).toBe(true);
  });

  it("the members of the supertypes that follow the cap are not proven absent", async () => {
    const response = await php(src(interfaces(257), `interface J extends ${names(257)} {}`, "class G { public function m() {} }", "class C extends G implements J { public function g() { $this->m(); } }"));
    expect(capped(from(response, "C.g"))).toBe(true);
  });

  it("control: 255 interfaces and the trait are all read", async () => {
    const response = await php(src(TRAIT, interfaces(255), `class C implements ${names(255)} { use T; }`));
    expect(proven(from(response, "T.go"))).toBe(true);
  });

  it("control: exactly 256 clauses are all read", async () => {
    const response = await php(src(interfaces(256), `interface J extends ${names(256)} {}`, "class G { public function m() {} }", "class C extends G implements J { public function g() { $this->m(); } }"));
    expect(proven(from(response, "C.g"))).toBe(true);
  });
});
