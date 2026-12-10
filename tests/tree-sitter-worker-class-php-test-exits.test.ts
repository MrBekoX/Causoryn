/**
 * Tests that follow a point where their file may end (pestphp/pest 4.7 and 3.8, phpunit/phpunit 12.5 and 11.5, PHP language rules):
 * - a Pest file is loaded with `include_once`, so a `return` of the file (also one in an `if`) ends it, and a `throw`, `exit` or `die` ends the run: a test call that follows one of them is
 *   registered only when it was not taken, so the test is `heuristic` (with the reason on its CONTAINS edge); a `return` of a closure or a function of its own, or one after the test, changes nothing;
 * - a `describe` closure is a body of its own: a `return` in it ends the closure only;
 * - PHPUnit lists the classes that a file declares when it is included: a class inside a condition or a function, or after such a point, may not be declared (PHPUnit 11 and 12 differ on a class that
 *   follows a `return`), so its tests are `heuristic`, and so are the tests of a class that inherits them from a parent declared there.
 */
import { describe, expect, it } from "vitest";
import { PEST_NAME_REASON, PHPUNIT_DOUBT_REASON } from "../adapters/jvm-php/src/worker/common/php-pest-doubt.js";
import { analyzePhp, type PhpFile } from "./fixtures/php/harness.js";

const test = (name: string): string => `test('${name}', function () {\n    expect(true)->toBeTrue();\n});\n\n`;
const it_ = (name: string): string => `it('${name}', function () {\n    expect(true)->toBeTrue();\n});\n\n`;
const TAKEN = "if (! extension_loaded('xyz_not_loaded')) {\n    return;\n}\n\n";
const pest = (body: string): PhpFile[] => [{ path: "tests/Feature/GuardTest.php", content: `<?php\n\n${body}` }];

/** `name level`, or `name level (reason)` for the reason of the framework, sorted. */
async function levels(files: readonly PhpFile[]): Promise<string[]> {
  const response = await analyzePhp(files);
  return response.edges
    .filter((edge) => edge.kind === "CONTAINS" && edge.to.kind === "Test")
    .map((edge) => {
      const reason = edge.ambiguity?.reason;
      const shown = reason === undefined ? "" : ` (${reason === PEST_NAME_REASON ? "pest" : reason === PHPUNIT_DOUBT_REASON ? "phpunit" : reason})`;
      return `${edge.to.qualifiedName.replace(/^P\\Tests\\Feature\\GuardTest\./u, "").replace(/^Tests\\/u, "")} ${edge.resolution}${shown}`;
    })
    .sort();
}

