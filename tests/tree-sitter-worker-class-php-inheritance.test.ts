/**
 * What a PHP class has from its parents and its traits: the PHPUnit tests and the Symfony routes of methods that a concrete class inherits or imports, and the routes of attribute
 * classes that extend `Route` (rows of the standard: PHPU-09, PHPU-10, PHPU-11, SYM-ID-01, SYM-INH-01, SYM-INH-03, SYM-INH-04).
 * - the facts follow PHP's rules: the class itself, then its traits, then its parent; a private method of a parent is not a member of the class; an abstract class and a trait have no tests and
 *   no routes of their own; the `Route` attribute of a parent class is not inherited;
 * - a fact is `verified` only when every link to the type that declares the method is proven; otherwise it is `heuristic` with a fixed reason, or it is not emitted and a warning says why;
 * - nothing outlives a request.
 */
import { describe, expect, it } from "vitest";
import type { EdgeRecord, NodeRecord } from "../adapters/jvm-php/src/worker/facts.js";
import { INHERITED_UNPROVEN_REASON } from "../adapters/jvm-php/src/worker/common/php-inherited.js";
import { ANNOTATION_REASON, ENV_REASON } from "../adapters/jvm-php/src/worker/common/symfony-paths.js";
import { acceptedPhpTests, analyzePhpWithOutlines, type PhpFile } from "./fixtures/php/harness.js";

const file = (path: string, content: string): PhpFile => ({ path, content: `<?php\n${content}\n` });

interface Seen {
  /** `VERB path -> Class::method resolution`, sorted. */
  readonly routes: string[];
  readonly doubts: string[];
  /** `Class::method resolution`, sorted. */
  readonly tests: string[];
  readonly warnings: readonly string[];
  readonly nodes: readonly NodeRecord[];
  readonly edges: readonly EdgeRecord[];
}

async function read(files: readonly PhpFile[], extra: Record<string, unknown> = {}): Promise<Seen> {
  const { response, outlines } = await analyzePhpWithOutlines(files, extra);
  const accepted = acceptedPhpTests(outlines);
  const routes: string[] = [];
  const doubts: string[] = [];
  for (const edge of response.edges) {
    if (edge.kind !== "ROUTES_TO") continue;
    const cut = edge.to.qualifiedName.lastIndexOf(".");
    routes.push(`${edge.from.qualifiedName} -> ${edge.to.qualifiedName.slice(0, cut)}::${edge.to.qualifiedName.slice(cut + 1)} ${edge.resolution}`);
    if (edge.ambiguity !== undefined) doubts.push(edge.ambiguity.reason);
  }
  const tests = response.nodes
    .filter((node) => node.kind === "Test")
    .map((node) => {
      const cut = node.qualifiedName.lastIndexOf(".");
      return `${node.qualifiedName.slice(0, cut)}::${node.qualifiedName.slice(cut + 1)} ${accepted.get(`${node.relativePath ?? ""}\u0000${node.qualifiedName}`) ?? "?"}`;
    });
  return { routes: routes.sort(), doubts, tests: tests.sort(), warnings: response.warnings, nodes: response.nodes, edges: response.edges };
}

const TESTCASE = "use PHPUnit\\Framework\\TestCase;";

