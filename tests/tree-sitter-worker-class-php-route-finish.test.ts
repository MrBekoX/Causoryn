/**
 * The `finish` step of the PHP support, as the analyzer runs it: once per request, after every file is outlined and before the facts are resolved.
 * - the request state decides: a request that misses files never turns a conclusion that rests on a file's absence into a verified fact;
 * - the work is bounded: files that load each other end, a chain of files is followed to a fixed depth, the work budget and the deadline of the request cut the step, and what it did not place
 *   is not emitted;
 * - nothing outlives a request: the route facts travel on the outline of the file, so two requests with the same paths and other contents give the facts of their own contents;
 * - the route facts of an outline are bounded with the outline and ignored by the resolvers.
 */
import { describe, expect, it } from "vitest";
import { boundOutline } from "../adapters/jvm-php/src/worker/analyze.js";
import { assembleFacts, settingsOf } from "../adapters/jvm-php/src/worker/assemble.js";
import { ResponseBuilder } from "../adapters/jvm-php/src/worker/facts.js";
import { DEFAULT_LIMITS, ANALYZER_VERSION } from "../adapters/jvm-php/src/worker/limits.js";
import { PHP_SUPPORT } from "../adapters/jvm-php/src/worker/php/outline.js";
import { MAX_DEPTH, MAX_INSTANCES, NO_LOADER_INCOMPLETE_REASON, NO_LOADER_REASON, ROOT_GUESS_REASON } from "../adapters/jvm-php/src/worker/php/loader-finish.js";
import type { OutlineFile, RouteLoadFacts } from "../adapters/jvm-php/src/worker/types.js";
import { analyzePhp, analyzePhpWithOutlines, runProductionWorker, STOCK_LOADER, type PhpAnalysisOptions, type PhpFile } from "./fixtures/php/harness.js";

const HEAD = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nuse App\\Http\\Controllers\\UserController;\n";
const CONTROLLER: PhpFile = { path: "app/Http/Controllers/UserController.php", content: "<?php\nnamespace App\\Http\\Controllers;\nclass UserController {\n  public function index() {}\n  public function show() {}\n}\n" };
const routesFile = (path: string, body = "Route::get('/users', [UserController::class, 'index']);"): PhpFile => ({ path, content: `${HEAD}${body}\n` });
const bootstrap = (routing: string): PhpFile => ({
  path: "bootstrap/app.php",
  content: `<?php\nuse Illuminate\\Foundation\\Application;\n\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withRouting(${routing})\n    ->create();\n`,
});

interface Seen {
  readonly routes: string[];
  readonly doubts: string[];
  readonly warnings: string[];
}

async function read(files: readonly PhpFile[], extra: Record<string, unknown> = {}, options: PhpAnalysisOptions = {}): Promise<Seen> {
  const { outlines } = await analyzePhpWithOutlines([...files, CONTROLLER], extra, options);
  const all = outlines.flatMap((outline) => outline.routes.map((route) => ({ path: outline.path, route })));
  return {
    routes: all.map(({ path, route }) => `${path}: ${route.verb} ${route.path} ${route.classification}`).sort(),
    doubts: all.flatMap(({ route }) => (route.doubt === undefined ? [] : [route.doubt])),
    warnings: outlines.flatMap((outline) => outline.warnings.map((warning) => `${outline.path}: ${warning}`)),
  };
}

describe("php finish: a request that misses files", () => {
  const web = routesFile("routes/web.php");

  it("a complete request without a loader reads routes/web.php as the stock loader does, but not for sure", async () => {
    const found = await read([web]);
    expect(found.routes).toEqual(["routes/web.php: GET /users heuristic"]);
    expect(found.doubts).toEqual([NO_LOADER_REASON]);
  });

  it.each([
    ["the host withheld files", { incomplete: true }],
    ["a file was listed in skipPaths", { skipPaths: ["app/Other.php"] }],
  ])("%s: the absence of a loader is not a fact, and the reason says that the request misses files", async (_label, extra) => {
    const found = await read([web, { path: "app/Other.php", content: "<?php\nclass Other {}\n" }], extra);
    expect(found.routes).toEqual(["routes/web.php: GET /users heuristic"]);
    expect(found.doubts).toEqual([NO_LOADER_INCOMPLETE_REASON]);
  });

  it("a routes file that nobody loads is not emitted, and in a request that misses files the warning says that a missing file may load it", async () => {
    const files = [web, routesFile("routes/admin.php"), bootstrap("web: __DIR__.'/../routes/web.php'")];
    const complete = await read(files);
    const incomplete = await read(files, { incomplete: true });
    expect(complete.routes).toEqual(["routes/web.php: GET /users verified"]);
    expect(incomplete.routes).toEqual(["routes/web.php: GET /users verified"]);
    expect(complete.warnings.some((warning) => warning.startsWith("routes/admin.php:") && warning.endsWith("so its routes were not emitted"))).toBe(true);
    expect(incomplete.warnings.some((warning) => warning.startsWith("routes/admin.php:") && warning.includes("the request misses files"))).toBe(true);
  });

  it("a load through base_path is verified in a complete request and not in one that misses files (a nearer project root may be missing); a load through __DIR__ is verified in both", async () => {
    const throughRoot = [routesFile("routes/api.php"), bootstrap("api: base_path('routes/api.php')")];
    const throughDir = [routesFile("routes/api.php"), bootstrap("api: __DIR__.'/../routes/api.php'")];
    expect((await read(throughRoot)).routes).toContain("routes/api.php: GET /api/users verified");
    const guessed = await read(throughRoot, { incomplete: true });
    expect(guessed.routes).toContain("routes/api.php: GET /api/users heuristic");
    expect(guessed.doubts).toContain(ROOT_GUESS_REASON);
    expect((await read(throughDir, { incomplete: true })).routes).toContain("routes/api.php: GET /api/users verified");
  });
});

