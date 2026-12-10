/**
 * PHP runtime validity at every call site, with the `$this` and the class scope that each site really has. A call that PHP refuses
 * binds no declaration, so it is never `verified`; where the code that makes the call may run with another `$this` than the
 * declaration that holds it (a closure that can be rebound, a method of a trait), the answer is not proven and the call is `heuristic`.
 * Each rule is pinned where PHP states it:
 * - a call written with `Name::` to an abstract method or an interface method throws `Cannot call abstract method` in every scope, because it does
 *   not depend on `$this` (Zend `zend_std_get_static_method` ends with `zend_abstract_method_call`);
 * - a non-static method called with `Name::` needs a `$this` that is an instance of the named class (`ZEND_INIT_STATIC_METHOD_CALL` checks
 *   `instanceof_function(Z_OBJCE(EX(This)), ce)`), and `instanceof` never sees a trait (`instanceof_function_slow` walks the parent chain and the
 *   interfaces only), so a trait name never qualifies; a `static` closure has no `$this` and cannot get one (`zend_valid_closure_binding`), a
 *   closure that is not `static` can be rebound (`Closure::bind`), the `$this` of a method of an anonymous class is an instance of that class,
 *   and the `$this` of a method of a trait is an instance of a class that uses it;
 * - `parent::__construct()` is compiled without a method name, and `ZEND_INIT_STATIC_METHOD_CALL` throws `Cannot call constructor` when the class
 *   has no constructor (PHP manual, Constructors and Destructors);
 * - an abstract method of a trait does not replace a concrete method that the class inherits (`zend_add_trait_method`: the inherited one stays);
 * - `use T { __construct as public; }` changes the visibility of the copy of the trait constructor that the using class gets (PHP manual, Traits,
 *   Changing Method Visibility).
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

type Response = Awaited<ReturnType<typeof analyzePhp>>;

const php = (...sources: string[]): Promise<Response> => analyzePhp(sources.map((content, at) => ({ path: `src/F${String(at)}.php`, content })));
const src = (...lines: string[]): string => ["<?php", ...lines].join("\n");
const from = (response: Response, caller: string): string[] => edgeLines(response, "CALLS").filter((line) => line.startsWith(`${caller} ->`));
/** The reason of each CALLS edge: the ambiguity of a heuristic one, the rationale (which names the detail) of an unresolved one. */
const reasonsOf = (response: Response): string[] =>
  response.edges.filter((edge) => edge.kind === "CALLS").map((edge) => edge.ambiguity?.reason ?? edge.evidence.map((one) => one.rationale).join(" "));
const has = (response: Response, reason: string): boolean => reasonsOf(response).some((text) => text.includes(reason));

const ABSTRACT = "PHP throws an Error (Cannot call abstract method): a call written with :: that reaches an abstract method, or a method of an interface, binds no declaration";
const NO_THIS =
  "PHP 8 throws an Error (Non-static method cannot be called statically): a non-static method called with :: needs a $this that is an instance of the named class, and the code that makes the call has none";
const THIS_OBJECT =
  "the code that makes the call runs with a $this that its declaration does not tell (a closure that can be rebound, a method of a trait, an anonymous class with a supertype outside the request), and PHP accepts a non-static method called with :: only when $this is an instance of the named class";
const NO_CONSTRUCTOR = "PHP throws an Error (Cannot call constructor): parent::__construct() is called, but no class in the parent chain declares a constructor";
const SEVERAL = "several declarations of this name are visible; overriding is not modelled";
const ADAPTED = "a trait adaptation (insteadof/as) applies";

const FACTORY = "interface Factory { public static function make(); }";
const AB = "abstract class Ab { abstract public static function mk(); }";
const MAILER = "class Mailer { public function send() {} }";