describe("PHPUnit tests of a concrete class that come from its parents and traits", () => {
  const abstractBase = file(
    "tests/AbstractCalcTest.php",
    `namespace T;\n${TESTCASE}\nabstract class AbstractCalcTest extends TestCase {\n  public function testShared() {}\n  abstract public function testAbstract();\n  protected function testHidden() {}\n  public function helper() {}\n}`,
  );

  it("PHPU-09: the tests of an abstract class are the tests of its concrete subclass, and the abstract class and its abstract and protected methods have none", async () => {
    const child = file("tests/ConcreteCalcTest.php", "namespace T;\nfinal class ConcreteCalcTest extends AbstractCalcTest {\n  public function testOwn() {}\n}");
    expect((await read([abstractBase, child])).tests).toEqual(["T\\ConcreteCalcTest::testOwn verified", "T\\ConcreteCalcTest::testShared verified"]);
  });

  it("PHPU-10: the tests of a concrete parent are tests of its child, and of the parent itself", async () => {
    const parent = file("tests/ParentTest.php", `namespace T;\n${TESTCASE}\nclass ParentTest extends TestCase {\n  public function testParent() {}\n}`);
    const child = file("tests/ChildTest.php", "namespace T;\nfinal class ChildTest extends ParentTest {\n  public function testChild() {}\n}");
    expect((await read([parent, child])).tests).toEqual(["T\\ChildTest::testChild verified", "T\\ChildTest::testParent verified", "T\\ParentTest::testParent verified"]);
  });

  it("the grandchild gets the tests of the whole chain, nearest declaration first", async () => {
    const mid = file("tests/MidTest.php", "namespace T;\nabstract class MidTest extends AbstractCalcTest {\n  public function testMid() {}\n}");
    const leaf = file("tests/LeafTest.php", "namespace T;\nfinal class LeafTest extends MidTest {}");
    const seen = await read([abstractBase, mid, leaf]);
    expect(seen.tests).toEqual(["T\\LeafTest::testMid verified", "T\\LeafTest::testShared verified"]);
  });

  it("PHPU-11: the public test methods of a trait are tests of the class that uses it, whatever the file name of the trait", async () => {
    const trait = file("tests/Concerns/ChecksMath.php", "namespace T\\Concerns;\ntrait ChecksMath {\n  public function testSharedMath() {}\n  private function testPrivate() {}\n}");
    const user = file("tests/TraitUserTest.php", `namespace T;\n${TESTCASE}\nuse T\\Concerns\\ChecksMath;\nfinal class TraitUserTest extends TestCase {\n  use ChecksMath;\n  public function testOwn() {}\n}`);
    expect((await read([trait, user])).tests).toEqual(["T\\TraitUserTest::testOwn verified", "T\\TraitUserTest::testSharedMath verified"]);
  });

  it("a class that declares a method of the name keeps its own, whatever the case of the name (method names are not case-sensitive), and an own method that is no test hides the inherited one", async () => {
    const parent = file("tests/ParentTest.php", `namespace T;\n${TESTCASE}\nclass ParentTest extends TestCase {\n  public function testA() {}\n  public function testB() {}\n  public function testC() {}\n}`);
    const child = file("tests/ChildTest.php", "namespace T;\nfinal class ChildTest extends ParentTest {\n  public function TESTA() {}\n  protected function testB() {}\n}");
    const seen = await read([parent, child]);
    // `TESTA` is the method of the class that `testA` of the parent was (PHPUnit takes the names that start with `test`, in lower case), and `testB` is protected there: neither is a test of the child.
    expect(seen.tests).toEqual(["T\\ChildTest::testC verified", "T\\ParentTest::testA verified", "T\\ParentTest::testB verified", "T\\ParentTest::testC verified"]);
  });

  it("a trait method is the class's own against its parent's, and the class's own method wins over the trait's", async () => {
    const parent = file("tests/BaseTest.php", `namespace T;\n${TESTCASE}\nabstract class BaseTest extends TestCase {\n  public function testShared() {}\n  public function testBoth() {}\n}`);
    const trait = file("tests/Concerns/Both.php", "namespace T;\ntrait Both {\n  public function testShared() {}\n  public function testBoth() {}\n}");
    const user = file("tests/UserTest.php", "namespace T;\nfinal class UserTest extends BaseTest {\n  use Both;\n  public function testBoth() {}\n}");
    const seen = await read([parent, trait, user]);
    expect(seen.tests).toEqual(["T\\UserTest::testBoth verified", "T\\UserTest::testShared verified"]);
    const traitCopy = seen.nodes.find((node) => node.qualifiedName === "T\\UserTest.testShared");
    // The copy stands in the file of the class, with the span of the class when the method is in another file.
    expect(traitCopy?.relativePath).toBe("tests/UserTest.php");
    expect(traitCopy?.span).toEqual({ startLine: 3, endLine: 6 });
  });

  it("a test is a test of the class only when the class reaches a test base: a class that does not extend TestCase gets none", async () => {
    const plain = file("tests/PlainTest.php", "namespace T;\nclass PlainBase {\n  public function testX() {}\n}\nfinal class PlainTest extends PlainBase {}");
    expect((await read([plain])).tests).toEqual([]);
  });

  it("the tests of an abstract class that has no concrete subclass are not tests", async () => {
    expect((await read([abstractBase])).tests).toEqual([]);
  });

  it("a class with a file name outside the default suite has `heuristic` inherited tests, as its own", async () => {
    const child = file("tests/Support/Checks.php", "namespace T;\nfinal class Checks extends AbstractCalcTest {\n  public function testOwn() {}\n}");
    expect((await read([abstractBase, child])).tests).toEqual(["T\\Checks::testOwn heuristic", "T\\Checks::testShared heuristic"]);
  });

  it("a trait with insteadof or as rules: the methods are `heuristic` (the rules are not read)", async () => {
    const one = file("tests/Concerns/One.php", "namespace T;\ntrait One {\n  public function testSame() {}\n}");
    const two = file("tests/Concerns/Two.php", "namespace T;\ntrait Two {\n  public function testSame() {}\n}");
    const user = file("tests/UserTest.php", `namespace T;\n${TESTCASE}\nfinal class UserTest extends TestCase {\n  use One, Two { One::testSame insteadof Two; Two::testSame as testOther; }\n}`);
    expect((await read([one, two, user])).tests).toEqual(["T\\UserTest::testSame heuristic"]);
  });

  it("a parent or a trait outside the request on the way to the declaring type makes the test `heuristic`: it may declare the method itself", async () => {
    const mid = file("tests/MidTest.php", "namespace T;\nuse Vendor\\Concerns\\Boots;\nabstract class MidTest extends AbstractCalcTest {\n  use Boots;\n}");
    const leaf = file("tests/LeafTest.php", "namespace T;\nfinal class LeafTest extends MidTest {}");
    const seen = await read([abstractBase, mid, leaf]);
    expect(seen.tests).toEqual(["T\\LeafTest::testShared heuristic"]);
    // A trait outside the request used by the class itself does not hide a method that its own parent declares?  It may: the trait comes before the parent.
    const own = file("tests/OwnTest.php", "namespace T;\nuse Vendor\\Concerns\\Boots;\nfinal class OwnTest extends AbstractCalcTest {\n  use Boots;\n}");
    expect((await read([abstractBase, own])).tests).toEqual(["T\\OwnTest::testShared heuristic"]);
  });

  it("a class bound to two declarations (the same name in two files) is not one parent: heuristic", async () => {
    const twin = file("tests/Twin.php", `namespace T;\n${TESTCASE}\nabstract class AbstractCalcTest extends TestCase {\n  public function testShared() {}\n}`);
    const child = file("tests/ChildTest.php", "namespace T;\nfinal class ChildTest extends AbstractCalcTest {}");
    const seen = await read([abstractBase, twin, child]);
    expect(seen.tests.filter((line) => line.startsWith("T\\ChildTest::"))).toEqual(["T\\ChildTest::testShared heuristic"]);
  });

  it("a parent declared under a condition is not sure: heuristic", async () => {
    const parent = file("tests/CondTest.php", `namespace T;\n${TESTCASE}\nif (!class_exists('T\\CondBase')) {\n  abstract class CondBase extends TestCase {\n    public function testCond() {}\n  }\n}`);
    const child = file("tests/ChildTest.php", "namespace T;\nfinal class ChildTest extends CondBase {}");
    expect((await read([parent, child])).tests).toEqual(["T\\ChildTest::testCond heuristic"]);
  });

  it("a test marked only by an `@test` comment stays `heuristic` in the class that inherits it", async () => {
    const parent = file("tests/AnnotatedTest.php", `namespace T;\n${TESTCASE}\nabstract class AnnotatedTest extends TestCase {\n  /** @test */\n  public function checksSomething() {}\n}`);
    const child = file("tests/ChildTest.php", "namespace T;\nfinal class ChildTest extends AnnotatedTest {}");
    expect((await read([parent, child])).tests).toEqual(["T\\ChildTest::checksSomething heuristic"]);
  });

  it("a request that misses files has the same inherited facts: every link on the way is a file that the request holds", async () => {
    const child = file("tests/ConcreteCalcTest.php", "namespace T;\nfinal class ConcreteCalcTest extends AbstractCalcTest {}");
    const full = await read([abstractBase, child]);
    const partial = await read([abstractBase, child], { incomplete: true });
    expect(partial.tests).toEqual(full.tests);
    expect(partial.tests).toEqual(["T\\ConcreteCalcTest::testShared verified"]);
  });

  it("an inherited test keeps the cyclomatic value of the method it comes from", async () => {
    const parent = file("tests/ParentTest.php", `namespace T;\n${TESTCASE}\nabstract class ParentTest extends TestCase {\n  public function testBranch($a) { if ($a) { return 1; } return 2; }\n}`);
    const child = file("tests/ChildTest.php", "namespace T;\nfinal class ChildTest extends ParentTest {}");
    const seen = await read([parent, child]);
    expect(seen.nodes.find((node) => node.kind === "Test")).toMatchObject({ qualifiedName: "T\\ChildTest.testBranch", attributes: { cyclomatic: 2 } });
  });
});

