/**
 * Whether the code that loads or registers routes is reached when it runs (laravel/framework 13.45 and 12.75, PHP language rules):
 * - a `$this->routes(closure)` that is not a plain statement of the method (inside an `if`, in a nested closure, in an expression) may not run, so the routes the closure loads are `heuristic`;
 * - a statement that follows a `return`, a `throw`, an `exit` or a `die`, or an `if` (or any other statement) that holds one, may not run: a load of a routes file and a route are `heuristic` there;
 * - a statement before such a point, and a statement after a `return` that belongs to a closure or a function of its own, stay as they were.
 */
import { describe, expect, it } from "vitest";
import { analyzePhpWithOutlines, STOCK_LOADER, type PhpFile } from "./fixtures/php/harness.js";

const HEAD = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse App\\Http\\Controllers\\UserController;\n";
const CONTROLLER: PhpFile = { path: "app/Http/Controllers/UserController.php", content: "<?php\nnamespace App\\Http\\Controllers;\nclass UserController {\n  public function index() {}\n  public function show() {}\n}\n" };
const routesFile = (path: string, body: string): PhpFile => ({ path, content: `${HEAD}${body}\n` });
const BOOTSTRAP: PhpFile = {
  path: "bootstrap/app.php",
  content: "<?php\nuse Illuminate\\Foundation\\Application;\n\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withRouting(web: __DIR__.'/../routes/web.php')\n    ->create();\n",
};
const LISTED = (name: string): PhpFile => ({ path: "bootstrap/providers.php", content: `<?php\n\nreturn [\n    App\\Providers\\${name}::class,\n];\n` });
const RSP = "\\Illuminate\\Foundation\\Support\\Providers\\RouteServiceProvider";
const provider = (name: string, parent: string, body: string): PhpFile => ({
  path: `app/Providers/${name}.php`,
  content: `<?php\nnamespace App\\Providers;\nuse Illuminate\\Support\\Facades\\Route;\nclass ${name} extends ${parent} {\n${body}\n}\n`,
});
const WEB = routesFile("routes/web.php", "Route::get('/home', [UserController::class, 'index']);");
const ADMIN = routesFile("routes/admin.php", "Route::get('/users', [UserController::class, 'show']);");
const ROUTES_CLOSURE = "$this->routes(function () {\n        Route::prefix('admin')->group(base_path('routes/admin.php'));\n      });";
const GROUP_LOAD = "Route::prefix('admin')->group(base_path('routes/admin.php'));";

async function read(files: readonly PhpFile[]): Promise<string[]> {
  const { outlines } = await analyzePhpWithOutlines([...files, CONTROLLER]);
  return outlines.flatMap((outline) => outline.routes.map((route) => `${outline.path}: ${route.verb} ${route.path} ${route.classification}`)).sort();
}

const routeProvider = (boot: string): PhpFile[] => [provider("AdminRouteServiceProvider", RSP, `  public function boot(): void {\n${boot}\n  }`), LISTED("AdminRouteServiceProvider"), BOOTSTRAP, WEB, ADMIN];
const plainProvider = (boot: string): PhpFile[] => [provider("AppServiceProvider", "\\Illuminate\\Support\\ServiceProvider", `  public function boot(): void {\n${boot}\n  }`), LISTED("AppServiceProvider"), BOOTSTRAP, WEB, ADMIN];
const HOME = "routes/web.php: GET /home verified";

describe("a routes() call that is not a plain statement of the method", () => {
  it("a plain statement is verified", async () => {
    expect(await read(routeProvider(`      ${ROUTES_CLOSURE}`))).toEqual(["routes/admin.php: GET /admin/users verified", HOME]);
  });

  it.each([
    ["an if", `      if (config('admin.enabled')) {\n        ${ROUTES_CLOSURE}\n      }`],
    ["an else branch", `      if (config('admin.enabled')) {\n      } else {\n        ${ROUTES_CLOSURE}\n      }`],
    ["a foreach", `      foreach ([1] as $one) {\n        ${ROUTES_CLOSURE}\n      }`],
    ["a try block", `      try {\n        ${ROUTES_CLOSURE}\n      } catch (\\Throwable $e) {\n      }`],
    ["an if without braces", `      if (config('admin.enabled'))\n        ${ROUTES_CLOSURE}`],
    ["a nested closure", `      $run = function () {\n        ${ROUTES_CLOSURE}\n      };\n      $run();`],
    ["an assignment", `      $done = ${ROUTES_CLOSURE.replace(/;$/u, "")};`],
    ["a return", `      return ${ROUTES_CLOSURE.replace(/;$/u, "")};`],
  ])("%s: the routes the closure loads are heuristic", async (_label, boot) => {
    expect(await read(routeProvider(boot))).toEqual(["routes/admin.php: GET /admin/users heuristic", HOME]);
  });
});