describe("PHP: Name:: to an abstract or interface method is refused in every scope", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["a closure", "function run() { $f = function() { Factory::make(); Ab::mk(); }; }", "run"],
    ["an arrow function", "function run() { $g = fn() => Factory::make(); }", "run"],
    ["a static closure", "function run() { $h = static function() { Ab::mk(); }; }", "run"],
    ["a method of an anonymous class", "function run() { return new class { public function n() { Factory::make(); } }; }", "run"],
    ["a static method of an anonymous class", "function run() { return new class { public static function n() { Ab::mk(); } }; }", "run"],
    ["an instance method of a trait", "trait T { public function m() { Factory::make(); } }", "T.m"],
    ["a static method of a trait", "trait T { public static function s() { Ab::mk(); } }", "T.s"],
    ["a closure in a method", "class K { public function m() { return function() { Factory::make(); }; } }", "K.m"],
  ];
  for (const [label, code, caller] of cases) {
    it(`${label}`, async () => {
      const response = await php(src(FACTORY, AB, code));
      const lines = from(response, caller);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((line) => line.endsWith("unresolved"))).toBe(true);
      expect(has(response, ABSTRACT)).toBe(true);
    });
  }

  it("control: a concrete static method keeps its target in each of those scopes, and static:: stays capped", async () => {
    const response = await php(
      src(
        "class Util { public static function go() {} }",
        "abstract class Repo { abstract public static function table(); public static function all() { return function() { return static::table(); }; } }",
        "function run() { $f = function() { Util::go(); }; $g = fn() => Util::go(); return new class { public function n() { Util::go(); } }; }",
        "trait T { public function m() { Util::go(); } }",
      ),
    );
    expect(from(response, "run")).toEqual(["run -> Util.go verified"]);
    expect(from(response, "T.m")).toEqual(["T.m -> Util.go verified"]);
    expect(from(response, "Repo.all")).toEqual(["Repo.all -> Repo.table heuristic"]);
  });
});

describe("PHP: a non-static method called with Name:: needs a $this of the named class", () => {
  it("a static closure has no $this and cannot get one", async () => {
    const response = await php(src(MAILER, "class Q { public static function q() { $f = static function() { Mailer::send(); }; $g = static fn() => Mailer::send(); } }"));
    expect(from(response, "Q.q")).toEqual(["Q.q -> Mailer::send unresolved"]);
    expect(reasonsOf(response).every((reason) => reason.includes(NO_THIS))).toBe(true);
  });

  it("a closure that is not static may be rebound: heuristic, with the reason of the unknown $this", async () => {
    const response = await php(
      src(MAILER, "function run() { $f = function() { Mailer::send(); }; $g = fn() => Mailer::send(); }", "class Own { public function m() { return function() { Mailer::send(); }; } }"),
    );
    expect(from(response, "run")).toEqual(["run -> Mailer.send heuristic"]);
    expect(from(response, "Own.m")).toEqual(["Own.m -> Mailer.send heuristic"]);
    expect(reasonsOf(response)).toContain(THIS_OBJECT);
  });

  it("a closure that is not static, made in a static method, may be bound to an object later", async () => {
    const response = await php(src(MAILER, "class S2 { public static function mk() { return function() { Mailer::send(); }; } }"));
    expect(from(response, "S2.mk")).toEqual(["S2.mk -> Mailer.send heuristic"]);
  });

  it("a method of an anonymous class has the anonymous object as $this: it is an instance of its own supertypes only", async () => {
    const response = await php(
      src(
        MAILER,
        "class Sub extends Mailer {}",
        "class Other {}",
        "function plain() { return new class { public function n() { Mailer::send(); } }; }",
        "function viaSub() { return new class extends Sub { public function n() { Mailer::send(); } }; }",
        "function viaMailer() { return new class extends Mailer { public function n() { Mailer::send(); } }; }",
        "function viaOther() { return new class extends Other { public function n() { Mailer::send(); } }; }",
        "function viaStatic() { return new class extends Mailer { public static function n() { Mailer::send(); } }; }",
      ),
    );
    expect(from(response, "plain")).toEqual(["plain -> Mailer::send unresolved"]);
    expect(from(response, "viaSub")).toEqual(["viaSub -> Mailer.send verified"]);
    expect(from(response, "viaMailer")).toEqual(["viaMailer -> Mailer.send verified"]);
    expect(from(response, "viaOther")).toEqual(["viaOther -> Mailer::send unresolved"]);
    expect(from(response, "viaStatic")).toEqual(["viaStatic -> Mailer::send unresolved"]);
  });

  it("an anonymous class with a supertype outside the request may be an instance of the named class", async () => {
    const response = await php(src(MAILER, "function run() { return new class extends Vendor\\Base { public function n() { Mailer::send(); } }; }"));
    expect(from(response, "run")).toEqual(["run -> Mailer.send heuristic"]);
  });

  it("a method of a trait runs in a class that uses the trait, which is not told: heuristic; a static one has no $this", async () => {
    const response = await php(
      src(MAILER, "trait TB { public function m() { Mailer::send(); } public static function s() { Mailer::send(); } }", "class UB { use TB; }"),
    );
    expect(from(response, "TB.m")).toEqual(["TB.m -> Mailer.send heuristic"]);
    expect(from(response, "TB.s")).toEqual(["TB.s -> Mailer::send unresolved"]);
  });

  it("a class that is a subtype of the scope may be the $this; an unrelated class is never", async () => {
    const response = await php(
      src(
        "class A1 { public function m() { B1::foo(); } }",
        "class B1 extends A1 { public function foo() {} }",
        "class Base { public function a() {} }",
        "class Mid extends Base { public function m() { Base::a(); } }",
        "class Lone { public function m() { Base::a(); } }",
      ),
    );
    expect(from(response, "A1.m")).toEqual(["A1.m -> B1.foo heuristic"]);
    expect(from(response, "Mid.m")).toEqual(["Mid.m -> Base.a verified"]);
    expect(from(response, "Lone.m")).toEqual(["Lone.m -> Base::a unresolved"]);
  });

  it("control: a static method called with Name:: needs no $this in any scope", async () => {
    const response = await php(src("class Util { public static function go() {} }", "function run() { $f = static function() { Util::go(); }; return new class { public static function n() { Util::go(); } }; }"));
    expect(from(response, "run")).toEqual(["run -> Util.go verified"]);
  });
});

