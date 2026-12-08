/**
 * Framework route semantics: every input that changes the path or the verb of a route is read as the framework reads it, or it is unknown (the route is not placed, with a warning, or it
 * is `heuristic` with a doubt). Never "absent".
 *
 * Symfony (AttributeClassLoader 7.1, `Route::__construct`): the first `Route` attribute of a class gives its methods a path prefix and `methods`; a method route has the union of both lists
 * (`array_unique(array_merge($globals['methods'], $annot->getMethods()))`) and no verb at all means every verb. The constructor takes the path, name, requirements, options, defaults, host and
 * methods in this order, so a seventh positional argument is the verbs. An abstract class is not registered; its inherited methods are registered for each concrete subclass.
 *
 * Laravel (`Illuminate\Routing\Route::prefix`, 11.x): `prefix($p)` on a route rewrites its URI as `rtrim($p, '/') . '/' . ltrim($uri, '/')`, so a prefix written after the verb is outside the one
 * of the group. A group through something other than the facade is a router that the worker does not read; its prefix is unknown.
 *
 * The rows are checked by reading the framework sources named above; the PHP files pass `php -l` (8.3).
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines, names } from "./fixtures/php/harness.js";

const analyze = async (files: Record<string, string>) => analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content })));
const routes = async (files: Record<string, string>): Promise<string[]> => edgeLines(await analyze(files), "ROUTES_TO");

describe("Symfony: the verbs of a method route are the union of the class's and its own (AttributeClassLoader)", () => {
  const ROUTE = "use Symfony\\Component\\Routing\\Attribute\\Route;";
  const file = (body: string): Record<string, string> => ({ "src/Controller/Ctl.php": `<?php\nnamespace App\\Controller;\n${ROUTE}\n${body}\n` });
  const BLOG = "App\\Controller\\BlogCtl.list";

  it("control: a route with no verb on either level takes any verb", async () => {
    expect(await routes(file("class BlogCtl {\n  #[Route('/list')]\n  public function list() {}\n}"))).toEqual([`ANY /list -> ${BLOG} verified`]);
  });

  it("the class-level methods apply to its method routes", async () => {
    expect(await routes(file("#[Route('/blog', methods: ['GET'])]\nclass BlogCtl {\n  #[Route('/list')]\n  public function list() {}\n}"))).toEqual([`GET /blog/list -> ${BLOG} verified`]);
  });

  it("a single-string class-level methods applies as well", async () => {
    expect(await routes(file("#[Route('/blog', methods: 'GET')]\nclass BlogCtl {\n  #[Route('/list')]\n  public function list() {}\n}"))).toEqual([`GET /blog/list -> ${BLOG} verified`]);
  });

  it("the class's verbs and the method's are merged (array_merge, array_unique)", async () => {
    expect(await routes(file("#[Route('/blog', methods: ['GET'])]\nclass BlogCtl {\n  #[Route('/list', methods: ['POST', 'GET'])]\n  public function list() {}\n}"))).toEqual([
      `GET /blog/list -> ${BLOG} verified`,
      `POST /blog/list -> ${BLOG} verified`,
    ]);
  });

  it("a class-level methods that is not read makes the route heuristic, never ANY as if there were none", async () => {
    const found = await routes(file("#[Route('/blog', methods: self::VERBS)]\nclass BlogCtl {\n  const VERBS = ['GET'];\n  #[Route('/list')]\n  public function list() {}\n}"));
    expect(found).toEqual([`ANY /blog/list -> ${BLOG} heuristic`]);
  });

  it("the seventh positional argument is the verbs: it is unknown here, never ANY", async () => {
    const found = await routes(file("class PosCtl {\n  #[Route('/pos', 'pos_name', [], [], [], null, ['POST'])]\n  public function pos() {}\n}"));
    expect(found).toEqual(["ANY /pos -> App\\Controller\\PosCtl.pos heuristic"]);
  });

  it("positional arguments before the verbs (path, name, requirements, options, defaults, host) are no verbs: the route takes any verb", async () => {
    const found = await routes(file("class PosCtl {\n  #[Route('/pos', 'pos_name', ['id' => '\\d+'], [], [], 'example.com')]\n  public function pos() {}\n}"));
    expect(found).toEqual(["ANY /pos -> App\\Controller\\PosCtl.pos verified"]);
  });

  it("an unpacked argument may bring the verbs: unknown", async () => {
    const found = await routes(file("class PosCtl {\n  #[Route('/pos', ...$more)]\n  public function pos() {}\n}"));
    expect(found).toEqual(["ANY /pos -> App\\Controller\\PosCtl.pos heuristic"]);
  });

  it("only the first Route attribute of the class gives the globals", async () => {
    const found = await routes(file("#[Route('/a', methods: ['GET'])]\n#[Route('/b', methods: ['POST'])]\nclass BlogCtl {\n  #[Route('/list')]\n  public function list() {}\n}"));
    expect(found).toEqual([`GET /a/list -> ${BLOG} verified`]);
  });

  it("a method of an abstract class gives no route: Symfony registers it for each concrete subclass", async () => {
    const response = await analyze(file("abstract class CrudCtl {\n  #[Route('/list', methods: ['GET'])]\n  public function list() {}\n}\n#[Route('/users')]\nclass UserCtl extends CrudCtl {\n}"));
    expect(edgeLines(response, "ROUTES_TO")).toEqual([]);
    expect(names(response, "Endpoint")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("abstract class"))).toBe(true);
  });

  it("a concrete class keeps its routes next to an abstract one in another file", async () => {
    const files = {
      ...file("abstract class CrudCtl {\n  #[Route('/list')]\n  public function list() {}\n}"),
      "src/Controller/BlogCtl.php": `<?php\nnamespace App\\Controller;\n${ROUTE}\nclass BlogCtl {\n  #[Route('/show')]\n  public function show() {}\n}\n`,
    };
    expect(await routes(files)).toEqual(["ANY /show -> App\\Controller\\BlogCtl.show verified"]);
  });

  it("only the first class of a file is loaded (AttributeFileLoader::findClass): a later class has no routes, and an abstract first class loads none", async () => {
    const later = await analyze(file("class FirstCtl {\n  #[Route('/first')]\n  public function first() {}\n}\nclass SecondCtl {\n  #[Route('/second')]\n  public function second() {}\n}"));
    expect(edgeLines(later, "ROUTES_TO")).toEqual(["ANY /first -> App\\Controller\\FirstCtl.first verified"]);
    expect(later.warnings.some((warning) => warning.includes("not the first of its file"))).toBe(true);
    const abstractFirst = await analyze(file("abstract class CrudCtl {\n  #[Route('/list')]\n  public function list() {}\n}\nclass BlogCtl {\n  #[Route('/show')]\n  public function show() {}\n}"));
    expect(edgeLines(abstractFirst, "ROUTES_TO")).toEqual([]);
  });
});

describe("Laravel: a modifier above the verb and a group that is not the facade change the path (Illuminate\\Routing\\Route::prefix)", () => {
  const HEAD = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse Illuminate\\Routing\\Router;\n";
  const CTL = "\\App\\Http\\Ctl::class";
  const web = (body: string): Record<string, string> => ({ "routes/web.php": `${HEAD}${body}\n` });
  const endpoints = async (body: string): Promise<string[]> => names(await analyze(web(body)), "Endpoint");

  it("control: a plain route is read", async () => {
    expect(await endpoints(`Route::get('/users', [${CTL}, 'index']);`)).toEqual(["GET /users"]);
  });

  it("a prefix called on the route that the verb returns is part of its path", async () => {
    expect(await endpoints(`Route::get('/users', [${CTL}, 'index'])->prefix('api');`)).toEqual(["GET /api/users"]);
  });

  it("the prefix of the route is outside the prefix of its group", async () => {
    expect(await endpoints(`Route::prefix('admin')->group(function () {\n  Route::get('/u', [${CTL}, 'index'])->prefix('api');\n});`)).toEqual(["GET /api/admin/u"]);
  });

  it("two prefixes above the verb: the one applied last comes first", async () => {
    expect(await endpoints(`Route::get('/users', [${CTL}, 'index'])->prefix('a')->prefix('b');`)).toEqual(["GET /b/a/users"]);
  });

  it("modifiers that change neither the path nor the verb leave the route read", async () => {
    expect(await endpoints(`Route::get('/users', [${CTL}, 'index'])->name('users')->middleware('auth')->where('id', '[0-9]+');`)).toEqual(["GET /users"]);
  });

  it("a prefix above the verb that is not a literal: the path is unknown, the route is not placed", async () => {
    const response = await analyze(web(`Route::get('/users', [${CTL}, 'index'])->prefix($p);`));
    expect(names(response, "Endpoint")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("prefix"))).toBe(true);
  });

  it("a call above the verb that may rewrite the path (`setUri`) leaves the path unknown", async () => {
    expect(await endpoints(`Route::get('/users', [${CTL}, 'index'])->setUri('/other');`)).toEqual([]);
  });

  it("a call above the verb that is not known (a macro) leaves the path unknown", async () => {
    expect(await endpoints(`Route::get('/users', [${CTL}, 'index'])->versioned('v2');`)).toEqual([]);
  });

  it("a call below the verb that is not known leaves the path unknown", async () => {
    expect(await endpoints(`Route::versioned('v2')->get('/users', [${CTL}, 'index']);`)).toEqual([]);
  });

  it("a group on a router that is not the facade has an unknown prefix: the routes inside are not placed at the outer path", async () => {
    const response = await analyze(web(`function routes(Router $router) {\n  $router->group(['prefix' => 'admin'], function () {\n    Route::get('/panel', [${CTL}, 'index']);\n  });\n}`));
    expect(names(response, "Endpoint")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("not reached through the Route facade"))).toBe(true);
  });

  it("`app('router')->prefix('v2')->group(...)` has an unknown prefix as well", async () => {
    expect(await endpoints(`app('router')->prefix('v2')->group(function () {\n  Route::get('/two', [${CTL}, 'index']);\n});`)).toEqual([]);
  });

  it("`Route::getFacadeRoot()->group(...)` is the router, not a group with no prefix", async () => {
    expect(await endpoints(`Route::getFacadeRoot()->group(function () {\n  Route::get('/three', [${CTL}, 'index']);\n});`)).toEqual([]);
  });

  it("a route after the group that was not read is placed as usual", async () => {
    expect(await endpoints(`$router->group(['prefix' => 'a'], function () {});\nRoute::get('/after', [${CTL}, 'index']);`)).toEqual(["GET /after"]);
  });

  it("control: a group through the facade, with modifiers that change nothing, keeps its prefix", async () => {
    expect(await endpoints(`Route::prefix('v1')->middleware('auth')->name('v1.')->group(function () {\n  Route::get('/ok', [${CTL}, 'index']);\n});`)).toEqual(["GET /v1/ok"]);
  });
});
