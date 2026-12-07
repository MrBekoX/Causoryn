/**
 * PHP calls that the language refuses at run time bind no declaration, so none is `verified`: they are `unresolved` with a fixed reason.
 * Each rule is pinned where PHP states it (manual, Classes and Objects; Zend source named in `runtime-validity.ts`):
 * a constructor that a trait declares belongs to the class that uses the trait (`zend_fixup_trait_method`), so a private or protected one is
 * checked against that class and not against the trait; a call written with `::` needs a compatible `$this` when the method is not static
 * (PHP 8 removed the permission to call it statically) and cannot reach an abstract method (`Cannot call abstract method`);
 * `$this` does not exist in a static method; and an interface, a trait, an enum and an abstract class cannot be created with `new`
 * (`object_init_ex`). Every refusal has a control that PHP accepts, in the same shapes.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

type Response = Awaited<ReturnType<typeof analyzePhp>>;

const php = (...sources: string[]): Promise<Response> => analyzePhp(sources.map((content, at) => ({ path: `src/F${String(at)}.php`, content })));
const src = (...lines: string[]): string => ["<?php", ...lines].join("\n");
/** The CALLS lines whose caller starts with `caller`, sorted. */
const from = (response: Response, caller: string): string[] => edgeLines(response, "CALLS").filter((line) => line.startsWith(`${caller} ->`));
const reasonsOf = (response: Response): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.resolution === "unresolved").map((edge) => (edge as { ambiguity?: { reason: string } }).ambiguity?.reason ?? "");

describe("PHP: a constructor that a trait declares belongs to each class that uses the trait", () => {
  const SINGLETON = "trait Singleton { private function __construct() {} }";

  it("a class cannot create another class that uses the same trait", async () => {
    const response = await php(src(SINGLETON, "class A { use Singleton; public function m() { return new B(); } public function own() { return new A(); } }", "class B { use Singleton; }"));
    expect(from(response, "A.m")).toEqual(["A.m -> new B unresolved"]);
    expect(from(response, "A.own")).toEqual(["A.own -> Singleton.__construct verified"]);
  });

  it("an inherited copy belongs to the parent that uses the trait", async () => {
    const response = await php(
      src(SINGLETON, "class P { use Singleton; public static function make() { return new Q(); } }", "class Q extends P {}", "class C { use Singleton; public function m() { return new Q(); } }"),
    );
    expect(from(response, "C.m")).toEqual(["C.m -> new Q unresolved"]);
    expect(from(response, "P.make")).toEqual(["P.make -> Singleton.__construct verified"]);
  });

  it("parent::__construct() reaches the copy of the parent, not the copy of the trait in the subclass", async () => {
    const response = await php(src(SINGLETON, "class P { use Singleton; }", "class C extends P { use Singleton; public function __construct() { parent::__construct(); } }"));
    expect(from(response, "C.__construct")).toEqual(["C.__construct -> parent::__construct unresolved"]);
  });

  it("a protected constructor of a trait is reached from the hierarchy of the class that uses it only", async () => {
    const response = await php(
      src(
        "trait Hidden { protected function __construct() {} }",
        "class A { use Hidden; public function m() { return new B(); } }",
        "class B { use Hidden; }",
        "class R { use Hidden; public function m() { return new S(); } }",
        "class S extends R {}",
      ),
    );
    expect(from(response, "A.m")).toEqual(["A.m -> new B unresolved"]);
    expect(from(response, "R.m")).toEqual(["R.m -> Hidden.__construct verified"]);
  });
});

