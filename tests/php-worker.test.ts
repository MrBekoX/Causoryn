/**
 * PHP analyzer of the tree-sitter worker: one `describe` per fact class, each with positive,
 * negative and comment/string fixtures. The facts come from the real worker code with the real
 * grammar (see tests/fixtures/php/harness.ts); the final block repeats a representative request
 * through the built production bundle.
 */
import { describe, expect, it } from "vitest";
import {
  analyzeOne,
  analyzePhp,
  cyclomatic,
  edgeLines,
  edges,
  loadFixture,
  names,
  node,
  nodeLines,
  runProductionWorker,
} from "./fixtures/php/harness.js";

const NS = "<?php\nnamespace App;\n";

const sorted = (items: readonly string[]): string[] => [...items].sort();

describe("php: HTML around PHP tags", () => {
  it("produces no facts and no diagnostics for HTML outside <?php ?>", async () => {
    const response = await analyzePhp(loadFixture("html").filter((file) => file.path === "page.php"));
    expect(nodeLines(response)).toEqual([]);
    expect(response.edges).toEqual([]);
    expect(response.diagnostics).toEqual([]);
    expect(response.warnings).toEqual([]);
    expect(response.status).toBe("ready");
  });

  it("finds facts in <?php, short <? and <?= blocks and none in the HTML text between them", async () => {
    const response = await analyzePhp(loadFixture("html").filter((file) => file.path === "template.php"));
    expect(nodeLines(response)).toEqual([
      "Class Views\\Card",
      "Function Views\\render",
      "Function Views\\shortTag",
      "Method Views\\Card.title",
    ]);
    expect(response.diagnostics).toEqual([]);
    // `render($items)` sits in a <?= block outside any body: no caller, no edge. `implode` is called from `render`.
    expect(edgeLines(response, "CALLS")).toEqual(["Views\\render -> implode unresolved"]);
  });

  it("treats an HTML-only file and an empty file as a File node without errors", async () => {
    const response = await analyzePhp([
      { path: "plain.html.php", content: "<h1>Hello</h1>\n" },
      { path: "empty.php", content: "" },
    ]);
    expect(response.status).toBe("ready");
    expect(nodeLines(response)).toEqual([]);
    expect(names(response, "File")).toEqual(["empty.php", "plain.html.php"]);
  });
});

describe("php: namespaces", () => {
  it("qualifies names with a namespace statement and the global namespace without one", async () => {
    const response = await analyzePhp([
      { path: "a.php", content: "<?php\nnamespace App\\Http;\nclass Kernel { public function boot() {} }\nfunction helper() {}\n" },
      { path: "b.php", content: "<?php\nclass Global1 {}\nfunction globalFn() {}\n" },
    ]);
    expect(nodeLines(response)).toEqual([
      "Class App\\Http\\Kernel",
      "Class Global1",
      "Function App\\Http\\helper",
      "Function globalFn",
      "Method App\\Http\\Kernel.boot",
    ]);
  });

  it("handles bracketed namespaces and a global block in one file", async () => {
    const content = [
      "<?php",
      "namespace Foo { class A {} }",
      "namespace Bar {",
      "  function h() {}",
      "  class B extends \\Foo\\A { public function m() { h(); } }",
      "}",
      "namespace { function g() {} }",
      "",
    ].join("\n");
    const response = await analyzeOne(content);
    expect(nodeLines(response)).toEqual(["Class Bar\\B", "Class Foo\\A", "Function Bar\\h", "Function g", "Method Bar\\B.m"]);
    expect(edgeLines(response, "INHERITS")).toEqual(["Bar\\B -> Foo\\A verified"]);
    expect(edgeLines(response, "CALLS")).toEqual(["Bar\\B.m -> Bar\\h verified"]);
  });

  it("resolves a namespaced function and class through the namespace of the file", async () => {
    const response = await analyzePhp([
      { path: "a.php", content: `${NS}function util() {}\nclass Box { public function open() { util(); return new Lid(); } }\nclass Lid {}\n` },
    ]);
    expect(edgeLines(response, "CALLS")).toEqual(["App\\Box.open -> App\\Lid verified", "App\\Box.open -> App\\util verified"]);
  });
});

