/**
 * A later registration of a verb and path replaces an earlier one (`RouteCollection::addToCollections` keys a route by its method, domain and uri), whichever file registers it:
 * - the routes of a request are settled in the order the loaders place them: `withRouting` loads `api` before the health route and `web`, then `then`, and a `require` places the routes
 *   of a file where the statement is;
 * - a later route that may not exist (a condition, a load that may not run) does not replace an earlier one for sure: both stay, as `heuristic`;
 * - two places that run on their own (a provider, the `withRouting` callback) have no known order: a verb and path that both register stays in both, as `heuristic`;
 * - `withRouting(using: closure)` is the loader when `then` is absent, and `web:`, `api:` and `health:` place nothing then.
 */
import { describe, expect, it } from "vitest";
import { DUPLICATE_REASON } from "../adapters/jvm-php/src/worker/php/route-order.js";
import { CUT_RULE_REASON, NO_LOADER_REASON } from "../adapters/jvm-php/src/worker/php/loader-finish.js";
import { analyzePhpWithOutlines, STOCK_LOADER, type PhpFile } from "./fixtures/php/harness.js";

const HEAD = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse App\\Http\\Controllers\\UserController;\n";
const CONTROLLER: PhpFile = { path: "app/Http/Controllers/UserController.php", content: "<?php\nnamespace App\\Http\\Controllers;\nclass UserController {\n  public function index() {}\n  public function show() {}\n  public function store() {}\n}\n" };
const routesFile = (path: string, body: string): PhpFile => ({ path, content: `${HEAD}${body}\n` });
const get = (path: string, method: string): string => `Route::get('${path}', [UserController::class, '${method}']);`;
const bootstrap = (routing: string): PhpFile => ({
  path: "bootstrap/app.php",
  content: `<?php\nuse Illuminate\\Foundation\\Application;\nuse Illuminate\\Support\\Facades\\Route;\n\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withRouting(${routing})\n    ->create();\n`,
});

interface Seen {
  readonly routes: string[];
  readonly doubts: string[];
}

async function read(files: readonly PhpFile[]): Promise<Seen> {
  const { outlines } = await analyzePhpWithOutlines([...files, CONTROLLER]);
  const all = outlines.flatMap((outline) => outline.routes.map((route) => ({ path: outline.path, route })));
  const handler = (route: { readonly handler?: { readonly kind: string; readonly member?: string } }): string => (route.handler?.kind === "member" ? (route.handler.member ?? "") : "closure");
  return {
    routes: all.map(({ path, route }) => `${path}: ${route.verb} ${route.path} ${handler(route)} ${route.classification}`).sort(),
    doubts: [...new Set(all.flatMap(({ route }) => (route.doubt === undefined ? [] : [route.doubt])))].sort(),
  };
}