describe("php finish: files that load each other, and long chains", () => {
  it("files that require each other end: a file is not loaded again below itself", async () => {
    const found = await read([
      routesFile("routes/web.php", "Route::get('/w', [UserController::class, 'index']);\nrequire __DIR__.'/a.php';"),
      routesFile("routes/a.php", "Route::get('/a', [UserController::class, 'index']);\nrequire __DIR__.'/b.php';"),
      routesFile("routes/b.php", "Route::get('/b', [UserController::class, 'index']);\nrequire __DIR__.'/a.php';\nrequire __DIR__.'/web.php';"),
      STOCK_LOADER,
    ]);
    expect(found.routes).toEqual(["routes/a.php: GET /a verified", "routes/b.php: GET /b verified", "routes/web.php: GET /w verified"]);
    expect(found.warnings.filter((warning) => warning.includes("(a cycle)")).map((warning) => warning.slice(0, warning.indexOf(":")))).toEqual(["routes/b.php", "routes/b.php"]);
  });

  it("a file that loads itself is registered once", async () => {
    const found = await read([routesFile("routes/web.php", "Route::get('/w', [UserController::class, 'index']);\nrequire __DIR__.'/web.php';"), STOCK_LOADER]);
    expect(found.routes).toEqual(["routes/web.php: GET /w verified"]);
  });

  const chain = (length: number): PhpFile[] =>
    Array.from({ length }, (_unused, at) =>
      routesFile(`routes/c${String(at + 1)}.php`, `Route::get('/c${String(at + 1)}', [UserController::class, 'index']);${at + 1 < length ? `\nrequire __DIR__.'/c${String(at + 2)}.php';` : ""}`),
    );

  it(`a chain of ${String(MAX_DEPTH)} files is placed whole, with the prefix of the loader on each`, async () => {
    const found = await read([...chain(MAX_DEPTH), bootstrap("api: __DIR__.'/../routes/c1.php'")]);
    expect(found.routes).toEqual(Array.from({ length: MAX_DEPTH }, (_unused, at) => `routes/c${String(at + 1)}.php: GET /api/c${String(at + 1)} verified`).sort());
    expect(found.warnings).toEqual([]);
  });

  it("a deeper chain stops at the depth limit: the files below it are not emitted, and both ends say so", async () => {
    const found = await read([...chain(MAX_DEPTH + 4), bootstrap("api: __DIR__.'/../routes/c1.php'")]);
    expect(found.routes).toEqual(Array.from({ length: MAX_DEPTH }, (_unused, at) => `routes/c${String(at + 1)}.php: GET /api/c${String(at + 1)} verified`).sort());
    expect(found.warnings.some((warning) => warning.startsWith(`routes/c${String(MAX_DEPTH)}.php:`) && warning.includes("levels below"))).toBe(true);
    expect(found.warnings.some((warning) => warning.startsWith(`routes/c${String(MAX_DEPTH + 1)}.php:`) && warning.includes("so its routes were not emitted"))).toBe(true);
  });

  it(`a file that more than ${String(MAX_INSTANCES)} places load is placed ${String(MAX_INSTANCES)} times, and says so`, async () => {
    const loads = Array.from({ length: MAX_INSTANCES + 3 }, (_unused, at) => `Route::prefix('p${String(at)}')->group(base_path('routes/shared.php'));`).join("\n");
    const found = await read([routesFile("routes/web.php", loads), routesFile("routes/shared.php"), STOCK_LOADER]);
    expect(found.routes.filter((route) => route.startsWith("routes/shared.php:"))).toHaveLength(MAX_INSTANCES);
    expect(found.warnings.some((warning) => warning.startsWith("routes/shared.php:") && warning.includes(`more than ${String(MAX_INSTANCES)} places`))).toBe(true);
  });
});