describe("php: use declarations (IMPORTS)", () => {
  const importing = [
    "<?php",
    "namespace App;",
    "use Lib\\Alpha;",
    "use Lib\\Beta as B2;",
    "use Lib\\{Gamma, Sub\\Delta, Epsilon as E};",
    "use function Lib\\util;",
    "use function Lib\\{fa, fb as fc};",
    "use const Lib\\LIMIT;",
    "use \\Root\\Leading;",
    "",
  ].join("\n");

  it("emits one heuristic edge per imported name outside the request, for every use form", async () => {
    const response = await analyzePhp([{ path: "use-file.php", content: importing }]);
    expect(edgeLines(response, "IMPORTS")).toEqual([
      "use-file.php -> Lib\\Alpha heuristic",
      "use-file.php -> Lib\\Beta heuristic",
      "use-file.php -> Lib\\Epsilon heuristic",
      "use-file.php -> Lib\\Gamma heuristic",
      "use-file.php -> Lib\\LIMIT heuristic",
      "use-file.php -> Lib\\Sub\\Delta heuristic",
      "use-file.php -> Lib\\fa heuristic",
      "use-file.php -> Lib\\fb heuristic",
      "use-file.php -> Lib\\util heuristic",
      "use-file.php -> Root\\Leading heuristic",
    ]);
  });

  it("links to the declaring file when the name is declared in the request and warns about a missing name of a known namespace", async () => {
    const response = await analyzePhp([
      { path: "src/use-file.php", content: "<?php\nnamespace App;\nuse Lib\\Alpha;\nuse function Lib\\util;\nuse Lib\\Missing;\n" },
      { path: "lib/Alpha.php", content: "<?php\nnamespace Lib;\nclass Alpha {}\n" },
      { path: "lib/util.php", content: "<?php\nnamespace Lib;\nfunction util() {}\n" },
    ]);
    expect(edgeLines(response, "IMPORTS")).toEqual([
      "src/use-file.php -> Lib\\Missing unresolved",
      "src/use-file.php -> lib/Alpha.php verified",
      "src/use-file.php -> lib/util.php verified",
    ]);
    expect(response.warnings.some((warning) => warning.includes("Lib\\Missing") && warning.includes("src/use-file.php"))).toBe(true);
  });

  it("binds an aliased import and an imported function when resolving calls", async () => {
    const response = await analyzePhp([
      {
        path: "src/a.php",
        content: "<?php\nnamespace App;\nuse Lib\\Tool as T;\nuse function Lib\\util as u;\nfunction run() { u(1); new T(); T::make(); }\n",
      },
      { path: "lib/Tool.php", content: "<?php\nnamespace Lib;\nclass Tool { public static function make() {} }\n" },
      { path: "lib/util.php", content: "<?php\nnamespace Lib;\nfunction util($a) {}\n" },
    ]);
    expect(edgeLines(response, "CALLS")).toEqual([
      "App\\run -> Lib\\Tool verified",
      "App\\run -> Lib\\Tool.make verified",
      "App\\run -> Lib\\util verified",
    ]);
  });
});

describe("php: class-like nodes, traits, enums and interfaces", () => {
  const source = [
    "<?php",
    "namespace App\\Models;",
    "interface Shape { public function area(): float; }",
    "interface Solid extends Shape, \\Stringable {}",
    "trait Loggable { public function log(string $m): void { echo $m; } }",
    "trait Audited { use Loggable; }",
    "enum Suit: string implements Shape { case Hearts = 'H'; public function area(): float { return 1.0; } public function label(): string { return 'x'; } }",
    "enum Plain { case A; case B; }",
    "abstract class Base { abstract protected function name(): string; public function hello() { return $this->name(); } }",
    "final class Circle extends Base implements Shape, \\Countable {",
    "  use Loggable, Audited;",
    "  public function area(): float { return 1.0; }",
    "  protected function name(): string { return 'c'; }",
    "}",
    "",
  ].join("\n");

  it("maps classes and enums to Class, interfaces and traits to Interface, members to Method", async () => {
    const response = await analyzeOne(source);
    expect(nodeLines(response)).toEqual([
      "Class App\\Models\\Base",
      "Class App\\Models\\Circle",
      "Class App\\Models\\Plain",
      "Class App\\Models\\Suit",
      "Interface App\\Models\\Audited",
      "Interface App\\Models\\Loggable",
      "Interface App\\Models\\Shape",
      "Interface App\\Models\\Solid",
      "Method App\\Models\\Base.hello",
      "Method App\\Models\\Base.name",
      "Method App\\Models\\Circle.area",
      "Method App\\Models\\Circle.name",
      "Method App\\Models\\Loggable.log",
      "Method App\\Models\\Shape.area",
      "Method App\\Models\\Suit.area",
      "Method App\\Models\\Suit.label",
    ]);
    expect(response.diagnostics).toEqual([]);
  });

  it("contains members in their type and types in their file", async () => {
    const response = await analyzeOne(source);
    const contains = edgeLines(response, "CONTAINS");
    expect(contains).toContain("file.php -> App\\Models\\Circle verified");
    expect(contains).toContain("App\\Models\\Circle -> App\\Models\\Circle.area verified");
    expect(contains).toContain("App\\Models\\Shape -> App\\Models\\Shape.area verified");
    expect(contains).toContain("App\\Models\\Suit -> App\\Models\\Suit.label verified");
  });

  it("emits INHERITS for extends and IMPLEMENTS for implements, interface extends, enum implements and trait use", async () => {
    const response = await analyzeOne(source);
    expect(edgeLines(response, "INHERITS")).toEqual(["App\\Models\\Circle -> App\\Models\\Base verified"]);
    expect(edgeLines(response, "IMPLEMENTS")).toEqual([
      "App\\Models\\Audited -> App\\Models\\Loggable verified",
      "App\\Models\\Circle -> App\\Models\\Audited verified",
      "App\\Models\\Circle -> App\\Models\\Loggable verified",
      "App\\Models\\Circle -> App\\Models\\Shape verified",
      "App\\Models\\Circle -> Countable heuristic",
      "App\\Models\\Solid -> App\\Models\\Shape verified",
      "App\\Models\\Solid -> Stringable heuristic",
      "App\\Models\\Suit -> App\\Models\\Shape verified",
    ]);
  });

  it("resolves a call to a method of the class through its in-set trait", async () => {
    const response = await analyzeOne(
      "<?php\ntrait T { public function shared() {} }\nclass C { use T; public function go() { $this->shared(); } }\n",
    );
    expect(edgeLines(response, "CALLS")).toEqual(sorted(["C.go -> T.shared verified"]));
  });

  it("gives abstract and interface methods no cyclomatic key and bodied ones a value", async () => {
    const response = await analyzeOne(source);
    expect(cyclomatic(response, "Method", "App\\Models\\Base.name")).toBeUndefined();
    expect(cyclomatic(response, "Method", "App\\Models\\Shape.area")).toBeUndefined();
    expect(node(response, "Method", "App\\Models\\Shape.area")?.attributes).toEqual({});
    expect(cyclomatic(response, "Method", "App\\Models\\Base.hello")).toBe(1);
    expect(cyclomatic(response, "Method", "App\\Models\\Suit.label")).toBe(1);
  });

  it("does not create nodes for properties, constants or enum cases", async () => {
    const response = await analyzeOne("<?php\nclass K { const X = 1; public int $p = 2; }\nenum E { case A; }\n");
    expect(nodeLines(response)).toEqual(sorted(["Class E", "Class K"]));
  });
});

