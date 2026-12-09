/**
 * A type that follows a `return`, `throw` or `goto` of its file that may be taken (PHP 8.3, php-src `Zend/zend_compile.c` `zend_compile_class_decl`, PHP manual `return` and `include`):
 * - a class, interface, trait or enum whose name is free and that has no parent, interface or trait is bound when the file is compiled; any other is declared by a `DECLARE_CLASS` opcode at its
 *   place, and a name that is in use when the file is compiled also gets that opcode. A taken `return` or `throw` skips it, and the includer goes on, so the call into the type may bind the
 *   declaration of another file that was loaded first (a `class_exists`, `interface_exists`, `trait_exists`, `enum_exists` or `defined` guard is how a file says so): the call is `heuristic`;
 * - `exit` and `die` end the process, so nothing runs after a taken one and no other declaration can take the call: the type stays `verified`;
 * - a top-level function is added to the function table when the file is compiled, and a name in use is a fatal error then: a function after a guard stays `verified`;
 * - the name of a named argument (`make_app(exit: false)`) is a label, not an exit.
 * `fixtures/php/guards/<ID>/` holds the request files (`request/`), the scripts the PHP CLI ran (`oracle/`) with their output (`oracle.txt`) and the calls the worker must emit (`expected.json`).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONDITIONAL_REASON } from "../adapters/jvm-php/src/worker/common/edge-fact.js";
import { analyzePhp, type PhpFile } from "./fixtures/php/harness.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "php", "guards");

interface Expected {
  readonly rule: string;
  readonly source: string;
  readonly oracle: readonly string[];
  readonly calls: readonly string[];
}

function filesOf(directory: string, base = directory): PhpFile[] {
  const found: PhpFile[] = [];
  for (const entry of readdirSync(directory).sort()) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) found.push(...filesOf(full, base));
    else if (entry.endsWith(".php")) found.push({ path: path.relative(base, full).split(path.sep).join("/"), content: readFileSync(full, "utf8") });
  }
  return found;
}

/** `from -> to resolution` of every call to a declaration of the request, sorted. */
async function calls(files: readonly PhpFile[]): Promise<string[]> {
  const response = await analyzePhp(files);
  return response.edges
    .filter((edge) => edge.kind === "CALLS" && edge.to.kind !== "UnknownExternal")
    .map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`)
    .sort();
}

const FIXTURES = readdirSync(ROOT).filter((entry) => statSync(path.join(ROOT, entry)).isDirectory()).sort();

describe("php: calls into a type declared after a point where its file may leave (fixtures run with the PHP CLI)", () => {
  it.each(FIXTURES)("%s", async (id) => {
    const expected = JSON.parse(readFileSync(path.join(ROOT, id, "expected.json"), "utf8")) as Expected;
    const files = filesOf(path.join(ROOT, id, "request"));
    expect(await calls(files)).toEqual([...expected.calls].sort());
    expect(readFileSync(path.join(ROOT, id, "oracle.txt"), "utf8")).toContain("php 8.3");
    // A heuristic fact shows its doubt in the response, not only in the level.
    const response = await analyzePhp(files);
    for (const edge of response.edges.filter((candidate) => candidate.kind === "CALLS" && candidate.resolution === "heuristic" && candidate.to.kind !== "UnknownExternal")) {
      expect(edge.ambiguity?.reason, `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`).toBeTypeOf("string");
    }
  });

  it("the doubt of a guard that returns is the one of a declaration made at run time", async () => {
    const files = filesOf(path.join(ROOT, "RG-02", "request"));
    const response = await analyzePhp(files);
    const edge = response.edges.find((candidate) => candidate.kind === "CALLS" && candidate.to.qualifiedName === "Slugger.slug");
    expect(edge?.resolution).toBe("heuristic");
    expect(edge?.ambiguity?.reason).toBe(CONDITIONAL_REASON);
  });
});

const SLUGGER = "class Slugger\n{\n    public static function slug(string $t): string\n    {\n        return 'plugin:' . $t;\n    }\n}\n";
const POST = "<?php\n\nclass Post\n{\n    public function permalink(string $t): string\n    {\n        return Slugger::slug($t);\n    }\n}\n";
const SLUG_CALL = "Post.permalink -> Slugger.slug";

/** The request of one guard form: the file with the guard and the class, and the file that calls into the class. */
function guarded(before: string, after = ""): PhpFile[] {
  return [
    { path: "plugin/Slugger.php", content: `<?php\n\n${before}${SLUGGER}${after}` },
    { path: "plugin/Post.php", content: POST },
  ];
}

describe("php: every form of a return, throw or goto before a class caps the calls into it", () => {
  it.each([
    ["class_exists with false, braces", "if (class_exists('Slugger', false)) {\n    return;\n}\n\n"],
    ["class_exists with the autoloader, no braces", "if (class_exists('Slugger')) return;\n\n"],
    ["a leading backslash and ::class", "if (\\class_exists(\\Slugger::class, false)) {\n    return;\n}\n\n"],
    ["a negation with the return in the else branch", "if (! class_exists('Slugger', false)) {\n} else {\n    return;\n}\n\n"],
    ["interface_exists", "if (interface_exists('Slugger', false)) {\n    return;\n}\n\n"],
    ["trait_exists", "if (trait_exists('Slugger', false)) {\n    return;\n}\n\n"],
    ["enum_exists", "if (enum_exists('Slugger', false)) {\n    return;\n}\n\n"],
    ["function_exists", "if (function_exists('slug')) {\n    return;\n}\n\n"],
    ["a defined() constant", "if (defined('SLUGGER_LOADED')) {\n    return;\n}\ndefine('SLUGGER_LOADED', true);\n\n"],
    ["a negated defined() of ABSPATH", "if (! defined('ABSPATH')) {\n    return;\n}\n\n"],
    ["a PHP version test", "if (\\PHP_VERSION_ID >= 80000) {\n    return;\n}\n\n"],
    ["a return with a value", "if (class_exists('Slugger', false)) {\n    return 0;\n}\n\n"],
    ["a throw statement", "if (class_exists('Slugger', false)) {\n    throw new RuntimeException('loaded');\n}\n\n"],
    ["a throw in an && expression", "class_exists('Slugger', false) && throw new LogicException('loaded');\n\n"],
    ["a throw in an or expression", "class_exists('Slugger', false) or throw new LogicException('loaded');\n\n"],
    ["a throw in a ternary", "$ok = class_exists('Slugger', false) ? throw new LogicException('loaded') : true;\n\n"],
    ["a throw in a match arm", "$ok = match (true) {\n    class_exists('Slugger', false) => throw new LogicException('loaded'),\n    default => true,\n};\n\n"],
    ["a return in a try block", "try {\n    if (class_exists('Slugger', false)) {\n        return;\n    }\n} catch (Throwable $e) {\n}\n\n"],
    ["a return in a catch block", "try {\n    $x = 1;\n} catch (Throwable $e) {\n    return;\n}\n\n"],
    ["a return in a loop", "foreach ([1] as $one) {\n    return;\n}\n\n"],
    ["a return in a switch", "switch (PHP_OS_FAMILY) {\n    case 'Nope':\n        return;\n}\n\n"],
    ["a goto", "if (class_exists('Slugger', false)) {\n    goto done;\n}\n\n"],
    ["a return that is always taken", "return;\n\n"],
    ["two guards", "if (class_exists('Slugger', false)) {\n    return;\n}\nif (defined('X')) {\n    return;\n}\n\n"],
  ])("%s", async (_label, guard) => {
    expect(await calls(guarded(guard))).toEqual([`${SLUG_CALL} heuristic`]);
  });

  it("a guard in a braced namespace caps the class that follows it", async () => {
    const files: PhpFile[] = [
      { path: "plugin/Slugger.php", content: `<?php\n\nnamespace Acme {\n    if (\\class_exists(Slugger::class, false)) {\n        return;\n    }\n\n    ${SLUGGER.replace(/\n/gu, "\n    ")}}\n` },
      { path: "plugin/Post.php", content: "<?php\n\nnamespace Acme;\n\nclass Post\n{\n    public function permalink(string $t): string\n    {\n        return Slugger::slug($t);\n    }\n}\n" },
    ];
    expect(await calls(files)).toEqual(["Acme\\Post.permalink -> Acme\\Slugger.slug heuristic"]);
  });
});

describe("php: what does not cap a call into a class", () => {
  it.each([
    ["an exit with defined()", "defined('ABSPATH') || exit;\n\n"],
    ["an if with an exit", "if (! defined('ABSPATH')) {\n    exit;\n}\n\n"],
    ["an exit with a status", "if (! defined('ABSPATH')) {\n    exit(1);\n}\n\n"],
    ["a die", "defined('ABSPATH') or die;\n\n"],
    ["a die with a message", "if (! defined('ABSPATH')) {\n    die('Direct access');\n}\n\n"],
    ["an exit as a ternary branch", "defined('ABSPATH') ? null : exit;\n\n"],
    ["a return in a function", "function helper(): int\n{\n    return 1;\n}\n\n"],
    ["a return in a closure", "$maker = function () {\n    return 1;\n};\n\n"],
    ["a return in an arrow function", "$arrow = fn () => 1;\n$thrower = fn () => throw new RuntimeException('x');\n\n"],
    ["a return in a method of another class", "class Other\n{\n    public function run(): int\n    {\n        return 1;\n    }\n}\n\n"],
    ["a throw in a function", "function boom(): void\n{\n    throw new RuntimeException('x');\n}\n\n"],
    ["a named argument called exit", "$app = make_app(exit: false);\n\n"],
    ["a named argument called die", "$app = make_app(die: false);\n\n"],
    ["a member or a constant called exit", "$o->exit();\n$o->exit;\nMode::exit();\nMode::DIE;\n\n"],
  ])("%s", async (_label, before) => {
    expect(await calls(guarded(before))).toEqual([`${SLUG_CALL} verified`]);
  });

  it("a guard after the class changes nothing", async () => {
    expect(await calls(guarded("", "\nif (class_exists('Other', false)) {\n    return;\n}\n"))).toEqual([`${SLUG_CALL} verified`]);
    expect(await calls(guarded("", "\nif (class_exists('Other', false)) {\n    throw new RuntimeException('x');\n}\n"))).toEqual([`${SLUG_CALL} verified`]);
  });

  it("a class that follows an exit stays verified when it holds a method called test*, with no parent", async () => {
    const klass = "class My_Api\n{\n    public function test_connection()\n    {\n        return self::ping();\n    }\n\n    public static function ping()\n    {\n        return 'pong';\n    }\n}\n";
    const files: PhpFile[] = [
      { path: "inc/class-my-api.php", content: `<?php\ndefined('ABSPATH') || exit;\n\n${klass}` },
      { path: "plugin.php", content: "<?php\ndefined('ABSPATH') || exit;\n\nfunction status()\n{\n    return My_Api::ping();\n}\n" },
    ];
    expect(await calls(files)).toEqual(["My_Api.test_connection -> My_Api.ping verified", "status -> My_Api.ping verified"]);
  });

  it("a function that follows a defined() guard that returns stays verified: another declaration of the name is a fatal error", async () => {
    const files: PhpFile[] = [
      { path: "plugin/compat.php", content: "<?php\n\nif (defined('STR_SLUG_COMPAT')) {\n    return;\n}\n\nfunction str_slug(string $s): string\n{\n    return strtolower($s);\n}\n" },
      { path: "plugin/Post.php", content: "<?php\n\nclass Post\n{\n    public function slug(string $t): string\n    {\n        return str_slug($t);\n    }\n}\n" },
    ];
    expect(await calls(files)).toEqual(["Post.slug -> str_slug verified"]);
  });
});

describe("php: a class that is not a test class does not become heuristic for a test-named method", () => {
  it.each([
    ["a guard that exits", "defined('ABSPATH') || exit;\n\n"],
    ["an if with an exit", "if (! defined('ABSPATH')) {\n    exit;\n}\n\n"],
  ])("%s", async (_label, guard) => {
    const klass = "class Probe\n{\n    public function testable()\n    {\n        return self::ping();\n    }\n\n    public static function ping()\n    {\n        return 1;\n    }\n}\n";
    expect(await calls([{ path: "src/Probe.php", content: `<?php\n${guard}${klass}` }])).toEqual(["Probe.testable -> Probe.ping verified"]);
  });
});

describe("php: a class or function that the request checks for existence", () => {
  const PLAIN = `<?php\n\n${SLUGGER}`;
  /** The request: the loader with the check, the file with the class (no guard of its own), and the caller. */
  const withLoader = (loader: string): PhpFile[] => [
    { path: "plugin/loader.php", content: `<?php\n\n${loader}` },
    { path: "plugin/Slugger.php", content: PLAIN },
    { path: "plugin/Post.php", content: POST },
  ];
  const REQUIRE = "    require __DIR__ . '/Slugger.php';\n";

  it.each([
    ["class_exists with a literal", `if (! class_exists('Slugger', false)) {\n${REQUIRE}}\n`],
    ["a double quoted literal", `if (! class_exists("Slugger")) {\n${REQUIRE}}\n`],
    ["a leading backslash and a leading backslash on the function", `if (! \\class_exists('\\\\Slugger', false)) {\n${REQUIRE}}\n`],
    ["a named argument", `if (! class_exists(class: 'Slugger', autoload: false)) {\n${REQUIRE}}\n`],
    ["another case", `if (! class_exists('SLUGGER', false)) {\n${REQUIRE}}\n`],
    ["Slugger::class", `if (! class_exists(Slugger::class)) {\n${REQUIRE}}\n`],
    ["interface_exists", `if (! interface_exists('Slugger')) {\n${REQUIRE}}\n`],
    ["trait_exists", `if (! trait_exists('Slugger')) {\n${REQUIRE}}\n`],
    ["enum_exists", `if (! enum_exists('Slugger')) {\n${REQUIRE}}\n`],
    ["a require_once with a constant path", `if (! class_exists('Slugger')) {\n    require_once ABSPATH . 'Slugger.php';\n}\n`],
    ["a check in the body of a function", `function load_slugger()\n{\n    if (! class_exists('Slugger', false)) {\n    ${REQUIRE}    }\n}\n`],
    ["a check in a ternary", `$loaded = class_exists('Slugger') ? true : (require __DIR__ . '/Slugger.php');\n`],
    ["a check that is only a condition of a call", `if (class_exists('Slugger')) {\n    $x = 1;\n}\n`],
  ])("%s caps the calls into the class", async (_label, loader) => {
    expect(await calls(withLoader(loader))).toEqual([`${SLUG_CALL} heuristic`]);
  });

  it("a name resolved with the namespace and the imports of the file", async () => {
    const klass = `<?php\n\nnamespace Acme\\Compat;\n\n${SLUGGER}`;
    const post = "<?php\n\nnamespace Acme;\n\nuse Acme\\Compat\\Slugger;\n\nclass Post\n{\n    public function permalink(string $t): string\n    {\n        return Slugger::slug($t);\n    }\n}\n";
    const request = (loader: string): PhpFile[] => [
      { path: "plugin/loader.php", content: loader },
      { path: "plugin/Compat/Slugger.php", content: klass },
      { path: "plugin/Post.php", content: post },
    ];
    const caller = "Acme\\Post.permalink -> Acme\\Compat\\Slugger.slug";
    expect(await calls(request("<?php\n\nnamespace Acme;\n\nuse Acme\\Compat\\Slugger as S;\n\nif (! class_exists(S::class)) {\n    require __DIR__ . '/Compat/Slugger.php';\n}\n"))).toEqual([`${caller} heuristic`]);
    expect(await calls(request("<?php\n\nnamespace Acme\\Compat;\n\nif (! class_exists(Slugger::class)) {\n    require __DIR__ . '/Compat/Slugger.php';\n}\n"))).toEqual([`${caller} heuristic`]);
    expect(await calls(request("<?php\n\nif (! class_exists('Acme\\\\Compat\\\\Slugger')) {\n    require __DIR__ . '/Compat/Slugger.php';\n}\n"))).toEqual([`${caller} heuristic`]);
    // The same short name in another namespace is another class: `Slugger::class` in `Acme` is `Acme\Slugger`, and the class of the request is `Acme\Compat\Slugger`.
    expect(await calls(request("<?php\n\nnamespace Acme;\n\nif (! class_exists(Slugger::class)) {\n    $unused = 1;\n}\n"))).toEqual([`${caller} verified`]);
    expect(await calls(request("<?php\n\nif (! class_exists('Slugger')) {\n    $unused = 1;\n}\n"))).toEqual([`${caller} verified`]);
  });

  it("function_exists caps the calls into the function, and a built-in check of another name changes nothing", async () => {
    const files = (check: string): PhpFile[] => [
      { path: "plugin/loader.php", content: `<?php\n\n${check}` },
      { path: "plugin/compat.php", content: "<?php\n\nfunction str_slug(string $s): string\n{\n    return strtolower($s);\n}\n" },
      { path: "plugin/Post.php", content: "<?php\n\nclass Post\n{\n    public function slug(string $t): string\n    {\n        return str_slug($t);\n    }\n}\n" },
    ];
    expect(await calls(files("if (! function_exists('str_slug')) {\n    require __DIR__ . '/compat.php';\n}\n"))).toEqual(["Post.slug -> str_slug heuristic"]);
    // A guard that asks about another name still decides whether `compat.php` is loaded at all, so every function of that file is capped (`includes.ts`).
    expect(await calls(files("if (! function_exists('str_other')) {\n    require __DIR__ . '/compat.php';\n}\n"))).toEqual(["Post.slug -> str_slug heuristic"]);
    // A function and a class have names of their own: `class_exists('str_slug')` asks about a class, and the require under it is still conditional.
    expect(await calls(files("if (! class_exists('str_slug')) {\n    require __DIR__ . '/compat.php';\n}\n"))).toEqual(["Post.slug -> str_slug heuristic"]);
    // The same require with no condition around it loads the file whenever the loader runs.
    expect(await calls(files("require __DIR__ . '/compat.php';\n"))).toEqual(["Post.slug -> str_slug verified"]);
    // And the other way round.
    expect(await calls(withLoader("if (! function_exists('Slugger')) {\n    $unused = 1;\n}\n"))).toEqual([`${SLUG_CALL} verified`]);
  });

  it("a function_exists guard that returns caps the function too (the check names it)", async () => {
    const files: PhpFile[] = [
      { path: "plugin/compat.php", content: "<?php\n\nif (function_exists('str_slug')) {\n    return;\n}\n\nfunction str_slug(string $s): string\n{\n    return strtolower($s);\n}\n" },
      { path: "plugin/Post.php", content: "<?php\n\nclass Post\n{\n    public function slug(string $t): string\n    {\n        return str_slug($t);\n    }\n}\n" },
    ];
    expect(await calls(files)).toEqual(["Post.slug -> str_slug heuristic"]);
  });

  it("a check of another name, a name that is not read and a method of that name change nothing", async () => {
    expect(await calls(withLoader("if (! \\class_exists('Other', false)) {\n    $unused = 1;\n}\n"))).toEqual([`${SLUG_CALL} verified`]);
    expect(await calls(withLoader("$o->class_exists('Slugger');\nSomething::class_exists('Slugger');\n"))).toEqual([`${SLUG_CALL} verified`]);
    expect(await calls(withLoader("if (! class_exists(Other::class . 'Slugger')) {\n    $unused = 1;\n}\n"))).toEqual([`${SLUG_CALL} verified`]);
  });

  it("the Laravel helper that is declared inside function_exists() stays heuristic, a file that only exits stays verified", async () => {
    const helper = "<?php\n\nif (! function_exists('tap_value')) {\n    function tap_value($value)\n    {\n        return $value;\n    }\n}\n";
    const user = "<?php\n\nclass User1\n{\n    public function go()\n    {\n        return tap_value(1);\n    }\n}\n";
    expect(await calls([{ path: "helpers.php", content: helper }, { path: "User1.php", content: user }])).toEqual(["User1.go -> tap_value heuristic"]);
    expect(await calls(guarded("defined('ABSPATH') || exit;\n\n"))).toEqual([`${SLUG_CALL} verified`]);
  });

  it("the facts of the check do not stay on the outlines", async () => {
    const response = await analyzePhp(withLoader(`if (! class_exists('Slugger')) {\n${REQUIRE}}\n`));
    expect(JSON.stringify(response)).not.toContain("checkedNames");
  });
});
