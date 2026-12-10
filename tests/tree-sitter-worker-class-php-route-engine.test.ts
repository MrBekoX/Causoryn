/**
 * The route engine of the PHP worker, shape by shape (the rows of the standard cover the forms the tools were run on; these are the rules around them):
 * - a verb and path registered twice give the later route (`RouteCollection` keeps one route per verb and uri), and both stay as `heuristic` when either is not sure;
 * - a route is read where it runs once and always: a file statement or a statement of a route group closure; under a condition it is `heuristic`, in a function it is not read;
 * - the calls below the verb are the registrar's (`__call` compares names byte by byte: `Route::prefix('a')->GET(...)` throws), the facade's own calls are PHP method names;
 * - `Route::get(...)` of a route group closure that takes `$router` is a route of the group;
 * - a Symfony path is stored as `Route::setPath` stores it (6.4 keeps `{slug:post}`, 7.1 and later removes the mapping);
 * - a Pest test is named as Pest names it (`Str::evaluable`), in the class that Pest generates for the file.
 */
import { describe, expect, it } from "vitest";
import { normalizePath } from "../adapters/jvm-php/src/worker/php/symfony.js";
import { evaluable, pestClass, pestLocation } from "../adapters/jvm-php/src/worker/php/pest.js";
import { analyzePhpWithOutlines, STOCK_LOADER } from "./fixtures/php/harness.js";

const HEAD = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse App\\Http\\Controllers\\UserController;\n";
const routesOf = async (body: string, file = "routes/web.php"): Promise<string[]> => {
  const { outlines } = await analyzePhpWithOutlines([{ path: file, content: `${HEAD}${body}\n` }, STOCK_LOADER]);
  return outlines.flatMap((outline) => outline.routes.map((route) => `${route.verb} ${route.path} ${route.classification}`)).sort();
};

describe("Laravel: the position and the chain of a route", () => {
  it("the later registration of a verb and path replaces the earlier one", async () => {
    expect(await routesOf("Route::get('/a', [UserController::class, 'index']);\nRoute::get('/a', [UserController::class, 'show']);")).toEqual(["GET /a verified"]);
  });

  it("two registrations of one path under a condition both stay, as heuristic", async () => {
    expect(await routesOf("Route::get('/a', [UserController::class, 'index']);\nif ($x) { Route::get('/a', [UserController::class, 'show']); }")).toEqual(["GET /a heuristic", "GET /a heuristic"]);
  });

  it("a route in a function body or in a closure that no group runs is not read, and the file says so", async () => {
    const { outlines } = await analyzePhpWithOutlines([{ path: "routes/web.php", content: `${HEAD}function later() { Route::get('/f', [UserController::class, 'index']); }\n$fn = function () { Route::get('/c', [UserController::class, 'index']); };\n` }]);
    expect(outlines[0]?.routes).toEqual([]);
    expect(outlines[0]?.warnings.filter((warning) => warning.includes("not known to run"))).toHaveLength(2);
  });

  it("the registrar compares method names byte by byte: Route::prefix('a')->GET(...) is not read, Route::GET(...) is", async () => {
    expect(await routesOf("Route::prefix('a')->GET('/x', [UserController::class, 'index']);")).toEqual([]);
    expect(await routesOf("Route::GET('/x', [UserController::class, 'index']);")).toEqual(["GET /x verified"]);
  });

  it("the router that a group closure takes is a router of the group", async () => {
    expect(await routesOf("Route::prefix('v1')->group(function ($router) {\n  $router->get('/users', [UserController::class, 'index']);\n});")).toEqual(["GET /v1/users verified"]);
    expect(await routesOf("Route::prefix('v1')->group(function ($router) {\n  $other->get('/users', [UserController::class, 'index']);\n});")).toEqual([]);
  });

  it("a file of a routes directory that the loader of the request does not load is not read", async () => {
    expect(await routesOf("Route::get('/users', [UserController::class, 'index']);", "routes/api.php")).toEqual([]);
    expect(await routesOf("Route::get('/users', [UserController::class, 'index']);", "app/Providers/Routes.php")).toEqual(["GET /users verified"]);
  });

  it("the verbs of match are the listed ones, HEAD left out, in any case; query is heuristic (Laravel 13 only)", async () => {
    expect(await routesOf("Route::match(['get', 'POST', 'head'], '/form', [UserController::class, 'index']);")).toEqual(["GET /form verified", "POST /form verified"]);
    expect(await routesOf("Route::query('/search', [UserController::class, 'index']);")).toEqual(["QUERY /search heuristic"]);
  });

  it("the health route of the application bootstrap is heuristic: Laravel 13 serves it with its HealthCheck class, 12 with a closure", async () => {
    const source = "<?php\nuse Illuminate\\Foundation\\Application;\nreturn Application::configure(basePath: dirname(__DIR__))->withRouting(web: __DIR__.'/../routes/web.php', health: '/up')->create();\n";
    const { outlines } = await analyzePhpWithOutlines([{ path: "bootstrap/app.php", content: source }]);
    expect(outlines[0]?.routes.map((route) => `${route.verb} ${route.path} ${route.classification}`)).toEqual(["GET /up heuristic"]);
  });
});