describe("a Pest test after a point where the file may end", () => {
  it("a guard at the top: the tests that follow are heuristic, with the reason", async () => {
    expect(await levels(pest(`${TAKEN}${test("one")}${it_("two")}`))).toEqual(["it_two heuristic (pest)", "one heuristic (pest)"]);
  });

  it("a guard in the middle: the tests before it stay verified, the ones after are heuristic", async () => {
    expect(await levels(pest(`${test("before")}${TAKEN}${test("after")}`))).toEqual(["after heuristic (pest)", "before verified"]);
  });

  it("a guard after the last test changes nothing", async () => {
    expect(await levels(pest(`${test("one")}${it_("two")}${TAKEN}`))).toEqual(["it_two verified", "one verified"]);
  });

  it.each([
    ["a return", "return;\n\n"],
    ["a return under a condition without braces", "if (! extension_loaded('xyz')) return;\n\n"],
    ["a return in an else branch", "if (extension_loaded('json')) {\n} else {\n    return;\n}\n\n"],
    ["a return in a loop", "foreach ([1] as $one) {\n    return;\n}\n\n"],
    ["a return in a switch", "switch (PHP_OS_FAMILY) {\n    case 'Nope':\n        return;\n}\n\n"],
    ["a return in a catch", "try {\n    $r = 1;\n} catch (Throwable) {\n    return;\n}\n\n"],
    ["a throw under a condition", "if (! extension_loaded('json')) {\n    throw new RuntimeException('x');\n}\n\n"],
    ["a throw as an expression", "extension_loaded('json') or throw new RuntimeException('x');\n\n"],
    ["a throw in a match arm", "$v = match (true) {\n    default => throw new RuntimeException('x'),\n};\n\n"],
    ["an exit", "exit;\n\n"],
    ["an exit with a status", "if (! extension_loaded('json')) {\n    exit(1);\n}\n\n"],
    ["a die", "die;\n\n"],
    ["a die with a message", "extension_loaded('json') or die('no json');\n\n"],
    ["an exit that is an operand", "extension_loaded('json') or exit;\n\n"],
    ["a die that is an operand", "extension_loaded('json') || die;\n\n"],
    ["an exit in a ternary", "extension_loaded('json') ? null : exit;\n\n"],
    ["a goto", "if (extension_loaded('json')) {\n    goto done;\n}\n\n"],
  ])("%s before a test makes it heuristic", async (_label, guard) => {
    expect(await levels(pest(`${guard}${test("one")}`))).toEqual(["one heuristic (pest)"]);
  });

  it("a hook, a dataset and a uses() call before the guard do not matter: the test after the guard is heuristic, the one before stays", async () => {
    const hooks = "uses()->group('redis');\n\nbeforeEach(function () {\n    $this->x = 1;\n});\n\ndataset('numbers', [1, 2]);\n\n";
    expect(await levels(pest(`${hooks}${test("early")}${TAKEN}${test("late")}`))).toEqual(["early verified", "late heuristic (pest)"]);
    expect(await levels(pest(`${hooks}${test("only")}`))).toEqual(["only verified"]);
  });

  it("an exit inside the closure of a test, a function, a method, a closure or an arrow function leaves that body only", async () => {
    const own = "test('own', function () {\n    if (! extension_loaded('json')) {\n        return;\n    }\n    expect(true)->toBeTrue();\n});\n\n";
    const fn = "function helper(): int\n{\n    return 1;\n}\n\n";
    const cls = "class Helper\n{\n    public function run(): int\n    {\n        throw new RuntimeException('x');\n    }\n}\n\n";
    const closure = "$maker = static function () {\n    exit;\n};\n\n$arrow = fn () => throw new RuntimeException('x');\n\n";
    expect(await levels(pest(`${own}${fn}${cls}${closure}${test("after")}`))).toEqual(["after verified", "own verified"]);
  });

  it("a method or a constant that is called exit is no exit", async () => {
    expect(await levels(pest(`$o->exit();\n$o->exit;\nMode::exit();\nMode::DIE;\n\n${test("one")}`))).toEqual(["one verified"]);
  });

  it("the name of a named argument is no exit (php 8.0 accepts any word, Pest 4.7 lists the test), its value is one", async () => {
    expect(await levels(pest(`$r = run_helper(exit: false);\n$s = run_helper(die: 1, other: 2);\n$t = new Runner(exit: false);\n\n${test("one")}`))).toEqual(["one verified"]);
    expect(await levels(pest(`run_helper(exit);\n\n${test("one")}`))).toEqual(["one heuristic (pest)"]);
    expect(await levels(pest(`run_helper(exit: exit);\n\n${test("one")}`))).toEqual(["one heuristic (pest)"]);
    expect(await levels(pest(`run_helper(flag: die);\n\n${test("one")}`))).toEqual(["one heuristic (pest)"]);
  });
});