describe("a verb and path registered twice, across files", () => {
  it("api is loaded before web: the web registration replaces the api one when the paths meet", async () => {
    const api = routesFile("routes/api.php", get("/health", "show"));
    const web = routesFile("routes/web.php", get("/api/health", "index"));
    const found = await read([api, web, bootstrap("web: __DIR__.'/../routes/web.php', api: __DIR__.'/../routes/api.php'")]);
    expect(found.routes).toEqual(["routes/web.php: GET /api/health index verified"]);
  });

  it("the health route is registered after the api files and before the web ones", async () => {
    const api = routesFile("routes/api.php", get("/up", "show"));
    const web = routesFile("routes/web.php", get("/up", "index"));
    const apiPrefixless = "api: __DIR__.'/../routes/api.php', apiPrefix: '', health: '/up', web: __DIR__.'/../routes/web.php'";
    expect((await read([api, web, bootstrap(apiPrefixless)])).routes).toEqual(["routes/web.php: GET /up index verified"]);
    expect((await read([api, bootstrap("api: __DIR__.'/../routes/api.php', apiPrefix: '', health: '/up'")])).routes).toEqual(["bootstrap/app.php: GET /up __invoke heuristic"]);
  });

  it("a require places the routes of the file where the statement is", async () => {
    const auth = routesFile("routes/auth.php", `${get("/a", "show")}\n${get("/b", "show")}`);
    const web = routesFile("routes/web.php", `${get("/a", "index")}\nrequire __DIR__.'/auth.php';\n${get("/b", "index")}`);
    const found = await read([auth, web, STOCK_LOADER]);
    expect(found.routes).toEqual(["routes/auth.php: GET /a show verified", "routes/web.php: GET /b index verified"]);
  });

  it("a later registration that may not exist does not replace the earlier one for sure: both stay, heuristic", async () => {
    const web = routesFile("routes/web.php", `${get("/a", "index")}\nif ($flag) {\n${get("/a", "show")}\n}`);
    const found = await read([web, STOCK_LOADER]);
    expect(found.routes).toEqual(["routes/web.php: GET /a index heuristic", "routes/web.php: GET /a show heuristic"]);
    expect(found.doubts).toContain(DUPLICATE_REASON);
  });

  it("a later registration that exists whenever the earlier one does replaces it, whatever condition the earlier one has", async () => {
    const web = routesFile("routes/web.php", `if ($flag) {\n${get("/a", "index")}\n}\n${get("/a", "show")}`);
    expect((await read([web, STOCK_LOADER])).routes).toEqual(["routes/web.php: GET /a show verified"]);
  });

  it("a file that is loaded under a condition makes its routes the ones that may not exist", async () => {
    const web = routesFile("routes/web.php", `${get("/a", "index")}\nif ($flag) {\nrequire __DIR__.'/extra.php';\n}`);
    const extra = routesFile("routes/extra.php", get("/a", "show"));
    const found = await read([web, extra, STOCK_LOADER]);
    expect(found.routes).toEqual(["routes/extra.php: GET /a show heuristic", "routes/web.php: GET /a index heuristic"]);
  });

  it("a route under a domain is another route than one without: neither replaces the other", async () => {
    const web = routesFile("routes/web.php", `${get("/a", "index")}\nRoute::domain('shop.example.com')->group(function () {\n${get("/a", "show")}\n});`);
    const found = await read([web, STOCK_LOADER]);
    expect(found.routes).toEqual(["routes/web.php: GET /a index heuristic", "routes/web.php: GET /a show heuristic"]);
  });

  it("any and a verb route on one path replace each other for that verb only: both stay", async () => {
    const web = routesFile("routes/web.php", "Route::any('/a', [UserController::class, 'index']);\nRoute::get('/a', [UserController::class, 'show']);");
    expect((await read([web, STOCK_LOADER])).routes).toEqual(["routes/web.php: ANY /a index heuristic", "routes/web.php: GET /a show heuristic"]);
  });

  it("the same file loaded twice with one prefix registers its routes twice, and the second replaces the first", async () => {
    const web = routesFile("routes/web.php", "Route::prefix('x')->group(base_path('routes/extra.php'));\nRoute::prefix('x')->group(base_path('routes/extra.php'));");
    const extra = routesFile("routes/extra.php", get("/a", "index"));
    expect((await read([web, extra, STOCK_LOADER])).routes).toEqual(["routes/extra.php: GET /x/a index verified"]);
  });
});

describe("a request that holds no loader", () => {
  it("settles the routes of routes/web.php before the doubt of the missing loader: the overridden route is dropped", async () => {
    const web = routesFile("routes/web.php", `${get("/", "index")}\n${get("/", "show")}`);
    const found = await read([web]);
    expect(found.routes).toEqual(["routes/web.php: GET / show heuristic"]);
    expect(found.doubts).toEqual([NO_LOADER_REASON]);
  });

  it("a route of another condition still keeps the earlier one", async () => {
    const web = routesFile("routes/web.php", `${get("/", "index")}\nif ($flag) {\n${get("/", "show")}\n}`);
    expect((await read([web])).routes).toEqual(["routes/web.php: GET / index heuristic", "routes/web.php: GET / show heuristic"]);
  });
});

