/**
 * A written name is resolved by the rules of its language before it is compared with the class a framework expects. The comparison is never made on the spelling alone.
 *
 * PHP (manual, Language reference, Namespaces, Name resolution rules): a qualified name (`A\B`, no leading backslash) whose first segment is not imported is prefixed with the
 * current namespace, so `Symfony\Component\Routing\Attribute\Route` written in `namespace App;` is `App\Symfony\Component\Routing\Attribute\Route`. It is the framework class only when
 * the file has no namespace, when an import makes its first segment the framework's, or when the namespace itself supplies the prefix. The three callers of `identify()` are the
 * `Route` facade (Laravel), the `#[Route]` attribute (Symfony) and the `#[Test]` attribute (PHPUnit); each one is tested here, and `php 8.3` printed the resolved names in the comments.
 *
 * Java (JLS 6.5.2, 6.4.2): the first identifier of a qualified name is a TypeName when a type of that name is in scope, so `org.springframework...GetMapping` is a member of a type named
 * `org`, not a package-qualified name, when such a type is in scope. Kotlin (specification, Scopes and identifiers, Linked scopes): the first segment of a qualified name is looked up
 * as a classifier before a package. Both are capped: the route or test is `heuristic` when a type of that head name is declared in the file, imported, or declared in the package.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines, names } from "./fixtures/php/harness.js";
import { KotlinSession } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const php = (files: Record<string, string>) => analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content })));

const CONTROLLER = (attribute: string, namespace = "App\\Controller"): string =>
  `<?php\nnamespace ${namespace};\nclass Ctl {\n  ${attribute}\n  public function hello() {}\n}\n`;
const ROUTES = (body: string, namespace = "App\\Routes"): string => `<?php\n${namespace === "" ? "" : `namespace ${namespace};\n`}${body}\n`;

describe("PHP facade written as a qualified name: Namespace\\written unless an import or the namespace says otherwise (manual, Namespaces, Name resolution rules)", () => {
  const CTL = CONTROLLER("", "App\\Controller").replace("  \n", "");
  const get = (scope: string): string => `${scope}::get('/home', [\\App\\Controller\\Ctl::class, 'hello']);`;

  it("a qualified facade name in a namespaced file is App\\Routes\\Illuminate\\...: no Laravel route (php 8.3: Class \"App\\Routes\\Illuminate\\Support\\Facades\\Route\" not found)", async () => {
    const response = await php({ "Ctl.php": CTL, "web.php": ROUTES(get("Illuminate\\Support\\Facades\\Route")) });
    expect(names(response, "Endpoint")).toEqual([]);
    expect(edgeLines(response, "ROUTES_TO")).toEqual([]);
  });

  it("control: the same name in a file without a namespace is the facade (verified)", async () => {
    const response = await php({ "Ctl.php": CTL, "web.php": ROUTES(get("Illuminate\\Support\\Facades\\Route"), "") });
    expect(edgeLines(response, "ROUTES_TO")).toEqual(["GET /home -> App\\Controller\\Ctl.hello verified"]);
  });

  it("control: a leading backslash is absolute in a namespaced file", async () => {
    const response = await php({ "Ctl.php": CTL, "web.php": ROUTES(get("\\Illuminate\\Support\\Facades\\Route")) });
    expect(edgeLines(response, "ROUTES_TO")).toEqual(["GET /home -> App\\Controller\\Ctl.hello verified"]);
  });

  it("control: an import of the class, or of a namespace that holds it (with or without an alias), makes the written name the facade", async () => {
    const imported = await php({ "Ctl.php": CTL, "web.php": ROUTES(`use Illuminate\\Support\\Facades\\Route;\n${get("Route")}`) });
    expect(edgeLines(imported, "ROUTES_TO")).toEqual(["GET /home -> App\\Controller\\Ctl.hello verified"]);
    const viaNamespace = await php({ "Ctl.php": CTL, "web.php": ROUTES(`use Illuminate\\Support;\n${get("Support\\Facades\\Route")}`) });
    expect(edgeLines(viaNamespace, "ROUTES_TO")).toEqual(["GET /home -> App\\Controller\\Ctl.hello verified"]);
    const aliased = await php({ "Ctl.php": CTL, "web.php": ROUTES(`use Illuminate\\Support\\Facades as F;\n${get("F\\Route")}`) });
    expect(edgeLines(aliased, "ROUTES_TO")).toEqual(["GET /home -> App\\Controller\\Ctl.hello verified"]);
  });

  it("control: the namespace supplies the prefix, so Facades\\Route written in namespace Illuminate\\Support is the facade (php 8.3: Illuminate\\Support\\Facades\\Route)", async () => {
    const response = await php({ "Ctl.php": CTL, "web.php": ROUTES(get("Facades\\Route"), "Illuminate\\Support") });
    expect(edgeLines(response, "ROUTES_TO")).toEqual(["GET /home -> App\\Controller\\Ctl.hello verified"]);
  });

  it("an unqualified Route in a namespaced file without an import is Namespace\\Route, not the facade: no route (the global alias is no name of a namespaced file)", async () => {
    const response = await php({ "Ctl.php": CTL, "web.php": ROUTES(get("Route")) });
    expect(edgeLines(response, "ROUTES_TO")).toEqual([]);
    expect(names(response, "Endpoint")).toEqual([]);
  });

  it("the global alias \\Route is the facade in any file, heuristic: the alias is the framework's and a file may rebind it", async () => {
    const response = await php({ "Ctl.php": CTL, "web.php": ROUTES(get("\\Route")) });
    expect(edgeLines(response, "ROUTES_TO")).toEqual(["GET /home -> App\\Controller\\Ctl.hello heuristic"]);
  });

  it("a qualified name that starts with an import of another class is that class's path, never the facade", async () => {
    const response = await php({ "Ctl.php": CTL, "web.php": ROUTES(`use Other\\Support;\n${get("Support\\Facades\\Route")}`) });
    expect(names(response, "Endpoint")).toEqual([]);
  });
});

describe("PHP #[Route] attribute (Symfony) written as a qualified name", () => {
  const SYMFONY = "Symfony\\Component\\Routing\\Attribute\\Route";
  const attribute = (written: string): string => `#[${written}('/hello', methods: ['GET'])]`;

  it("a qualified name in a namespaced file is App\\Controller\\Symfony\\...: no route (php 8.3: getAttributes(Route::class) is empty)", async () => {
    const response = await php({ "src/Controller/Ctl.php": CONTROLLER(attribute(SYMFONY)) });
    expect(names(response, "Endpoint")).toEqual([]);
    expect(edgeLines(response, "ROUTES_TO")).toEqual([]);
  });

  it("control: no namespace, a leading backslash, an import and an alias all name the attribute class", async () => {
    const cases: Array<[string, string]> = [
      [`<?php\nclass Ctl {\n  ${attribute(SYMFONY)}\n  public function hello() {}\n}\n`, "Ctl.hello"],
      [CONTROLLER(attribute(`\\${SYMFONY}`)), "App\\Controller\\Ctl.hello"],
      [CONTROLLER(attribute("Route")).replace("class Ctl", `use ${SYMFONY};\nclass Ctl`), "App\\Controller\\Ctl.hello"],
      [CONTROLLER(attribute("R\\Route")).replace("class Ctl", "use Symfony\\Component\\Routing\\Attribute as R;\nclass Ctl"), "App\\Controller\\Ctl.hello"],
    ];
    for (const [source, handler] of cases) {
      expect(edgeLines(await php({ "src/Controller/Ctl.php": source }), "ROUTES_TO")).toEqual([`GET /hello -> ${handler} verified`]);
    }
  });

  it("an unqualified Route without an import in a namespaced file is App\\Controller\\Route, which is no Symfony class: no route (SYM-ID-06)", async () => {
    const response = await php({ "src/Controller/Ctl.php": CONTROLLER(attribute("Route")) });
    expect(names(response, "Endpoint")).toEqual([]);
    expect(edgeLines(response, "ROUTES_TO")).toEqual([]);
  });
});

describe("PHP #[Test] attribute (PHPUnit) written as a qualified name", () => {
  const test = (attribute: string, namespace = "Tests"): string =>
    `<?php\n${namespace === "" ? "" : `namespace ${namespace};\n`}class FooTest extends \\PHPUnit\\Framework\\TestCase {\n  ${attribute}\n  public function checks() {}\n}\n`;
  const tests = (response: Awaited<ReturnType<typeof php>>): string[] => response.nodes.filter((entry) => entry.kind === "Test").map((entry) => entry.qualifiedName);

  it("a qualified attribute name in a namespaced file is Tests\\PHPUnit\\...: the method is no test", async () => {
    const response = await php({ "FooTest.php": test("#[PHPUnit\\Framework\\Attributes\\Test]") });
    expect(tests(response)).toEqual([]);
  });

  it("control: no namespace, a leading backslash and an import all name the attribute class (verified)", async () => {
    for (const source of [
      test("#[PHPUnit\\Framework\\Attributes\\Test]", ""),
      test("#[\\PHPUnit\\Framework\\Attributes\\Test]"),
      test("#[Test]").replace("class FooTest", "use PHPUnit\\Framework\\Attributes\\Test;\nclass FooTest"),
    ]) {
      expect(tests(await php({ "FooTest.php": source }))).toEqual([source.includes("namespace") ? "Tests\\FooTest.checks" : "FooTest.checks"]);
    }
  });
});

describe("Java: a qualified annotation name whose head is a type in scope is not a package-qualified name (JLS 6.5.2, 6.4.2)", () => {
  const SPRING = "org.springframework.web.bind.annotation";
  const controller = (extra: string, annotation = `@${SPRING}.GetMapping("/x")`): Record<string, string> => ({
    "p/C.java": `package p;\n${extra}@${SPRING}.RestController\nclass C {\n  ${annotation}\n  String m() { return ""; }\n}\n`,
  });
  const routes = async (files: Record<string, string>): Promise<string[]> => {
    const response = await analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
    return response.nodes.filter((entry) => entry.kind === "Endpoint").map((entry) => entry.qualifiedName);
  };
  const classifications = async (files: Record<string, string>): Promise<string[]> => {
    const response = await analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
    return response.edges.filter((edge) => edge.kind === "ROUTES_TO").map((edge) => edge.resolution);
  };

  it("control: the fully qualified Spring annotation is verified", async () => {
    expect(await routes(controller(""))).toEqual(["GET /x"]);
    expect(await classifications(controller(""))).toEqual(["verified"]);
  });

  it("a type named org in the package makes org.springframework... a member path of that type: the route is not verified", async () => {
    expect(await classifications({ ...controller(""), "p/org.java": "package p;\nclass org {}\n" })).toEqual(["heuristic"]);
  });

  it("a type named org declared in the same file, or imported by a single-type import, does the same", async () => {
    expect(await classifications(controller("class org {}\n"))).toEqual(["heuristic"]);
    expect(await classifications({ ...controller("import q.org;\n"), "q/org.java": "package q;\npublic class org {}\n" })).toEqual(["heuristic"]);
  });
});

describe("Java: the same head rule for JAX-RS (`javax.ws.rs`) and for JUnit (`org.junit`) annotation names", () => {
  const resource = (extra: string): Record<string, string> => ({
    "p/R.java": `package p;\n${extra}@javax.ws.rs.Path("/r")\nclass R {\n  @javax.ws.rs.GET\n  public String get() { return ""; }\n}\n`,
  });
  const verdict = async (files: Record<string, string>, edge: string): Promise<string[]> =>
    (await analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })))).edges.filter((entry) => entry.kind === edge).map((entry) => entry.resolution);
  const test = (extra: string): Record<string, string> => ({
    "p/CTest.java": `package p;\n${extra}class CTest {\n  @org.junit.jupiter.api.Test\n  void checks() { new Prod().run(); }\n}\n`,
    "p/Prod.java": "package p;\nclass Prod {\n  void run() { }\n}\n",
  });

  it("controls: the fully qualified JAX-RS and JUnit annotations are verified", async () => {
    expect(await verdict(resource(""), "ROUTES_TO")).toEqual(["verified"]);
    expect(await verdict(test(""), "TESTS")).toEqual(["verified"]);
  });

  it("a type named javax (or org) in scope makes the name a member path of that type: not verified", async () => {
    expect(await verdict({ ...resource(""), "p/javax.java": "package p;\nclass javax {}\n" }, "ROUTES_TO")).toEqual(["heuristic"]);
    expect(await verdict(resource("class javax {}\n"), "ROUTES_TO")).toEqual(["heuristic"]);
    expect(await verdict({ ...test(""), "p/org.java": "package p;\nclass org {}\n" }, "TESTS")).toEqual(["heuristic"]);
    expect(await verdict(test("class org {}\n"), "TESTS")).toEqual(["heuristic"]);
  });
});

describe("Kotlin: the first segment of a qualified annotation name is a classifier before it is a package (Kotlin specification, Scopes and identifiers)", () => {
  const SPRING = "org.springframework.web.bind.annotation";
  const files = (extra: Record<string, string>): Record<string, string> => ({
    "p/C.kt": `package p\n\n@${SPRING}.RestController\nclass C {\n  @${SPRING}.GetMapping("/x")\n  fun m(): String = ""\n}\n`,
    ...extra,
  });
  const routes = async (input: Record<string, string>): Promise<string[]> => {
    const response = await kotlin.analyze(Object.entries(input).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })));
    return response.edges.filter((edge) => edge.kind === "ROUTES_TO").map((edge) => edge.resolution);
  };

  it("control: the fully qualified Spring annotation is verified", async () => {
    expect(await routes(files({}))).toEqual(["verified"]);
  });

  it("a classifier named org in the package makes the name a path of that classifier: the route is not verified", async () => {
    expect(await routes(files({ "p/Org.kt": "package p\n\nclass org\n" }))).toEqual(["heuristic"]);
  });

  it("the same for a JUnit annotation: a classifier named org in the package makes the test edge heuristic", async () => {
    const test: Record<string, string> = {
      "p/CTest.kt": "package p\n\nclass CTest {\n  @org.junit.jupiter.api.Test\n  fun checks() {\n    Prod().run()\n  }\n}\n",
      "p/Prod.kt": "package p\n\nclass Prod {\n  fun run() {}\n}\n",
    };
    // The test reaches the class `Prod` (its constructor call is verified) and its method `run` (heuristic: the receiver type comes from a declaration).
    const verdict = async (input: Record<string, string>): Promise<string[]> =>
      (await kotlin.analyze(Object.entries(input).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content }))))
        .edges.filter((edge) => edge.kind === "TESTS" && edge.to.qualifiedName === "p.Prod")
        .map((edge) => edge.resolution);
    expect(await verdict(test)).toEqual(["verified"]);
    expect(await verdict({ ...test, "p/Org.kt": "package p\n\nclass org\n" })).toEqual(["heuristic"]);
  });
});