describe("php finish: the work budget and the deadline of the request", () => {
  const files = [routesFile("routes/web.php"), routesFile("routes/api.php"), bootstrap("web: __DIR__.'/../routes/web.php', api: __DIR__.'/../routes/api.php'")];

  it("places everything within a work budget that is enough", async () => {
    expect((await read(files, {}, { workLimit: 1_000 })).routes).toEqual(["routes/api.php: GET /api/users verified", "routes/web.php: GET /users verified"]);
  });

  it("emits no route that the step could not pay for, and says why; the resolvers go on with what is left", async () => {
    const { response, outlines } = await analyzePhpWithOutlines([...files, CONTROLLER], {}, { workLimit: 4 });
    expect(outlines.flatMap((outline) => outline.routes)).toEqual([]);
    expect(response.nodes.filter((node) => node.kind === "Endpoint")).toEqual([]);
    expect(outlines.flatMap((outline) => outline.warnings).some((warning) => warning.includes("work budget of the request was spent"))).toBe(true);
    expect(response.diagnostics.some((diagnostic) => diagnostic.message.startsWith("the work budget of this request was spent"))).toBe(true);
  });

  it("a deadline that is spent ends the step: nothing is placed, every routes file says so", async () => {
    const { response, outlines } = await analyzePhpWithOutlines([...files, CONTROLLER], {}, { deadline: { expired: true, parseExpired: false } });
    expect(outlines.flatMap((outline) => outline.routes)).toEqual([]);
    expect(response.nodes.filter((node) => node.kind === "Endpoint")).toEqual([]);
    expect(outlines.flatMap((outline) => outline.warnings).filter((warning) => warning.includes("deadline of the request was spent"))).toHaveLength(2);
  });

  it("a file that is cut part way keeps none of its placed routes (a later registration of a verb and path replaces an earlier one)", async () => {
    const many = Array.from({ length: 40 }, (_unused, at) => `Route::get('/r${String(at)}', [UserController::class, 'index']);`).join("\n");
    const found = await read([routesFile("routes/web.php", many), STOCK_LOADER], {}, { workLimit: 40 });
    expect(found.routes).toEqual([]);
    expect(found.warnings.some((warning) => warning.startsWith("routes/web.php:") && warning.includes("work budget of the request was spent"))).toBe(true);
  });
});

describe("php finish: the built production worker", () => {
  it("places the routes files as the in-process analyzer does", async () => {
    const files = [
      routesFile("routes/web.php", "Route::prefix('admin')->group(base_path('routes/admin.php'));"),
      routesFile("routes/admin.php"),
      routesFile("routes/api.php"),
      routesFile("routes/orphan.php"),
      bootstrap("web: __DIR__.'/../routes/web.php', api: __DIR__.'/../routes/api.php'"),
      CONTROLLER,
    ];
    const run = await runProductionWorker(files);
    expect(run.exitCode).toBe(0);
    const inProcess = JSON.parse(JSON.stringify(await analyzePhp(files, {}))) as Record<string, unknown>;
    expect({ ...run.responses[0], id: "t" }).toEqual(inProcess);
    const endpoints = (run.responses[0] as { nodes: { kind: string; qualifiedName: string; relativePath: string }[] }).nodes.filter((node) => node.kind === "Endpoint").map((node) => `${node.relativePath} ${node.qualifiedName}`);
    expect(endpoints.sort()).toEqual(["routes/admin.php GET /admin/users", "routes/api.php GET /api/users"]);
  }, 60_000);
});

describe("php finish: no state outlives a request", () => {
  it("two requests with the same paths and other contents give the facts of their own contents, in either order and at once", async () => {
    const request = (prefix: string, path: string): PhpFile[] => [routesFile("routes/api.php", `Route::get('${path}', [UserController::class, 'index']);`), bootstrap(`api: __DIR__.'/../routes/api.php', apiPrefix: '${prefix}'`), CONTROLLER];
    const first = await analyzePhp(request("v1", "/users"));
    const second = await analyzePhp(request("v2", "/people"));
    const firstAgain = await analyzePhp(request("v1", "/users"));
    const names = (response: Awaited<ReturnType<typeof analyzePhp>>): string[] => response.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName);
    expect(names(first)).toEqual(["GET /v1/users"]);
    expect(names(second)).toEqual(["GET /v2/people"]);
    expect(names(firstAgain)).toEqual(["GET /v1/users"]);
    const [left, right] = await Promise.all([analyzePhp(request("a", "/x")), analyzePhp(request("b", "/y"))]);
    expect([names(left), names(right)]).toEqual([["GET /a/x"], ["GET /b/y"]]);
  });

  it("a request in which a file has other contents under the same path does not see the loads of the earlier one", async () => {
    const loader = [routesFile("routes/web.php", "Route::prefix('admin')->group(base_path('routes/admin.php'));"), routesFile("routes/admin.php"), STOCK_LOADER];
    expect((await read(loader)).routes).toContain("routes/admin.php: GET /admin/users verified");
    const without = [routesFile("routes/web.php"), routesFile("routes/admin.php"), STOCK_LOADER];
    const found = await read(without);
    expect(found.routes).toEqual(["routes/web.php: GET /users verified"]);
  });

  it("a step that is not given a route fact returns the outlines it got", () => {
    const outline = { path: "a.php", language: "php", hash: "0".repeat(64), namespace: "", symbols: [], imports: [], heritage: [], callSites: [], tests: [], routes: [], referencedNames: [], warnings: [] } satisfies OutlineFile;
    const given = [outline];
    const context = { incomplete: false, deadline: { expired: false }, budget: { charge: () => true, spent: false } };
    expect(PHP_SUPPORT.finish?.(given, context)).toBe(given);
  });
});