describe("withRouting(using: closure)", () => {
  const web = routesFile("routes/web.php", get("/home", "index"));
  const api = routesFile("routes/api.php", get("/users", "show"));
  const using = "using: function () {\n      Route::prefix('api')->group(base_path('routes/api.php'));\n      Route::group([], base_path('routes/web.php'));\n    }";

  it("is the loader: the files it loads get the prefix of their group", async () => {
    expect((await read([web, api, bootstrap(using)])).routes).toEqual(["routes/api.php: GET /api/users show verified", "routes/web.php: GET /home index verified"]);
  });

  it("web, api and health place nothing when using is present", async () => {
    const found = await read([web, api, bootstrap(`web: __DIR__.'/../routes/web.php', health: '/up', ${using.replace("Route::group([], base_path('routes/web.php'));", "")}`)]);
    expect(found.routes).toEqual(["routes/api.php: GET /api/users show verified"]);
  });

  it("the routes that the closure registers itself run where it runs", async () => {
    const inline = "using: function () {\n      Route::get('/inline', [UserController::class, 'index']);\n    }";
    expect((await read([bootstrap(inline)])).routes).toEqual(["bootstrap/app.php: GET /inline index verified"]);
  });

  it("then replaces using: the callback is built from web, api, health and then", async () => {
    const found = await read([web, api, bootstrap(`web: __DIR__.'/../routes/web.php', ${using}, then: function () { Route::get('/then', [UserController::class, 'store']); }`)]);
    expect(found.routes).toEqual(["bootstrap/app.php: GET /then store verified", "routes/web.php: GET /home index verified"]);
  });

  it("a using that is not a closure written in the call places nothing, and says so", async () => {
    const { outlines } = await analyzePhpWithOutlines([web, api, CONTROLLER, bootstrap("using: $callback")]);
    expect(outlines.flatMap((outline) => outline.routes)).toEqual([]);
    expect(outlines.flatMap((outline) => outline.warnings).some((warning) => warning.includes("using"))).toBe(true);
  });
});

describe("the step is cut by the work budget", () => {
  it("a route that stays is not verified when another file was not placed: it may register the same verb and path later", async () => {
    const many = Array.from({ length: 40 }, (_unused, at) => get(`/r${String(at)}`, "index")).join("\n");
    const files = [routesFile("routes/web.php", get("/a", "index")), routesFile("routes/api.php", many), bootstrap("web: __DIR__.'/../routes/web.php', api: __DIR__.'/../routes/api.php', apiPrefix: ''")];
    const seen = { whole: false, partial: false, orderingCut: false };
    for (let limit = 190; limit <= 400; limit += 1) {
      const { outlines } = await analyzePhpWithOutlines([...files, CONTROLLER], {}, { workLimit: limit });
      const routes = outlines.flatMap((outline) => outline.routes);
      // Either every route of the request is placed and settled (and verified), or the step was cut: while the files were placed (some routes are missing) or while the placed routes were ordered
      // (all of them are there). In both cases every route that stays is heuristic with the reason that the step was cut.
      const whole = routes.length === 41 && routes.every((route) => route.classification === "verified");
      for (const route of routes) {
        expect(route.classification, `limit ${String(limit)}`).toBe(whole ? "verified" : "heuristic");
        if (!whole) expect(route.doubt, `limit ${String(limit)}`).toBe(CUT_RULE_REASON);
      }
      seen.whole ||= whole;
      seen.partial ||= routes.length > 0 && routes.length < 41;
      seen.orderingCut ||= routes.length === 41 && !whole;
    }
    expect(seen).toEqual({ whole: true, partial: true, orderingCut: true });
  });
});
