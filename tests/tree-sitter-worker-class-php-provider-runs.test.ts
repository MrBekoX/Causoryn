/**
 * Service providers that load routes files: a statement of a provider runs when the provider is registered and its method is called (laravel/framework 13.45 and 12.75).
 * - a class is registered when `bootstrap/providers.php`, `withProviders([...])` or the `providers` of `config/app.php` list it; a class that the request does not show listed is not proven to run;
 * - `boot()` and `register()` run; the closure of `$this->routes(...)` and `map()` run in a class that extends `RouteServiceProvider` and keeps its `register()`, `map()` only when the class
 *   does not call `routes()`, and a method other than those runs when `map()` calls it as a statement, in the order of the calls;
 * - what is not proven is not verified: the routes are `heuristic`, and the doubt says why.
 */
import { describe, expect, it } from "vitest";
import { MAP_REASON, METHOD_REASON, NOT_REGISTERED_REASON, ROUTES_CLOSURE_REASON } from "../adapters/jvm-php/src/worker/php/provider-runs.js";
import { ORDER_REASON } from "../adapters/jvm-php/src/worker/php/route-order.js";
import { analyzePhpWithOutlines, type PhpFile } from "./fixtures/php/harness.js";

const HEAD = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse App\\Http\\Controllers\\UserController;\n";
const CONTROLLER: PhpFile = { path: "app/Http/Controllers/UserController.php", content: "<?php\nnamespace App\\Http\\Controllers;\nclass UserController {\n  public function index() {}\n  public function show() {}\n}\n" };
const routesFile = (path: string, body: string): PhpFile => ({ path, content: `${HEAD}${body}\n` });
const BOOTSTRAP: PhpFile = {
  path: "bootstrap/app.php",
  content: "<?php\nuse Illuminate\\Foundation\\Application;\n\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withRouting(commands: __DIR__.'/../routes/console.php')\n    ->create();\n",
};
const bootstrapWith = (chain: string): PhpFile => ({
  path: "bootstrap/app.php",
  content: `<?php\nuse Illuminate\\Foundation\\Application;\n\nreturn Application::configure(basePath: dirname(__DIR__))\n    ${chain}\n    ->create();\n`,
});
const providersFile = (...classes: string[]): PhpFile => ({
  path: "bootstrap/providers.php",
  content: `<?php\n\nreturn [\n${classes.map((name) => `    ${name}::class,\n`).join("")}];\n`,
});
const RSP = "\\Illuminate\\Foundation\\Support\\Providers\\RouteServiceProvider";
const provider = (body: string, parent = RSP, name = "RouteServiceProvider"): PhpFile => ({
  path: `app/Providers/${name}.php`,
  content: `<?php\nnamespace App\\Providers;\nuse Illuminate\\Support\\Facades\\Route;\nclass ${name} extends ${parent} {\n${body}\n}\n`,
});
const LISTED = providersFile("App\\Providers\\RouteServiceProvider");
const API = routesFile("routes/api.php", "Route::get('/api-users', [UserController::class, 'index']);");
const WEB = routesFile("routes/web.php", "Route::get('/home', [UserController::class, 'index']);");

interface Seen {
  readonly routes: string[];
  readonly doubts: string[];
}

async function read(files: readonly PhpFile[]): Promise<Seen> {
  const { outlines } = await analyzePhpWithOutlines([...files, CONTROLLER]);
  const all = outlines.flatMap((outline) => outline.routes.map((route) => ({ path: outline.path, route })));
  return {
    routes: all.map(({ path, route }) => `${path}: ${route.verb} ${route.path} ${route.classification}`).sort(),
    doubts: [...new Set(all.flatMap(({ route }) => (route.doubt === undefined ? [] : [route.doubt])))].sort(),
  };
}

const API_GROUP = "Route::prefix('api')->group(base_path('routes/api.php'));";
const WEB_GROUP = "Route::middleware('web')->group(base_path('routes/web.php'));";