describe("PHP: a call written with :: to a non-static method needs a $this of the named class", () => {
  const MAILER = "class Mailer { public function send() {} public function other() {} }";

  it("a function has no $this", async () => {
    const response = await php(src(MAILER, "function run() { Mailer::send(); }"));
    expect(from(response, "run")).toEqual(["run -> Mailer::send unresolved"]);
  });

  it("a static method has no $this, whether it is called with self::, static::, parent:: or $this->", async () => {
    const response = await php(
      src(
        MAILER,
        "class Sub extends Mailer { public static function quick() { self::other(); static::other(); parent::send(); $this->other(); } }",
      ),
    );
    expect(from(response, "Sub.quick").every((line) => line.endsWith("unresolved"))).toBe(true);
    expect(from(response, "Sub.quick")).toHaveLength(4);
  });

  it("an unrelated class has a $this that is not an instance of the named class", async () => {
    const response = await php(src(MAILER, "class X { public function m() { Mailer::send(); } }"));
    expect(from(response, "X.m")).toEqual(["X.m -> Mailer::send unresolved"]);
  });

  it("an enum method called on the enum from a function", async () => {
    const response = await php(src("enum E { case A; public function label() {} }", "function run() { E::label(); }"));
    expect(from(response, "run")).toEqual(["run -> E::label unresolved"]);
  });

  it("a __callStatic does not take the call of a method that exists", async () => {
    const response = await php(src("class Facade { public function send() {} public static function __callStatic($n, $a) {} }", "function run() { Facade::send(); }"));
    expect(from(response, "run")).toEqual(["run -> Facade::send unresolved"]);
  });

  it("control: an instance method of the class itself, of a subclass, with parent:: and with $this-> keeps its target", async () => {
    const response = await php(
      src(
        MAILER,
        "class Sub extends Mailer { public function a() { Mailer::send(); parent::send(); self::other(); static::other(); $this->other(); } }",
        "class Own extends Mailer { public static function make() {} public function b() { Own::make(); } }",
      ),
    );
    expect(from(response, "Sub.a")).toEqual(["Sub.a -> Mailer.other verified", "Sub.a -> Mailer.send verified"]);
    expect(from(response, "Own.b")).toEqual(["Own.b -> Own.make verified"]);
  });

  it("control: a static method called with :: from a function", async () => {
    const response = await php(src("class Util { public static function go() {} }", "function run() { Util::go(); }"));
    expect(from(response, "run")).toEqual(["run -> Util.go verified"]);
  });
});

describe("PHP: a call written with :: to an abstract method or a method of an interface", () => {
  it("parent:: to an abstract method", async () => {
    const response = await php(src("abstract class P { abstract public function a(); }", "class C extends P { public function a() {} public function m() { parent::a(); } }"));
    expect(from(response, "C.m")).toEqual(["C.m -> parent::a unresolved"]);
  });

  it("self:: to an abstract static method (the class of the code, not the class of the object)", async () => {
    const response = await php(src("abstract class Repo { abstract protected static function table(); public static function all() { return self::table(); } }"));
    expect(from(response, "Repo.all")).toEqual(["Repo.all -> self::table unresolved"]);
  });

  it("a static method of an interface called on the interface", async () => {
    const response = await php(src("interface Factory { public static function make(); }", "function run() { return Factory::make(); }"));
    expect(from(response, "run")).toEqual(["run -> Factory::make unresolved"]);
  });

  it("control: static:: and $this-> bind the override of the class of the call, which the worker keeps", async () => {
    const response = await php(
      src(
        "abstract class Repo { abstract protected static function table(); abstract public function a(); public static function all() { return static::table(); } public function m() { return $this->a(); } }",
      ),
    );
    expect(from(response, "Repo.all")).toEqual(["Repo.all -> Repo.table verified"]);
    expect(from(response, "Repo.m")).toEqual(["Repo.m -> Repo.a verified"]);
  });

  it("control: a concrete method with the name of an abstract one in the parent", async () => {
    const response = await php(src("abstract class P { abstract public function a(); }", "class C extends P { public function a() {} public function m() { self::a(); } }"));
    expect(from(response, "C.m")).toEqual(["C.m -> C.a verified"]);
  });
});

describe("PHP: new of an interface, a trait, an enum or an abstract class", () => {
  const TYPES = ["abstract class Ab { public function __construct() {} }", "abstract class Ab2 {}", "interface I {}", "enum E { case A; }", "trait T {}"];

  it("each of them throws Cannot instantiate", async () => {
    const response = await php(src(...TYPES, "function run() { new Ab(); new Ab2(); new I(); new E(); new T(); }"));
    const lines = from(response, "run");
    expect(lines).toHaveLength(5);
    expect(lines.every((line) => line.endsWith("unresolved"))).toBe(true);
    expect(new Set(reasonsOf(response)).size).toBe(1);
  });

  it("new self() in an abstract class names the abstract class", async () => {
    const response = await php(src("abstract class Ab { public static function make() { return new self(); } }"));
    expect(from(response, "Ab.make")).toEqual(["Ab.make -> new self unresolved"]);
  });

  it("control: new static() in an abstract class may name a concrete subclass, and a concrete class is created", async () => {
    const response = await php(
      src("abstract class Ab { public static function make() { return new static(); } }", "class Concrete extends Ab { public function __construct() {} }", "function run() { new Concrete(); }"),
    );
    expect(from(response, "Ab.make").every((line) => !line.endsWith("unresolved"))).toBe(true);
    expect(from(response, "run")).toEqual(["run -> Concrete.__construct verified"]);
  });

  it("control: parent::__construct() of an abstract parent is a call of its constructor", async () => {
    const response = await php(src("abstract class Ab { public function __construct() {} }", "class C extends Ab { public function __construct() { parent::__construct(); } }"));
    expect(from(response, "C.__construct")).toEqual(["C.__construct -> Ab.__construct verified"]);
  });
});
