/**
 * Spec-grounded edge-case mock project tests for PHP frameworks: PHPUnit 11/12, Pest 3/4,
 * Laravel 11/12/13 Routing, and Symfony 6.4/7.4/8.0 Routing Attributes.
 *
 * Tests prefixed `GAP-nn:` or `GAP-Ann:` assert spec-correct honest behaviour for
 * confirmed defects (expected to fail red until fixed in production code).
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzePhpWorkspace } from "../adapters/jvm-php/src/index.js";
import { STOCK_LOADER, analyzePhp, edgeLines, edges, names, node } from "./fixtures/php/harness.js";
import { WORKER_DIST_DIR } from "./helpers/tree-sitter-worker-process.js";

const WORKER_PATH = path.join(WORKER_DIST_DIR, "worker.mjs");

describe("PHP PHPUnit, Symfony, and Laravel — GAP defects", () => {
  // Spec: PHPUnit 11/12 default suite discovery (*Test.php inside tests/) & PROTOCOL.md:328
  // URL: https://docs.phpunit.de/en/12.5/
  it("GAP-12: PHPUnit test class outside tests/ (e.g. src/Smoke.php) must be heuristic, not verified", async () => {
    const response = await analyzePhp([
      { path: "src/Svc.php", content: "<?php\nclass Svc { public static function ping(): void {} }\n" },
      {
        path: "src/Smoke.php",
        content: [
          "<?php",
          "use PHPUnit\\Framework\\TestCase;",
          "final class Smoke extends TestCase {",
          "  public function testPing(): void { Svc::ping(); }",
          "}",
        ].join("\n"),
      },
      {
        path: "tests/Unit/ValidTest.php",
        content: [
          "<?php",
          "use PHPUnit\\Framework\\TestCase;",
          "final class ValidTest extends TestCase {",
          "  public function testOk(): void { Svc::ping(); }",
          "}",
        ].join("\n"),
      },
    ]);

    // Inside tests/ and ending in Test.php -> verified.
    expect(edges(response, "TESTS", "ValidTest.testOk", "Svc.ping")[0]?.resolution).toBe("verified");

    // Outside tests/ and not ending in Test.php -> MUST be heuristic (both TESTS and CONTAINS).
    const smokeTests = edges(response, "TESTS", "Smoke.testPing", "Svc.ping")[0];
    expect(
      smokeTests?.resolution,
      "GAP-12: src/Smoke.php is outside default PHPUnit tests/*Test.php suite; TESTS edge must be heuristic",
    ).toBe("heuristic");
  });

  // Spec: PHP Manual — Visibility & Keywords (ASCII case-insensitive; ReflectionMethod::isPublic() is true for PUBLIC)
  // URL: https://www.php.net/manual/en/language.oop5.visibility.php
  it("GAP-13: PHPUnit must discover test methods declared with uppercase/mixed-case PUBLIC visibility keyword", async () => {
    const response = await analyzePhp([
      { path: "src/Math.php", content: "<?php\nclass Math { public static function add(int $a, int $b): int { return $a + $b; } }\n" },
      {
        path: "tests/MathTest.php",
        content: [
          "<?php",
          "use PHPUnit\\Framework\\TestCase;",
          "final class MathTest extends TestCase {",
          "  PUBLIC function testAdd(): void { Math::add(1, 2); }",
          "  Public function testSub(): void { Math::add(2, 1); }",
          "}",
        ].join("\n"),
      },
    ]);

    const tests = names(response, "Test");
    expect(
      tests,
      `GAP-13: PHP PUBLIC/Public keywords are case-insensitive; expected MathTest.testAdd and MathTest.testSub, got: ${tests.join(", ")}`,
    ).toEqual(["MathTest.testAdd", "MathTest.testSub"]);
    expect(node(response, "Test", "MathTest.testAdd")?.attributes["framework"]).toBe("phpunit");
  });

  // Refuted by Symfony oracle SYM-INH-05 (tests/fixtures/standard/php/SYM-INH-05/expected.json) and verbatim official source:
  // AttributeClassLoader::load() skips abstract classes ($class->isAbstract()), then loops `foreach ($class->getMethods() as $method)`
  // with NO visibility, static, or constructor filter (and AttributeRouteControllerLoader::configureRoute() registers all of them).
  // Verified verbatim against pinned Symfony versions:
  //   https://github.com/symfony/routing/blob/v6.4.51/Loader/AttributeClassLoader.php
  //   https://github.com/symfony/routing/blob/v7.4.24/Loader/AttributeClassLoader.php
  //   https://github.com/symfony/routing/blob/v8.2.0/Loader/AttributeClassLoader.php
  //   https://github.com/symfony/framework-bundle/blob/v7.4.24/Routing/AttributeRouteControllerLoader.php
  it("GAP-14 (refuted by SYM-INH-05 & Symfony AttributeClassLoader source): #[Route] on private, protected, static, and __construct methods are registered while abstract classes are skipped", async () => {
    const response = await analyzePhp([
      {
        path: "src/Controller/OrderController.php",
        content: [
          "<?php",
          "namespace App\\Controller;",
          "use Symfony\\Component\\Routing\\Attribute\\Route;",
          "class OrderController {",
          "  #[Route('/init')] public function __construct() {}",
          "  #[Route('/internal')] private function helper(): void {}",
          "  #[Route('/prot')] protected function protHelper(): void {}",
          "  #[Route('/stat')] public static function statAction(): void {}",
          "  #[Route('/ok', methods: ['GET'])] public function ok(): void {}",
          "}",
        ].join("\n"),
      },
      {
        path: "src/Controller/AbstractBaseController.php",
        content: [
          "<?php",
          "namespace App\\Controller;",
          "use Symfony\\Component\\Routing\\Attribute\\Route;",
          "abstract class AbstractBaseController {",
          "  #[Route('/abstract')] abstract public function handle(): void;",
          "}",
        ].join("\n"),
      },
    ]);

    expect(names(response, "Endpoint")).toEqual([
      "ANY /init",
      "ANY /internal",
      "ANY /prot",
      "ANY /stat",
      "GET /ok",
    ]);
    expect(edgeLines(response, "ROUTES_TO")).toEqual([
      "ANY /init -> App\\Controller\\OrderController.__construct verified",
      "ANY /internal -> App\\Controller\\OrderController.helper verified",
      "ANY /prot -> App\\Controller\\OrderController.protHelper verified",
      "ANY /stat -> App\\Controller\\OrderController.statAction verified",
      "GET /ok -> App\\Controller\\OrderController.ok verified",
    ]);
  });

  // Spec: Laravel 12.x Resource Controllers `->scoped([...])` vs Causoryn PROTOCOL.md:332
  // URL: https://laravel.com/docs/12.x/controllers
  it("GAP-19: Laravel Route::resource(...)->scoped([...]) with map argument must not emit verified routes contradicting PROTOCOL.md:332", async () => {
    const response = await analyzePhp([
      STOCK_LOADER,
      {
        path: "app/Http/Controllers/CommentController.php",
        content: [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class CommentController {",
          "  public function index() {}",
          "  public function show() {}",
          "}",
        ].join("\n"),
      },
      {
        path: "routes/web.php",
        content: [
          "<?php",
          "use Illuminate\\Support\\Facades\\Route;",
          "use App\\Http\\Controllers\\CommentController;",
          "Route::resource('photos.comments', CommentController::class)->scoped(['comment' => 'slug']);",
        ].join("\n"),
      },
    ]);

    const verifiedRoutes = edges(response, "ROUTES_TO").filter((e) => e.resolution === "verified");
    expect(
      verifiedRoutes,
      `GAP-19: PROTOCOL.md:332 promises map-arg scoped([...]) is not emitted; found ${verifiedRoutes.length} verified ROUTES_TO edges`,
    ).toEqual([]);
  });

  // Audit finding A-07: Laravel ROUTES_TO handler resolution emits false verified for private/protected, open base, trait-adapted, or duplicate controller
  // Spec: Laravel Router / PHP Visibility / Causoryn Honest Resolution Discipline (docs/en/language-analyzers.md §3)
  // URL: https://laravel.com/docs/12.x/routing
  it("GAP-A07: Laravel ROUTES_TO must not emit verified for private/protected controller method, open unanalyzed base, trait-adapted method, or duplicate controller", async () => {
    const response = await analyzePhp([
      STOCK_LOADER,
      {
        path: "app/Http/Controllers/AccessCtrl.php",
        content: [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class AccessCtrl {",
          "  private function privAction() {}",
          "  protected function protAction() {}",
          "}",
        ].join("\n"),
      },
      {
        path: "app/Http/Controllers/BaseCtrl.php",
        content: [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class BaseCtrl extends \\External\\UnknownBase {",
          "  public function fromBase() {}",
          "}",
          "class OpenChildCtrl extends BaseCtrl {}",
        ].join("\n"),
      },
      {
        path: "app/Http/Controllers/TraitCtrl.php",
        content: [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "trait T1 { public function act() {} }",
          "trait T2 { public function act() {} }",
          "class TraitCtrl { use T1, T2 { T1::act insteadof T2; } }",
        ].join("\n"),
      },
      {
        path: "app/Http/Controllers/DupCtrlA.php",
        content: "<?php\nnamespace App\\Http\\Controllers;\nclass DupCtrl { public function show() {} }\n",
      },
      {
        path: "app/Http/Controllers/DupCtrlB.php",
        content: "<?php\nnamespace App\\Http\\Controllers;\nclass DupCtrl { public function show() {} }\n",
      },
      {
        path: "routes/web.php",
        content: [
          "<?php",
          "use Illuminate\\Support\\Facades\\Route;",
          "use App\\Http\\Controllers\\{AccessCtrl, OpenChildCtrl, TraitCtrl, DupCtrl};",
          "Route::get('/priv', [AccessCtrl::class, 'privAction']);",
          "Route::get('/prot', [AccessCtrl::class, 'protAction']);",
          "Route::get('/open', [OpenChildCtrl::class, 'fromBase']);",
          "Route::get('/trait', [TraitCtrl::class, 'act']);",
          "Route::get('/dup', [DupCtrl::class, 'show']);",
        ].join("\n"),
      },
    ]);

    const verified = edges(response, "ROUTES_TO")
      .filter((e) => e.resolution === "verified")
      .map((e) => `${e.from.qualifiedName} -> ${e.to.qualifiedName}`);
    expect(
      verified,
      `GAP-A07: none of private/protected/open-base/trait-adapted/duplicate controller handlers may emit verified ROUTES_TO; got: ${verified.join(", ")}`,
    ).toEqual([]);
  });
});

describe("PHP extra framework spec edge cases (Laravel groups/resources, Symfony attrs, PHPUnit/Pest, production worker)", () => {
  // Spec: Laravel 12/13 withRouting, groups, apiResource, match, query (v13 heuristic), redirect (heuristic), singleton unsupported
  it("handles Laravel bootstrap withRouting, controller groups, apiResource, match, query/redirect heuristics, and duplicate last-wins override", async () => {
    const response = await analyzePhp([
      {
        path: "bootstrap/app.php",
        content: [
          "<?php",
          "use Illuminate\\Foundation\\Application;",
          "return Application::configure(basePath: dirname(__DIR__))",
          "  ->withRouting(web: __DIR__.'/../routes/web.php', api: __DIR__.'/../routes/api.php', apiPrefix: 'api/v1', health: '/up')",
          "  ->create();",
        ].join("\n"),
      },
      {
        path: "app/Http/Controllers/ItemController.php",
        content: [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class ItemController {",
          "  public function index() {}",
          "  public function store() {}",
          "  public function show() {}",
          "  public function update() {}",
          "  public function destroy() {}",
          "  public function search() {}",
          "  public function indexV2() {}",
          "}",
        ].join("\n"),
      },
      {
        path: "routes/web.php",
        content: [
          "<?php",
          "use Illuminate\\Support\\Facades\\Route;",
          "use App\\Http\\Controllers\\ItemController;",
          "Route::get('/home', [ItemController::class, 'index']);",
          "Route::get('/home', [ItemController::class, 'indexV2']);",
          "Route::redirect('/old', '/home');",
          "Route::query('/search', [ItemController::class, 'search']);",
          "Route::singleton('profile', ItemController::class);",
        ].join("\n"),
      },
      {
        path: "routes/api.php",
        content: [
          "<?php",
          "use Illuminate\\Support\\Facades\\Route;",
          "use App\\Http\\Controllers\\ItemController;",
          "Route::apiResource('items', ItemController::class)->only(['index', 'show']);",
        ].join("\n"),
      },
    ]);

    expect(names(response, "Endpoint")).toEqual(
      expect.arrayContaining(["GET /up", "GET /home", "ANY /old", "QUERY /search", "GET /api/v1/items", "GET /api/v1/items/{item}"]),
    );
    // Duplicate route /home keeps last registration (indexV2).
    expect(edgeLines(response, "ROUTES_TO")).toContain("GET /home -> App\\Http\\Controllers\\ItemController.indexV2 verified");
    expect(edgeLines(response, "ROUTES_TO")).not.toContain("GET /home -> App\\Http\\Controllers\\ItemController.index verified");
    // Laravel 13 query route is heuristic; apiResource routes under apiPrefix are verified.
    expect(edges(response, "ROUTES_TO", "QUERY /search")[0]?.resolution).toBe("heuristic");
    expect(edges(response, "ROUTES_TO", "GET /api/v1/items")[0]?.resolution).toBe("verified");
    // Route::singleton is unsupported and omitted.
    expect(names(response, "Endpoint").some((n) => n.includes("/profile"))).toBe(false);
  });

  // Spec: Symfony 6.4/7.4/8.0 Attribute vs Annotation, inline regex stripped, mapped param heuristic, env heuristic, __invoke, outside src/Controller heuristic
  it("handles Symfony Attribute vs Annotation, inline requirements, mapped params, env, __invoke, and outside-Controller heuristic", async () => {
    const response = await analyzePhp([
      {
        path: "src/Controller/PostController.php",
        content: [
          "<?php",
          "namespace App\\Controller;",
          "use Symfony\\Component\\Routing\\Attribute\\Route;",
          "#[Route('/posts')]",
          "class PostController {",
          "  #[Route('/{id<\\d+>?1}', methods: 'GET')] public function show(): void {}",
          "  #[Route('/by/{slug:post}', methods: ['GET'])] public function bySlug(): void {}",
          "  #[Route('/dev', methods: ['GET'], env: 'dev')] public function devOnly(): void {}",
          "}",
        ].join("\n"),
      },
      {
        path: "src/Controller/InvokeController.php",
        content: [
          "<?php",
          "namespace App\\Controller;",
          "use Symfony\\Component\\Routing\\Attribute\\Route;",
          "#[Route('/ping', methods: ['GET'])]",
          "class InvokeController { public function __invoke(): void {} }",
        ].join("\n"),
      },
      {
        path: "src/Other/LegacyController.php",
        content: [
          "<?php",
          "namespace App\\Other;",
          "use Symfony\\Component\\Routing\\Annotation\\Route;",
          "class LegacyController {",
          "  #[Route('/legacy', methods: ['GET'])] public function run(): void {}",
          "}",
        ].join("\n"),
      },
    ]);

    expect(edgeLines(response, "ROUTES_TO")).toEqual([
      "GET /legacy -> App\\Other\\LegacyController.run heuristic",
      "GET /ping -> App\\Controller\\InvokeController.__invoke verified",
      "GET /posts/by/{slug} -> App\\Controller\\PostController.bySlug heuristic",
      "GET /posts/dev -> App\\Controller\\PostController.devOnly heuristic",
      "GET /posts/{id} -> App\\Controller\\PostController.show verified",
    ]);
  });

  // Spec: Pest 3/4 discovery (`P\...` naming, describe nesting, chained ->skip()/->with(), early return guard) & PHPUnit inherited tests
  it("handles Pest test naming/modifiers/guards and PHPUnit inherited tests from abstract base and trait", async () => {
    const response = await analyzePhp([
      {
        path: "tests/Unit/CalcTest.php",
        content: [
          "<?php",
          "test('adds two', function () {});",
          "describe('Math', function () { it('subtracts', fn () => true); });",
          "test('dataset case', fn ($x) => true)->with([1, 2]);",
          "if (PHP_OS_FAMILY === 'Windows') { return; }",
          "test('after guard', fn () => true);",
        ].join("\n"),
      },
      {
        path: "tests/Unit/BaseCase.php",
        content: [
          "<?php",
          "use PHPUnit\\Framework\\TestCase;",
          "trait SharedChecks { public function testFromTrait(): void {} }",
          "abstract class BaseCase extends TestCase { public function testFromParent(): void {} }",
        ].join("\n"),
      },
      {
        path: "tests/Unit/ChildCaseTest.php",
        content: "<?php\nfinal class ChildCaseTest extends BaseCase { use SharedChecks; }\n",
      },
    ]);

    const pestContains = (name: string): string | undefined =>
      response.edges.find((e) => e.kind === "CONTAINS" && e.to.kind === "Test" && e.to.qualifiedName === name)?.resolution;

    expect(pestContains("P\\Tests\\Unit\\CalcTest.adds_two")).toBe("verified");
    expect(pestContains("P\\Tests\\Unit\\CalcTest._Math__→_it_subtracts")).toBe("verified");
    expect(pestContains("P\\Tests\\Unit\\CalcTest.dataset_case")).toBe("heuristic");
    expect(pestContains("P\\Tests\\Unit\\CalcTest.after_guard")).toBe("heuristic");

    // Inherited PHPUnit tests copied to concrete subclass ChildCaseTest.
    expect(names(response, "Test")).toContain("ChildCaseTest.testFromParent");
    expect(names(response, "Test")).toContain("ChildCaseTest.testFromTrait");
  });

  // End-to-end production host adapter check (`analyzePhpWorkspace` with --permission).
  it("analyzes a multi-file PHP Symfony + PHPUnit project through the real host adapter and production worker", async () => {
    const result = await analyzePhpWorkspace({
      workspaceId: "ws-audit-php-e2e",
      files: [
        { path: "src/Service/Calc.php", content: "<?php\nnamespace App\\Service;\nclass Calc { public function double(int $x): int { return $x * 2; } }\n" },
        {
          path: "src/Controller/CalcController.php",
          content: [
            "<?php",
            "namespace App\\Controller;",
            "use App\\Service\\Calc;",
            "use Symfony\\Component\\Routing\\Attribute\\Route;",
            "class CalcController {",
            "  public function __construct(private Calc $calc) {}",
            "  #[Route('/double', methods: ['GET'])] public function run(): int { return $this->calc->double(2); }",
            "}",
          ].join("\n"),
        },
      ],
      options: { workerPath: WORKER_PATH },
    });

    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("ready");
    expect(result.edges.some((e) => e.kind === "ROUTES_TO" && e.from.qualifiedName === "GET /double" && e.resolution === "verified")).toBe(true);
  });
});
