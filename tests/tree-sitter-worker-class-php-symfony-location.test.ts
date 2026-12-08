/**
 * Where a Symfony route class stands decides whether the routing config loads it. The request holds PHP files only, so `config/routes.yaml` is never visible; the stock config of
 * Symfony 6.4, 7.4 and 8 (`controllers: resource: { path: ../src/Controller/, namespace: App\Controller }, type: attribute`, and for 7.4 and later `resource: routing.controllers`)
 * loads `src/Controller/` in every supported version and nothing else for sure:
 * - a class under `src/Controller/` of the workspace root has verified routes;
 * - a class elsewhere under `src/` is loaded by the 7.4 and later service loader but not by the 6.4 directory loader: `heuristic`, with a reason that names the routing config;
 * - a class outside `src/` (a fixture of the tests, a bundle) is loaded by no stock config: `heuristic`, with a reason that names the routing config;
 * - a PHP routing config in the request (`config/routes.php`) has imports that are not read: every Symfony route of the request is `heuristic`, inherited ones too.
 */
import { describe, expect, it } from "vitest";
import { OUTSIDE_SRC_REASON, PHP_CONFIG_REASON, SRC_ELSEWHERE_REASON } from "../adapters/jvm-php/src/worker/common/symfony-paths.js";
import { analyzePhpWithOutlines, type PhpFile } from "./fixtures/php/harness.js";

const controller = (path: string, namespace: string, name: string, route = "/x"): PhpFile => ({
  path,
  content: `<?php\nnamespace ${namespace};\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nclass ${name}\n{\n    #[Route('${route}', name: '${name}')]\n    public function index() {}\n}\n`,
});

interface Seen {
  readonly lines: string[];
  readonly doubts: string[];
}

async function read(files: readonly PhpFile[]): Promise<Seen> {
  const { response } = await analyzePhpWithOutlines(files);
  const edges = response.edges.filter((edge) => edge.kind === "ROUTES_TO");
  return {
    lines: edges.map((edge) => `${edge.from.qualifiedName} ${edge.resolution}`).sort(),
    doubts: edges.flatMap((edge) => (edge.ambiguity === undefined ? [] : [edge.ambiguity.reason])),
  };
}

describe("Symfony route classes and the directory the routing config loads", () => {
  it("a class under src/Controller, at any depth, has verified routes", async () => {
    const found = await read([controller("src/Controller/BlogController.php", "App\\Controller", "BlogController", "/blog"), controller("src/Controller/Admin/UserController.php", "App\\Controller\\Admin", "UserController", "/users")]);
    expect(found.lines).toEqual(["ANY /blog verified", "ANY /users verified"]);
  });

  it("a class elsewhere under src/ is heuristic, and the reason names the routing config", async () => {
    const found = await read([controller("src/Api/StatusController.php", "App\\Api", "StatusController", "/api/status")]);
    expect(found.lines).toEqual(["ANY /api/status heuristic"]);
    expect(found.doubts).toEqual([SRC_ELSEWHERE_REASON]);
    expect(SRC_ELSEWHERE_REASON).toContain("config/routes.yaml");
  });

  it("a class outside src/ (a fixture of the tests, a project in a subdirectory) is heuristic, and the reason names the routing config", async () => {
    const found = await read([controller("tests/Fixtures/Controller/DummyController.php", "App\\Tests\\Fixtures\\Controller", "DummyController", "/dummy"), controller("backend/src/Controller/BlogController.php", "App\\Controller", "BlogController", "/blog")]);
    expect(found.lines).toEqual(["ANY /blog heuristic", "ANY /dummy heuristic"]);
    expect(found.doubts).toEqual([OUTSIDE_SRC_REASON, OUTSIDE_SRC_REASON]);
    expect(OUTSIDE_SRC_REASON).toContain("config/routes.yaml");
  });

  it("the routes that a class inherits are placed by the directory of the class that inherits them", async () => {
    const base: PhpFile = {
      path: "src/Controller/BaseController.php",
      content: "<?php\nnamespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nabstract class BaseController\n{\n    #[Route('/shared', name: 'shared')]\n    public function shared() {}\n}\n",
    };
    const child = (path: string, namespace: string): PhpFile => ({ path, content: `<?php\nnamespace ${namespace};\nuse App\\Controller\\BaseController;\nclass ChildController extends BaseController {}\n` });
    const inside = await read([base, child("src/Controller/ChildController.php", "App\\Controller")]);
    expect(inside.lines).toEqual(["ANY /shared verified"]);
    const outside = await read([base, child("src/Api/ChildController.php", "App\\Api")]);
    expect(outside.lines).toEqual(["ANY /shared heuristic"]);
    expect(outside.doubts).toEqual([SRC_ELSEWHERE_REASON]);
  });

  it("a PHP routing config in the request makes every Symfony route heuristic, the inherited ones too, because its imports are not read", async () => {
    const config: PhpFile = { path: "config/routes.php", content: "<?php\nuse Symfony\\Component\\Routing\\Loader\\Configurator\\RoutingConfigurator;\nreturn function (RoutingConfigurator $routes): void {\n    $routes->import('../src/Controller/', 'attribute');\n};\n" };
    const base: PhpFile = {
      path: "src/Controller/BaseController.php",
      content: "<?php\nnamespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nabstract class BaseController\n{\n    #[Route('/shared', name: 'shared')]\n    public function shared() {}\n}\n",
    };
    const child: PhpFile = { path: "src/Controller/ChildController.php", content: "<?php\nnamespace App\\Controller;\nclass ChildController extends BaseController {}\n" };
    const found = await read([config, base, child, controller("src/Controller/BlogController.php", "App\\Controller", "BlogController", "/blog")]);
    expect(found.lines).toEqual(["ANY /blog heuristic", "ANY /shared heuristic"]);
    expect(new Set(found.doubts)).toEqual(new Set([PHP_CONFIG_REASON]));
    const alone = await read([base, child, controller("src/Controller/BlogController.php", "App\\Controller", "BlogController", "/blog")]);
    expect(alone.lines).toEqual(["ANY /blog verified", "ANY /shared verified"]);
  });
});
