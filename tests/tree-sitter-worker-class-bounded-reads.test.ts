/**
 * A bounded read reports what it did not read, and what it did not read is unknown: never absent, never present, never any other concrete value. A bound is a limit on children
 * read (`codeKids`, `kidOfType`, a `MAX_*` loop), a window of extras (`MAX_SCAN`) or a cap on an element list. When a read stops before the end, the answer that depends on the part
 * that was not read is capped with a fixed reason (or the route is skipped with a warning); it is tested here in both directions, with the thing really absent and really present.
 *
 * PHP (Laravel, Router::group(array $attributes, ...) and Symfony, `Route::methods`): the group prefix and the verbs are read from an array literal. An argument that is not an
 * array literal, a spread element, an element whose key is not a literal, more elements than are read and an element past the scan window leave the prefix unknown: the routes
 * inside are skipped with a warning, never registered at a path that the array does not give (php 8.3 printed the runtime prefix of each shape in the comments). "No prefix" is
 * only an array literal that was read completely and has no `prefix` key.
 *
 * Kotlin: the modifiers of a declaration (`data`, `inner`, `vararg`, a visibility) are read up to the children of the list that the reader keeps, and a list that is longer is
 * unknown (the declaration is open, its name is not proven where a call writes it), never "no such modifier" and never a guessed `vararg`. A flood of comments in the arguments or the
 * supertypes of a declaration is a part of the file that was not read: the calls of the file are capped (kotlinc was not run here: the cited rule is the Kotlin specification, Overload
 * resolution, "Call without an explicit receiver": a member of an implicit receiver binds before a top-level function, and a level without an applicable candidate is skipped).
 */
import { describe, expect, it } from "vitest";
import { afterAll } from "vitest";
import { analyzePhp, edgeLines, names, STOCK_LOADER } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines as kotlinEdges, names as kotlinNames } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaEdges, names as javaNames } from "./fixtures/java/harness.js";

const php = (files: Record<string, string>) => analyzePhp([...Object.entries(files).map(([path, content]) => ({ path, content })), ...(files["routes/web.php"] === undefined ? [] : [STOCK_LOADER])]);
const CTL = "<?php\nnamespace App\\Http;\nclass Ctl {\n  public function index() {}\n}\n";
/** A routes file: the route statements stand in the file itself (a route statement in a method body is not read as a route of the file). */
const ROUTES_FILE = (group: string): string => `<?php\nuse Illuminate\\Support\\Facades\\Route;\n${group}\n`;
const GROUP = (first: string): string => `Route::group(${first}, function () { Route::get('/users', [\\App\\Http\\Ctl::class, 'index']); });`;
const flood = (count: number, piece = "/* c */"): string => piece.repeat(count);

