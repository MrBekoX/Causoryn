/**
 * The arguments and the array items of a mapping annotation are read up to a bound, and what stands past the bound is unknown, never absent and never a shorter list. A route whose
 * path or request method may be written past the bound is not emitted (a warning says so), instead of being emitted at the path "" or with every method.
 *
 * Java (JLS 9.7.1, annotations): an annotation of an annotation type with many elements may name them in any order, so `path` may stand after any number of other pairs. The user-declared
 * annotation types below make the rows valid Java (javac 17 `--release 17` accepts them); the worker reads the framework annotation by its name. Kotlin (Kotlin specification, Annotations;
 * not checked with kotlinc): an annotation class with many parameters, and a collection literal `[...]` or `arrayOf(...)` argument with many items.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, names as javaNames } from "./fixtures/java/harness.js";
import { KotlinSession, names as kotlinNames } from "./fixtures/kotlin/session.js";
import { analyzePhp, edgeLines as phpEdges, names } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const filler = (count: number, separator = ", "): string => Array.from({ length: count }, (_unused, at) => `x${String(at)} = ${String(at)}`).join(separator);

describe("Java: the pairs of an annotation past the ones that are read are unknown", () => {
  const SPRING = "org.springframework.web.bind.annotation";
  /** The annotation type is declared in the request under its framework name (valid Java: javac 17 accepts the two files), with `pairs` elements that the use names before `path`. */
  const files = (pairs: number, annotation = "RequestMapping", element = "path"): { path: string; content: string }[] => {
    const elements = Array.from({ length: pairs }, (_unused, at) => `int x${String(at)}() default 0;`).join(" ");
    const written = pairs === 0 ? "" : `${filler(pairs)}, `;
    return [
      { path: `${SPRING.replaceAll(".", "/")}/RestController.java`, content: `package ${SPRING};\npublic @interface RestController { }\n` },
      { path: `${SPRING.replaceAll(".", "/")}/${annotation}.java`, content: `package ${SPRING};\npublic @interface ${annotation} { ${elements} String ${element}() default ""; }\n` },
      { path: "p/C.java", content: `package p;\nimport ${SPRING}.${annotation};\nimport ${SPRING}.RestController;\n@RestController\nclass C {\n  @${annotation}(${written}${element} = "/x")\n  void h() {}\n}\n` },
    ];
  };
  const endpoints = async (pairs: number, annotation?: string, element?: string): Promise<string[]> => javaNames(await analyzeJava(files(pairs, annotation, element)), "Endpoint");

  it("controls: the path is read after 5 and after 60 other pairs", async () => {
    expect(await endpoints(5)).toEqual(["ANY /x"]);
    expect(await endpoints(60)).toEqual(["ANY /x"]);
  });

  it("70 and 300 other pairs before the path: the route is not emitted (never the route at the path of no argument)", async () => {
    expect(await endpoints(70)).toEqual([]);
    expect(await endpoints(300)).toEqual([]);
  });

  it("the same for the value of a GetMapping", async () => {
    expect(await endpoints(5, "GetMapping", "value")).toEqual(["GET /x"]);
    expect(await endpoints(70, "GetMapping", "value")).toEqual([]);
  });
});

describe("Kotlin: the arguments of an annotation past the ones that are read are unknown", () => {
  const SPRING = "org.springframework.web.bind.annotation";
  const files = (parameters: number): { path: string; content: string }[] => {
    const declared = Array.from({ length: parameters }, (_unused, at) => `val x${String(at)}: Int = 0`).join(", ");
    return [
      { path: "src/main/kotlin/spring/RestController.kt", content: `package ${SPRING}\nannotation class RestController\n` },
      { path: "src/main/kotlin/spring/RequestMapping.kt", content: `package ${SPRING}\nannotation class RequestMapping(${parameters === 0 ? "" : `${declared}, `}val path: Array<String> = [])\n` },
      { path: "src/main/kotlin/p/A.kt", content: `package p\nimport ${SPRING}.RequestMapping\nimport ${SPRING}.RestController\n@RestController\nclass C {\n  @RequestMapping(${parameters === 0 ? "" : `${filler(parameters)}, `}path = ["/x"])\n  fun h() {}\n}\n` },
    ];
  };
  const endpoints = async (parameters: number): Promise<string[]> => kotlinNames(await kotlin.analyze(files(parameters)), "Endpoint");

  it("controls: the path is read after 5 and after 60 other arguments", async () => {
    expect(await endpoints(5)).toEqual(["ANY /x"]);
    expect(await endpoints(60)).toEqual(["ANY /x"]);
  });

  it("70 and 300 other arguments before the path: the route is not emitted", async () => {
    expect(await endpoints(70)).toEqual([]);
    expect(await endpoints(300)).toEqual([]);
  });
});