describe("PHP: a trait is never the target of instanceof", () => {
  it("T::m() of a non-static trait method from a class that uses the trait, from the trait itself and from a closure", async () => {
    const response = await php(
      src(
        "trait T { public function hello() {} public function self() { T::hello(); } }",
        "class C { use T; public function m() { T::hello(); } public function c() { return function() { T::hello(); }; } }",
        "trait U { use T; public function u() { T::hello(); } }",
      ),
    );
    expect(from(response, "C.m")).toEqual(["C.m -> T::hello unresolved"]);
    expect(from(response, "C.c")).toEqual(["C.c -> T::hello unresolved"]);
    expect(from(response, "T.self")).toEqual(["T.self -> T::hello unresolved"]);
    expect(from(response, "U.u")).toEqual(["U.u -> T::hello unresolved"]);
    expect(reasonsOf(response).every((reason) => reason.includes(NO_THIS))).toBe(true);
  });

  it("control: the class that uses the trait is an instance of itself, and a static trait method called on the trait is not refused", async () => {
    const response = await php(
      src("trait T { public function hello() {} public static function util() {} }", "class C { use T; public function m() { C::hello(); T::util(); self::hello(); } }"),
    );
    expect(from(response, "C.m")).toEqual(["C.m -> T.hello verified", "C.m -> T.util verified"]);
  });
});

describe("PHP: $this-> in a static closure", () => {
  it("a static closure has no $this", async () => {
    const response = await php(src("class K { public function a() {} public function m() { $f = static function() { $this->a(); }; } }"));
    expect(from(response, "K.m")).toEqual(["K.m -> $this->a unresolved"]);
  });

  it("control: a closure that is not static keeps the closure cap", async () => {
    const response = await php(src("class K { public function a() {} public function m() { $f = function() { $this->a(); }; } }"));
    expect(from(response, "K.m")).toEqual(["K.m -> K.a heuristic"]);
  });
});

