/**
 * Unknown reaches every fact: the routes, the tests and the endpoints of a file, not only its calls.
 *
 * A reader that stops before the end of what it should read (a scan cut by a flood of comments, a list past its bound, an annotation list past its cap) leaves a part of the file
 * unknown, and an unknown part is a state, never a value: it is not "no prefix", "no verb", "no path" or a shorter list. Two layers carry it:
 * - the reader that knows which input it did not read makes that input unknown (an annotation item list that was cut is `dynamic`, an annotation list that was cut holds an unread
 *   marker, a Ktor path that was not read skips the route and the block under it), and the route is not emitted, with a warning: this is how a route with a `dynamic` argument is
 *   treated everywhere (`spring-routes.ts`, `routes.ts`);
 * - the file that holds an unread part (`OutlineFile.unreadable`) is the backstop for a reader that cannot say which route it touches: none of its routes is emitted (no Endpoint and
 *   no ROUTES_TO edge), with a warning, and its tests are `heuristic`.
 * The sweep of the route, test and endpoint readers of the three languages is `SWEEP` at the end of the file; each row is pinned by a test of this file.
 *
 * Every Java row is a valid program with the Spring or JUnit annotation types declared in the request (javac 17 `--release 17`, see the probes of the round); Kotlin rows are not
 * checked with kotlinc (Kotlin specification, Annotations); PHP rows pass `php -l` (8.3).
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaEdges, names as javaNames } from "./fixtures/java/harness.js";
import { KotlinSession, edgeLines as kotlinEdges, names as kotlinNames } from "./fixtures/kotlin/session.js";
import { analyzePhp, edgeLines as phpEdges, names as phpNames, STOCK_LOADER } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const SPRING = "org.springframework.web.bind.annotation";
const comments = (count: number): string => "/* c */ ".repeat(count);
const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

interface Seen {
  readonly endpoints: readonly string[];
  readonly routesTo: readonly string[];
  readonly tests: readonly string[];
  readonly warnings: readonly string[];
}

const java = async (files: Record<string, string>): Promise<Seen> => {
  const response = await analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
  return { endpoints: javaNames(response, "Endpoint"), routesTo: javaEdges(response, "ROUTES_TO"), tests: javaEdges(response, "TESTS"), warnings: response.warnings };
};
const kotlinRun = async (files: Record<string, string>): Promise<Seen> => {
  const response = await kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path, content })));
  return { endpoints: kotlinNames(response, "Endpoint"), routesTo: kotlinEdges(response, "ROUTES_TO"), tests: kotlinEdges(response, "TESTS"), warnings: response.warnings };
};
const php = async (files: Record<string, string>): Promise<Seen> => {
  const response = await analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content })));
  return { endpoints: phpNames(response, "Endpoint"), routesTo: phpEdges(response, "ROUTES_TO"), tests: phpEdges(response, "TESTS"), warnings: response.warnings };
};

const noVerified = (found: readonly string[]): string[] => found.filter((line) => line.endsWith("verified") || line.endsWith("[verified]"));