describe("php: calls", () => {
  const files = [
    {
      path: "src/service.php",
      content: [
        "<?php",
        "namespace App;",
        "use Lib\\Tool as T;",
        "function helper(int $x) { return $x; }",
        "class Repo {",
        "  public function save(int $a, int $b = 0) {}",
        "  public static function make(): static { return new static; }",
        "}",
        "class Base { public function inherited() {} protected function guard() {} }",
        "class Service extends Base {",
        "  private Repo $repo;",
        "  public function __construct(private Repo $promoted, Cache $cache) {}",
        "  public function local() {}",
        "  public function run(Repo $r, $untyped, ?Repo $maybe, self $mine) {",
        "    $this->guard();",
        "    $this->inherited();",
        "    self::local();",
        "    static::local();",
        "    parent::inherited();",
        "    Repo::make();",
        "    $r->save(1);",
        "    $maybe?->save(1, 2);",
        "    $this->repo->save(1);",
        "    $this->promoted->save(2);",
        "    $mine->local();",
        "    $untyped->save(1);",
        "    helper(1);",
        "    strlen('x');",
        "    new Repo();",
        "    new T();",
        "    new self($r, $r);",
        "  }",
        "}",
        "",
      ].join("\n"),
    },
  ];

  it("resolves $this, self, static, parent, static calls on named types and typed receivers", async () => {
    const response = await analyzePhp(files);
    expect(edgeLines(response, "CALLS")).toEqual([
      "App\\Repo.make -> App\\Repo verified",
      "App\\Service.run -> $untyped->save unresolved",
      "App\\Service.run -> App\\Base.guard verified",
      "App\\Service.run -> App\\Base.inherited verified",
      "App\\Service.run -> App\\Repo verified",
      "App\\Service.run -> App\\Repo.make verified",
      "App\\Service.run -> App\\Repo.save heuristic",
      "App\\Service.run -> App\\Service.__construct verified",
      "App\\Service.run -> App\\Service.local verified",
      "App\\Service.run -> App\\helper verified",
      "App\\Service.run -> Lib\\Tool heuristic",
      "App\\Service.run -> strlen unresolved",
    ]);
    // `self::local()` (verified) and `$mine->local()` (heuristic) merge into one verified edge with combined evidence.
    const localEdges = edges(response, "CALLS", "App\\Service.run", "App\\Service.local");
    expect(localEdges).toHaveLength(1);
    expect(localEdges[0]?.resolution).toBe("verified");
    expect(localEdges[0]?.ambiguity).toBeUndefined();
    expect(localEdges[0]?.evidence.length).toBeGreaterThanOrEqual(2);
  });

  it("marks typed-receiver calls heuristic with the ambiguity reason and verified calls without one", async () => {
    const response = await analyzePhp(files);
    const typed = edges(response, "CALLS", "App\\Service.run", "App\\Repo.save")[0];
    expect(typed?.resolution).toBe("heuristic");
    expect(typed?.ambiguity?.reason).toContain("no type inference");
    expect(edges(response, "CALLS", "App\\Service.run", "App\\Base.guard")[0]?.ambiguity).toBeUndefined();
  });

  it("does not count first-class callable syntax as a call", async () => {
    const response = await analyzeOne(
      "<?php\nfunction helper($a) {}\nclass K { public function m() {} public static function s() {}\n  public function go() { $a = strlen(...); $b = helper(...); $c = $this->m(...); $d = K::s(...); $e = $this?->m(...); } }\n",
    );
    expect(edges(response, "CALLS")).toEqual([]);
  });

  it("skips calls whose callee is computed (variable function, variable method, new $class)", async () => {
    const response = await analyzeOne(
      "<?php\nfunction f($fn, $o, $n, $cls) { $fn(); $o->$n(); $cls::run(); new $cls(); (function () {})(); }\n",
    );
    expect(edges(response, "CALLS").map((edge) => edge.to.qualifiedName)).toEqual(["$cls::run"]);
  });

  it("does not treat isset, empty, echo, print, exit or list as calls", async () => {
    const response = await analyzeOne(
      "<?php\nfunction f($a) { isset($a); empty($a); echo 'x'; print 'y'; list($b, $c) = $a; exit(1); }\n",
    );
    expect(edges(response, "CALLS")).toEqual([]);
  });

  it("attributes calls inside closures, arrow functions and anonymous classes to the enclosing symbol", async () => {
    const response = await analyzeOne(
      [
        "<?php",
        "function helper($a) {}",
        "function other($a) {}",
        "class K {",
        "  public function m($list) {",
        "    array_map(function ($x) { return helper($x); }, $list);",
        "    array_map(fn ($x) => other($x), $list);",
        "    $o = new class { public function inner() { helper(2); $this->zz(); } };",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    expect(nodeLines(response)).toEqual(["Class K", "Function helper", "Function other", "Method K.m"]);
    expect(edgeLines(response, "CALLS")).toEqual([
      "K.m -> $this->zz unresolved",
      "K.m -> array_map unresolved",
      "K.m -> helper verified",
      "K.m -> other verified",
    ]);
  });

  it("records no call for statements outside function and method bodies", async () => {
    const response = await analyzeOne("<?php\nfunction helper() {}\nhelper();\n$x = new Foo();\n");
    expect(edges(response, "CALLS")).toEqual([]);
  });

  it("keeps at most 64 call sites of the same call in one function and says so once", async () => {
    const body = "helper();\n".repeat(70) + "other();\n";
    const response = await analyzeOne(`<?php\nfunction helper() {}\nfunction other() {}\nfunction run() {\n${body}}\n`);
    expect(edgeLines(response, "CALLS")).toEqual(["run -> helper verified", "run -> other verified"]);
    expect(edges(response, "CALLS", "run", "helper")[0]?.evidence).toHaveLength(64);
    expect(response.warnings.filter((warning) => warning.includes("repeat more than 64 times"))).toEqual([
      "file.php: line 69: calls to helper repeat more than 64 times in one function; the later ones were not recorded",
    ]);
  });

  it("ignores calls in comments, strings and heredocs, but not code in a heredoc interpolation", async () => {
    const response = await analyzeOne(
      [
        "<?php",
        "function helper() {}",
        "function quiet() {",
        "  // helper();",
        "  /* helper(); */",
        "  $a = 'helper()';",
        "  $b = \"helper() {nothing}\";",
        "  $c = <<<'RAW'",
        "  helper();",
        "  RAW;",
        "}",
        "function loud($o) {",
        "  $s = \"value {$o->render()}\";",
        "}",
        "",
      ].join("\n"),
    );
    expect(edgeLines(response, "CALLS")).toEqual(["loud -> $o->render unresolved"]);
  });

  it("resolves calls to a function of the global namespace from a namespace when no namespaced one exists", async () => {
    const response = await analyzePhp([
      { path: "g.php", content: "<?php\nfunction globalHelper() {}\n" },
      { path: "n.php", content: "<?php\nnamespace App;\nfunction run() { globalHelper(); }\n" },
    ]);
    expect(edgeLines(response, "CALLS")).toEqual(["App\\run -> globalHelper verified"]);
  });
});

describe("php: PHPUnit tests (Test and TESTS)", () => {
  it("recognizes test methods of a class that reaches TestCase, and nothing else", async () => {
    const response = await analyzePhp(loadFixture("laravel-app").filter((file) => file.path.startsWith("tests/") || file.path === "app/Calculator.php"));
    expect(names(response, "Test")).toEqual([
      "Tests\\Feature\\UserTest.legacyMarked",
      "Tests\\Feature\\UserTest.subtracts",
      "Tests\\Feature\\UserTest.testAdds",
      "Tests\\Feature\\UserTest.testStaticIsATest",
      "Tests\\Feature\\UserTest.testUsesProvider",
    ]);
    expect(names(response, "Method")).toEqual(
      expect.arrayContaining([
        "Tests\\Feature\\UserTest.setUp",
        "Tests\\Feature\\UserTest.pairs",
        "Tests\\Feature\\UserTest.helperIsNotATest",
        "Tests\\Feature\\UserTest.testPrivateIsNotATest",
                "Tests\\Feature\\UserTest.itWithoutMarker",
        "Tests\\Unit\\PlainTest.testLooksLikeATestButHasNoTestBase",
        "Tests\\Unit\\UnknownBaseTest.testNotRecognized",
      ]),
    );
    expect(node(response, "Test", "Tests\\Feature\\UserTest.testAdds")?.attributes["framework"]).toBe("phpunit");
  });

  it("replaces the Method node: a test is never also a Method with the same name", async () => {
    const response = await analyzePhp(loadFixture("laravel-app").filter((file) => file.path.startsWith("tests/") || file.path === "app/Calculator.php"));
    expect(node(response, "Method", "Tests\\Feature\\UserTest.testAdds")).toBeUndefined();
    expect(edges(response, "CONTAINS", "Tests\\Feature\\UserTest", "Tests\\Feature\\UserTest.testAdds")).toHaveLength(1);
    expect(cyclomatic(response, "Test", "Tests\\Feature\\UserTest.testAdds")).toBe(1);
  });

  it("derives TESTS edges from calls to non-test code; a docblock-only test is heuristic", async () => {
    const response = await analyzePhp(loadFixture("laravel-app").filter((file) => file.path.startsWith("tests/") || file.path === "app/Calculator.php"));
    expect(edgeLines(response, "TESTS")).toEqual([
      "Tests\\Feature\\UserTest.legacyMarked -> App\\Calculator.zero heuristic",
      "Tests\\Feature\\UserTest.subtracts -> App\\Calculator.zero verified",
      "Tests\\Feature\\UserTest.testAdds -> App\\Calculator verified",
      "Tests\\Feature\\UserTest.testAdds -> App\\Calculator.zero verified",
    ]);
  });

  it("accepts PHPUnit's own TestCase by import or fully qualified name, and an in-set chain", async () => {
    const response = await analyzePhp([
      { path: "a.php", content: "<?php\nuse PHPUnit\\Framework\\TestCase;\nclass ATest extends TestCase { public function testA() {} }\n" },
      { path: "b.php", content: "<?php\nclass BTest extends \\PHPUnit\\Framework\\TestCase { public function testB() {} }\n" },
      { path: "c.php", content: "<?php\nuse PHPUnit\\Framework\\TestCase as Base;\nabstract class Mid extends Base {}\nclass CTest extends Mid { public function testC() {} }\n" },
      { path: "d.php", content: "<?php\nclass DTest extends TestCase { public function testD() {} }\n" },
    ]);
    expect(names(response, "Test")).toEqual(sorted(["ATest.testA", "BTest.testB", "CTest.testC"]));
    expect(node(response, "Method", "DTest.testD")).toBeDefined();
  });

  it("does not take #[Test] without an import of the attribute for PHPUnit's attribute: it names the class Test of the namespace of the file", async () => {
    const response = await analyzePhp([
      { path: "tests/TTest.php", content: "<?php\nuse PHPUnit\\Framework\\TestCase;\nclass T extends TestCase {\n  #[Test] public function works() { helper(); }\n  public function testRuns() { helper(); }\n}\nfunction helper() {}\n" },
    ]);
    expect(names(response, "Test")).toEqual(sorted(["T.testRuns"]));
    expect(edgeLines(response, "TESTS")).toEqual(["T.testRuns -> helper verified"]);
  });

  it("does not take @testWith or a docblock without @test as a marker", async () => {
    const response = await analyzePhp([
      {
        path: "t.php",
        content:
          "<?php\nuse PHPUnit\\Framework\\TestCase;\nclass T extends TestCase {\n  /** @testWith [1] */ public function a() {}\n  /** just text */ public function b() {}\n  /** @test */ public function c() {}\n}\n",
      },
    ]);
    expect(names(response, "Test")).toEqual(sorted(["T.c"]));
  });
});

describe("php: Laravel routes", () => {
  const laravel = loadFixture("laravel-app").filter((file) => !file.path.startsWith("tests/"));

  it("creates one Endpoint per literal route registration with the verb table", async () => {
    const response = await analyzePhp(laravel);
    expect(names(response, "Endpoint")).toEqual([
      "ANY /any",
      "DELETE /users/{id}",
      "GET /admin/reports",
      "GET /admin/v2/reports",
      "GET /api/users",
      "GET /arrow",
      "GET /chained",
      "GET /closure",
      "GET /grouped",
      "GET /invokable",
      "GET /users",
      "OPTIONS /options",
      "PATCH /reports",
      "POST /users",
      "POST /v1/api/users",
      "PUT /users/{id}",
    ]);
  });

  it("links each Endpoint to its handler with ROUTES_TO, resolving array, string, invokable and aliased forms", async () => {
    const response = await analyzePhp(laravel);
    const routes = edges(response, "ROUTES_TO").map(
      (edge) => `${edge.from.relativePath ?? ""}: ${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`,
    );
    expect(routes.sort()).toEqual([
      "routes/api.php: GET /api/users -> App\\Http\\Controllers\\UserController.index heuristic",
      "routes/api.php: POST /v1/api/users -> App\\Http\\Controllers\\UserController.store heuristic",
      "routes/web.php: ANY /any -> App\\Http\\Controllers\\UserController.index verified",
      "routes/web.php: DELETE /users/{id} -> App\\Http\\Controllers\\UserController.destroy verified",
      "routes/web.php: GET /admin/reports -> App\\Http\\Controllers\\Admin\\ReportController.index verified",
      "routes/web.php: GET /admin/v2/reports -> App\\Http\\Controllers\\Admin\\ReportController.index verified",
      "routes/web.php: GET /chained -> App\\Http\\Controllers\\UserController.index verified",
      "routes/web.php: GET /grouped -> App\\Http\\Controllers\\UserController.index verified",
      "routes/web.php: GET /invokable -> App\\Http\\Controllers\\InvokableController.__invoke verified",
      "routes/web.php: GET /users -> App\\Http\\Controllers\\UserController.index verified",
      "routes/web.php: PATCH /reports -> App\\Http\\Controllers\\Admin\\ReportController.patch verified",
      "routes/web.php: POST /users -> App\\Http\\Controllers\\UserController.store verified",
      "routes/web.php: PUT /users/{id} -> App\\Http\\Controllers\\UserController.update verified",
    ]);
  });

  it("keeps closure routes as Endpoint without ROUTES_TO and warns", async () => {
    const response = await analyzePhp(laravel);
    for (const name of ["GET /closure", "GET /arrow"]) {
      expect(node(response, "Endpoint", name)).toBeDefined();
      expect(edges(response, "ROUTES_TO", name)).toEqual([]);
      expect(response.warnings.some((warning) => warning.includes(`route ${name}`) && warning.includes("inline"))).toBe(true);
    }
  });

  it("warns for a handler method that does not exist and keeps the Endpoint", async () => {
    const response = await analyzePhp(laravel);
    expect(node(response, "Endpoint", "OPTIONS /options")).toBeDefined();
    expect(edges(response, "ROUTES_TO", "OPTIONS /options")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("OPTIONS /options") && warning.includes("UserController.options"))).toBe(true);
  });

  it("records no Endpoint for a non-literal path and warns with the line", async () => {
    const response = await analyzePhp(laravel);
    const warnings = response.warnings.filter((warning) => warning.startsWith("routes/web.php: line ") && warning.includes("path"));
    expect(warnings.map((warning) => /line (\d+)/u.exec(warning)?.[1])).toEqual(["20", "21"]);
    expect(names(response, "Endpoint").some((name) => name.includes("computed") || name.includes("dynamic"))).toBe(false);
  });

  it("applies prefix groups: one level, nested levels and the array form", async () => {
    const response = await analyzePhp(laravel);
    expect(names(response, "Endpoint")).toEqual(expect.arrayContaining(["GET /admin/reports", "GET /admin/v2/reports", "POST /v1/api/users"]));
  });

  it("marks the routes heuristic when the Route facade is not imported", async () => {
    const response = await analyzePhp(laravel);
    const api = edges(response, "ROUTES_TO").filter((edge) => edge.from.relativePath === "routes/api.php");
    expect(api.length).toBe(2);
    for (const edge of api) {
      expect(edge.resolution).toBe("heuristic");
      expect(edge.ambiguity?.reason).toContain("simple name");
    }
  });

  it("does not turn routes in comments, strings, heredocs and nowdocs into facts", async () => {
    const response = await analyzePhp(loadFixture("negative"));
    expect(nodeLines(response)).toEqual([]);
    // The only fact of the file is its real `use` statement.
    expect(edgeLines(response, "IMPORTS")).toEqual(["routes-in-comments.php -> Illuminate\\Support\\Facades\\Route heuristic"]);
    expect(response.edges.filter((edge) => edge.kind !== "IMPORTS")).toEqual([]);
    expect(response.warnings).toEqual([]);
    expect(response.diagnostics).toEqual([]);
  });
});

describe("php: Symfony #[Route]", () => {
  const symfony = loadFixture("symfony-app");

  it("combines the class prefix with each method route and expands methods into verbs", async () => {
    const response = await analyzePhp(symfony);
    expect(names(response, "Endpoint")).toEqual([
      "ANY /blog/show/{id}",
      "GET /blog/",
      "GET /blog/new",
      "POST /blog/new",
    ]);
  });

  it("points ROUTES_TO at the annotated method, verified with the import and heuristic without it", async () => {
    const response = await analyzePhp(symfony);
    expect(
      edges(response, "ROUTES_TO")
        .map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`)
        .sort(),
    ).toEqual([
      "ANY /blog/show/{id} -> App\\Controller\\BlogController.show verified",
      "GET /blog/ -> App\\Controller\\BlogController.index verified",
      "GET /blog/new -> App\\Controller\\BlogController.new verified",
      "POST /blog/new -> App\\Controller\\BlogController.new verified",
    ]);
  });

  it("records no Endpoint for a computed path and warns", async () => {
    const response = await analyzePhp(symfony);
    expect(response.warnings.some((warning) => warning.includes("BlogController.php") && warning.includes("not a string literal"))).toBe(true);
    expect(node(response, "Endpoint", "ANY /blog/computed")).toBeUndefined();
  });

  it("ignores a Route attribute that resolves to another class and a method without attributes", async () => {
    const response = await analyzeOne(
      "<?php\nnamespace App;\nuse Other\\Route;\nclass C { #[Route('/x')] public function a() {} public function b() {} }\n",
    );
    expect(names(response, "Endpoint")).toEqual([]);
  });
});

describe("php: complexity", () => {
  const source = [
    "<?php",
    "function c_plain() {}",
    "function c_if($a) { if ($a) {} }",
    "function c_elseif($a, $b) { if ($a) {} elseif ($b) {} else {} }",
    "function c_else_if($a, $b) { if ($a) {} else if ($b) {} }",
    "function c_ternary($a) { return $a ? 1 : 2; }",
    "function c_short($a) { return $a ?: 2; }",
    "function c_coalesce($a) { return $a ?? 2; }",
    "function c_nullsafe($a) { return $a?->b; }",
    "function c_for() { for ($i = 0; $i < 1; $i++) {} }",
    "function c_foreach($l) { foreach ($l as $i) {} }",
    "function c_while() { while (false) {} }",
    "function c_do() { do {} while (false); }",
    "function c_switch($x) { switch ($x) { case 1: break; case 2: break; default: break; } }",
    "function c_match($x) { return match ($x) { 1 => 'a', 2, 3 => 'b', default => 'c' }; }",
    "function c_catch() { try {} catch (A $e) {} catch (B $e) {} finally {} }",
    "function c_logic($a, $b, $c) { return $a && $b || $c; }",
    "function c_words($a, $b, $c) { return $a and $b or $c xor $a; }",
    "function c_closure($l) { return array_map(function ($x) { return $x ? 1 : 2; }, $l); }",
    "function c_arrow($l) { return array_map(fn ($x) => $x && 1, $l); }",
    "function c_nested($a) { if ($a) {} function c_inner($b) { if ($b) {} } }",
    "class K {",
    "  abstract function x();",
    "  public function m($a) { if ($a) {} $o = new class { public function n($b) { if ($b) {} } }; }",
    "}",
    "interface I { public function f(); }",
    "",
  ].join("\n");

  it.each([
    ["c_plain", 1],
    ["c_if", 2],
    ["c_elseif", 3],
    ["c_else_if", 3],
    ["c_ternary", 2],
    ["c_short", 2],
    ["c_coalesce", 1],
    ["c_nullsafe", 1],
    ["c_for", 2],
    ["c_foreach", 2],
    ["c_while", 2],
    ["c_do", 2],
    ["c_switch", 3],
    ["c_match", 3],
    ["c_catch", 3],
    ["c_logic", 3],
    ["c_words", 3],
    ["c_closure", 2],
    ["c_arrow", 2],
    ["c_nested", 2],
    ["c_inner", 2],
  ] as const)("%s has cyclomatic %i", async (name, expected) => {
    const response = await analyzeOne(source);
    expect(cyclomatic(response, "Function", name)).toBe(expected);
  });

  it("counts an anonymous class body for the enclosing method and leaves no key for body-less members", async () => {
    const response = await analyzeOne(source);
    expect(cyclomatic(response, "Method", "K.m")).toBe(3);
    expect(cyclomatic(response, "Method", "K.x")).toBeUndefined();
    expect(cyclomatic(response, "Method", "I.f")).toBeUndefined();
  });

  it("caps the value at 100000", async () => {
    const response = await analyzeOne(`<?php\nfunction big($a) {\n${"if ($a) {}\n".repeat(100_001)}}\n`);
    expect(cyclomatic(response, "Function", "big")).toBe(100_000);
  });
});

describe("php: require and include (IMPORTS)", () => {
  it("links literal paths, __DIR__ concatenations and dirname(__DIR__) to the included file", async () => {
    const response = await analyzePhp(loadFixture("includes"));
    expect(edgeLines(response, "IMPORTS")).toEqual([
      "app/index.php -> app/inner/e.php verified",
      // Bare relative string literals depend on PHP include_path / script dir / CWD -> heuristic (GAP-11).
      "app/index.php -> lib/a.php heuristic",
      "app/index.php -> lib/b.php verified",
      "app/index.php -> lib/c.php heuristic",
      "app/index.php -> lib/d.php verified",
      "app/index.php -> vendor/autoload.php heuristic",
    ]);
  });

  it("emits no edge for a non-literal path and warns once per statement", async () => {
    const response = await analyzePhp(loadFixture("includes"));
    const warnings = response.warnings.filter((warning) => warning.includes("not a string literal"));
    expect(warnings.map((warning) => /line (\d+)/u.exec(warning)?.[1])).toEqual(["8", "9"]);
  });
});

describe("php: determinism and declared capability", () => {
  it("is byte-identical across runs and independent of file order", async () => {
    const files = loadFixture("laravel-app");
    const first = JSON.stringify(await analyzePhp(files));
    const second = JSON.stringify(await analyzePhp([...files].reverse()));
    expect(second).toBe(first);
  });

  it("declares the exact capability text and unsupported constructs", async () => {
    const response = await analyzeOne("<?php\n");
    expect(response.worker).toEqual({ analyzerId: "php-worker", analyzerVersion: "0.1.0" });
    expect(response.capabilities.routeDetection).toBe("php-laravel-route-facade-and-symfony-route-attribute-pattern");
    expect(response.unsupportedConstructs).toEqual([
      "reflection-and-dynamic-dispatch",
      "variable-function-and-method-names",
      "compact-extract-and-variable-variables",
      "dynamic-include-paths",
      "dependency-injection-container-wiring",
      "laravel-facades-other-than-route",
      "route-files-built-by-loops",
      "route-files-loaded-by-include-forms-other-than-a-require-statement",
      "laravel-route-singleton-resources",
      "laravel-routes-files-loaded-by-load-routes-from-or-custom-loaders",
      "laravel-service-providers-registered-by-code-or-by-files-outside-the-request",
      "laravel-provider-methods-called-by-methods-other-than-map",
      "laravel-routes-registered-after-conditions-or-early-exits",
      "symfony-routes-through-trait-insteadof-and-as-rules",
      "symfony-route-attribute-subclasses-on-classes-and-with-computing-constructors",
      "symfony-route-paths-from-constants",
      "symfony-routing-config-other-than-the-stock-controller-directory",
      "phpunit-tests-through-trait-insteadof-and-as-rules",
      "pest-test-bodies-and-datasets",
      "pest-tests-registered-after-conditions-or-early-exits",
      "phpunit-test-classes-declared-under-conditions-or-after-early-exits",
      "calls-into-types-declared-after-a-return-or-throw-of-their-file",
      "calls-into-types-declared-after-a-call-that-throws",
      "calls-into-types-that-the-request-checks-for-existence",
      "calls-and-supertype-clauses-into-types-declared-in-files-that-are-included-under-a-condition",
      "supertype-clauses-and-constructors-of-types-declared-under-a-condition-or-after-a-return-or-throw-of-their-file",
      "declarations-of-files-that-only-a-dynamic-include-or-an-autoloader-loads",
      "files-loaded-by-a-test-bootstrap-outside-a-tests-directory-or-named-only-in-phpunit-xml",
      "bare-relative-include-paths-resolved-by-the-include-path-and-the-working-directory",
      "constants-defined-before-the-request-or-by-the-host",
      "existence-checks-whose-name-is-not-a-literal",
      "pest-project-root-outside-the-request",
      "qualified-function-calls",
      "calls-outside-function-and-method-bodies",
      "php-property-hooks",
      "local-variable-type-inference",
      "include-sites-in-files-under-tests-or-test-directories-read-as-always-loaded (a test bootstrap that picks one of two files by a runtime check, such as the installed PHPUnit version, makes both sure, so a supertype edge can be verified to the copy that is not loaded)",
      "stand-in-classes-that-a-test-bootstrap-loads-under-class-exists (read as sure, so CALLS and TESTS edges into them can be verified even when the real package provides the class and runs instead)",
      "production-calls-to-functions-that-only-a-test-bootstrap-declares-without-a-function-exists-guard (bound to the stand-in and verified; the guarded form is heuristic)",
      "parent-calls-in-a-class-declared-in-both-branches-of-a-condition-with-a-different-parent-in-each (verified to the parent of one branch)",
      "include-walks-of-many-entry-points-that-spend-the-shared-step-budget (every file is then read as conditional, a warning is given, and calls that would be verified become heuristic)",
    ]);
  });

  it("sets language php on every node", async () => {
    const response = await analyzePhp(loadFixture("laravel-app"));
    expect(new Set(response.nodes.map((candidate) => candidate.language))).toEqual(new Set(["php"]));
  });
});

describe("php: through the built production worker", () => {
  it("answers a ready response with the same facts as the in-process run", async () => {
    const files = loadFixture("symfony-app");
    const run = await runProductionWorker(files);
    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe("");
    const inProcess = JSON.parse(JSON.stringify(await analyzePhp(files, {}))) as Record<string, unknown>;
    expect(run.responses).toHaveLength(1);
    expect({ ...run.responses[0], id: "t" }).toEqual(inProcess);
  });
});