describe("a provider runs when it is registered", () => {
  const boot = provider(`  public function boot(): void {\n    ${API_GROUP}\n  }`, "\\Illuminate\\Support\\ServiceProvider");

  it("a provider that bootstrap/providers.php lists is verified; one that it does not list is not proven to run", async () => {
    expect((await read([boot, providersFile("App\\Providers\\RouteServiceProvider"), BOOTSTRAP, API])).routes).toEqual(["routes/api.php: GET /api/api-users verified"]);
    const other = await read([boot, providersFile("App\\Providers\\AppServiceProvider"), BOOTSTRAP, API]);
    expect(other.routes).toEqual(["routes/api.php: GET /api/api-users heuristic"]);
    expect(other.doubts).toEqual([NOT_REGISTERED_REASON]);
  });

  it("a request without bootstrap/providers.php does not prove the provider: the routes are heuristic", async () => {
    const found = await read([boot, BOOTSTRAP, API]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/api-users heuristic"]);
    expect(found.doubts).toEqual([NOT_REGISTERED_REASON]);
  });

  it("the file of an unregistered provider that withRouting loads as well gives a verified route for withRouting alone", async () => {
    const bootstrap = bootstrapWith("->withRouting(web: __DIR__.'/../routes/web.php')");
    const module = provider(`  public function boot(): void {\n    Route::prefix('module')->group(base_path('routes/web.php'));\n  }`, "\\Illuminate\\Support\\ServiceProvider", "ModuleServiceProvider");
    const found = await read([module, providersFile(), bootstrap, WEB]);
    expect(found.routes).toEqual(["routes/web.php: GET /home verified", "routes/web.php: GET /module/home heuristic"]);
  });

  it.each([
    ["withProviders", "->withProviders([App\\Providers\\RouteServiceProvider::class])", undefined],
    ["a leading backslash and another case", "->withProviders([\\app\\providers\\routeserviceprovider::class])", undefined],
    ["the providers of config/app.php", "->withRouting(commands: __DIR__.'/../routes/console.php')", "<?php\n\nreturn [\n    'name' => 'App',\n    'providers' => [\n        App\\Providers\\RouteServiceProvider::class,\n    ],\n];\n"],
    ["defaultProviders()->merge()", "->withRouting(commands: __DIR__.'/../routes/console.php')", "<?php\n\nuse Illuminate\\Support\\ServiceProvider;\n\nreturn [\n    'providers' => ServiceProvider::defaultProviders()->merge([\n        App\\Providers\\RouteServiceProvider::class,\n    ])->toArray(),\n];\n"],
  ])("the list is read from %s", async (_label, chain, config) => {
    const files = [boot, bootstrapWith(chain), API, ...(config === undefined ? [] : [{ path: "config/app.php", content: config }])];
    expect((await read(files)).routes).toEqual(["routes/api.php: GET /api/api-users verified"]);
  });

  it("withBootstrapProviders: false leaves bootstrap/providers.php out, so a class that only it lists is not proven", async () => {
    const found = await read([boot, LISTED, bootstrapWith("->withProviders([], withBootstrapProviders: false)"), API]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/api-users heuristic"]);
    expect(found.doubts).toEqual([NOT_REGISTERED_REASON]);
  });

  it("a list with an entry that is not a class name is still read for the names it has, and lists no other", async () => {
    const found = await read([boot, { path: "bootstrap/providers.php", content: "<?php\nreturn [App\\Providers\\RouteServiceProvider::class, $extra];\n" }, BOOTSTRAP, API]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/api-users verified"]);
  });
});

describe("a provider method runs when it is called", () => {
  it("map() of a RouteServiceProvider loads the files of the methods it calls, and a method that it does not call is not proven", async () => {
    const map = provider(
      `  public function map() { $this->mapApiRoutes(); $this->mapWebRoutes(); }\n  protected function mapApiRoutes() { ${API_GROUP} }\n  protected function mapWebRoutes() { ${WEB_GROUP} }\n  protected function mapAdminRoutes() { Route::prefix('admin')->group(base_path('routes/web.php')); }`,
    );
    const found = await read([map, LISTED, BOOTSTRAP, API, WEB]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/api-users verified", "routes/web.php: GET /admin/home heuristic", "routes/web.php: GET /home verified"]);
    expect(found.doubts).toEqual([METHOD_REASON]);
  });

  it("the call order of map() is the registration order: the file of the method that is called last replaces the earlier registration", async () => {
    const dup = (path: string, handler: string): PhpFile => routesFile(path, `Route::get('/dup', [UserController::class, '${handler}']);`);
    const map = provider(
      `  public function map() {\n    $this->mapB();\n    $this->mapA();\n  }\n  protected function mapA() { Route::group([], base_path('routes/a.php')); }\n  protected function mapB() { Route::group([], base_path('routes/b.php')); }`,
    );
    const found = await read([map, LISTED, BOOTSTRAP, dup("routes/a.php", "index"), dup("routes/b.php", "show")]);
    expect(found.routes).toEqual(["routes/a.php: GET /dup verified"]);
  });

  it("a map() that does more than call methods does not prove that a method of it runs", async () => {
    const map = provider(`  public function map() { if ($this->enabled) { $this->mapApiRoutes(); } }\n  protected function mapApiRoutes() { ${API_GROUP} }`);
    const found = await read([map, LISTED, BOOTSTRAP, API]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/api-users heuristic"]);
    expect(found.doubts).toEqual([METHOD_REASON]);
  });

  it("the loads written in map() itself run, but not in a class that calls routes(): its closure replaces map()", async () => {
    const own = provider(`  public function map() { ${API_GROUP} }`);
    expect((await read([own, LISTED, BOOTSTRAP, API])).routes).toEqual(["routes/api.php: GET /api/api-users verified"]);
    const both = provider(`  public function boot() { $this->routes(function () { ${WEB_GROUP} }); }\n  public function map() { ${API_GROUP} }`);
    const found = await read([both, LISTED, BOOTSTRAP, API, WEB]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/api-users heuristic", "routes/web.php: GET /home verified"]);
    expect(found.doubts).toEqual([MAP_REASON]);
  });

  it("the routes() closure runs once the provider keeps register(): a register() that does not call the parent may not hook loadRoutes()", async () => {
    const closure = (register: string): PhpFile => provider(`${register}  public function boot() { $this->routes(function () { ${API_GROUP} }); }`);
    expect((await read([closure(""), LISTED, BOOTSTRAP, API])).routes).toEqual(["routes/api.php: GET /api/api-users verified"]);
    expect((await read([closure("  public function register() { parent::register(); }\n"), LISTED, BOOTSTRAP, API])).routes).toEqual(["routes/api.php: GET /api/api-users verified"]);
    const replaced = await read([closure("  public function register() { $this->app->singleton('x', fn () => 1); }\n"), LISTED, BOOTSTRAP, API]);
    expect(replaced.routes).toEqual(["routes/api.php: GET /api/api-users heuristic"]);
    expect(replaced.doubts).toEqual([ROUTES_CLOSURE_REASON]);
  });

  it("a class that is not a RouteServiceProvider has no routes() closure that runs", async () => {
    const plain = provider(`  public function boot() { $this->routes(function () { ${API_GROUP} }); }`, "\\Illuminate\\Support\\ServiceProvider");
    const found = await read([plain, LISTED, BOOTSTRAP, API]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/api-users heuristic"]);
    expect(found.doubts).toEqual([ROUTES_CLOSURE_REASON]);
  });

  it("the parent of the provider is followed through the classes of the request", async () => {
    const base = provider(`  public function boot() { $this->routes(function () { ${API_GROUP} }); }`, RSP, "BaseRouteProvider");
    const child = provider("", "BaseRouteProvider", "RouteServiceProvider");
    const lines = (await read([base, child, providersFile("App\\Providers\\BaseRouteProvider"), BOOTSTRAP, API])).routes;
    expect(lines).toEqual(["routes/api.php: GET /api/api-users verified"]);
  });

  it("a parent that the request does not hold leaves map() unproven, and boot() runs all the same", async () => {
    const vendor = "\\Vendor\\Package\\BaseProvider";
    const viaMap = provider(`  public function map() { ${API_GROUP} }`, vendor);
    const found = await read([viaMap, LISTED, BOOTSTRAP, API]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/api-users heuristic"]);
    expect(found.doubts).toEqual([MAP_REASON]);
    const viaBoot = provider(`  public function boot() { ${API_GROUP} }`, vendor);
    expect((await read([viaBoot, LISTED, BOOTSTRAP, API])).routes).toEqual(["routes/api.php: GET /api/api-users verified"]);
  });
});

describe("two places that run on their own register the same verb and path in an order that is not known", () => {
  it("a provider and withRouting that load the same file under the same prefix both keep the route, as heuristic", async () => {
    const bootstrap = bootstrapWith("->withRouting(web: __DIR__.'/../routes/web.php')");
    const same = provider(`  public function boot() { ${WEB_GROUP} }`, "\\Illuminate\\Support\\ServiceProvider");
    const found = await read([same, LISTED, bootstrap, WEB]);
    expect(found.routes).toEqual(["routes/web.php: GET /home heuristic", "routes/web.php: GET /home heuristic"]);
    expect(found.doubts).toEqual([ORDER_REASON]);
  });
});