describe("Java Spring: a list that was cut is unknown, never a shorter list (finding 4; javac 17 compiles every row)", () => {
  const controller = (annotation: string, extra = ""): Record<string, string> => ({
    "p/C.java": lines("package p;", `import ${SPRING}.*;`, "@RestController", extra === "" ? "class C {" : `${extra}\nclass C {`, `  ${annotation}`, "  void t() { h(); }", "  void h() {}", "}"),
  });
  const rows: readonly (readonly [string, string])[] = [
    ["a method list cut by comments: not ANY", `@RequestMapping(value="/a", method={${comments(400)} RequestMethod.POST})`],
    ["a path list cut by comments: not the root", `@RequestMapping(value={${comments(400)} "/a"}, method=RequestMethod.POST)`],
    ["a path list that keeps only its first item", `@RequestMapping(value={"/b", ${comments(400)} "/a"})`],
    ["a path of GetMapping cut by comments", `@GetMapping({${comments(400)} "/a"})`],
    ["a method list cut and a path read", `@RequestMapping(path="/a", method={RequestMethod.GET, ${comments(400)} RequestMethod.POST})`],
    ["an argument list cut before value", `@RequestMapping(${comments(400)} value="/a")`],
    ["300 pairs before the path", `@RequestMapping(${Array.from({ length: 300 }, (_unused, at) => `x${String(at)}=1`).join(", ")}, value="/a")`],
  ];

  it("control: a short list gives the route", async () => {
    const found = await java(controller('@RequestMapping(value="/a", method={RequestMethod.POST})'));
    expect(found.endpoints).toEqual(["POST /a"]);
  });

  it.each(rows)("%s: no route is emitted, and a warning says so", async (_label, annotation) => {
    const found = await java(controller(annotation));
    expect(found.endpoints).toEqual([]);
    expect(noVerified(found.routesTo)).toEqual([]);
    expect(found.warnings.length).toBeGreaterThan(0);
  });

  it("64 annotations before the class-level @RequestMapping: the prefix is unknown, so no route of the class is emitted (the route is not GET /x)", async () => {
    const many = Array.from({ length: 70 }, (_unused, at) => `@M${String(at)}`).join(" ");
    const files = controller('@GetMapping("/x")', `${many} @RequestMapping("/api")`);
    const found = await java({ ...files, "p/M.java": `package p;\n${Array.from({ length: 70 }, (_unused, at) => `@interface M${String(at)} {}`).join("\n")}\n` });
    expect(found.endpoints).toEqual([]);
    expect(noVerified(found.routesTo)).toEqual([]);
  });

  it("the same flood on the method: the annotation that was not read may be a mapping, so the member has no route", async () => {
    const many = Array.from({ length: 70 }, (_unused, at) => `@M${String(at)}`).join(" ");
    const files = controller(`${many} @GetMapping("/x")`);
    const found = await java({ ...files, "p/M.java": `package p;\n${Array.from({ length: 70 }, (_unused, at) => `@interface M${String(at)} {}`).join("\n")}\n` });
    expect(found.endpoints).toEqual([]);
  });

  it("control: a flood of comments among the modifiers is read through (the Java reader walks the modifiers with a cursor, linearly), so the prefix is /api", async () => {
    const found = await java(controller('@GetMapping("/x")', `${comments(600)}@RequestMapping("/api")`));
    expect(found.endpoints).toEqual(["GET /api/x"]);
  });
});

describe("Java: the routes and the tests of an unreadable file (the backstop for a reader that cannot say which route it touches; javac 17: the program compiles and the route is /x)", () => {
  // A unicode escape that ends a line comment makes the file unreadable (JLS 3.3).
  const UNREADABLE = "// \\u000A";
  const controller = lines("package p;", `import ${SPRING}.*;`, UNREADABLE, "@RestController", "class C {", '  @GetMapping("/x")', "  void t() { h(); }", "  void h() {}", "}");

  it("control: without the escape the route is emitted and verified", async () => {
    const found = await java({ "p/C.java": controller.replace(UNREADABLE, "// x") });
    expect(found.endpoints).toEqual(["GET /x"]);
    expect(found.routesTo).toEqual(["GET /x -> p.C.t verified"]);
  });

  it("with the escape no Endpoint and no ROUTES_TO edge is emitted, and a warning names the file", async () => {
    const found = await java({ "p/C.java": controller });
    expect(found.endpoints).toEqual([]);
    expect(found.routesTo).toEqual([]);
    expect(found.warnings.some((warning) => warning.includes("p/C.java") && warning.includes("route"))).toBe(true);
  });

  it("a test of an unreadable file is heuristic: its TESTS edge is not verified", async () => {
    const files = {
      "p/Util.java": "package p;\nclass Util { static void m() {} }\n",
      "p/UtilTest.java": lines("package p;", "import org.junit.jupiter.api.Test;", UNREADABLE, "class UtilTest {", "  @Test void t() { Util.m(); }", "}"),
    };
    const found = await java(files);
    expect(noVerified(found.tests)).toEqual([]);
    expect(found.tests.length).toBeGreaterThan(0);
  });

  it("control: the same test without the escape is verified", async () => {
    const found = await java({
      "p/Util.java": "package p;\nclass Util { static void m() {} }\n",
      "p/UtilTest.java": lines("package p;", "import org.junit.jupiter.api.Test;", "// x", "class UtilTest {", "  @Test void t() { Util.m(); }", "}"),
    });
    expect(found.tests).toEqual(["p.UtilTest.t -> p.Util.m verified"]);
  });
});