describe("a Pest describe closure is a body of its own", () => {
  const describe_ = (inner: string): string => `describe('group', function () {\n${inner}});\n\n`;
  const nested = (name: string): string => `    it('${name}', function () {\n        expect(true)->toBeTrue();\n    });\n\n`;
  const IN_TAKEN = "    if (! extension_loaded('xyz_not_loaded')) {\n        return;\n    }\n\n";

  it("a return before a nested test: the nested test is heuristic, the tests outside the closure are not", async () => {
    expect(await levels(pest(`${describe_(IN_TAKEN + nested("nested"))}${test("plain")}`))).toEqual(["_group__→_it_nested heuristic (pest)", "plain verified"]);
  });

  it("a return after a nested test: that test stays verified, a later one is heuristic", async () => {
    expect(await levels(pest(describe_(`${nested("first")}${IN_TAKEN}${nested("second")}`)))).toEqual(["_group__→_it_first verified", "_group__→_it_second heuristic (pest)"]);
  });

  it("a return in an inner describe leaves the inner closure only", async () => {
    const inner = `    describe('inner', function () {\n        if (! extension_loaded('xyz_not_loaded')) {\n            return;\n        }\n        it('deep', function () {\n            expect(true)->toBeTrue();\n        });\n    });\n\n`;
    expect(await levels(pest(describe_(inner + nested("after inner"))))).toEqual(["_group__→__inner__→_it_deep heuristic (pest)", "_group__→_it_after_inner verified"]);
  });

  it("a guard of the file before the describe makes the nested tests heuristic; one after it does not", async () => {
    expect(await levels(pest(`${TAKEN}${describe_(nested("nested"))}`))).toEqual(["_group__→_it_nested heuristic (pest)"]);
    expect(await levels(pest(`${describe_(nested("nested"))}${TAKEN}${test("later")}`))).toEqual(["_group__→_it_nested verified", "later heuristic (pest)"]);
  });

  it("a return inside the closure of a nested test leaves that closure only", async () => {
    const own = "    it('own', function () {\n        if (! extension_loaded('json')) {\n            return;\n        }\n    });\n\n";
    expect(await levels(pest(describe_(own + nested("after own"))))).toEqual(["_group__→_it_after_own verified", "_group__→_it_own verified"]);
  });
});

