/**
 * Where a routes file is registered, and how:
 * - a routes file that no loader of the request loads is a place of its own (with the files it requires): the route collection of one application never holds the routes of another one, so a
 *   route of a file does not replace a route of the same verb and path in another file (two applications in one workspace, the stubs of a starter kit);
 * - only the statement `require __DIR__.'/x.php';` is read as the framework runs it: `require_once`, `include`, `include_once` and a `require` inside an expression make the routes of the
 *   file they load `heuristic` (PHP skips a file that was already included, and `include` goes on when the file is missing);
 * - the ordering of the routes of a request is linear in their number and is paid for from the work budget.
 */
import { describe, expect, it } from "vitest";
import { CUT_RULE_REASON, NO_LOADER_REASON } from "../adapters/jvm-php/src/worker/php/loader-finish.js";
import { analyzePhpWithOutlines, STOCK_LOADER, type PhpFile } from "./fixtures/php/harness.js";

const HEAD = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse App\\Http\\Controllers\\UserController;\n";
const CONTROLLER: PhpFile = { path: "app/Http/Controllers/UserController.php", content: "<?php\nnamespace App\\Http\\Controllers;\nclass UserController {\n  public function index() {}\n  public function show() {}\n}\n" };
const routesFile = (path: string, body: string): PhpFile => ({ path, content: `${HEAD}${body}\n` });
const get = (path: string, method: string): string => `Route::get('${path}', [UserController::class, '${method}']);`;
const bootstrap = (routing: string): PhpFile => ({
  path: "bootstrap/app.php",
  content: `<?php\nuse Illuminate\\Foundation\\Application;\n\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withRouting(${routing})\n    ->create();\n`,
});

interface Seen {
  readonly routes: string[];
  readonly doubts: string[];
}

async function read(files: readonly PhpFile[], options: { readonly workLimit?: number } = {}): Promise<Seen> {
  const { outlines } = await analyzePhpWithOutlines([...files, CONTROLLER], {}, options);
  const all = outlines.flatMap((outline) => outline.routes.map((route) => ({ path: outline.path, route })));
  return {
    routes: all.map(({ path, route }) => `${path}: ${route.verb} ${route.path} ${route.handler?.kind === "member" ? route.handler.member : "closure"} ${route.classification}`).sort(),
    doubts: [...new Set(all.flatMap(({ route }) => (route.doubt === undefined ? [] : [route.doubt])))].sort(),
  };
}

describe("a routes file that no loader loads is a place of its own", () => {
  it("two routes/web.php files of two applications keep their routes, whatever the line of each", async () => {
    const admin = routesFile("admin/routes/web.php", `\n${get("/", "index")}`);
    const shop = routesFile("shop/routes/web.php", `\n\n\n${get("/", "show")}\n${get("/cart", "show")}`);
    const found = await read([admin, shop]);
    expect(found.routes).toEqual(["admin/routes/web.php: GET / index heuristic", "shop/routes/web.php: GET / show heuristic", "shop/routes/web.php: GET /cart show heuristic"]);
    expect(found.doubts).toEqual([NO_LOADER_REASON]);
  });

  it("the stubs of a starter kit, each with a file it requires, keep every route", async () => {
    const defaultWeb = routesFile("stubs/default/routes/web.php", `${get("/", "index")}\n${get("/profile", "show")}\nrequire __DIR__.'/auth.php';`);
    const defaultAuth = routesFile("stubs/default/routes/auth.php", get("/login", "index"));
    const livewireWeb = routesFile("stubs/livewire/routes/web.php", `\n\n\n\n\n\n\n${get("/", "show")}\n${get("/profile", "index")}\nrequire __DIR__.'/auth.php';`);
    const livewireAuth = routesFile("stubs/livewire/routes/auth.php", get("/login", "show"));
    const found = await read([defaultWeb, defaultAuth, livewireWeb, livewireAuth]);
    expect(found.routes).toEqual([
      "stubs/default/routes/auth.php: GET /login index heuristic",
      "stubs/default/routes/web.php: GET / index heuristic",
      "stubs/default/routes/web.php: GET /profile show heuristic",
      "stubs/livewire/routes/auth.php: GET /login show heuristic",
      "stubs/livewire/routes/web.php: GET / show heuristic",
      "stubs/livewire/routes/web.php: GET /profile index heuristic",
    ]);
  });

  it("a later route of the same file still replaces the earlier one, and a required file is settled with the file that requires it", async () => {
    const web = routesFile("routes/web.php", `${get("/a", "index")}\nrequire __DIR__.'/more.php';\n${get("/b", "index")}`);
    const more = routesFile("routes/more.php", `${get("/a", "show")}\n${get("/b", "show")}`);
    expect((await read([web, more])).routes).toEqual(["routes/more.php: GET /a show heuristic", "routes/web.php: GET /b index heuristic"]);
  });

  it("two applications that each have a loader are still two places", async () => {
    const files = [
      bootstrap("web: __DIR__.'/../routes/web.php'"),
      routesFile("routes/web.php", get("/", "index")),
      { ...bootstrap("web: __DIR__.'/../routes/web.php'"), path: "other/bootstrap/app.php" },
      routesFile("other/routes/web.php", get("/", "show")),
    ];
    const found = await read(files);
    expect(found.routes).toHaveLength(2);
    expect(found.routes.every((line) => line.endsWith(" heuristic"))).toBe(true);
  });
});