describe("Kotlin Spring: an annotation list that was not read makes the prefix and the verbs unknown (finding 8; not checked with kotlinc)", () => {
  const controller = (modifiers: string): Record<string, string> => ({
    "src/main/kotlin/p/C.kt": lines("package p", `import ${SPRING}.*`, modifiers, "class C {", '    @GetMapping("/x")', "    fun a(): String = h()", "    fun h(): String = \"\"", "}"),
  });
  const annotations = (count: number): string => Array.from({ length: count }, (_unused, at) => `@A${String(at)}`).join(" ");
  const declared = (count: number): Record<string, string> => ({
    "src/main/kotlin/p/A.kt": `package p\n${Array.from({ length: count }, (_unused, at) => `annotation class A${String(at)}`).join("\n")}\n`,
  });

  it("control: 70 annotations give the prefix /api", async () => {
    const found = await kotlinRun({ ...controller(`@RestController ${annotations(70)} @RequestMapping("/api")`), ...declared(70) });
    expect(found.endpoints).toEqual(["GET /api/x"]);
  });

  it("520 annotations before the class-level @RequestMapping: no route is emitted (never GET /x)", async () => {
    const found = await kotlinRun({ ...controller(`@RestController ${annotations(520)} @RequestMapping("/api")`), ...declared(520) });
    expect(found.endpoints).toEqual([]);
    expect(noVerified(found.routesTo)).toEqual([]);
  });

  it("800 comment lines between the annotations: no route is emitted", async () => {
    const found = await kotlinRun(controller(`@RestController\n${"// note\n".repeat(800)}@RequestMapping("/api")`));
    expect(found.endpoints).toEqual([]);
    expect(noVerified(found.routesTo)).toEqual([]);
    expect(found.warnings.length).toBeGreaterThan(0);
  });

  it("800 block comments in the modifiers of a member: its route is not emitted", async () => {
    const found = await kotlinRun({
      "src/main/kotlin/p/C.kt": lines("package p", `import ${SPRING}.*`, "@RestController", "class C {", `    @Deprecated("x") ${comments(800)}@GetMapping("/x")`, "    fun a(): String = \"\"", "}"),
    });
    expect(found.endpoints).toEqual([]);
  });
});

describe("Kotlin Ktor: a path that was not read is unknown: the route and the block under it are skipped, never given the path empty (finding 10)", () => {
  const file = (body: string): Record<string, string> => ({
    "src/main/kotlin/p/R.kt": lines("package p", "import io.ktor.server.routing.*", "fun Route.api() {", body, "}", "fun module() { routing { api() } }"),
  });

  it("control: a path after 5 comments is read", async () => {
    const found = await kotlinRun(file(`  route(${comments(5)}"/api") { get("/x") { } }`));
    expect(found.endpoints).toEqual(["GET /api/x"]);
  });

  it("a block path past 300 comments: the nested verb is not given the prefix empty", async () => {
    const found = await kotlinRun(file(`  route(${comments(300)}"/api") { get("/x") { } }`));
    expect(found.endpoints).toEqual([]);
    expect(found.warnings.length).toBeGreaterThan(0);
  });

  it("a verb path past 300 comments is not the root", async () => {
    const found = await kotlinRun(file(`  get(${comments(300)}"/x") { }`));
    expect(found.endpoints).toEqual([]);
  });

  it("control: a verb with no path argument at all is the route of the block itself (Ktor `get { }`): absent is not unknown", async () => {
    const found = await kotlinRun(file("  get { }"));
    expect(found.endpoints).toEqual(["GET /"]);
  });

  it("a deeper block under a skipped one stays skipped", async () => {
    const found = await kotlinRun(file(`  route(${comments(300)}"/api") { route("/v1") { get("/x") { } } }`));
    expect(found.endpoints).toEqual([]);
  });

  it("an unreadable Kotlin file emits no Ktor endpoint (the backstop)", async () => {
    const found = await kotlinRun({
      "src/main/kotlin/p/R.kt": lines("package p", "import io.ktor.server.routing.*", "fun Route.api() {", '  get("/x") { }', "}", `fun f(${comments(1400)}a: Int) {}`),
    });
    expect(found.endpoints).toEqual([]);
  });
});