describe("Symfony: Route::setPath", () => {
  it.each([
    ["/posts/{id<\\d+>}", "/posts/{id}", false],
    ["/list/{page?}", "/list/{page}", false],
    ["/list/{page<\\d+>?1}", "/list/{page}", false],
    ["posts", "/posts", false],
    ["  /x/  ", "/x/", false],
    ["/post/{slug:post}", "/post/{slug}", true],
  ])("%s is stored as %s", (written, stored, mapping) => {
    expect(normalizePath(written)).toEqual({ path: stored, mapping });
  });
});

describe("Pest: the name of a test", () => {
  it.each([
    ["adds numbers", "adds_numbers"],
    ["adds_numbers", "adds__numbers"],
    ["it's 100%", "it_s_100_"],
    ["`Calc` → it adds", "_Calc__→_it_adds"],
  ])("%s is %s", (description, name) => {
    expect(evaluable(description)).toBe(name);
  });

  it("the class of a file is P\\ and its path, the first letter in capitals", () => {
    expect(pestClass("tests/CalcTest.php")).toBe("P\\Tests\\CalcTest");
    expect(pestClass("tests/Feature/Users/ListTest.php")).toBe("P\\Tests\\Feature\\Users\\ListTest");
    expect(pestClass("tests/my-dir/AbcTest.php")).toBe("P\\Tests\\mydir\\AbcTest");
    expect(pestClass("CalcTest.php")).toBeUndefined();
    expect(pestClass("tests/Helpers.php")).toBeUndefined();
  });

  it("a character above the Basic Multilingual Plane stays in the name: Pest's evaluable works on bytes", () => {
    expect(evaluable("it shows the \u{1F680} launch page")).toBe("it_shows_the_\u{1F680}_launch_page");
    expect(evaluable("it handles 100% of %20 cases")).toBe("it_handles_100__of__20_cases");
  });

  it("the project root is known only for the tests directory of the workspace root; a file further down is named from the directory above its tests directory, and is not sure", () => {
    expect(pestLocation("tests/Feature/UserTest.php")).toEqual({ owner: "P\\Tests\\Feature\\UserTest", sure: true });
    expect(pestLocation("backend/tests/Feature/UserTest.php")).toEqual({ owner: "P\\Tests\\Feature\\UserTest", sure: false });
    expect(pestLocation("packages/a/b/tests/Unit/XTest.php")).toEqual({ owner: "P\\Tests\\Unit\\XTest", sure: false });
    expect(pestLocation("src/Feature/UserTest.php")).toEqual({ owner: "P\\Src\\Feature\\UserTest", sure: false });
    expect(pestLocation("tests/Helpers.php")).toBeUndefined();
  });

  it("a Pest file of a project in a subdirectory has the names of that root, as heuristic; at the workspace root they are verified, with the emoji kept", async () => {
    const source = "<?php\ntest('users can register', fn () => 1);\nit('shows the \u{1F680} launch page', fn () => 1);\nit(\"handles 100% of %20 cases\", fn () => 1);\n";
    const names = async (file: string): Promise<string[]> => {
      const { outlines } = await analyzePhpWithOutlines([{ path: file, content: source }]);
      return (outlines[0]?.tests ?? []).map((test) => `${test.qualifiedName} ${test.classification}`).sort();
    };
    expect(await names("tests/Feature/UserTest.php")).toEqual([
      "P\\Tests\\Feature\\UserTest.it_handles_100__of__20_cases verified",
      "P\\Tests\\Feature\\UserTest.it_shows_the_\u{1F680}_launch_page verified",
      "P\\Tests\\Feature\\UserTest.users_can_register verified",
    ]);
    expect(await names("backend/tests/Feature/UserTest.php")).toEqual([
      "P\\Tests\\Feature\\UserTest.it_handles_100__of__20_cases heuristic",
      "P\\Tests\\Feature\\UserTest.it_shows_the_\u{1F680}_launch_page heuristic",
      "P\\Tests\\Feature\\UserTest.users_can_register heuristic",
    ]);
  });

  it("a test of a describe block has the description of the group in front, and a test in a function is none", async () => {
    const source = "<?php\ndescribe('Calc', function () {\n  it('adds', fn () => 1);\n  describe('inner', function () { test('deep', fn () => 1); });\n});\nfunction helper() { it('hidden', fn () => 1); }\nit('top', fn () => 1)->skip();\n";
    const { outlines } = await analyzePhpWithOutlines([{ path: "tests/CalcTest.php", content: source }]);
    expect(outlines[0]?.tests.map((test) => `${test.qualifiedName} ${test.classification}`).sort()).toEqual([
      "P\\Tests\\CalcTest._Calc__→__inner__→_deep verified",
      "P\\Tests\\CalcTest._Calc__→_it_adds verified",
      "P\\Tests\\CalcTest.it_top heuristic",
    ]);
  });
});