describe("a routes file that is loaded by a form other than the statement require", () => {
  const web = (load: string): PhpFile => routesFile("routes/web.php", `${get("/a", "index")}\n${load}`);
  const SHARED = routesFile("routes/shared.php", get("/shared", "show"));

  it("the statement require is verified", async () => {
    expect((await read([web("require __DIR__.'/shared.php';"), SHARED, STOCK_LOADER])).routes).toEqual(["routes/shared.php: GET /shared show verified", "routes/web.php: GET /a index verified"]);
  });

  it.each([
    ["require_once", "require_once __DIR__.'/shared.php';"],
    ["include", "include __DIR__.'/shared.php';"],
    ["include_once", "include_once __DIR__.'/shared.php';"],
    ["a require_once in capitals", "REQUIRE_ONCE __DIR__.'/shared.php';"],
    ["a require in parentheses", "(require __DIR__.'/shared.php');"],
    ["a require assigned to a variable", "$more = require __DIR__.'/shared.php';"],
    ["a require after or", "file_exists(__DIR__.'/shared.php') and require __DIR__.'/shared.php';"],
    ["a require_once under a condition", "if ($flag) {\n    require_once __DIR__.'/shared.php';\n}"],
  ])("%s: the routes of the file are heuristic, and the routes of the file that loads it are not", async (_label, load) => {
    const found = await read([web(load), SHARED, STOCK_LOADER]);
    expect(found.routes).toEqual(["routes/shared.php: GET /shared show heuristic", "routes/web.php: GET /a index verified"]);
  });

  it("a file that two files load with require_once is heuristic under both prefixes (PHP loads it once)", async () => {
    const files = [
      bootstrap("web: __DIR__.'/../routes/web.php', api: __DIR__.'/../routes/api.php'"),
      routesFile("routes/web.php", `${get("/a", "index")}\nrequire_once __DIR__.'/shared.php';`),
      routesFile("routes/api.php", `${get("/status", "show")}\nrequire_once __DIR__.'/shared.php';`),
      SHARED,
    ];
    expect((await read(files)).routes).toEqual([
      "routes/api.php: GET /api/status show verified",
      "routes/shared.php: GET /api/shared show heuristic",
      "routes/shared.php: GET /shared show heuristic",
      "routes/web.php: GET /a index verified",
    ]);
  });

  it("a group that loads a file keeps its own reading, and a require_once in the file it loads makes only that file's routes heuristic", async () => {
    const files = [
      bootstrap("web: __DIR__.'/../routes/web.php'"),
      routesFile("routes/web.php", "Route::prefix('x')->group(base_path('routes/inner.php'));"),
      routesFile("routes/inner.php", `${get("/i", "index")}\nrequire_once __DIR__.'/shared.php';`),
      SHARED,
    ];
    expect((await read(files)).routes).toEqual(["routes/inner.php: GET /x/i index verified", "routes/shared.php: GET /x/shared show heuristic"]);
  });
});

describe("the ordering of a large request", () => {
  const many = (count: number, verb: string): string => Array.from({ length: count }, (_, at) => `Route::${verb}('/p${String(at)}', [UserController::class, 'index']);`).join("\n");

  it("places and orders thousands of routes of two places", async () => {
    const files = [bootstrap("web: __DIR__.'/../routes/web.php', api: __DIR__.'/../routes/api.php'"), routesFile("routes/web.php", many(3000, "get")), routesFile("routes/api.php", many(3000, "post"))];
    const found = await read(files);
    expect(found.routes).toHaveLength(6000);
    expect(found.routes.every((line) => line.endsWith(" verified"))).toBe(true);
  });

  it("charges the ordering to the work budget: a budget that the placement can pay and the ordering cannot leaves every route heuristic, with the reason of a cut step", async () => {
    const files = [bootstrap("web: __DIR__.'/../routes/web.php'"), routesFile("routes/web.php", many(40, "get"))];
    let orderingCut = false;
    let whole = false;
    for (let limit = 150; limit <= 450; limit += 1) {
      const { outlines } = await analyzePhpWithOutlines([...files, CONTROLLER], {}, { workLimit: limit });
      const routes = outlines.flatMap((outline) => outline.routes);
      if (routes.length === 0) continue;
      expect(routes, `limit ${String(limit)}`).toHaveLength(40);
      if (routes.every((route) => route.classification === "verified")) whole = true;
      else {
        expect(routes.every((route) => route.classification === "heuristic" && route.doubt === CUT_RULE_REASON), `limit ${String(limit)}`).toBe(true);
        orderingCut = true;
      }
    }
    expect(whole).toBe(true);
    expect(orderingCut).toBe(true);
  });
});