describe("An array of paths longer than the items that are read is unknown, not a shorter list (a route at each path that was read, none at the others)", () => {
  const SPRING = "import org.springframework.web.bind.annotation.*";
  const paths = (count: number): string => Array.from({ length: count }, (_unused, at) => `"/p${String(at)}"`).join(", ");
  const ktEndpoints = async (written: string): Promise<string[]> =>
    kotlinNames(await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: `package p\n${SPRING}\n@RestController\nclass C {\n  @GetMapping(path = ${written})\n  fun h() {}\n}\n` }]), "Endpoint");
  const javaEndpoints = async (count: number): Promise<string[]> =>
    javaNames(await analyzeJava([{ path: "p/C.java", content: `package p;\n${SPRING.replace(".*", ".*;")}\n@RestController\nclass C {\n  @GetMapping(path = {${paths(count)}})\n  void h() {}\n}\n` }]), "Endpoint");

  it("Kotlin collection literal: 60 items give 60 routes, 70 and 100 items give none (not the 64 or the 32 that fit the bound)", async () => {
    expect(await ktEndpoints(`[${paths(60)}]`)).toHaveLength(60);
    expect(await ktEndpoints(`[${paths(70)}]`)).toEqual([]);
    expect(await ktEndpoints(`[${paths(100)}]`)).toEqual([]);
  });

  it("Kotlin arrayOf: the same", async () => {
    expect(await ktEndpoints(`arrayOf(${paths(60)})`)).toHaveLength(60);
    expect(await ktEndpoints(`arrayOf(${paths(70)})`)).toEqual([]);
    expect(await ktEndpoints(`arrayOf(${paths(100)})`)).toEqual([]);
  });

  it("Java array initializer (control, already unknown past its bound): 20 items give 20 routes, 100 give none", async () => {
    expect(await javaEndpoints(20)).toHaveLength(20);
    expect(await javaEndpoints(100)).toEqual([]);
  });
});

describe("PHP: a doc comment longer than the one that is read may hold `@test`: unknown, not \"no marker\"", () => {
  const files = (padding: number, marker = "@test"): { path: string; content: string }[] => [
    { path: "Prod.php", content: "<?php\nnamespace App;\nclass Prod {\n  public function run() {}\n}\n" },
    { path: "ProdTest.php", content: `<?php\nnamespace App;\nuse PHPUnit\\Framework\\TestCase;\nclass ProdTest extends TestCase {\n  /**\n   * ${"x".repeat(padding)}\n   * ${marker}\n   */\n  public function checks() { (new Prod())->run(); }\n}\n` },
  ];
  const tests = async (padding: number): Promise<string[]> => phpEdges(await analyzePhp(files(padding)), "TESTS").filter((line) => line.includes("ProdTest.checks"));

  it("control: a short doc with @test marks the method as a test (heuristic: a docblock marker)", async () => {
    expect(await tests(10)).toEqual(["App\\ProdTest.checks -> App\\Prod heuristic"]);
    expect(await tests(99_000)).toEqual(["App\\ProdTest.checks -> App\\Prod heuristic"]);
  });

  it("a doc of 100 100 characters is not read to its end: the method may be a test, so it is one at the heuristic level (never no marker)", async () => {
    expect(await tests(100_100)).toEqual(["App\\ProdTest.checks -> App\\Prod heuristic"]);
  });

  it("and a doc of that length without @test is a method that may be a test too (the marker may stand past the part that is read)", async () => {
    const response = await analyzePhp(files(100_100, "text"));
    expect(phpEdges(response, "TESTS").filter((line) => line.includes("ProdTest.checks"))).toEqual(["App\\ProdTest.checks -> App\\Prod heuristic"]);
  });
});

describe("PHP Route chain: a chain longer than the links that are followed is a route that was not read, said with a warning, never silently absent", () => {
  const ROUTES = (modifiers: number): string => {
    const chain = Array.from({ length: modifiers }, (_unused, at) => `->prefix('m${String(at)}')`).join("");
    return `<?php\nnamespace App\\Providers;\nuse Illuminate\\Support\\Facades\\Route;\nclass P {\n  public function boot() {\n    Route::prefix('a')${chain}->get('/users', [\\App\\Http\\Ctl::class, 'index']);\n  }\n}\n`;
  };
  const CTL = "<?php\nnamespace App\\Http;\nclass Ctl {\n  public function index() {}\n}\n";
  const run = async (modifiers: number): Promise<{ routes: string[]; warnings: string[] }> => {
    const response = await analyzePhp([{ path: "P.php", content: ROUTES(modifiers) }, { path: "Ctl.php", content: CTL }]);
    return { routes: names(response, "Endpoint"), warnings: response.warnings.filter((warning) => warning.includes("route")) };
  };

  it("control: a chain of 10 modifiers is read (the prefixes are joined)", async () => {
    const { routes, warnings } = await run(10);
    expect(routes).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("a chain of 40 modifiers gives no route and says why", async () => {
    const { routes, warnings } = await run(40);
    expect(routes).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining("more than 32 links")]);
  });
});