describe("php finish: the route facts of an outline", () => {
  const route = { verb: "GET", path: "/a", framework: "laravel", classification: "verified" as const, handler: { kind: "member" as const, typeName: `\\${"T".repeat(700)}`, member: "index" }, line: 1, endLine: 1 };
  const facts: RouteLoadFacts = {
    extras: [
      { route, namespaceAbsolute: false, domain: false },
      { route: { ...route, path: "/b" }, uses: "UserController@index", namespace: "N".repeat(700), namespaceAbsolute: false, domain: false },
      { route: { ...route, path: "/c" }, namespaceAbsolute: false, domain: false },
    ],
    loads: [{ target: { base: "root", path: "y".repeat(700) }, line: 1, root: true, prefix: "/p", namespaceAbsolute: false, handlerUnknown: false, verified: true }],
    loader: true,
    unreadable: false,
  };
  const outline: OutlineFile = { path: "routes/web.php", language: "php", hash: "0".repeat(64), namespace: "", symbols: [], imports: [], heritage: [], callSites: [], tests: [], routes: [], routeLoads: facts, referencedNames: [], warnings: [] };

  it("boundOutline bounds every name of the facts, and keeps the facts", () => {
    const bounded = boundOutline(outline, 100).outline.routeLoads as RouteLoadFacts;
    expect(bounded.extras[0]?.route.handler?.kind === "member" ? bounded.extras[0].route.handler.typeName.length : 0).toBeLessThan(700);
    expect(bounded.extras[1]?.namespace?.length).toBeLessThan(700);
    expect(bounded.loads[0]?.target?.path.length).toBeLessThan(700);
    expect(bounded.extras).toHaveLength(3);
    expect(bounded.unreadable).toBe(false);
  });

  it("boundOutline counts the facts against the allowance of the request, and a cut leaves the facts unreadable for the step", () => {
    const cut = boundOutline(outline, 2);
    expect(cut.cut).toBe(true);
    expect((cut.outline.routeLoads as RouteLoadFacts).extras).toHaveLength(2);
    expect((cut.outline.routeLoads as RouteLoadFacts).loads).toHaveLength(0);
    expect((cut.outline.routeLoads as RouteLoadFacts).unreadable).toBe(true);
    expect(boundOutline(outline, 4).cut).toBe(false);
    expect(boundOutline(outline, 3).cut).toBe(true);
  });

  it("the resolvers ignore the facts: the same outline with and without them gives the same response", () => {
    const run = (given: OutlineFile): string => {
      const builder = new ResponseBuilder({ language: "php", analyzerId: "php-worker", analyzerVersion: ANALYZER_VERSION, routeDetection: PHP_SUPPORT.routeDetection, unsupportedConstructs: [], maxResponseBytes: DEFAULT_LIMITS.maxResponseBytes });
      assembleFacts([given], settingsOf(PHP_SUPPORT), builder);
      return JSON.stringify(builder.build("x", 1000, undefined));
    };
    const { routeLoads: _facts, ...without } = outline;
    expect(run(outline)).toBe(run(without));
  });

  it("a step that fails leaves no route of the files that held facts, makes the request incomplete and says so in a diagnostic", async () => {
    const failing = (): OutlineFile[] => {
      throw new Error("boom");
    };
    const { response } = await analyzePhpWithOutlines([routesFile("routes/web.php"), STOCK_LOADER, CONTROLLER], {}, { finish: failing });
    expect(response.nodes.filter((node) => node.kind === "Endpoint")).toEqual([]);
    expect(response.diagnostics.some((diagnostic) => diagnostic.message.startsWith("the step that joins the files of the request failed"))).toBe(true);
  });
});
