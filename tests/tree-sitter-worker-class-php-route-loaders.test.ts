/**
 * The loaders of Laravel routes files, shape by shape (the rows LAR-LOAD and LAR-GROUP-14 of the standard cover what the tool was run on; these are the rules around them).
 * A routes file does not know its own prefix: `bootstrap/app.php` (`withRouting`), a service provider (`$this->routes(...)`), a `Route::...->group(<path>)` and a `require` give it one,
 * so the routes of a file are placed after every file of the request is read (the `finish` step of the PHP support):
 * - a request that holds a loader loads only the files the loader loads; a routes file that nobody loads is not emitted, and says so;
 * - a request that holds no loader reads `routes/web.php` as the stock loader does (no prefix), but not for sure, and no other file of a `routes` directory;
 * - a file that is loaded twice is registered twice, and a file that requires another gives it its own position (its prefix, its namespace, its condition).
 */
import { describe, expect, it } from "vitest";
import { analyzePhpWithOutlines, STOCK_LOADER, type PhpFile } from "./fixtures/php/harness.js";

const HEAD = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse App\\Http\\Controllers\\UserController;\n";
const CONTROLLER: PhpFile = { path: "app/Http/Controllers/UserController.php", content: "<?php\nnamespace App\\Http\\Controllers;\nclass UserController {\n  public function index() {}\n  public function show() {}\n}\n" };
const ROUTE = "Route::get('/users', [UserController::class, 'index']);";
const routesFile = (path: string, body = ROUTE): PhpFile => ({ path, content: `${HEAD}${body}\n` });
const bootstrap = (routing: string): PhpFile => ({
  path: "bootstrap/app.php",
  content: `<?php\nuse Illuminate\\Foundation\\Application;\nuse Illuminate\\Support\\Facades\\Route;\n\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withRouting(${routing})\n    ->create();\n`,
});

/** `bootstrap/providers.php` of the stock skeleton, listing the given classes: a provider that this file does not list is not proven to run. */
const providers = (...classes: string[]): PhpFile => ({
  path: "bootstrap/providers.php",
  content: `<?php\n\nreturn [\n${classes.map((name) => `    ${name}::class,\n`).join("")}];\n`,
});

interface Seen {
  readonly routes: string[];
  readonly warnings: string[];
}

async function read(files: readonly PhpFile[]): Promise<Seen> {
  const { outlines } = await analyzePhpWithOutlines([...files, CONTROLLER]);
  return {
    routes: outlines.flatMap((outline) => outline.routes.map((route) => `${outline.path}: ${route.verb} ${route.path} ${route.classification}${route.doubt === undefined ? "" : " (doubt)"}`)).sort(),
    warnings: outlines.flatMap((outline) => outline.warnings.map((warning) => `${outline.path}: ${warning}`)),
  };
}

describe("Laravel loaders: the request holds no loader", () => {
  it("routes/web.php is read as the stock loader reads it, but not for sure, with the reason of the loader that is not there", async () => {
    const { routes } = await read([routesFile("routes/web.php")]);
    expect(routes).toEqual(["routes/web.php: GET /users heuristic (doubt)"]);
  });

  it("another file of a routes directory is not emitted, and says so", async () => {
    const { routes, warnings } = await read([routesFile("routes/api.php")]);
    expect(routes).toEqual([]);
    expect(warnings.some((warning) => warning.startsWith("routes/api.php:") && warning.includes("not in the request"))).toBe(true);
  });

  it("a file that is not in a routes directory keeps its routes", async () => {
    expect((await read([routesFile("src/routes.php")])).routes).toEqual(["src/routes.php: GET /users verified"]);
  });
});