describe("a statement after code that may leave the method", () => {
  it.each([
    ["an early return under a condition", `      if (! config('features.admin')) {\n        return;\n      }\n      ${GROUP_LOAD}`],
    ["an early return without braces", `      if (! config('features.admin')) return;\n      ${GROUP_LOAD}`],
    ["a return in an else branch", `      if (config('features.admin')) {\n      } else {\n        return;\n      }\n      ${GROUP_LOAD}`],
    ["a return in a loop", `      foreach ([1] as $one) {\n        return;\n      }\n      ${GROUP_LOAD}`],
    ["a return in a switch", `      switch (config('mode')) {\n        case 'off':\n          return;\n      }\n      ${GROUP_LOAD}`],
    ["a return in a try block", `      try {\n        return;\n      } finally {\n      }\n      ${GROUP_LOAD}`],
    ["a throw under a condition", `      if (! config('features.admin')) {\n        throw new \\RuntimeException('off');\n      }\n      ${GROUP_LOAD}`],
    ["an exit under a condition", `      if (! config('features.admin')) {\n        exit;\n      }\n      ${GROUP_LOAD}`],
    ["a die under a condition", `      if (! config('features.admin')) {\n        die('off');\n      }\n      ${GROUP_LOAD}`],
    ["a top-level return", `      return;\n      ${GROUP_LOAD}`],
    ["a top-level throw", `      throw new \\RuntimeException('off');\n      ${GROUP_LOAD}`],
    ["a top-level exit", `      exit(1);\n      ${GROUP_LOAD}`],
    ["a throw that is an expression", `      config('a') ?: throw new \\RuntimeException('off');\n      ${GROUP_LOAD}`],
    ["an exit that is an operand (or exit)", `      config('features.admin') or exit;\n      ${GROUP_LOAD}`],
    ["a die that is an operand (and die)", `      config('features.admin') && die;\n      ${GROUP_LOAD}`],
    ["an exit in a ternary", `      config('features.admin') ? null : exit;\n      ${GROUP_LOAD}`],
    ["an exit that is an argument", `      config(exit);\n      ${GROUP_LOAD}`],
    ["a load after another load that follows a return", `      if (! config('features.admin')) {\n        return;\n      }\n      Route::prefix('x')->group(base_path('routes/web.php'));\n      ${GROUP_LOAD}`],
  ])("%s: the load is heuristic", async (_label, boot) => {
    const found = await read(plainProvider(boot));
    expect(found.filter((line) => line.startsWith("routes/admin.php")).every((line) => line.endsWith(" heuristic"))).toBe(true);
    expect(found.some((line) => line.startsWith("routes/admin.php"))).toBe(true);
  });

  it("a method or a constant named exit is no exit of the method", async () => {
    expect(await read(plainProvider(`      $this->exit();\n      $this->exit;\n      Mode::exit();\n      Mode::DIE;\n      ${GROUP_LOAD}`))).toEqual(["routes/admin.php: GET /admin/users verified", HOME]);
  });

  it("a routes() closure after an early return is heuristic as well", async () => {
    const found = await read(routeProvider(`      if (! config('features.admin')) {\n        return;\n      }\n      ${ROUTES_CLOSURE}`));
    expect(found).toEqual(["routes/admin.php: GET /admin/users heuristic", HOME]);
  });

  it("a statement before the return, a return in a closure of its own and a return in another method do not change the load", async () => {
    expect(await read(plainProvider(`      ${GROUP_LOAD}\n      if (! config('features.admin')) {\n        return;\n      }`))).toEqual(["routes/admin.php: GET /admin/users verified", HOME]);
    expect(await read(plainProvider(`      $check = function () {\n        return 1;\n      };\n      $arrow = fn () => throw new \\RuntimeException('x');\n      ${GROUP_LOAD}`))).toEqual(["routes/admin.php: GET /admin/users verified", HOME]);
    const other = provider("AppServiceProvider", "\\Illuminate\\Support\\ServiceProvider", `  public function register(): void {\n    return;\n  }\n  public function boot(): void {\n    ${GROUP_LOAD}\n  }`);
    expect(await read([other, LISTED("AppServiceProvider"), BOOTSTRAP, WEB, ADMIN])).toEqual(["routes/admin.php: GET /admin/users verified", HOME]);
  });
});

describe("a route after code that may leave the routes file", () => {
  it("a return under a condition before a route makes the route heuristic; the routes before it stay verified", async () => {
    const web = routesFile("routes/web.php", "Route::get('/home', [UserController::class, 'index']);\nif (! config('app.debug')) {\n    return;\n}\nRoute::get('/debug', [UserController::class, 'show']);");
    expect(await read([web, STOCK_LOADER])).toEqual(["routes/web.php: GET /debug heuristic", HOME]);
  });

  it("a group that follows the return is heuristic with the routes inside it", async () => {
    const web = routesFile("routes/web.php", "if (! config('app.debug')) {\n    return;\n}\nRoute::prefix('dev')->group(function () {\n    Route::get('/mail', [UserController::class, 'show']);\n});");
    expect(await read([web, STOCK_LOADER])).toEqual(["routes/web.php: GET /dev/mail heuristic"]);
  });

  it("a return inside the closure of a group makes the routes after it in that closure heuristic, and none outside", async () => {
    const web = routesFile("routes/web.php", "Route::prefix('dev')->group(function () {\n    Route::get('/a', [UserController::class, 'show']);\n    if (config('x')) {\n        return;\n    }\n    Route::get('/b', [UserController::class, 'show']);\n});\nRoute::get('/c', [UserController::class, 'index']);");
    expect(await read([web, STOCK_LOADER])).toEqual(["routes/web.php: GET /c verified", "routes/web.php: GET /dev/a verified", "routes/web.php: GET /dev/b heuristic"]);
  });
});