describe("PHP Route::group: the prefix of a group array that was not read completely is unknown", () => {
  const routes = async (first: string): Promise<{ endpoints: string[]; edges: string[]; warned: boolean }> => {
    const response = await php({ "Ctl.php": CTL, "routes/web.php": ROUTES_FILE(GROUP(first)) });
    return { endpoints: names(response, "Endpoint"), edges: edgeLines(response, "ROUTES_TO"), warned: response.warnings.some((warning) => warning.includes("prefix")) };
  };
  const skipped = { endpoints: [], edges: [], warned: true };

  it("controls: a literal prefix is read (second position, after other keys), and an array without a prefix key puts the route at its own path", async () => {
    expect(await routes("['as' => 'x.', 'prefix' => 'lit']")).toEqual({ endpoints: ["GET /lit/users"], edges: ["GET /lit/users -> App\\Http\\Ctl.index verified"], warned: false });
    expect(await routes("['middleware' => 'auth', 'as' => 'x.']")).toEqual({ endpoints: ["GET /users"], edges: ["GET /users -> App\\Http\\Ctl.index verified"], warned: false });
    expect(await routes("[]")).toEqual({ endpoints: ["GET /users"], edges: ["GET /users -> App\\Http\\Ctl.index verified"], warned: false });
  });

  it("an argument that is a call, a variable, array_merge or a union is not an array literal: the prefix is unknown (php 8.3: the runtime array has the prefix)", async () => {
    expect(await routes("$this->routeConfiguration()")).toEqual(skipped);
    expect(await routes("$config")).toEqual(skipped);
    expect(await routes("array_merge(['prefix' => 'api'], ['as' => 'z'])")).toEqual(skipped);
    expect(await routes("['prefix' => 'api'] + ['as' => 'z']")).toEqual(skipped);
    expect(await routes("config('routes.group')")).toEqual(skipped);
  });

  it("a spread element may bring the prefix: unknown (php 8.3: [...shared(), 'as' => 'y.'] has prefix shared)", async () => {
    expect(await routes("[...$this->shared(), 'as' => 'x.']")).toEqual(skipped);
    expect(await routes("['as' => 'x.', ...$more]")).toEqual(skipped);
  });

  it("a key that is not a literal may be 'prefix' (php 8.3: [$k => 'dyn'] with $k = 'prefix' has prefix dyn): unknown", async () => {
    expect(await routes("[$key => 'x']")).toEqual(skipped);
    expect(await routes("[self::PREFIX => 'x', 'as' => 'y.']")).toEqual(skipped);
  });

  it("an array longer than the elements that are read is unknown when no prefix was found in them, and a prefix among them is still read", async () => {
    const keys = (count: number): string => Array.from({ length: count }, (_unused, at) => `'k${String(at)}' => 1`).join(", ");
    expect(await routes(`[${keys(80)}, 'prefix' => 'admin']`)).toEqual(skipped);
    expect(await routes(`[${keys(20)}, 'prefix' => 'admin']`)).toEqual({ endpoints: ["GET /admin/users"], edges: ["GET /admin/users -> App\\Http\\Ctl.index verified"], warned: false });
    expect(await routes(`[${keys(20)}]`)).toEqual({ endpoints: ["GET /users"], edges: ["GET /users -> App\\Http\\Ctl.index verified"], warned: false });
  });

  it("a flood of comments before the prefix key (an element past the scan window) is unknown, with the key really present or really absent", async () => {
    expect(await routes(`[${flood(300)} 'prefix' => 'admin']`)).toEqual(skipped);
    expect(await routes(`['as' => 'x.', ${flood(300)} 'middleware' => 'auth']`)).toEqual(skipped);
    expect(await routes(`[${flood(100)} 'prefix' => 'admin']`)).toEqual({ endpoints: ["GET /admin/users"], edges: ["GET /admin/users -> App\\Http\\Ctl.index verified"], warned: false });
  });

  it("a prefix key that is repeated takes the last value, as php does (php 8.3: ['prefix' => 'a', 'prefix' => 'b'] has prefix b)", async () => {
    expect(await routes("['prefix' => 'a', 'prefix' => 'b']")).toEqual({ endpoints: ["GET /b/users"], edges: ["GET /b/users -> App\\Http\\Ctl.index verified"], warned: false });
  });

  it("a nested group inside a group of unknown prefix stays unknown, and a group after it is read on its own", async () => {
    const response = await php({
      "Ctl.php": CTL,
      "routes/web.php": ROUTES_FILE(
        "Route::group($cfg, function () { Route::group(['prefix' => 'inner'], function () { Route::get('/deep', [\\App\\Http\\Ctl::class, 'index']); }); });\n    Route::group(['prefix' => 'ok'], function () { Route::get('/fine', [\\App\\Http\\Ctl::class, 'index']); });",
      ),
    });
    expect(names(response, "Endpoint")).toEqual(["GET /ok/fine"]);
  });
});