describe("Laravel loaders: bootstrap/app.php withRouting", () => {
  it("web files have no prefix and api files the prefix api, or the apiPrefix that is written, or none", async () => {
    const files = [routesFile("routes/web.php", "Route::get('/home', [UserController::class, 'index']);"), routesFile("routes/api.php")];
    const web = "web: __DIR__.'/../routes/web.php', api: __DIR__.'/../routes/api.php'";
    expect((await read([...files, bootstrap(web)])).routes).toEqual(["routes/api.php: GET /api/users verified", "routes/web.php: GET /home verified"]);
    expect((await read([...files, bootstrap(`${web}, apiPrefix: 'v1/'`)])).routes).toEqual(["routes/api.php: GET /v1/users verified", "routes/web.php: GET /home verified"]);
    expect((await read([...files, bootstrap(`${web}, apiPrefix: ''`)])).routes).toEqual(["routes/api.php: GET /users verified", "routes/web.php: GET /home verified"]);
  });

  it("an apiPrefix that is not a literal leaves the api routes unplaced, with a warning", async () => {
    const { routes, warnings } = await read([routesFile("routes/api.php"), bootstrap("api: __DIR__.'/../routes/api.php', apiPrefix: $prefix")]);
    expect(routes).toEqual([]);
    expect(warnings.some((warning) => warning.includes("withRouting") && warning.includes("not read"))).toBe(true);
  });

  it("a list of files loads each of them, and a path with base_path or dirname is the same file", async () => {
    const files = [routesFile("routes/web.php"), routesFile("routes/extra.php", "Route::get('/extra', [UserController::class, 'show']);")];
    const found = await read([...files, bootstrap("web: [base_path('routes/web.php'), dirname(__DIR__).'/routes/extra.php']")]);
    expect(found.routes).toEqual(["routes/extra.php: GET /extra verified", "routes/web.php: GET /users verified"]);
  });

  it("a routes file that the loader does not name is not emitted: only the files it loads are routes files", async () => {
    const { routes, warnings } = await read([routesFile("routes/web.php"), routesFile("routes/admin.php"), bootstrap("web: __DIR__.'/../routes/web.php'")]);
    expect(routes).toEqual(["routes/web.php: GET /users verified"]);
    expect(warnings.some((warning) => warning.startsWith("routes/admin.php:") && warning.includes("no code of the request"))).toBe(true);
  });

  it("a file named that is not in the request is said, not guessed", async () => {
    const { warnings } = await read([bootstrap("web: __DIR__.'/../routes/missing.php'")]);
    expect(warnings.some((warning) => warning.startsWith("bootstrap/app.php:") && warning.includes("not in the request"))).toBe(true);
  });

  it("then: closure loads files with its own prefix, namespace and middleware", async () => {
    const then = "web: __DIR__.'/../routes/web.php', then: function () { Route::middleware('web')->prefix('admin')->namespace('App\\\\Http\\\\Controllers')->group(base_path('routes/admin.php')); }";
    const found = await read([routesFile("routes/web.php"), routesFile("routes/admin.php", "Route::get('/users', 'UserController@index');"), bootstrap(then)]);
    expect(found.routes).toEqual(["routes/admin.php: GET /admin/users verified", "routes/web.php: GET /users verified"]);
  });

  it("a namespace that is absolute is not put behind the one of the loader", async () => {
    const then = "then: function () { Route::namespace('App')->group(base_path('routes/admin.php')); }";
    const body = "Route::namespace('\\\\App\\\\Http\\\\Controllers')->group(function () { Route::get('/users', 'UserController@index'); });";
    const { outlines } = await analyzePhpWithOutlines([routesFile("routes/admin.php", body), bootstrap(then), CONTROLLER]);
    const route = outlines.find((outline) => outline.path === "routes/admin.php")?.routes[0];
    expect(route?.handler).toEqual({ kind: "member", typeName: "\\App\\Http\\Controllers\\UserController", member: "index" });
  });
});