describe("Symfony routes of a concrete controller that come from its parents and traits", () => {
  const BASE = (body: string, head = "abstract class BaseCrud"): PhpFile =>
    file("src/Controller/BaseCrud.php", `namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\n${head} {\n${body}\n}`);
  const LIST = "  #[Route('/list')]\n  public function list() {}";

  it("SYM-INH-01: the routed methods of an abstract controller are routes of each concrete subclass, with the prefix of the subclass; the abstract class has none", async () => {
    const one = file("src/Controller/ArticleController.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\n#[Route('/articles')]\nfinal class ArticleController extends BaseCrud {}");
    const two = file("src/Controller/Other/PageController.php", "namespace App\\Controller\\Other;\nuse App\\Controller\\BaseCrud;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\n#[Route('/pages', methods: ['GET'])]\nfinal class PageController extends BaseCrud {}");
    const seen = await read([BASE(LIST), one, two]);
    expect(seen.routes).toEqual(["ANY /articles/list -> App\\Controller\\ArticleController::list verified", "GET /pages/list -> App\\Controller\\Other\\PageController::list verified"]);
    expect(seen.warnings.some((warning) => warning.includes("an abstract class has a Route attribute"))).toBe(true);
  });

  it("the handler of an inherited route is a method of the class: one node in the file of the class, with the span of the class, contained by it and shared by the routes of the method", async () => {
    const child = file("src/Controller/ArticleController.php", "namespace App\\Controller;\nfinal class ArticleController extends BaseCrud {}");
    const seen = await read([BASE("  #[Route('/list', methods: ['GET', 'POST'])]\n  public function list() {}"), child]);
    expect(seen.routes).toEqual(["GET /list -> App\\Controller\\ArticleController::list verified", "POST /list -> App\\Controller\\ArticleController::list verified"]);
    const handlers = seen.nodes.filter((node) => node.qualifiedName === "App\\Controller\\ArticleController.list");
    expect(handlers).toHaveLength(1);
    expect(handlers[0]).toMatchObject({ kind: "Method", relativePath: "src/Controller/ArticleController.php", span: { startLine: 3, endLine: 3 } });
    const contains = seen.edges.filter((edge) => edge.kind === "CONTAINS" && edge.to.qualifiedName === handlers[0]?.qualifiedName);
    expect(contains.map((edge) => edge.from.qualifiedName)).toEqual(["App\\Controller\\ArticleController"]);
    const endpoint = seen.nodes.find((node) => node.kind === "Endpoint");
    expect(endpoint).toMatchObject({ relativePath: "src/Controller/ArticleController.php", span: { startLine: 3, endLine: 3 } });
  });

  it("SYM-INH-03: a concrete subclass inherits the routed methods of its concrete parent, at its own prefix; the class attribute of the parent is not inherited, and the parent keeps its routes", async () => {
    const parent = file("src/Controller/ParentController.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\n#[Route('/parent')]\nclass ParentController {\n  #[Route('/a')]\n  public function a() {}\n}");
    const child = file("src/Controller/ChildController.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nfinal class ChildController extends ParentController {\n  #[Route('/b')]\n  public function b() {}\n}");
    const seen = await read([parent, child]);
    expect(seen.routes).toEqual(["ANY /a -> App\\Controller\\ChildController::a verified", "ANY /b -> App\\Controller\\ChildController::b verified", "ANY /parent/a -> App\\Controller\\ParentController::a verified"]);
  });

  it("SYM-INH-04: a routed method of a trait is a route of the class that uses it, with the prefix of the class (a private one too: it is a private method of the class)", async () => {
    const trait = file("src/Controller/HealthTrait.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\ntrait HealthTrait {\n  #[Route('/health')]\n  public function health() {}\n  #[Route('/secret')]\n  private function secret() {}\n}");
    const user = file("src/Controller/StatusController.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\n#[Route('/status')]\nfinal class StatusController {\n  use HealthTrait;\n}");
    const seen = await read([trait, user]);
    expect(seen.routes).toEqual(["ANY /status/health -> App\\Controller\\StatusController::health verified", "ANY /status/secret -> App\\Controller\\StatusController::secret verified"]);
  });

  it("a private method of a parent class is not a member of the subclass; a protected and a static one are", async () => {
    const parent = BASE("  #[Route('/hidden')]\n  private function hidden() {}\n  #[Route('/guarded')]\n  protected function guarded() {}\n  #[Route('/shared')]\n  public static function shared() {}", "class BaseCrud");
    const child = file("src/Controller/ArticleController.php", "namespace App\\Controller;\nfinal class ArticleController extends BaseCrud {}");
    expect((await read([parent, child])).routes).toEqual([
      "ANY /guarded -> App\\Controller\\ArticleController::guarded verified",
      "ANY /guarded -> App\\Controller\\BaseCrud::guarded verified",
      "ANY /hidden -> App\\Controller\\BaseCrud::hidden verified",
      "ANY /shared -> App\\Controller\\ArticleController::shared verified",
      "ANY /shared -> App\\Controller\\BaseCrud::shared verified",
    ]);
  });

  it("a method that the class overrides: the override without an attribute is no route, the override with its own attribute is the route of the class; the trait's method wins over the parent's and the class's own over the trait's", async () => {
    const parent = BASE("  #[Route('/list')]\n  public function list() {}\n  #[Route('/show')]\n  public function show() {}\n  #[Route('/edit')]\n  public function edit() {}", "class BaseCrud");
    const trait = file("src/Controller/Concern.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\ntrait Concern {\n  #[Route('/trait-edit')]\n  public function edit() {}\n}");
    const child = file(
      "src/Controller/ArticleController.php",
      "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nfinal class ArticleController extends BaseCrud {\n  use Concern;\n  public function list() {}\n  #[Route('/own-show')]\n  public function show() {}\n}",
    );
    expect((await read([parent, trait, child])).routes).toEqual([
      "ANY /edit -> App\\Controller\\BaseCrud::edit verified",
      "ANY /list -> App\\Controller\\BaseCrud::list verified",
      "ANY /own-show -> App\\Controller\\ArticleController::show verified",
      "ANY /show -> App\\Controller\\BaseCrud::show verified",
      "ANY /trait-edit -> App\\Controller\\ArticleController::edit verified",
    ]);
  });

  it("a class that is not the first of its file, and an abstract class, are not loaded: no route of their own and none inherited", async () => {
    const two = file("src/Controller/Two.php", "namespace App\\Controller;\nclass First {}\nfinal class Second extends BaseCrud {}\nabstract class Third extends BaseCrud {}");
    const seen = await read([BASE(LIST), two]);
    expect(seen.routes).toEqual([]);
  });

  it("the verbs of the class and of the inherited method are put together as for a method of the class", async () => {
    const parent = BASE("  #[Route('/list', methods: ['POST'])]\n  public function list() {}");
    const child = file("src/Controller/ArticleController.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\n#[Route('/a', methods: ['GET'])]\nfinal class ArticleController extends BaseCrud {}");
    expect((await read([parent, child])).routes).toEqual(["GET /a/list -> App\\Controller\\ArticleController::list verified", "POST /a/list -> App\\Controller\\ArticleController::list verified"]);
  });

  it("a trait with insteadof or as rules: the route is `heuristic` with the fixed reason, never verified", async () => {
    const trait = file("src/Controller/HealthTrait.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\ntrait HealthTrait {\n  #[Route('/health')]\n  public function health() {}\n}");
    const user = file("src/Controller/StatusController.php", "namespace App\\Controller;\nfinal class StatusController {\n  use HealthTrait { health as protected; }\n}");
    const seen = await read([trait, user]);
    expect(seen.routes).toEqual(["ANY /health -> App\\Controller\\StatusController::health heuristic"]);
    expect(seen.doubts).toEqual([INHERITED_UNPROVEN_REASON]);
  });

  it("a parent or a trait outside the request between the class and the declaring type: heuristic with the fixed reason", async () => {
    const middle = file("src/Controller/Middle.php", "namespace App\\Controller;\nuse Vendor\\Concerns\\Boots;\nabstract class Middle extends BaseCrud {\n  use Boots;\n}");
    const child = file("src/Controller/ArticleController.php", "namespace App\\Controller;\nfinal class ArticleController extends Middle {}");
    const seen = await read([BASE(LIST), middle, child]);
    expect(seen.routes).toEqual(["ANY /list -> App\\Controller\\ArticleController::list heuristic"]);
    expect(seen.doubts).toEqual([INHERITED_UNPROVEN_REASON]);
  });

  it("a route attribute with the old Annotation\\Route class, an env argument or an object mapping stays as `heuristic` as it is in its own class", async () => {
    const parent = file(
      "src/Controller/BaseCrud.php",
      "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Annotation\\Route as Old;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nabstract class BaseCrud {\n  #[Old('/old')]\n  public function old() {}\n  #[Route('/env', env: 'dev')]\n  public function env() {}\n  #[Route('/post/{slug:post}')]\n  public function mapped() {}\n}",
    );
    const child = file("src/Controller/ArticleController.php", "namespace App\\Controller;\nfinal class ArticleController extends BaseCrud {}");
    const seen = await read([parent, child]);
    expect(seen.routes).toEqual(["ANY /env -> App\\Controller\\ArticleController::env heuristic", "ANY /old -> App\\Controller\\ArticleController::old heuristic", "ANY /post/{slug} -> App\\Controller\\ArticleController::mapped heuristic"]);
    expect(seen.doubts).toContain(ANNOTATION_REASON);
    expect(seen.doubts).toContain(ENV_REASON);
  });

  it("a file that was not read completely makes its inherited routes heuristic", async () => {
    const broken = file("src/Controller/ArticleController.php", "namespace App\\Controller;\nfinal class ArticleController extends BaseCrud {\n  public function x( {}\n}");
    const seen = await read([BASE(LIST), broken]);
    expect(seen.routes.filter((line) => line.includes("ArticleController"))).toEqual(["ANY /list -> App\\Controller\\ArticleController::list heuristic"]);
  });
});