describe("PHP #[Route] methods: a verb list that was not read completely is capped, never ANY as if it were absent", () => {
  const CONTROLLER = (attribute: string): string =>
    `<?php\nnamespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nclass Ctl {\n  ${attribute}\n  public function hello() {}\n}\n`;
  const lines = async (attribute: string): Promise<string[]> => edgeLines(await php({ "src/Controller/Ctl.php": CONTROLLER(attribute) }), "ROUTES_TO");

  it("controls: a literal list gives its verbs, and no methods argument at all is ANY (verified: the route takes any verb)", async () => {
    expect(await lines("#[Route('/x', methods: ['GET', 'POST'])]")).toEqual(["GET /x -> App\\Controller\\Ctl.hello verified", "POST /x -> App\\Controller\\Ctl.hello verified"]);
    expect(await lines("#[Route('/x')]")).toEqual(["ANY /x -> App\\Controller\\Ctl.hello verified"]);
    expect(await lines("#[Route('/x', methods: 'POST')]")).toEqual(["POST /x -> App\\Controller\\Ctl.hello verified"]);
  });

  it("a verb past the scan window is unknown: the route is heuristic, not ANY verified (the route has the verb that was not read)", async () => {
    expect(await lines(`#[Route('/x', methods: [${flood(300)} 'POST'])]`)).toEqual(["ANY /x -> App\\Controller\\Ctl.hello heuristic"]);
    // The same list without the flood is read.
    expect(await lines(`#[Route('/x', methods: [${flood(10)} 'POST'])]`)).toEqual(["POST /x -> App\\Controller\\Ctl.hello verified"]);
  });

  it("an attribute with more arguments than are read may hold methods or path past them: the verb is unknown, or the route is skipped", async () => {
    const filler = Array.from({ length: 20 }, (_unused, at) => `a${String(at)}: 1`).join(", ");
    expect(await lines(`#[Route('/x', ${filler}, methods: ['POST'])]`)).toEqual(["ANY /x -> App\\Controller\\Ctl.hello heuristic"]);
    const response = await php({ "src/Controller/Ctl.php": CONTROLLER(`#[Route(${filler}, path: '/late')]`) });
    expect(names(response, "Endpoint")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("path is not known"))).toBe(true);
  });

  it("a constant, a spread element and more verbs than are read are unknown as well", async () => {
    expect(await lines("#[Route('/x', methods: self::VERBS)]")).toEqual(["ANY /x -> App\\Controller\\Ctl.hello heuristic"]);
    expect(await lines("#[Route('/x', methods: [...self::VERBS])]")).toEqual(["ANY /x -> App\\Controller\\Ctl.hello heuristic"]);
    expect(await lines("#[Route('/x', methods: ['GET', Request::METHOD_POST])]")).toEqual(["ANY /x -> App\\Controller\\Ctl.hello heuristic"]);
    const many = Array.from({ length: 40 }, (_unused, at) => `'V${String(at)}'`).join(", ");
    expect(await lines(`#[Route('/x', methods: [${many}])]`)).toEqual(["ANY /x -> App\\Controller\\Ctl.hello heuristic"]);
  });
});

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});
const kt = (...parts: readonly string[]) => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: `${parts.join("\n")}\n` }]);
const calls = async (response: ReturnType<typeof kt>, caller: string): Promise<string[]> =>
  kotlinEdges(await response, "CALLS").map((line) => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "")).filter((line) => line.startsWith(`Method:${caller} ->`)).sort();
const annotations = (count: number): { declarations: string; use: string } => ({
  declarations: Array.from({ length: count }, (_unused, at) => `annotation class A${String(at)}`).join("\n"),
  use: Array.from({ length: count }, (_unused, at) => `@A${String(at)}`).join(" "),
});

