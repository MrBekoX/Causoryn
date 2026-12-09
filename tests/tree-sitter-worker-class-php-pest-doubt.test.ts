/**
 * Pest tests in the response. A Pest test has no TESTS edge (the closure is not followed), so the level of the test is the level of the CONTAINS edge from its file:
 * - `verified` for a plain call (`test('x', fn)`, `it('x', fn)`, `describe('x', fn)`) of a file with no namespace in the `tests` directory of the workspace root, where the project root is known;
 * - `heuristic`, with the reason of the name, for a file anywhere else (the root is the directory that holds `vendor`, which a request of PHP files does not show), a chained call
 *   (`->skip()`, `->with(...)`), a file that has a namespace and a call inside a `describe` that has one of those.
 */
import { describe, expect, it } from "vitest";
import { PEST_NAME_REASON, PHPUNIT_DOUBT_REASON } from "../adapters/jvm-php/src/worker/common/php-pest-doubt.js";
import { analyzePhp, type PhpFile } from "./fixtures/php/harness.js";

const PLAIN = "<?php\n\ntest('posts can be listed', function () {\n    expect(true)->toBeTrue();\n});\n";

async function containment(files: readonly PhpFile[]): Promise<string[]> {
  const response = await analyzePhp(files);
  return response.edges
    .filter((edge) => edge.kind === "CONTAINS" && edge.to.kind === "Test")
    .map((edge) => `${edge.to.qualifiedName} ${edge.resolution}${edge.ambiguity === undefined ? "" : ` (${edge.ambiguity.reason === PEST_NAME_REASON ? "the reason of the name" : edge.ambiguity.reason})`}`)
    .sort();
}

describe("the level of a Pest test in the response", () => {
  it("a plain test in the tests directory of the workspace root is verified", async () => {
    expect(await containment([{ path: "tests/Feature/PostTest.php", content: PLAIN }])).toEqual(["P\\Tests\\Feature\\PostTest.posts_can_be_listed verified"]);
  });

  it.each([
    ["a module of the workspace", "Modules/Blog/tests/Feature/PostTest.php", "P\\Tests\\Feature\\PostTest"],
    ["a project in a subdirectory", "backend/tests/Feature/PostTest.php", "P\\Tests\\Feature\\PostTest"],
    ["a package", "packages/a/b/tests/Unit/PostTest.php", "P\\Tests\\Unit\\PostTest"],
    ["a file outside a tests directory", "src/Feature/PostTest.php", "P\\Src\\Feature\\PostTest"],
  ])("%s: the test is heuristic, with the reason", async (_label, file, owner) => {
    expect(await containment([{ path: file, content: PLAIN }])).toEqual([`${owner}.posts_can_be_listed heuristic (the reason of the name)`]);
  });

  it.each([
    ["a chained skip", "test('x', fn () => 1)->skip();"],
    ["a chained with", "it('x', fn () => 1)->with([1, 2]);"],
    ["a chain of two", "test('x', fn () => 1)->group('a')->skip();"],
    ["a test in a chained describe", "describe('G', function () {\n    test('x', fn () => 1);\n})->skip();"],
  ])("%s in the workspace root's tests directory is heuristic", async (_label, body) => {
    const found = await containment([{ path: "tests/Feature/PostTest.php", content: `<?php\n\n${body}\n` }]);
    expect(found).toHaveLength(1);
    expect(found[0]?.endsWith(" heuristic (the reason of the name)")).toBe(true);
  });

  it("a file with a namespace is heuristic: a function of the namespace may be the one that is called", async () => {
    const found = await containment([{ path: "tests/Feature/PostTest.php", content: `<?php\nnamespace Tests\\Feature;\n\ntest('x', fn () => 1);\n` }]);
    expect(found).toEqual(["P\\Tests\\Feature\\PostTest.x heuristic (the reason of the name)"]);
  });

  it("a plain test and a chained one in one file get their own level", async () => {
    const found = await containment([{ path: "tests/Feature/PostTest.php", content: "<?php\n\ntest('a', fn () => 1);\ntest('b', fn () => 1)->skip();\n" }]);
    expect(found).toEqual(["P\\Tests\\Feature\\PostTest.a verified", "P\\Tests\\Feature\\PostTest.b heuristic (the reason of the name)"]);
  });

  it("a PHPUnit test the reader is sure of keeps a verified CONTAINS edge", async () => {
    const files: PhpFile[] = [
      { path: "tests/Unit/CalcTest.php", content: "<?php\nnamespace Tests\\Unit;\nuse PHPUnit\\Framework\\TestCase;\nclass CalcTest extends TestCase {\n    public function testAdds() {}\n}\n" },
    ];
    expect(await containment(files)).toEqual(["Tests\\Unit\\CalcTest.testAdds verified"]);
  });

  it("a PHPUnit test that is heuristic shows it on its CONTAINS edge too, with the reason of PHPUnit: a test that calls nothing has no TESTS edge", async () => {
    const files: PhpFile[] = [
      { path: "tests/Unit/CalcTest.php", content: "<?php\nnamespace Tests\\Unit;\nuse PHPUnit\\Framework\\TestCase;\nclass CalcTest extends TestCase {\n    /** @test */\n    public function adds() {}\n}\n" },
    ];
    const response = await analyzePhp(files);
    const edges = response.edges.filter((edge) => edge.kind === "CONTAINS" && edge.to.kind === "Test");
    expect(edges.map((edge) => [edge.to.qualifiedName, edge.resolution, edge.ambiguity?.reason])).toEqual([["Tests\\Unit\\CalcTest.adds", "heuristic", PHPUNIT_DOUBT_REASON]]);
  });
});