describe("Symfony routes written with an attribute class of the request that extends Route", () => {
  const ROUTE = "use Symfony\\Component\\Routing\\Attribute\\Route;";
  const attributeClass = (body: string, head = "class ApiRoute extends Route", flags = "#[\\Attribute(\\Attribute::TARGET_METHOD)]"): PhpFile =>
    file("src/Attribute/ApiRoute.php", `namespace App\\Attribute;\n${ROUTE}\n${flags}\n${head} {\n${body}\n}`);
  const CTOR = "  public function __construct(string $path) {\n    parent::__construct('/api' . $path, methods: ['GET']);\n  }";
  const controller = (usage: string, head = "final class ApiController"): PhpFile =>
    file("src/Controller/ApiController.php", `namespace App\\Controller;\nuse App\\Attribute\\ApiRoute;\n${head} {\n  ${usage}\n  public function a() {}\n}`);

  it("SYM-ID-01: the class that extends Route is read as a Route: its constructor makes the path and the verbs", async () => {
    const seen = await read([attributeClass(CTOR), controller("#[ApiRoute('/things')]")]);
    expect(seen.routes).toEqual(["GET /api/things -> App\\Controller\\ApiController::a verified"]);
  });

  it("the usage is bound with the `use` declarations: an alias, a qualified name, and a class of the namespace of the controller", async () => {
    const aliased = file("src/Controller/ApiController.php", "namespace App\\Controller;\nuse App\\Attribute\\ApiRoute as Shortcut;\nfinal class ApiController {\n  #[Shortcut('/a')]\n  public function a() {}\n  #[\\App\\Attribute\\ApiRoute('/b')]\n  public function b() {}\n}");
    expect((await read([attributeClass(CTOR), aliased])).routes).toEqual(["GET /api/a -> App\\Controller\\ApiController::a verified", "GET /api/b -> App\\Controller\\ApiController::b verified"]);
  });

  it("the arguments follow the constructors: defaults, a label, a class without a constructor of its own, and a chain of attribute classes", async () => {
    const base = file("src/Attribute/BaseRoute.php", `namespace App\\Attribute;\n${ROUTE}\n#[\\Attribute(\\Attribute::TARGET_ALL)]\nclass BaseRoute extends Route {\n  public function __construct(string $path = '/default', string $prefix = '/v1') {\n    parent::__construct($prefix . $path, methods: ['POST', 'put']);\n  }\n}`);
    const bare = file("src/Attribute/Plain.php", `namespace App\\Attribute;\n#[\\Attribute]\nclass Plain extends BaseRoute {}`);
    const files = [base, bare, file("src/Controller/ApiController.php", "namespace App\\Controller;\nuse App\\Attribute\\BaseRoute;\nuse App\\Attribute\\Plain;\nfinal class ApiController {\n  #[BaseRoute]\n  public function a() {}\n  #[Plain('/x')]\n  public function b() {}\n  #[Plain(prefix: '/v2', path: '/y')]\n  public function c() {}\n}")];
    expect((await read(files)).routes).toEqual([
      "POST /v1/default -> App\\Controller\\ApiController::a verified",
      "POST /v1/x -> App\\Controller\\ApiController::b verified",
      "POST /v2/y -> App\\Controller\\ApiController::c verified",
      "PUT /v1/default -> App\\Controller\\ApiController::a verified",
      "PUT /v1/x -> App\\Controller\\ApiController::b verified",
      "PUT /v2/y -> App\\Controller\\ApiController::c verified",
    ]);
  });

  it("the route has the prefix and the verbs of the class that holds it, and an inherited method with such an attribute is a route of the subclass", async () => {
    const parent = file("src/Controller/BaseController.php", `namespace App\\Controller;\nuse App\\Attribute\\ApiRoute;\nabstract class BaseController {\n  #[ApiRoute('/things')]\n  public function a() {}\n}`);
    const child = file("src/Controller/ApiController.php", `namespace App\\Controller;\n${ROUTE}\n#[Route('/v1', methods: ['GET', 'HEAD'])]\nfinal class ApiController extends BaseController {}`);
    expect((await read([attributeClass(CTOR), parent, child])).routes).toEqual(["GET /v1/api/things -> App\\Controller\\ApiController::a verified", "HEAD /v1/api/things -> App\\Controller\\ApiController::a verified"]);
  });

  it("an attribute class that is not read gives a warning and no route: no #[Attribute], a target that excludes methods, a constructor that does more than pass its arguments, an abstract class", async () => {
    const cases: readonly [string, PhpFile, string][] = [
      ["no #[Attribute]", attributeClass(CTOR, "class ApiRoute extends Route", ""), "not declared as an attribute"],
      ["target class only", attributeClass(CTOR, "class ApiRoute extends Route", "#[\\Attribute(\\Attribute::TARGET_CLASS)]"), "not declared as an attribute"],
      ["flags that are computed", attributeClass(CTOR, "class ApiRoute extends Route", "#[\\Attribute(self::FLAGS)]"), "not declared as an attribute"],
      ["a constructor that changes the argument", attributeClass("  public function __construct(string $path) {\n    $path = strtolower($path);\n    parent::__construct($path);\n  }"), "constructor of App\\Attribute\\ApiRoute"],
      ["a constructor with a condition", attributeClass("  public function __construct(string $path) {\n    if ($path) { parent::__construct($path); } else { parent::__construct('/'); }\n  }"), "constructor of App\\Attribute\\ApiRoute"],
      ["a path that is a call", attributeClass("  public function __construct(string $path) {\n    parent::__construct(strtolower($path));\n  }"), "path of the route"],
      ["an abstract class", attributeClass(CTOR, "abstract class ApiRoute extends Route"), "abstract class"],
    ];
    for (const [label, attribute, reason] of cases) {
      const seen = await read([attribute, controller("#[ApiRoute('/things')]")]);
      expect(seen.routes, label).toEqual([]);
      expect(seen.warnings.some((warning) => warning.includes(reason) && warning.includes("was not emitted")), `${label}: ${seen.warnings.join(" | ")}`).toBe(true);
    }
  });

  it("an attribute class whose parents are not all read is not read: a parent outside the request that is not Route, a parent that is bound twice", async () => {
    const outside = attributeClass(CTOR, "class ApiRoute extends Vendor\\Base");
    expect((await read([outside, controller("#[ApiRoute('/things')]")])).routes).toEqual([]);
    const twinOne = file("src/Attribute/Twin1.php", `namespace App\\Attribute;\n${ROUTE}\n#[\\Attribute]\nclass Twin extends Route {}`);
    const twinTwo = file("src/Attribute/Twin2.php", `namespace App\\Attribute;\n${ROUTE}\n#[\\Attribute]\nclass Twin extends Route {}`);
    const user = file("src/Controller/ApiController.php", "namespace App\\Controller;\nuse App\\Attribute\\Twin;\nfinal class ApiController {\n  #[Twin('/x')]\n  public function a() {}\n}");
    const seen = await read([twinOne, twinTwo, user]);
    expect(seen.routes).toEqual([]);
    expect(seen.warnings.some((warning) => warning.includes("not bound to exactly one class"))).toBe(true);
  });

  it("an attribute that is not a Route class is not a route: a class of the request that does not extend it, one outside the request, a Route of another namespace", async () => {
    const plain = file("src/Attribute/Marker.php", "namespace App\\Attribute;\n#[\\Attribute]\nclass Marker {}");
    const user = file("src/Controller/ApiController.php", "namespace App\\Controller;\nuse App\\Attribute\\Marker;\nuse Vendor\\Other;\nfinal class ApiController {\n  #[Marker('/x')]\n  #[Other('/y')]\n  #[Unknown('/z')]\n  public function a() {}\n}");
    const seen = await read([plain, user]);
    expect(seen.routes).toEqual([]);
    expect(seen.warnings.filter((warning) => warning.includes("was not emitted"))).toEqual([]);
  });

  it("the old Annotation\\Route as the parent is the old class: `heuristic`; an env argument that the constructor passes is `heuristic`", async () => {
    const old = file("src/Attribute/ApiRoute.php", "namespace App\\Attribute;\nuse Symfony\\Component\\Routing\\Annotation\\Route;\n#[\\Attribute(\\Attribute::TARGET_METHOD)]\nclass ApiRoute extends Route {}");
    expect((await read([old, controller("#[ApiRoute('/things')]")])).routes).toEqual(["ANY /things -> App\\Controller\\ApiController::a heuristic"]);
    const env = attributeClass("  public function __construct(string $path) {\n    parent::__construct($path, env: 'dev');\n  }");
    const seen = await read([env, controller("#[ApiRoute('/things')]")]);
    expect(seen.routes).toEqual(["ANY /things -> App\\Controller\\ApiController::a heuristic"]);
    expect(seen.doubts).toEqual([ENV_REASON]);
  });

  it("a usage in a class that is not loaded (not the first class of its file) is no route", async () => {
    const two = file("src/Controller/Two.php", "namespace App\\Controller;\nuse App\\Attribute\\ApiRoute;\nclass First {}\nfinal class Second {\n  #[ApiRoute('/things')]\n  public function a() {}\n}");
    expect((await read([attributeClass(CTOR), two])).routes).toEqual([]);
  });
});