describe("a PHPUnit test class that may not be declared when the file is loaded", () => {
  const HEAD = "<?php\n\nnamespace Tests;\n\nuse PHPUnit\\Framework\\TestCase;\n\n";
  const klass = (name = "FooTest", method = "testA", parent = "TestCase"): string => `class ${name} extends ${parent}\n{\n    public function ${method}(): void {}\n}\n\n`;
  const file = (body: string, path = "tests/FooTest.php"): PhpFile => ({ path, content: `${HEAD}${body}` });

  it("a plain class is verified", async () => {
    expect(await levels([file(klass())])).toEqual(["FooTest.testA verified"]);
  });

  it("a class in a braced namespace is a top-level declaration: verified", async () => {
    expect(await levels([{ path: "tests/FooTest.php", content: "<?php\n\nnamespace Tests {\n    use PHPUnit\\Framework\\TestCase;\n\n    class FooTest extends TestCase\n    {\n        public function testA(): void {}\n    }\n}\n" }])).toEqual(["FooTest.testA verified"]);
  });

  it.each([
    ["an if", `if (extension_loaded('xyz_not_loaded')) {\n${klass()}}\n`],
    ["an if with an else", `if (extension_loaded('xyz_not_loaded')) {\n} else {\n${klass()}}\n`],
    ["a class_exists guard", `if (! class_exists(FooTest::class)) {\n${klass()}}\n`],
    ["a function body", `function define_it(): void\n{\n${klass()}}\n\ndefine_it();\n`],
    ["a try block", `try {\n${klass()}} catch (Throwable) {\n}\n`],
    ["a return of the file before it", `${TAKEN}${klass()}`],
    ["a throw of the file before it", `if (! extension_loaded('json')) {\n    throw new RuntimeException('x');\n}\n\n${klass()}`],
    ["an exit before it", `extension_loaded('json') or exit;\n\n${klass()}`],
    ["a die before it", `if (! extension_loaded('json')) {\n    die('x');\n}\n\n${klass()}`],
  ])("a class in %s: its test is heuristic, with the reason", async (_label, body) => {
    expect(await levels([file(body)])).toEqual(["FooTest.testA heuristic (phpunit)"]);
  });

  it("a class before the guard stays verified", async () => {
    expect(await levels([file(`${klass()}${TAKEN}`)])).toEqual(["FooTest.testA verified"]);
  });

  it("a named argument called exit before the class is no exit; an exit that is a value of an argument is one", async () => {
    expect(await levels([file(`$r = run_helper(exit: false);\n\n${klass()}`)])).toEqual(["FooTest.testA verified"]);
    expect(await levels([file(`run_helper(exit);\n\n${klass()}`)])).toEqual(["FooTest.testA heuristic (phpunit)"]);
  });

  it("a class with no parent is no test class: an exit before it changes nothing, and a test-named method of it is no test", async () => {
    expect(await levels([file(`defined('ABSPATH') || exit;\n\nclass Plain\n{\n    public function testable(): void {}\n}\n\n${klass()}`)])).toEqual(["FooTest.testA heuristic (phpunit)"]);
    expect(await levels([file("defined('ABSPATH') || exit;\n\nclass Plain\n{\n    public function testable(): void {}\n}\n")])).toEqual([]);
  });

  it("a return in a function or a method before the class changes nothing", async () => {
    expect(await levels([file(`function helper(): int\n{\n    return 1;\n}\n\n${klass()}`)])).toEqual(["FooTest.testA verified"]);
  });

  it("a class that inherits its tests: the heuristic follows the parent, the trait and the child", async () => {
    const parent = "abstract class BaseCase extends TestCase\n{\n    public function testShared(): void {}\n}\n\n";
    expect(await levels([file(`${parent}${klass("FooTest", "testOwn", "BaseCase")}`)])).toEqual(["FooTest.testOwn verified", "FooTest.testShared verified"]);
    expect(await levels([file(`${parent}${TAKEN}class FooTest extends BaseCase {}\n`)])).toEqual(["FooTest.testShared heuristic (phpunit)"]);
    expect(await levels([file(`${parent}if (extension_loaded('xyz_not_loaded')) {\n    class FooTest extends BaseCase {}\n}\n`)])).toEqual(["FooTest.testShared heuristic (phpunit)"]);
    expect(await levels([file(`${TAKEN}trait Shared\n{\n    public function testFromTrait(): void {}\n}\n\nclass FooTest extends TestCase\n{\n    use Shared;\n}\n`)])).toEqual(["FooTest.testFromTrait heuristic (phpunit)"]);
  });

  it("a parent declared after a return or in a condition, in another file, makes the tests of its children heuristic", async () => {
    const parent = "abstract class BaseCase extends TestCase\n{\n    public function testShared(): void {}\n}\n";
    const child = file("class FooTest extends BaseCase {}\n");
    expect(await levels([file(`${TAKEN}${parent}`, "tests/BaseCase.php"), child])).toEqual(["FooTest.testShared heuristic (phpunit)"]);
    expect(await levels([file(`if (extension_loaded('xyz_not_loaded')) {\n${parent}}\n`, "tests/BaseCase.php"), child])).toEqual(["FooTest.testShared heuristic (phpunit)"]);
    expect(await levels([file(parent, "tests/BaseCase.php"), child])).toEqual(["FooTest.testShared verified"]);
  });

  it("a parent after a return that holds no test does not make the tests of its children heuristic", async () => {
    const plain = "abstract class BaseCase extends TestCase\n{\n    protected function helper(): void {}\n}\n";
    expect(await levels([file(`${TAKEN}${plain}`, "tests/BaseCase.php"), file(klass("FooTest", "testA", "BaseCase"))])).toEqual(["FooTest.testA verified"]);
  });
});