describe("the project root that a tests/Pest.php of the request shows", () => {
  const pestFile = (path: string): PhpFile => ({ path, content: "<?php\n\npest()->in('Feature');\n" });
  const test = (path: string): PhpFile => ({ path, content: PLAIN });

  it("a modules layout: the root holds tests/Pest.php, so a module's test is named below the workspace, and is heuristic", async () => {
    const found = await containment([pestFile("tests/Pest.php"), test("tests/Feature/ExampleTest.php"), test("Modules/Blog/tests/Feature/PostTest.php")]);
    expect(found).toEqual([
      "P\\Modules\\Blog\\tests\\Feature\\PostTest.posts_can_be_listed heuristic (the reason of the name)",
      "P\\Tests\\Feature\\ExampleTest.posts_can_be_listed verified",
    ]);
  });

  it("a project in a subdirectory: backend/tests/Pest.php makes backend the root, and the tests of the workspace's own tests directory are not sure any more", async () => {
    const found = await containment([pestFile("backend/tests/Pest.php"), test("backend/tests/Feature/UserTest.php"), test("backend/Modules/Blog/tests/Feature/PostTest.php"), test("tests/Feature/OtherTest.php")]);
    expect(found).toEqual([
      "P\\Modules\\Blog\\tests\\Feature\\PostTest.posts_can_be_listed heuristic (the reason of the name)",
      "P\\Tests\\Feature\\OtherTest.posts_can_be_listed heuristic (the reason of the name)",
      "P\\Tests\\Feature\\UserTest.posts_can_be_listed heuristic (the reason of the name)",
    ]);
  });

  it("the nearest tests/Pest.php above the file is the root", async () => {
    const found = await containment([pestFile("tests/Pest.php"), pestFile("Modules/Blog/tests/Pest.php"), test("Modules/Blog/tests/Feature/PostTest.php")]);
    expect(found).toEqual(["P\\Tests\\Feature\\PostTest.posts_can_be_listed heuristic (the reason of the name)"]);
  });

  it("without a tests/Pest.php anywhere the names stay as they were: the workspace's tests directory is verified, any other file heuristic", async () => {
    const found = await containment([test("tests/Feature/ExampleTest.php"), test("Modules/Blog/tests/Feature/PostTest.php")]);
    expect(found).toEqual(["P\\Tests\\Feature\\ExampleTest.posts_can_be_listed verified", "P\\Tests\\Feature\\PostTest.posts_can_be_listed heuristic (the reason of the name)"]);
  });
});