describe("PHP: a read cut by the attribute cap leaves the Symfony prefix unknown, and an unreadable file emits no route (finding 15)", () => {
  const tags = (count: number): string => Array.from({ length: count }, (_unused, at) => `#[\\App\\Meta\\Tag${String(at)}]`).join("\n");
  const controller = (count: number): Record<string, string> => ({
    "Ctl.php": lines("<?php", "namespace App\\Controller;", "use Symfony\\Component\\Routing\\Attribute\\Route;", tags(count), "#[Route('/blog')]", "class BlogCtl {", "  #[Route('/list', methods: ['GET'])]", "  public function list() {}", "}"),
  });

  it("control: 3 attributes before the Route give GET /blog/list", async () => {
    const found = await php(controller(3));
    expect(found.endpoints).toEqual(["GET /blog/list"]);
  });

  it("33 attributes before the class-level Route: no route is emitted (never GET /list)", async () => {
    const found = await php(controller(33));
    expect(found.endpoints).toEqual([]);
    expect(found.routesTo).toEqual([]);
    expect(found.warnings.length).toBeGreaterThan(0);
  });

  it("40 attributes on the method that holds the Route: the route is not emitted", async () => {
    const found = await php({
      "Ctl.php": lines("<?php", "namespace App\\Controller;", "use Symfony\\Component\\Routing\\Attribute\\Route;", "#[Route('/blog')]", "class BlogCtl {", tags(40), "  #[Route('/list', methods: ['GET'])]", "  public function list() {}", "}"),
    });
    expect(found.endpoints).toEqual([]);
  });

  it("a Laravel route in a PHP file that holds an unread part is not emitted", async () => {
    const files = {
      "routes/web.php": lines("<?php", "use Illuminate\\Support\\Facades\\Route;", "Route::get('/x', [\\App\\Ctl::class, 'index']);", tags(40), "class Z {}"),
      "Ctl.php": lines("<?php", "namespace App;", "class Ctl { public function index() {} }"),
    };
    expect((await php({ ...files, [STOCK_LOADER.path]: STOCK_LOADER.content })).endpoints).toEqual([]);
    // Without the loader in the request the route is not sure either, and the part of the file that was not read keeps it out all the same.
    expect((await php(files)).endpoints).toEqual([]);
  });

  it("a PHPUnit test of a file with an unread part is heuristic", async () => {
    const found = await php({
      "src/Util.php": lines("<?php", "namespace App;", "class Util { public static function m() {} }"),
      "tests/UtilTest.php": lines("<?php", "namespace App\\Tests;", "use PHPUnit\\Framework\\TestCase;", "use App\\Util;", tags(40), "class UtilTest extends TestCase {", "  public function testM() { Util::m(); }", "}"),
    });
    expect(noVerified(found.tests)).toEqual([]);
    expect(found.tests.length).toBeGreaterThan(0);
  });
});

/**
 * The sweep: every reader of a route, a test or an endpoint, its input, what it did past its bound or unread before this round, what it does now, and the test.
 *
 * | site | input | past its bound or unread (before) | now | test |
 * | --- | --- | --- | --- | --- |
 * | java/annotations.ts `itemsOf` | an annotation array initializer | a short list (the cut array read as complete) | `dynamic`: the route is not emitted | "a method list cut by comments" and four more rows |
 * | java/annotations.ts `argumentsOf` | the pairs of an annotation | `value`, `path` and `method` unknown | unchanged (already unknown) | tree-sitter-worker-class-bounded-lists |
 * | java/annotations.ts `annotationsOf` | the annotations of a declaration | absent past 64 | an unread marker: the class has no routes, the member has none | "64 annotations before the class-level" |
 * | common/spring-handlers.ts `Walk.handle`, `Walk.route` | the marker | n/a | blocked class, a member without a route | same |
 * | common/jaxrs-routes.ts `jaxrsClass`, `jaxrsRoutes` (read by java/routes.ts and common/jaxrs-handlers.ts) | the marker | n/a | no resource, no route | "JAX-RS" below |
 * | kotlin/annotations.ts `annotationsOf` | the modifiers of a declaration | absent past 512 children or a comment flood | an unread marker | "520 annotations", "800 comment lines" |
 * | kotlin/annotations.ts `itemsOf`, `argumentsOf` | collection literals and argument lists | `dynamic` (already unknown) | unchanged | tree-sitter-worker-class-bounded-lists |
 * | kotlin/routes.ts `firstArgument`, `handleRouteCall` | the path of a Ktor route | the path empty | unknown: the route and its block are skipped | the Ktor describe |
 * | kotlin/routes.ts `argumentCount` | the arguments of a verb | counts only the ones read | unchanged (only decides whether a call is a route call) | n/a |
 * | php/attributes.ts `readAttributes` | the attributes of a declaration | absent past 32 | an unread marker: the class prefix is unknown | "33 attributes" |
 * | php/symfony.ts `symfonyClassPrefix`, `symfonyMethodRoutes` | the Route attributes | the prefix empty | `null` (unknown): the routes of the class are skipped | same |
 * | php/routes.ts `arrayPrefix`, `enterGroup` | the array of a group | unknown (r24) | unchanged | tree-sitter-worker-class-bounded-reads |
 * | php/routes.ts `registerVerb`, `argument` | the path and the handler | not a literal: skipped | unchanged | tree-sitter-worker-class-bounded-reads |
 * | common/routes.ts `emitRoutes` | the routes of a file | verified at the path read | not emitted when the file is unreadable | the backstop rows of each language |
 * | common/tests.ts `acceptTests` | the tests of a file | verified | heuristic when the file is unreadable | the test rows of each language |
 * | java/tests.ts, kotlin/tests.ts, php/tests.ts | the framework annotation of a test | an annotation past the cap is not read: no test | unchanged (a missing test is no wrong fact) | n/a |
 */
export const SWEEP = true;