describe("what a request leaves behind", () => {
  it("two requests with the same paths and other contents give the facts of their own contents", async () => {
    const parentOne = file("src/Controller/BaseCrud.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nabstract class BaseCrud {\n  #[Route('/one')]\n  public function list() {}\n}");
    const parentTwo = file("src/Controller/BaseCrud.php", "namespace App\\Controller;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nabstract class BaseCrud {\n  #[Route('/two')]\n  public function list() {}\n}");
    const child = file("src/Controller/ArticleController.php", "namespace App\\Controller;\nfinal class ArticleController extends BaseCrud {}");
    const first = await read([parentOne, child]);
    const second = await read([parentTwo, child]);
    const third = await read([child]);
    expect(first.routes).toEqual(["ANY /one -> App\\Controller\\ArticleController::list verified"]);
    expect(second.routes).toEqual(["ANY /two -> App\\Controller\\ArticleController::list verified"]);
    expect(third.routes).toEqual([]);
  });

  it("a request in which the work budget is spent derives nothing and says so: the facts of a cut walk are never presented as complete", async () => {
    const parent = file("tests/AbstractCalcTest.php", `namespace T;\n${TESTCASE}\nabstract class AbstractCalcTest extends TestCase {\n  public function testShared() {}\n}`);
    const child = file("tests/ChildTest.php", "namespace T;\nfinal class ChildTest extends AbstractCalcTest {}");
    const { response } = await analyzePhpWithOutlines([parent, child], {}, { workLimit: 0 });
    expect(response.nodes.filter((node) => node.kind === "Test")).toEqual([]);
    expect(response.diagnostics.some((entry) => entry.message.includes("work budget"))).toBe(true);
  });

  it("the tests and the routes that many subclasses get from one base are paid for with the work budget: a request that asks for more stops with the budget's diagnostic", async () => {
    const methods = (make: (n: number) => string): string => Array.from({ length: 40 }, (_unused, n) => make(n)).join("\n");
    const subclasses = (base: string): PhpFile[] => Array.from({ length: 60 }, (_unused, n) => file(`src/Controller/C${String(n)}.php`, `namespace T;\nfinal class C${String(n)} extends ${base} {}`));
    const tests = [file("src/Base.php", `namespace T;\n${TESTCASE}\nabstract class Base extends TestCase {\n${methods((n) => `public function testM${String(n)}() {}`)}\n}`), ...subclasses("Base")];
    const routes = [
      file("src/Controller/Base.php", `namespace T;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nabstract class Base {\n${methods((n) => `#[Route('/m${String(n)}')] public function a${String(n)}() {}`)}\n}`),
      ...subclasses("Base"),
    ];
    for (const files of [tests, routes]) {
      const full = await analyzePhpWithOutlines(files, {});
      const cut = await analyzePhpWithOutlines(files, {}, { workLimit: 20_000 });
      const count = (response: typeof full.response): number => response.nodes.filter((node) => node.kind === "Test").length + response.edges.filter((edge) => edge.kind === "ROUTES_TO" && edge.resolution === "verified").length;
      expect(count(full.response)).toBe(2400);
      expect(count(cut.response)).toBeLessThan(1400);
      expect(cut.response.diagnostics.some((entry) => entry.message.includes("work budget"))).toBe(true);
    }
  });
});