describe("PHP: parent::__construct() needs a constructor in the parent chain", () => {
  it("no class of the parent chain declares one", async () => {
    const response = await php(src("class P { public function m() {} }", "class C extends P { public function __construct() { parent::__construct(); } }"));
    expect(from(response, "C.__construct")).toEqual(["C.__construct -> parent::__construct unresolved"]);
    expect(has(response, NO_CONSTRUCTOR)).toBe(true);
  });

  it("the chain is longer: no constructor in any class", async () => {
    const response = await php(src("class G {}", "class P extends G {}", "class C extends P { public function __construct() { parent::__construct(); } }"));
    expect(from(response, "C.__construct")).toEqual(["C.__construct -> parent::__construct unresolved"]);
  });

  it("a supertype outside the request may declare the constructor: heuristic", async () => {
    const response = await php(src("class P extends Vendor\\Base {}", "class C extends P { public function __construct() { parent::__construct(); } }"));
    expect(from(response, "C.__construct")).toEqual(["C.__construct -> P heuristic"]);
  });

  it("controls: a grandparent constructor, a constructor of a trait that the parent uses, and new of a class without one", async () => {
    const response = await php(
      src(
        "class G { public function __construct() {} }",
        "class P2 extends G {}",
        "class C2 extends P2 { public function __construct() { parent::__construct(); } }",
        "trait TC { public function __construct() {} }",
        "class P3 { use TC; }",
        "class C3 extends P3 { public function __construct() { parent::__construct(); } }",
        "class Plain {}",
        "function run() { return new Plain(); }",
      ),
    );
    expect(from(response, "C2.__construct")).toEqual(["C2.__construct -> G.__construct verified"]);
    expect(from(response, "C3.__construct")).toEqual(["C3.__construct -> TC.__construct verified"]);
    expect(from(response, "run")).toEqual(["run -> Plain verified"]);
  });

  it("in a closure the parent may be another class: heuristic, as before", async () => {
    const response = await php(src("class P { public function m() {} }", "class C extends P { public function __construct() { $f = function() { parent::__construct(); }; } }"));
    expect(from(response, "C.__construct").every((line) => line.endsWith("heuristic") || line.endsWith("unresolved"))).toBe(true);
    expect(from(response, "C.__construct").some((line) => line.endsWith("verified"))).toBe(false);
  });
});

describe("PHP: an abstract trait method does not replace the concrete method that the class inherits", () => {
  it("the inherited concrete method is the one that runs: heuristic with both candidates, not an abstract-call refusal", async () => {
    const response = await php(
      src("trait TA { abstract public static function table(); }", "class Base { public static function table() {} }", "class Repo extends Base { use TA; public static function go() { self::table(); } }"),
    );
    expect(from(response, "Repo.go")).toEqual(["Repo.go -> Base.table heuristic"]);
    expect(reasonsOf(response)).toContain(SEVERAL);
  });

  it("a concrete method two classes up is inherited the same way", async () => {
    const response = await php(
      src("trait TA { abstract public static function table(); }", "class Root { public static function table() {} }", "class Base extends Root {}", "class Repo extends Base { use TA; public static function go() { self::table(); } }"),
    );
    expect(from(response, "Repo.go")).toEqual(["Repo.go -> Root.table heuristic"]);
  });

  it("control: with no concrete method anywhere the call is still refused, and a method of the class itself still wins", async () => {
    const response = await php(
      src(
        "trait TA { abstract public static function table(); }",
        "class Lone { use TA; public static function go() { self::table(); } }",
        "class Own { use TA; public static function table() {} public static function go() { self::table(); } }",
      ),
    );
    expect(from(response, "Lone.go")).toEqual(["Lone.go -> self::table unresolved"]);
    expect(from(response, "Own.go")).toEqual(["Own.go -> Own.table verified"]);
  });

  it("a supertype outside the request may supply the concrete method: heuristic", async () => {
    const response = await php(src("trait TA { abstract public static function table(); }", "class Repo extends Vendor\\Base { use TA; public static function go() { self::table(); } }"));
    expect(from(response, "Repo.go").every((line) => line.endsWith("heuristic"))).toBe(true);
    expect(from(response, "Repo.go")).toHaveLength(1);
  });
});

describe("PHP: a trait adaptation can change the visibility of the constructor that the class gets", () => {
  it("as public makes a private trait constructor reachable: heuristic with the adaptation reason", async () => {
    const response = await php(
      src("trait S { private function __construct() {} }", "class AA { use S { __construct as public; } }", "function run() { return new AA(); }"),
    );
    expect(from(response, "run")).toEqual(["run -> S.__construct heuristic"]);
    expect(reasonsOf(response)).toContain(ADAPTED);
  });

  it("as protected from a subclass, and an adaptation of another method, are not told either", async () => {
    const response = await php(
      src(
        "trait S { private function __construct() {} public function x() {} }",
        "class BB { use S { x as protected; } }",
        "class CC { use S { __construct as protected; } }",
        "class DD extends CC { public function make() { return new CC(); } }",
        "function run() { return new BB(); }",
      ),
    );
    expect(from(response, "run").every((line) => line.endsWith("heuristic") || line.endsWith("unresolved"))).toBe(true);
    expect(from(response, "run").some((line) => line.endsWith("verified"))).toBe(false);
    expect(from(response, "DD.make").some((line) => line.endsWith("verified"))).toBe(false);
  });

  it("control: without an adaptation a private trait constructor is still unreachable from a function", async () => {
    const response = await php(src("trait S { private function __construct() {} }", "class AA { use S; }", "function run() { return new AA(); }"));
    expect(from(response, "run")).toEqual(["run -> new AA unresolved"]);
  });
});

