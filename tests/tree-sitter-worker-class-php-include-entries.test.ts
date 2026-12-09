/**
 * The map of which file loads which, one request wide (`php/include-map.ts`), checked against the PHP CLI (the fixtures `CF-24` to `CF-31` hold the runs) and with the variants of each form:
 * - the files that no include site may load are entry points, and PHP runs each of them alone: a file is sure only when every entry point that reaches it reaches it through sites that always run;
 *   the files of a `tests` or `test` directory are programs of their own and are not read;
 * - a site whose path is read only by its literal end caps when its file is not sure either, so the walk is repeated until the set stops growing (bounded);
 * - a path that starts with a literal (`'x.php'`, `'./x.php'`) names every file that ends like it and never makes one sure;
 * - a constant that the request defines and does not resolve makes every site that uses it conditional;
 * - only `??=` short-circuits among the assignments;
 * - a class declared twice in one file keeps the exemption of its own calls only for members that every declaration has.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, type PhpFile } from "./fixtures/php/harness.js";

const KINDS = new Set(["CALLS", "INHERITS", "IMPLEMENTS"]);

async function edges(files: Record<string, string>): Promise<string[]> {
  const list: PhpFile[] = Object.entries(files).map(([path, content]) => ({ path, content }));
  const response = await analyzePhp(list);
  return response.edges
    .filter((edge) => KINDS.has(edge.kind) && edge.to.kind !== "UnknownExternal")
    .map((edge) => `${edge.kind} ${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`)
    .sort();
}

const lib = (cls: string, meth = "go"): string => `<?php\nclass ${cls} {\n    public static function ${meth}() { return 1; }\n}\n`;
const CORE = lib("Core_Z");
const RUN = "function z_run() { return \\Core_Z::go(); }\n";
const HEURISTIC = ["CALLS z_run -> Core_Z.go heuristic"];
const VERIFIED = ["CALLS z_run -> Core_Z.go verified"];
const guarded = (include: string): string => `<?php\nif (! defined('ZZ_LOADED')) {\n    define('ZZ_LOADED', true);\n    ${include}\n}\n${RUN}`;

describe("php include map: entry points", () => {
  const MAIN = guarded("require_once __DIR__ . '/src/core.php';");
  it.each([
    ["a second entry point that requires the file without a condition", { "z.php": MAIN, "src/core.php": CORE, "bin/cli.php": "<?php\nrequire_once dirname(__DIR__) . '/src/core.php';\n" }, HEURISTIC],
    ["a command file of a plugin", { "z.php": MAIN, "src/core.php": CORE, "cli/command.php": "<?php\nrequire_once dirname(__DIR__) . '/src/core.php';\n" }, HEURISTIC],
    ["a file that only an entry point loads without a condition and another loads in a function", { "z.php": "<?php\nrequire_once __DIR__ . '/src/core.php';\n" + RUN, "src/core.php": CORE, "admin/page.php": "<?php\nfunction boot() {\n    require_once dirname(__DIR__) . '/src/core.php';\n}\n" }, HEURISTIC],
    ["a file that a second entry point loads under a guard", { "z.php": "<?php\nrequire_once __DIR__ . '/src/core.php';\n" + RUN, "src/core.php": CORE, "cli.php": "<?php\nif (! class_exists('Core_Z')) {\n    require_once __DIR__ . '/src/core.php';\n}\n" }, HEURISTIC],
    ["a file that the second entry point reaches through a chain of unconditional requires", { "z.php": MAIN, "src/core.php": CORE, "mid.php": "<?php\nrequire_once __DIR__ . '/src/core.php';\n", "cli.php": "<?php\nrequire_once __DIR__ . '/mid.php';\n" }, HEURISTIC],
    ["two entry points that both require it without a condition (control)", { "z.php": "<?php\nrequire_once __DIR__ . '/src/core.php';\n" + RUN, "src/core.php": CORE, "cli.php": "<?php\nrequire_once __DIR__ . '/src/core.php';\n" }, VERIFIED],
    ["one entry point that requires it without a condition (control)", { "z.php": "<?php\nrequire_once __DIR__ . '/src/core.php';\n" + RUN, "src/core.php": CORE }, VERIFIED],
    ["two files that require each other and no entry point reaches", { "a.php": "<?php\nrequire_once __DIR__ . '/b.php';\n" + RUN, "b.php": `<?php\nrequire_once __DIR__ . '/a.php';\n${CORE.slice(6)}` }, HEURISTIC],
  ] as const)("%s", async (_title, files, expected) => {
    expect(await edges(files)).toEqual(expected);
  });

  // A file of a `tests` or `test` directory is a program of its own: PHPUnit includes it, the plugin does not.
  it.each(["tests/bootstrap.php", "test/bootstrap.php", "Tests/bootstrap.php", "plugin/tests/unit/bootstrap.php"])("%s that requires the class files without a condition leaves a guarded file conditional", async (path) => {
    expect(await edges({ "z.php": MAIN, "src/core.php": CORE, [path]: "<?php\nrequire_once dirname(__DIR__) . '/src/core.php';\n" })).toEqual(HEURISTIC);
  });

  it.each(["tests/bootstrap.php", "test/bootstrap.php", "Tests/bootstrap.php"])("the scaffolded bootstrap %s that requires the main file in a function leaves the plugin sure", async (path) => {
    const files = {
      "z.php": `<?php\ndefine('Z_PATH', plugin_dir_path(__FILE__));\nrequire_once Z_PATH . 'src/core.php';\n${RUN}`,
      "src/core.php": CORE,
      [path]: "<?php\nfunction _manually_load_plugin() {\n    require dirname(dirname(__FILE__)) . '/z.php';\n}\ntests_add_filter('muplugins_loaded', '_manually_load_plugin');\n",
    };
    expect(await edges(files)).toEqual(VERIFIED);
  });

  it("a bootstrap outside a tests directory is read as a program of the plugin (the phpunit.xml that names it is not given to the worker)", async () => {
    const files = {
      "z.php": `<?php\ndefine('Z_PATH', plugin_dir_path(__FILE__));\nrequire_once Z_PATH . 'src/core.php';\n${RUN}`,
      "src/core.php": CORE,
      "phpunit/bootstrap.php": "<?php\nfunction _manually_load_plugin() {\n    require dirname(__DIR__) . '/z.php';\n}\n",
    };
    expect(await edges(files)).toEqual(HEURISTIC);
    // A directory whose name only starts with `tests` is no tests directory.
    expect(await edges({ ...files, "phpunit/bootstrap.php": "<?php\n", "testsuite/bootstrap.php": "<?php\nfunction boot() {\n    require dirname(__DIR__) . '/z.php';\n}\n" })).toEqual(HEURISTIC);
  });

  it("constants that a tests file defines are not read", async () => {
    const files = {
      "z.php": `<?php\ndefine('Z_DIR', __DIR__ . '/src/');\nrequire_once Z_DIR . 'core.php';\n${RUN}`,
      "src/core.php": CORE,
      "tests/bootstrap.php": "<?php\ndefine('Z_DIR', __DIR__ . '/fixtures/');\n",
    };
    expect(await edges(files)).toEqual(VERIFIED);
  });
});

describe("php include map: a path that is read only by its literal end", () => {
  const OUTER = "<?php\nif (! class_exists('Mid_Z')) {\n    require_once __DIR__ . '/src/mid.php';\n}\n" + RUN;
  const mid = (inner: string): string => `<?php\n${inner}\nclass Mid_Z {}\n`;
  it.each([
    ["dirname(__FILE__)", "require_once dirname(__FILE__) . '/core.php';"],
    ["DIRECTORY_SEPARATOR", "require_once __DIR__ . DIRECTORY_SEPARATOR . 'core.php';"],
    ["an interpolated string", "$d = __DIR__;\nrequire_once \"{$d}/core.php\";"],
    ["a variable", "$d = __DIR__;\nrequire_once $d . '/core.php';"],
    ["a constant of the host", "require_once ABSPATH . 'src/core.php';"],
    ["a constant that the request does not resolve", "require_once Z_DIR . 'core.php';"],
    ["a bare relative path", "require_once 'core.php';"],
    ["a path of two literals", "require_once 'sub/' . '../core.php';"],
  ])("%s in a file that a guard loads caps the file it names", async (_title, inner) => {
    expect(await edges({ "z.php": OUTER, "src/mid.php": mid(inner), "src/core.php": CORE, "src/other/define.php": "<?php\ndefine('Z_DIR', 1);\n" })).toEqual(HEURISTIC);
  });

  it("two levels of such includes are followed until the set stops growing", async () => {
    const files = {
      "z.php": OUTER,
      "src/mid.php": mid("require_once $base . '/mid2.php';"),
      "src/mid2.php": "<?php\nrequire_once $base . '/mid3.php';\n",
      "src/mid3.php": "<?php\nrequire_once $base . '/core.php';\n",
      "src/core.php": CORE,
    };
    expect(await edges(files)).toEqual(HEURISTIC);
  });

  it("the same includes in files that always load caps nothing", async () => {
    const files = {
      "z.php": `<?php\nrequire_once __DIR__ . '/src/mid.php';\n${RUN}`,
      "src/mid.php": mid("require_once __DIR__ . DIRECTORY_SEPARATOR . 'core.php';"),
      "src/core.php": CORE,
    };
    expect(await edges(files)).toEqual(VERIFIED);
  });

  it("a site in a function of a file that always loads is conditional", async () => {
    expect(await edges({ "z.php": `<?php\nfunction boot($base) {\n    require_once $base . 'src/core.php';\n}\n${RUN}`, "src/core.php": CORE })).toEqual(HEURISTIC);
  });

  it("a chain longer than the rounds the walk may take makes every file conditional, with a warning", async () => {
    const files: Record<string, string> = { "z.php": `<?php\nif (! class_exists('Mid_Z')) {\n    require_once $base . 'c0.php';\n}\n${RUN}`, "core.php": CORE, "other.php": lib("Other_Z") + "function other_run() { return Other_Z::go(); }\n" };
    for (let at = 0; at < 12; at += 1) files[`c${String(at)}.php`] = `<?php\nrequire_once $base . '${at === 11 ? "core" : `c${String(at + 1)}`}.php';\n`;
    const response = await analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content })));
    const lines = response.edges.filter((edge) => edge.kind === "CALLS" && edge.to.kind !== "UnknownExternal").map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`);
    expect(lines).toContain("z_run -> Core_Z.go heuristic");
    expect(lines).toContain("other_run -> Other_Z.go heuristic");
    expect(response.warnings.some((warning) => warning.includes("include map"))).toBe(true);
  });
});

describe("php include map: a path that does not start with a place PHP knows", () => {
  const guard = (include: string): string => `<?php\nif (! class_exists('Core_Z')) {\n    ${include}\n}\n${RUN}`;
  it.each([
    ["a bare path", "require_once 'core.php';", { "z.php": "", "core.php": CORE }],
    ["a path in a subdirectory", "require_once 'src/core.php';", { "z.php": "", "src/core.php": CORE }],
    ["a double-quoted path", 'require_once "core.php";', { "z.php": "", "core.php": CORE }],
    ["include_once with parentheses", "include_once('core.php');", { "z.php": "", "core.php": CORE }],
    ["a path that starts with ./", "require_once './core.php';", { "z.php": "", "core.php": CORE }],
    ["a path that starts with ../", "require_once '../core.php';", { "sub/z.php": "", "core.php": CORE }],
    ["a file of another directory that ends like the path", "require_once 'inc/core.php';", { "lib/z.php": "", "lib/inc/core.php": CORE }],
  ] as const)("%s in a guard caps every file it may be", async (_title, include, files) => {
    const [first] = Object.keys(files);
    expect(await edges({ ...files, [first as string]: guard(include) })).toEqual(HEURISTIC);
  });

  it("a bare path that always runs in a file that always loads caps nothing and takes no file out of the entry points", async () => {
    expect(await edges({ "z.php": `<?php\nrequire_once 'core.php';\n${RUN}`, "core.php": CORE })).toEqual(VERIFIED);
  });

  it("a bare path in a file that a guard loads caps the file it names", async () => {
    expect(await edges({ "z.php": "<?php\nif (! class_exists('Mid_Z')) {\n    require_once __DIR__ . '/mid.php';\n}\n" + RUN, "mid.php": "<?php\nrequire_once 'core.php';\nclass Mid_Z {}\n", "core.php": CORE })).toEqual(HEURISTIC);
  });

  it("two files of one name in different directories are both capped", async () => {
    const files = { "a/z.php": "<?php\nif (! class_exists('Core_Z')) {\n    require_once 'core.php';\n}\nfunction z_run() { return Core_Z::go() . Core_Y::go(); }\n", "a/core.php": CORE, "b/core.php": lib("Core_Y") };
    expect(await edges(files)).toEqual(["CALLS z_run -> Core_Y.go heuristic", "CALLS z_run -> Core_Z.go heuristic"]);
  });

  it("a path that names a file of the request exactly and a guard around it cap as before", async () => {
    expect(await edges({ "z.php": guard("require_once __DIR__ . '/core.php';"), "core.php": CORE })).toEqual(HEURISTIC);
  });
});

describe("php include map: constants", () => {
  const OWN = (defs: string, include = "require_once Z_DIR . 'core.php';"): string => `<?php\n${defs}\n${include}\n${RUN}`;
  it.each([
    ["a define under a defined() guard", OWN("if (! defined('Z_DIR')) {\n    define('Z_DIR', __DIR__ . '/lib/');\n}")],
    ["a define under a defined() guard with plugin_dir_path", OWN("if (! defined('Z_DIR')) {\n    define('Z_DIR', plugin_dir_path(__FILE__) . 'lib/');\n}")],
    ["a define in a function", OWN("function boot() {\n    define('Z_DIR', __DIR__ . '/lib/');\n}")],
    ["a constant defined twice in an if and its else", OWN("if (PHP_VERSION_ID > 70000) {\n    define('Z_DIR', __DIR__ . '/lib/');\n} else {\n    define('Z_DIR', __DIR__ . '/lib/');\n}")],
    ["a constant defined twice in a row", OWN("define('Z_DIR', __DIR__ . '/lib/');\ndefine('Z_DIR', __DIR__ . '/lib/');")],
    ["a constant whose value is not read", OWN("define('Z_DIR', get_dir());")],
    ["a constant defined after the include", `<?php\nrequire_once Z_DIR . 'core.php';\ndefine('Z_DIR', __DIR__ . '/lib/');\n${RUN}`],
    ["a constant defined by another constant that a guard defines", OWN("if (! defined('Z_A')) {\n    define('Z_A', __DIR__ . '/');\n}\ndefine('Z_DIR', Z_A . 'lib/');")],
    ["a constant used in the middle of the path", OWN("if (! defined('Z_DIR')) {\n    define('Z_DIR', __DIR__);\n}", "require_once dirname(__FILE__) . Z_DIR . '/lib/core.php';")],
    ["a constant inside a call", OWN("if (! defined('Z_DIR')) {\n    define('Z_DIR', __DIR__);\n}", "require_once trailingslashit(Z_DIR) . 'lib/core.php';")],
  ])("%s makes the include that uses it conditional, wherever it is", async (_title, boot) => {
    expect(await edges({ "z.php": boot, "lib/core.php": CORE })).toEqual(HEURISTIC);
  });

  it("a constant defined in a namespace is not resolved", async () => {
    const boot = `<?php\nnamespace Acme;\nconst Z_DIR = __DIR__ . '/lib/';\nrequire_once Z_DIR . 'core.php';\n${RUN}`;
    expect(await edges({ "z.php": boot, "lib/core.php": CORE })).toEqual(["CALLS Acme\\z_run -> Core_Z.go heuristic"]);
  });

  it.each([
    ["a define", OWN("define('Z_DIR', __DIR__ . '/lib/');")],
    ["a top-level const", OWN("const Z_DIR = __DIR__ . '/lib/';")],
    ["a constant defined by another that is resolved", OWN("define('Z_A', __DIR__ . '/');\ndefine('Z_DIR', Z_A . 'lib/');")],
    ["a constant of the host that the request does not define", OWN("", "require_once ABSPATH . 'lib/core.php';")],
  ])("%s that the request defines once without a condition is resolved", async (_title, boot) => {
    expect(await edges({ "z.php": boot, "lib/core.php": CORE })).toEqual(VERIFIED);
  });

  it("a constant that a file loaded without a condition defines is resolved, and one that a guarded file defines is not", async () => {
    const init = "<?php\ndefine('Z_DIR', __DIR__ . '/');\n";
    const files = { "lib/init.php": init, "lib/core.php": CORE };
    expect(await edges({ ...files, "z.php": OWN("require __DIR__ . '/lib/init.php';") })).toEqual(VERIFIED);
    expect(await edges({ ...files, "z.php": OWN("if (! defined('Z_VERSION')) {\n    require __DIR__ . '/lib/init.php';\n}") })).toEqual(HEURISTIC);
  });

  it("the same constant defined by two files of the request is not resolved in either", async () => {
    expect(await edges({ "z.php": OWN("define('Z_DIR', __DIR__ . '/lib/');"), "lib/core.php": CORE, "y.php": "<?php\ndefine('Z_DIR', __DIR__ . '/ylib/');\n" })).toEqual(HEURISTIC);
  });

  it("a file that defines more constants than it keeps resolves none, and a site that uses one is conditional", async () => {
    const many = Array.from({ length: 1100 }, (_unused, at) => `define('K_${String(at)}', ${String(at)});`).join("\n");
    expect(await edges({ "z.php": OWN("define('Z_DIR', __DIR__ . '/lib/');"), "lib/core.php": CORE, "many.php": `<?php\n${many}\n` })).toEqual(HEURISTIC);
  });
});

describe("php include map: ??= is the one assignment that skips its right side", () => {
  const LOADER = { "inc/loader.php": "<?php\nrequire_once __DIR__ . '/core.php';\nreturn 1;\n", "inc/core.php": CORE };
  const boot = (statement: string): Record<string, string> => ({ "z.php": `<?php\n${statement}\n${RUN}`, ...LOADER });
  const LOAD = "require __DIR__ . '/inc/loader.php'";
  it.each([
    ["??=", `$GLOBALS['zl'] ??= ${LOAD};`],
    ["??= with parentheses", `$GLOBALS['zl'] ??= (${LOAD});`],
    ["??= with the include in a call", `$GLOBALS['zl'] ??= max(1, ${LOAD});`],
    ["??= with a cast", `$GLOBALS['zl'] ??= (int) ${LOAD};`],
    ["??= with an assignment inside", `$GLOBALS['zl'] ??= $w = ${LOAD};`],
    ["the binary ??", `$v = $GLOBALS['zl'] ?? ${LOAD};`],
  ])("%s leaves the file conditional", async (_title, statement) => {
    expect(await edges(boot(statement))).toEqual(HEURISTIC);
  });

  it.each([
    ["=", `$v = ${LOAD};`],
    [".=", `$GLOBALS['zl'] = '';\n$GLOBALS['zl'] .= ${LOAD};`],
    ["+=", `$GLOBALS['zl'] = 0;\n$GLOBALS['zl'] += ${LOAD};`],
    ["|=", `$GLOBALS['zl'] = 0;\n$GLOBALS['zl'] |= ${LOAD};`],
    ["??= before a statement that includes", `$GLOBALS['zl'] ??= 1;\n${LOAD};`],
  ])("%s evaluates the include", async (_title, statement) => {
    expect(await edges(boot(statement))).toEqual(VERIFIED);
  });
});

describe("php: a class that a file declares twice", () => {
  const twice = (legacy: string, modern: string, parent = " extends Base"): string => `<?php\nclass Base {\n    public static function x() { return 1; }\n    public function y() { return 2; }\n    public static function z() { return 3; }\n}\nif (empty($GLOBALS['m'])) {\n    class K {\n${legacy}\n    }\n} else {\n    class K${parent} {\n${modern}\n    }\n}\n`;
  const f = (call: string): string => `        public static function f() { return ${call}; }`;
  it.each([
    ["self:: of a member that only one declaration has", twice(`        public static function x() { return 1; }\n${f("self::x()")}`, f("self::x()")), ["CALLS K.f -> K.x heuristic", "INHERITS K -> Base heuristic"]],
    ["static::", twice(`        public static function x() { return 1; }\n${f("static::x()")}`, f("static::x()")), ["CALLS K.f -> K.x heuristic", "INHERITS K -> Base heuristic"]],
    ["the class's own name", twice(`        public static function x() { return 1; }\n${f("K::x()")}`, f("K::x()")), ["CALLS K.f -> K.x heuristic", "INHERITS K -> Base heuristic"]],
    ["$this-> of a member that only one declaration has", twice("        public function y() { return 1; }\n        public function g() { return $this->y(); }", "        public function g() { return $this->y(); }"), ["CALLS K.g -> K.y heuristic", "INHERITS K -> Base heuristic"]],
    ["new self with a constructor that only one declaration has", twice("        public function __construct() {}\n        public static function make() { return new self(); }", "        public static function make() { return new self(); }"), ["CALLS K.make -> K.__construct heuristic", "INHERITS K -> Base heuristic"]],
    ["a call in a closure", twice(`        public static function x() { return 1; }\n        public function f() { $c = function () { return self::x(); }; return $c(); }`, "        public function f() { $c = function () { return self::x(); }; return $c(); }"), ["CALLS K.f -> K.x heuristic", "INHERITS K -> Base heuristic"]],
    ["a member that both declarations have (control)", twice(`        public static function x() { return 1; }\n${f("self::x()")}`, `        public static function x() { return 2; }\n${f("self::x()")}`), ["CALLS K.f -> K.x verified", "INHERITS K -> Base heuristic"]],
    ["a member that both declarations inherit from the same parent (control)", twice(f("self::z()"), f("self::z()"), " extends Base").replace("class K {", "class K extends Base {"), ["CALLS K.f -> Base.z verified", "INHERITS K -> Base verified"]],
  ] as const)("%s", async (_title, source, expected) => {
    expect((await edges({ "c.php": source })).filter((line) => !line.startsWith("CALLS Base"))).toEqual([...expected]);
  });

  it("a class declared once under a condition keeps the exemption", async () => {
    expect(await edges({ "c.php": "<?php\nif (empty($GLOBALS['m'])) {\n    class K {\n        public static function x() { return 1; }\n        public static function f() { return self::x(); }\n    }\n}\n" })).toEqual(["CALLS K.f -> K.x verified"]);
  });

  it("three declarations that all have the member keep the call verified, and one that lacks it caps it", async () => {
    const three = (last: string): string => `<?php\nif ($m === 0) {\n    class K { public static function x() { return 1; } public static function f() { return self::x(); } }\n} elseif ($m === 1) {\n    class K { public static function x() { return 2; } public static function f() { return self::x(); } }\n} else {\n    class K ${last}\n}\n`;
    expect(await edges({ "c.php": three("{ public static function x() { return 3; } public static function f() { return self::x(); } }") })).toEqual(["CALLS K.f -> K.x verified"]);
    expect(await edges({ "c.php": three("{ public static function f() { return self::x(); } }") })).toEqual(["CALLS K.f -> K.x heuristic"]);
  });

  it("an interface declared twice and a class that implements it are capped, and a call inside the class is not", async () => {
    const source = "<?php\nif (empty($GLOBALS['m'])) {\n    interface I { public function y(); }\n} else {\n    interface I { public function y(); public function w(); }\n}\nclass K implements I { public function y() { return 1; } public function w() { return 2; } public function f() { return $this->w(); } }\n";
    expect(await edges({ "c.php": source })).toEqual(["CALLS K.f -> K.w verified", "IMPLEMENTS K -> I heuristic"]);
  });
});