describe("Kotlin modifiers: a list longer than the one that is read is unknown, whatever the modifier is", () => {
  const dataClass = async (count: number): Promise<string[]> => {
    const { declarations, use } = annotations(count);
    return calls(kt("package p", declarations, "open class Base {", "  override fun toString(): String = \"base\"", "}", `${use}\ndata class D(val a: Int) : Base() {`, "  fun y() = toString()", "}"), "p.D.y");
  };
  const innerClass = async (count: number): Promise<string[]> => {
    const { declarations, use } = annotations(count);
    return calls(kt("package p", declarations, "fun f() {}", "class Outer {", "  fun f() {}", `  ${use}`, "  inner class In {", "    fun g() = f()", "  }", "}"), "p.Outer.In.g");
  };

  it("controls: the data modifier among 15 annotations makes the generated toString the callee (heuristic: Base.toString is the rival)", async () => {
    expect(await dataClass(15)).toEqual(["Method:p.D.y -> Method:p.Base.toString [heuristic]"]);
    expect(await innerClass(15)).toEqual(["Method:p.Outer.In.g -> Method:p.Outer.f [verified]"]);
  });

  it("16, 17 and 40 annotations before data or inner are read as completely as 15 (the modifier is found past the 16th child)", async () => {
    for (const count of [16, 17, 40]) {
      expect(await dataClass(count), `data, ${String(count)} annotations`).toEqual(["Method:p.D.y -> Method:p.Base.toString [heuristic]"]);
      expect(await innerClass(count), `inner, ${String(count)} annotations`).toEqual(["Method:p.Outer.In.g -> Method:p.Outer.f [verified]"]);
    }
  });

  it("520 annotations (more children than the reader keeps) before data or inner: the modifier is unknown, so the call is not verified to the declaration that is read", async () => {
    expect((await dataClass(520)).every((line) => !line.endsWith("[verified]"))).toBe(true);
    expect((await innerClass(520)).every((line) => !line.endsWith("[verified]"))).toBe(true);
  });
});