describe("Laravel loaders: Route::...->group(<path>) and the provider of Laravel 10", () => {
  it("the loaded file takes the prefix of the group, with every path expression of a project", async () => {
    for (const expression of ["base_path('routes/admin.php')", "__DIR__.'/admin.php'", "__DIR__.'/../routes/admin.php'", "'routes/admin.php'"]) {
      const web = routesFile("routes/web.php", `Route::prefix('admin')->group(${expression});`);
      const found = await read([web, routesFile("routes/admin.php"), STOCK_LOADER]);
      expect(found.routes, expression).toEqual(["routes/admin.php: GET /admin/users verified"]);
    }
  });

  it("Route::group([...], <path>) takes the prefix of the array", async () => {
    const web = routesFile("routes/web.php", "Route::group(['prefix' => 'shop'], base_path('routes/admin.php'));");
    expect((await read([web, routesFile("routes/admin.php"), STOCK_LOADER])).routes).toEqual(["routes/admin.php: GET /shop/users verified"]);
  });

  it("a path that is not read places nothing, and says so", async () => {
    const web = routesFile("routes/web.php", "Route::prefix('admin')->group(base_path($file));");
    const found = await read([web, routesFile("routes/admin.php"), STOCK_LOADER]);
    expect(found.routes).toEqual([]);
    expect(found.warnings.some((warning) => warning.startsWith("routes/web.php:") && warning.includes("path of the file that a route group loads"))).toBe(true);
  });

  it("a provider that runs the routes closure loads files where the closure says (Laravel 10)", async () => {
    const provider: PhpFile = {
      path: "app/Providers/RouteServiceProvider.php",
      content: `${HEAD}class RouteServiceProvider extends \\Illuminate\\Foundation\\Support\\Providers\\RouteServiceProvider {\n  public function boot(): void {\n    $this->routes(function () {\n      Route::prefix('api')->middleware('api')->group(base_path('routes/api.php'));\n      Route::middleware('web')->group(base_path('routes/web.php'));\n    });\n  }\n}\n`,
    };
    const found = await read([provider, providers("RouteServiceProvider"), routesFile("routes/api.php"), routesFile("routes/web.php", "Route::get('/home', [UserController::class, 'index']);")]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/users verified", "routes/web.php: GET /home verified"]);
  });

  it("a group(path) in the boot method of a registered provider loads the file (Laravel 7 to 9); in a method that nothing is known to call it is not sure", async () => {
    const provider = (method: string): PhpFile => ({
      path: "app/Providers/RouteServiceProvider.php",
      content: `${HEAD}class RouteServiceProvider {\n  public function ${method}() {\n    Route::prefix('api')->group(base_path('routes/api.php'));\n  }\n}\n`,
    });
    const listed = providers("RouteServiceProvider");
    expect((await read([provider("boot"), listed, routesFile("routes/api.php")])).routes).toEqual(["routes/api.php: GET /api/users verified"]);
    expect((await read([provider("helper"), listed, routesFile("routes/api.php")])).routes).toEqual(["routes/api.php: GET /api/users heuristic (doubt)"]);
  });

  it("a load under a condition makes the routes of the file heuristic", async () => {
    const web = routesFile("routes/web.php", "if ($enabled) { Route::prefix('admin')->group(base_path('routes/admin.php')); }");
    expect((await read([web, routesFile("routes/admin.php"), STOCK_LOADER])).routes).toEqual(["routes/admin.php: GET /admin/users heuristic (doubt)"]);
  });

  it("a file that is loaded twice is registered twice, once for each prefix", async () => {
    const web = routesFile("routes/web.php", "Route::prefix('a')->group(base_path('routes/shared.php'));\nRoute::prefix('b')->group(base_path('routes/shared.php'));");
    expect((await read([web, routesFile("routes/shared.php"), STOCK_LOADER])).routes).toEqual(["routes/shared.php: GET /a/users verified", "routes/shared.php: GET /b/users verified"]);
  });

  it("a load inside a group closure has the prefixes of the groups around it", async () => {
    const web = routesFile("routes/web.php", "Route::prefix('v1')->group(function () {\n  Route::prefix('admin')->group(base_path('routes/admin.php'));\n});");
    expect((await read([web, routesFile("routes/admin.php"), STOCK_LOADER])).routes).toEqual(["routes/admin.php: GET /v1/admin/users verified"]);
  });
});

describe("Laravel loaders: require in a routes file", () => {
  it("a required file is a part of the file that requires it: it has the position of the statement", async () => {
    const web = routesFile("routes/web.php", "Route::prefix('v1')->group(function () {\n  require __DIR__.'/auth.php';\n});\nrequire __DIR__.'/auth.php';");
    expect((await read([web, routesFile("routes/auth.php"), STOCK_LOADER])).routes).toEqual(["routes/auth.php: GET /users verified", "routes/auth.php: GET /v1/users verified"]);
  });

  it("a file that is loaded with a prefix passes it on to the files it requires", async () => {
    const found = await read([routesFile("routes/api.php", "require __DIR__.'/more.php';"), routesFile("routes/more.php"), bootstrap("api: __DIR__.'/../routes/api.php'")]);
    expect(found.routes).toEqual(["routes/more.php: GET /api/users verified"]);
  });

  it("files that require each other end: the depth of a load is bounded", async () => {
    const found = await read([routesFile("routes/web.php", `${ROUTE}\nrequire __DIR__.'/a.php';`), routesFile("routes/a.php", `${ROUTE}\nrequire __DIR__.'/web.php';`), STOCK_LOADER]);
    expect(found.routes.length).toBeGreaterThan(0);
    expect(found.routes.length).toBeLessThan(40);
  });

  it("a require of a file that is not in the request, and a path that is not read, place nothing and break nothing", async () => {
    const found = await read([routesFile("routes/web.php", `${ROUTE}\nrequire __DIR__.'/../vendor/autoload.php';\nrequire $other;`), STOCK_LOADER]);
    expect(found.routes).toEqual(["routes/web.php: GET /users verified"]);
  });
});

describe("Laravel loaders: a string handler takes the namespace of the loader", () => {
  it("the namespace of the group that loads the file is put in front of the class, and a class that starts with it is kept", async () => {
    const web = routesFile("routes/web.php", "Route::namespace('App\\\\Http\\\\Controllers')->group(base_path('routes/admin.php'));");
    const admin = routesFile("routes/admin.php", "Route::get('/a', 'UserController@index');\nRoute::get('/b', 'App\\\\Http\\\\Controllers\\\\UserController@show');\nRoute::get('/c', '\\\\App\\\\Http\\\\Controllers\\\\UserController@show');");
    const { outlines } = await analyzePhpWithOutlines([web, admin, STOCK_LOADER, CONTROLLER]);
    const handlers = outlines.find((outline) => outline.path === "routes/admin.php")?.routes.map((route) => `${route.path} ${JSON.stringify(route.handler)}`);
    const target = (member: string): string => JSON.stringify({ kind: "member", typeName: "\\App\\Http\\Controllers\\UserController", member });
    expect(handlers).toEqual([`/a ${target("index")}`, `/b ${target("show")}`, `/c ${target("show")}`]);
  });
});
