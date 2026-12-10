/**
 * PHP: what binds a call, and what a declaration that is made only at run time can bind.
 * - A member of the class that uses a trait overrides the member of the trait, and the trait's method runs in the class scope of the class that uses it (manual,
 *   Traits, Precedence; Zend `zend_add_trait_method` leaves the class's own method in place), so `self::m()`, `static::m()` and `$this->m()` in a trait method do
 *   not prove the method of the trait.
 * - An enum cannot be instantiated, and it is final, so `new static` in an enum is refused (manual, Enumerations; Zend `object_init_ex`).
 * - A function, a class or a constant declared inside an `if`, a function body or any statement other than a top-level declaration exists only when that code runs
 *   (manual, Functions, Conditional functions; Classes and Objects, `class_exists` guards), and an internal or vendor declaration of the name may bind the call.
 * - An abstract method of a trait does not replace a concrete method that a class of the parent chain inherits, at whatever level it is declared; a supertype or a
 *   trait outside the request may supply what a refusal says is missing.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

type Response = Awaited<ReturnType<typeof analyzePhp>>;

const php = (...sources: string[]): Promise<Response> => analyzePhp(sources.map((content, at) => ({ path: `src/F${String(at)}.php`, content })));
const src = (...lines: string[]): string => ["<?php", ...lines].join("\n");
const from = (response: Response, caller: string): string[] => edgeLines(response, "CALLS").filter((line) => line.startsWith(`${caller} ->`));
const notVerified = (lines: readonly string[]): boolean => lines.every((line) => !line.endsWith(" verified"));

describe("PHP: a call through self:: or $this-> in a trait is bound by the class that uses the trait", () => {
  it("self::m() in a static trait method", async () => {
    const response = await php(src("trait T {", "    public static function m() {}", "    public static function go() { self::m(); }", "}", "class C {", "    use T;", "    public static function m() {}", "}"));
    expect(from(response, "T.go")).toEqual(["T.go -> T.m heuristic"]);
  });

  it("$this->m() in a trait method", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function i() { $this->m(); }", "}", "class C {", "    use T;", "    public function m() {}", "}"));
    expect(from(response, "T.i")).toEqual(["T.i -> T.m heuristic"]);
  });

  it("static::m() in a trait method", async () => {
    const response = await php(src("trait T {", "    public static function m() {}", "    public static function go() { static::m(); }", "}", "class C {", "    use T;", "    public static function m() {}", "}"));
    expect(notVerified(from(response, "T.go"))).toBe(true);
  });

  it("the using class is found through another trait", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function i() { $this->m(); }", "}", "trait U {", "    use T;", "}", "class C {", "    use U;", "    public function m() {}", "}"));
    expect(from(response, "T.i")).toEqual(["T.i -> T.m heuristic"]);
  });

  it("a using class that does not declare the name leaves the trait's method proven", async () => {
    const response = await php(src("trait T {", "    public function m() {}", "    public function i() { $this->m(); }", "}", "class C {", "    use T;", "    public function other() {}", "}"));
    expect(from(response, "T.i")).toEqual(["T.i -> T.m verified"]);
  });

  it("an incomplete request may hold a using class that declares it", async () => {
    const response = await analyzePhp([{ path: "src/F0.php", content: src("trait T {", "    public function m() {}", "    public function i() { $this->m(); }", "}") }], { incomplete: true });
    expect(from(response, "T.i")).toEqual(["T.i -> T.m heuristic"]);
  });

  it("the hook pattern: a trait that asks the using class for a default", async () => {
    const response = await php(src("trait HasTable {", "    protected static function table() { return 'default'; }", "    public static function query() { return self::table(); }", "}", "class User {", "    use HasTable;", "    protected static function table() { return 'users'; }", "}"));
    expect(from(response, "HasTable.query")).toEqual(["HasTable.query -> HasTable.table heuristic"]);
  });

  it("self::m() in a class is still proven", async () => {
    const response = await php(src("class C {", "    public static function m() {}", "    public static function go() { self::m(); }", "}"));
    expect(from(response, "C.go")).toEqual(["C.go -> C.m verified"]);
  });
});

describe("PHP: new static in an enum", () => {
  it("is refused", async () => {
    const response = await php(src("enum E {", "    case A;", "    public static function make() { return new static(); }", "}"));
    expect(notVerified(from(response, "E.make"))).toBe(true);
    expect(from(response, "E.make")).toEqual(["E.make -> new static unresolved"]);
  });

  it("new static in an abstract class names the subtype and is not refused", async () => {
    const response = await php(src("abstract class A {", "    public static function make() { return new static(); }", "}"));
    expect(from(response, "A.make").every((line) => !line.endsWith(" unresolved"))).toBe(true);
  });
});

describe("PHP: a declaration made at run time may not be the one that binds the call", () => {
  it("a polyfill under a function_exists guard", async () => {
    const response = await php(
      src("if (!function_exists('str_contains')) {", "    function str_contains($h, $n) { return false !== strpos($h, $n); }", "}"),
      src("namespace App;", "function run($s) { return str_contains($s, 'x'); }"),
    );
    expect(from(response, "App\\run")).toEqual(["App\\run -> str_contains heuristic"]);
  });

  it("a function declared in an if/else", async () => {
    const response = await php(src("if (PHP_VERSION_ID > 80000) {", "    function pick() {}", "} else {", "    function pick() {}", "}", "function run() { pick(); }"));
    expect(notVerified(from(response, "run"))).toBe(true);
  });

  it("a function declared inside another function", async () => {
    const response = await php(src("function outer() {", "    function inner() {}", "}", "function run() { inner(); }"));
    expect(from(response, "run")).toEqual(["run -> inner heuristic"]);
  });

  it("a class declared under a class_exists guard", async () => {
    const response = await php(src("if (!class_exists('Poly')) {", "    class Poly { public function __construct() {} }", "}", "function run() { new Poly(); }"));
    expect(from(response, "run")).toEqual(["run -> Poly.__construct heuristic"]);
  });

  it("a static call on a class declared under a guard", async () => {
    const response = await php(src("if (!class_exists('Poly')) {", "    class Poly { public static function go() {} }", "}", "function run() { Poly::go(); }"));
    expect(notVerified(from(response, "run"))).toBe(true);
  });

  it("an unconditional function and class stay proven", async () => {
    const response = await php(src("function pick() {}", "class K { public function __construct() {} }", "function run() { pick(); new K(); }"));
    expect(from(response, "run")).toEqual(["run -> K.__construct verified", "run -> pick verified"]);
  });

  it("a function declared in a braced namespace is unconditional", async () => {
    const response = await php(src("namespace A {", "    function pick() {}", "    function run() { pick(); }", "}"));
    expect(from(response, "A\\run")).toEqual(["A\\run -> A\\pick verified"]);
  });
});

describe("PHP: the refusals read the whole parent chain and the supertypes outside the request", () => {
  it("parent::m() reaches the concrete method of the grandparent past a parent that has an abstract trait method", async () => {
    const response = await php(src("class G { public function m() {} }", "trait TA { abstract public function m(); }", "class P extends G { use TA; }", "class C extends P { public function x() { parent::m(); } }"));
    expect(from(response, "C.x")).toEqual(["C.x -> G.m heuristic"]);
  });

  it("an abstract parent method with a trait outside the request on the class is not refused", async () => {
    const response = await php(src("abstract class P { abstract public static function make(); }", "class C extends P {", "    use \\Vendor\\MakesThings;", "    public static function go() { self::make(); }", "}", "function run() { C::make(); }"));
    expect(from(response, "C.go").every((line) => !line.endsWith(" unresolved"))).toBe(true);
    expect(from(response, "run").every((line) => !line.endsWith(" unresolved"))).toBe(true);
  });

  it("a class with a parent outside the request may be a subtype of the class of the caller", async () => {
    const response = await php(src("class D {", "    public function run() { C::m(); }", "}", "class C extends \\Vendor\\Ext {", "    public function m() {}", "}"));
    expect(from(response, "D.run").every((line) => !line.endsWith(" unresolved"))).toBe(true);
  });

  it("a class of the request that cannot be a subtype of the caller is still refused", async () => {
    const response = await php(src("class D {", "    public function run() { C::m(); }", "}", "class C {", "    public function m() {}", "}"));
    expect(from(response, "D.run")).toEqual(["D.run -> C::m unresolved"]);
  });
});