describe("Kotlin vararg: a modifier list longer than the one that is read is unknown, never a guessed vararg", () => {
  const callOf = async (count: number): Promise<string[]> => {
    const { declarations, use } = annotations(count);
    return calls(kt("package p", declarations, "fun f() {}", "class C {", `  fun f(${use} x: Int) {}`, "  fun g() = f()", "}"), "p.C.g");
  };

  it("controls: 500 annotations on a plain parameter leave it non-variadic, so the call binds the top-level f (kotlinc: f(Int) is not applicable to f())", async () => {
    expect(await callOf(500)).toEqual(["Method:p.C.g -> Function:p.f [verified]"]);
  });

  it("520 annotations on the parameter: the list is unread, so the call is not verified to the member (it is not applicable to f(): the top-level f is the callee)", async () => {
    const lines = await callOf(520);
    expect(lines.every((line) => !line.endsWith("[verified]"))).toBe(true);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("a real vararg after 520 annotations is not told from a plain parameter either: both are heuristic", async () => {
    const { declarations, use } = annotations(520);
    const lines = await calls(kt("package p", declarations, "fun f() {}", "class C {", `  fun f(${use} vararg x: Int) {}`, "  fun g() = f()", "}"), "p.C.g");
    expect(lines.every((line) => !line.endsWith("[verified]"))).toBe(true);
  });
});

describe("Kotlin: children past the window of comments are unknown, not absent", () => {
  const comments = (count: number, piece = "/* c */"): string => piece.repeat(count);
  const argsCase = (count: number): Promise<string[]> =>
    calls(kt("package p", "fun f(a: Int, b: Int) {}", "class C {", "  fun f() {}", "  fun g() {", `    f(${comments(count)} 1, 2)`, "  }", "}"), "p.C.g");
  const supertypeCase = (count: number): Promise<string[]> =>
    calls(kt("package p", "interface I", "fun f() {}", "open class Base {", "  fun f() {}", "}", "class C : I,", `${"// note\n".repeat(count)}  Base() {`, "  fun g() = f()", "}"), "p.C.g");

  it("controls: with 300 comments before the last argument or the last supertype, both are read", async () => {
    expect(await argsCase(300)).toEqual(["Method:p.C.g -> Function:p.f [verified]"]);
    expect(await supertypeCase(300)).toEqual(["Method:p.C.g -> Method:p.Base.f [verified]"]);
  });

  it("800 comments before the last argument: the argument count is unknown, so the call is not verified (kotlinc: f(1, 2) is the top-level f)", async () => {
    const lines = await argsCase(800);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("800 comments between two supertypes: the supertype list is unknown, so the inherited member is not told from the top-level function (kotlinc: Base.f binds first)", async () => {
    const lines = await supertypeCase(800);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("800 comments between the colon and the first supertype: the list is not found in the window, and that is unknown as well", async () => {
    const lines = await calls(kt("package p", "fun f() {}", "open class Base {", "  fun f() {}", "}", "class C :", `${"// note\n".repeat(800)}  Base() {`, "  fun g() = f()", "}"), "p.C.g");
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => !line.endsWith("[verified]"))).toBe(true);
  });
});

describe("Annotations past the ones that are read: unknown, never absent (the route or the test they would give is not told from the file having none)", () => {
  const count = 70;
  it("Java: 70 annotations before @RestController leave the file unread, so its call is not verified (10 annotations are read: the route and a verified call)", async () => {
    const source = (many: number): string => {
      const declared = Array.from({ length: many }, (_unused, at) => `@interface A${String(at)} {}`).join("\n");
      const used = Array.from({ length: many }, (_unused, at) => `@A${String(at)}`).join(" ");
      return `package p;\nimport org.springframework.web.bind.annotation.*;\n${declared}\n${used}\n@RestController\nclass C {\n  @GetMapping("/x")\n  void h() {}\n  void g() { h(); }\n}\n`;
    };
    const control = await analyzeJava([{ path: "p/C.java", content: source(10) }]);
    expect(javaNames(control, "Endpoint")).toEqual(["GET /x"]);
    expect(javaEdges(control, "CALLS")).toContain("p.C.g -> p.C.h verified");
    const flooded = await analyzeJava([{ path: "p/C.java", content: source(count) }]);
    expect(javaEdges(flooded, "CALLS").filter((line) => line.endsWith("verified"))).toEqual([]);
  });

  it("PHP: 40 attributes before #[Route] leave the file unread: its call is not verified (3 attributes are read)", async () => {
    const source = (many: number): string => {
      const used = Array.from({ length: many }, (_unused, at) => `#[A${String(at)}]`).join("\n  ");
      return `<?php\nnamespace App;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nclass Ctl {\n  ${used}\n  #[Route('/x')]\n  public function hello() { $this->other(); }\n  public function other() {}\n}\n`;
    };
    const control = await php({ "src/Controller/Ctl.php": source(3) });
    expect(names(control, "Endpoint")).toEqual(["ANY /x"]);
    expect(edgeLines(control, "CALLS")).toEqual(["App\\Ctl.hello -> App\\Ctl.other verified"]);
    const flooded = await php({ "src/Controller/Ctl.php": source(40) });
    expect(edgeLines(flooded, "CALLS").filter((line) => line.endsWith("verified"))).toEqual([]);
  });

  it("Kotlin: 100 annotations before @GetMapping are all read (the route is found, not lost past 64)", async () => {
    const many = Array.from({ length: 100 }, (_unused, at) => `@A${String(at)}`).join(" ");
    const declared = Array.from({ length: 100 }, (_unused, at) => `annotation class A${String(at)}`).join("\n");
    const response = await kt("package p", "import org.springframework.web.bind.annotation.*", declared, "@RestController", "class C {", `  ${many}`, "  @GetMapping(\"/x\")", "  fun h() {}", "}");
    expect(kotlinNames(response, "Endpoint")).toEqual(["GET /x"]);
  });
});