describe("PHP: the innermost body decides, whatever surrounds it", () => {
  it("an anonymous class inside an anonymous class is judged by its own supertypes", async () => {
    const response = await php(
      src(MAILER, "function run() { return new class { public function o() { return new class extends Mailer { public function n() { Mailer::send(); } }; } }; }"),
    );
    expect(from(response, "run")).toEqual(["run -> Mailer.send verified"]);
  });

  it("a closure in a method of an anonymous class may be rebound, even when the class extends the named class", async () => {
    const response = await php(src(MAILER, "function run() { return new class extends Mailer { public function n() { return function() { Mailer::send(); }; } }; }"));
    expect(from(response, "run")).toEqual(["run -> Mailer.send heuristic"]);
  });

  it("a function declared inside a method has no $this", async () => {
    const response = await php(src(MAILER, "class Host extends Mailer { public function m() { function inner() { Mailer::send(); } } }"));
    expect(from(response, "inner")).toEqual(["inner -> Mailer::send unresolved"]);
  });

  it("an anonymous class made in a static method of a subclass is still judged by its own supertypes", async () => {
    const response = await php(
      src(MAILER, "class Sub extends Mailer { public static function f() { return new class extends Mailer { public function n() { Mailer::send(); } }; } }"),
    );
    expect(from(response, "Sub.f")).toEqual(["Sub.f -> Mailer.send verified"]);
  });

  it("a static closure inside an anonymous class method has no $this either", async () => {
    const response = await php(src(MAILER, "function run() { return new class extends Mailer { public function n() { return static function() { Mailer::send(); }; } }; }"));
    expect(from(response, "run")).toEqual(["run -> Mailer::send unresolved"]);
  });

  it("parent:: to a non-static method: a static closure has no $this, a closure that is not static may be rebound", async () => {
    const response = await php(
      src(
        MAILER,
        "class Sub extends Mailer { public function a() { return static function() { parent::send(); }; } public function b() { return function() { parent::send(); }; } public function c() { parent::send(); } }",
      ),
    );
    expect(from(response, "Sub.a")).toEqual(["Sub.a -> parent::send unresolved"]);
    expect(from(response, "Sub.b")).toEqual(["Sub.b -> Mailer.send heuristic"]);
    expect(from(response, "Sub.c")).toEqual(["Sub.c -> Mailer.send verified"]);
  });

  it("an enum method calls its own non-static method with its own name", async () => {
    const response = await php(src("enum E { case A; public function label() {} public function m() { E::label(); } }"));
    expect(from(response, "E.m")).toEqual(["E.m -> E.label verified"]);
  });

  it("Name:: of a class that uses the abstract trait method, with a concrete method that the class inherits", async () => {
    const response = await php(
      src("trait TA { abstract public static function table(); }", "class Base { public static function table() {} }", "class Repo extends Base { use TA; }", "function run() { return Repo::table(); }"),
    );
    expect(from(response, "run")).toEqual(["run -> Base.table heuristic"]);
  });

  it("an abstract trait method is not refused through self:: in the trait itself", async () => {
    const response = await php(src("trait T { abstract public static function a(); public static function m() { return self::a(); } }"));
    expect(from(response, "T.m").every((line) => !line.endsWith("unresolved"))).toBe(true);
  });

  it("an adaptation that hides a public constructor leaves the call capped, and a new inside the class that gets the copy is not refused", async () => {
    const response = await php(
      src(
        "trait S { public function __construct() {} }",
        "class AA { use S { __construct as private; } public static function make() { return new AA(); } }",
        "function run() { return new AA(); }",
      ),
    );
    expect(from(response, "run")).toEqual(["run -> S.__construct heuristic"]);
    expect(from(response, "AA.make")).toEqual(["AA.make -> S.__construct heuristic"]);
  });

  it("a trait that uses a trait with a constructor: the adaptation is on the class that uses the outer trait", async () => {
    const response = await php(
      src("trait In { private function __construct() {} }", "trait Out { use In { __construct as public; } }", "class Host { use Out; }", "function run() { return new Host(); }"),
    );
    expect(from(response, "run").some((line) => line.endsWith("verified"))).toBe(false);
  });
});
