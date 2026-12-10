/**
 * Edges into a declaration that another declaration of the name may take the place of (`SymbolDecl.conditional`), checked against the PHP CLI. A name is bound when the code that declares it
 * runs (php-src 8.3 `Zend/zend_compile.c` `zend_compile_class_decl`, `Zend/zend_inheritance.c` `zend_do_link_class`), so:
 * - a file that is included only under a condition (an `if`, a `switch`, a loop, a `catch`, a function, a closure, an operand of `or`, after a `return` of its file that may be taken) declares
 *   nothing when the condition says no, and the other copy of a class or a function of the name is the one a call binds: every class-like and function of that file, and the files that it
 *   includes without a condition, are `conditional` (`includes.ts`), not only a name that a guard asks about (`existence.ts`);
 * - the clause of a class that names a conditional parent, interface or trait (INHERITS, IMPLEMENTS) and `new C()` of a class without a constructor whose ancestor is conditional are capped
 *   as the calls are (`heritage-edges.ts`, `call-caps.ts`);
 * - an include path that is a constant the request defines once (`define( 'X', plugin_dir_path( __FILE__ ) )`, `__DIR__ . '/'`, `dirname( __FILE__ ) . '/'`, `const X = ...`) is read like the literal it
 *   holds; a path whose beginning is not read but whose end is a literal file name caps the files that end like it when the include is conditional, and caps nothing when it always runs (`includes.ts`);
 * - a class that is itself conditional makes calls to its own members from inside its body (`self::`, `static::`, `new self`, `$this->`, its own name) that run only when it was declared, so they stay
 *   verified; a member it inherits from a conditional class does not.
 * `fixtures/php/conditional/<ID>/` holds the request files (`request/`), the scripts the PHP CLI ran with the other copy of the library loaded first and alone (`oracle/`) with their output
 * (`oracle.txt`), and the edges the worker must emit (`expected.json`).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONDITIONAL_REASON } from "../adapters/jvm-php/src/worker/common/edge-fact.js";
import { analyzePhp, type PhpFile } from "./fixtures/php/harness.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "php", "conditional");
const KINDS = new Set(["CALLS", "INHERITS", "IMPLEMENTS", "ROUTES_TO"]);

interface Expected {
  readonly rule: string;
  readonly source: string;
  readonly oracle: readonly string[];
  readonly edges: readonly string[];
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

/** `KIND from -> to resolution` of every edge to a declaration of the request, sorted. */
async function edges(files: readonly PhpFile[]): Promise<string[]> {
  const response = await analyzePhp(files);
  return response.edges
    .filter((edge) => KINDS.has(edge.kind) && edge.to.kind !== "UnknownExternal")
    .map((edge) => `${edge.kind} ${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`)
    .sort();
}

const FIXTURES = readdirSync(ROOT).filter((entry) => statSync(path.join(ROOT, entry)).isDirectory()).sort();

describe("php: edges into a declaration that another declaration of the name may replace (fixtures run with the PHP CLI)", () => {
  it.each(FIXTURES)("%s", async (id) => {
    const expected = JSON.parse(readFileSync(path.join(ROOT, id, "expected.json"), "utf8")) as Expected;
    const files = filesOf(path.join(ROOT, id, "request"));
    expect(await edges(files)).toEqual([...expected.edges].sort());
    expect(readFileSync(path.join(ROOT, id, "oracle.txt"), "utf8")).toContain("php 8.3");
    // A heuristic fact shows its doubt in the response, not only in the level.
    const response = await analyzePhp(files);
    for (const edge of response.edges.filter((candidate) => KINDS.has(candidate.kind) && candidate.resolution === "heuristic" && candidate.to.kind !== "UnknownExternal")) {
      expect(edge.ambiguity?.reason, `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`).toBeTypeOf("string");
    }
  });

  it("the doubt of an INHERITS edge into a guarded parent is the one of a declaration made at run time", async () => {
    const response = await analyzePhp(filesOf(path.join(ROOT, "CF-04", "request")));
    const edge = response.edges.find((candidate) => candidate.kind === "INHERITS" && candidate.to.qualifiedName === "WP_Background_Process");
    expect(edge?.resolution).toBe("heuristic");
    expect(edge?.ambiguity?.reason).toBe(CONDITIONAL_REASON);
  });

  // A path that the source does not give (a variable, a call, a constant of the host) names a file that is not known, so the map cannot say which file it loads: the include is left out, and
  // the files of the request stay as the rest of the source says (decision measured on the real corpus; `unsupportedConstructs` names it). A literal path to a file that is not in the
  // request is left out too. When the end of the path is a literal file name, a conditional site caps the files that end like it (the tests below the table).
  describe("an include whose file is not known", () => {
    const LIB = { path: "lib.php", content: "<?php\nclass Lib {\n    public static function go() { return 1; }\n}\n" };
    const USER = { path: "user.php", content: "<?php\nfunction use_lib() {\n    return Lib::go();\n}\n" };
    const CALL = "CALLS use_lib -> Lib.go";

    it.each([
      ["a variable", "<?php\n$file = get_file();\nif (! class_exists('Other')) {\n    require $file;\n}\n"],
      ["a constant of the host and a variable", "<?php\nif (! class_exists('Other')) {\n    require_once PLUGIN_DIR . $file;\n}\n"],
      ["a call", "<?php\nif (! class_exists('Other')) {\n    include locate_template('lib.php');\n}\n"],
      ["a literal path outside the request", "<?php\nif (! class_exists('Other')) {\n    require __DIR__ . '/vendor/autoload.php';\n}\n"],
      ["a string of placeholders", "<?php\nif (! class_exists('Other')) {\n    require \"{$base}/{$name}\";\n}\n"],
    ])("%s leaves the classes of the request as they are", async (_title, boot) => {
      expect(await edges([{ path: "boot.php", content: boot }, LIB, USER])).toEqual([`${CALL} verified`]);
    });

    // A literal end that names a file caps a conditional site only: it never makes a file sure, and a site that always runs caps nothing.
    const GUARD = (include: string): string => `<?php\nif (! class_exists('Other')) {\n    ${include}\n}\n`;
    const LIBS = [LIB, USER];

    it("an end that is only an extension caps nothing", async () => {
      expect(await edges([{ path: "boot.php", content: GUARD("require_once $base . '.php';") }, ...LIBS])).toEqual([`${CALL} verified`]);
      expect(await edges([{ path: "boot.php", content: GUARD("require_once $base . '/';") }, ...LIBS])).toEqual([`${CALL} verified`]);
    });

    it("a conditional site that ends with the name of a file caps the file, and a site that always runs caps nothing", async () => {
      expect(await edges([{ path: "boot.php", content: GUARD("require_once $base . 'lib.php';") }, ...LIBS])).toEqual([`${CALL} heuristic`]);
      expect(await edges([{ path: "boot.php", content: GUARD('require_once "{$base}/lib.php";') }, ...LIBS])).toEqual([`${CALL} heuristic`]);
      expect(await edges([{ path: "boot.php", content: "<?php\nrequire_once $base . 'lib.php';\n" }, ...LIBS])).toEqual([`${CALL} verified`]);
    });

    it("two files that end with the same path are both capped", async () => {
      const first = { path: "one/lib/x.php", content: "<?php\nclass One {\n    public static function go() { return 1; }\n}\n" };
      const second = { path: "two/lib/x.php", content: "<?php\nclass Two {\n    public static function go() { return 2; }\n}\n" };
      const caller = { path: "use.php", content: "<?php\nfunction use_both() {\n    return One::go() . Two::go();\n}\n" };
      const boot = { path: "boot.php", content: GUARD("require_once $base . 'lib/x.php';") };
      expect(await edges([boot, first, second, caller])).toEqual(["CALLS use_both -> One.go heuristic", "CALLS use_both -> Two.go heuristic"]);
      // The end must match at a path segment: `xlib/x.php` is not `lib/x.php`.
      const other = { path: "three/xlib/x.php", content: "<?php\nclass Three {\n    public static function go() { return 3; }\n}\n" };
      const third = { path: "use3.php", content: "<?php\nfunction use_three() {\n    return Three::go();\n}\n" };
      expect(await edges([boot, other, third])).toEqual(["CALLS use_three -> Three.go verified"]);
    });

    it("a file that a site that always runs and a conditional site name by their ends is capped (cautious)", async () => {
      const files = [{ path: "boot.php", content: `${GUARD("require_once $base . 'lib.php';")}require_once $dir . 'lib.php';\n` }, ...LIBS];
      expect(await edges(files)).toEqual([`${CALL} heuristic`]);
    });

    it("a constant that the request defines once gives the include its path", async () => {
      const guarded = (definition: string): readonly PhpFile[] => [{ path: "boot.php", content: `<?php\n${definition}\nif (! class_exists('Other')) {\n    require_once LIB_DIR . 'lib.php';\n}\n` }, ...LIBS];
      for (const definition of ["define('LIB_DIR', __DIR__ . '/');", "define('LIB_DIR', dirname(__FILE__) . '/');", "define('LIB_DIR', plugin_dir_path(__FILE__));", "const LIB_DIR = __DIR__ . '/';"]) {
        expect(await edges(guarded(definition)), definition).toEqual([`${CALL} heuristic`]);
      }
      // The same constant that is defined at the root and in a directory: the file of the directory is the one named.
      const nested = [{ path: "plug/boot.php", content: "<?php\ndefine('LIB_DIR', plugin_dir_path(__FILE__));\nif (! class_exists('Other')) {\n    require_once LIB_DIR . 'lib.php';\n}\n" }, { ...LIB, path: "plug/lib.php" }, USER];
      expect(await edges(nested)).toEqual([`${CALL} heuristic`]);
    });

    it("a constant that is defined twice, under a condition, after the include or in a namespace is not resolved, and every site that uses it is conditional with its end", async () => {
      const include = "\nif (! class_exists('Other')) {\n    require_once LIB_DIR . 'lib.php';\n}\n";
      const always = "\nrequire_once LIB_DIR . 'lib.php';\n";
      for (const definition of ["if (PHP_VERSION_ID > 1) { define('LIB_DIR', __DIR__ . '/'); } else { define('LIB_DIR', __DIR__ . '/'); }", "define('LIB_DIR', __DIR__ . '/'); define('LIB_DIR', __DIR__ . '/');", "if (! defined('LIB_DIR')) { define('LIB_DIR', __DIR__ . '/'); }", "define('LIB_DIR', $dir . '/');"]) {
        // Unresolved but defined, the constant may hold any path: a site that uses it is conditional with its end, wherever it stands.
        expect(await edges([{ path: "boot.php", content: `<?php\n${definition}${include}` }, ...LIBS]), definition).toEqual([`${CALL} heuristic`]);
        expect(await edges([{ path: "boot.php", content: `<?php\n${definition}${always}` }, ...LIBS]), definition).toEqual([`${CALL} heuristic`]);
      }
      expect(await edges([{ path: "boot.php", content: `<?php${include}define('LIB_DIR', __DIR__ . '/');\n` }, ...LIBS])).toEqual([`${CALL} heuristic`]);
      expect(await edges([{ path: "boot.php", content: `<?php\nnamespace Acme;\nconst LIB_DIR = __DIR__ . '/';${always}` }, ...LIBS])).toEqual([`${CALL} heuristic`]);
    });

    it("a constant that the request does not define (a constant of the host) keeps the old rule: a site that always runs caps nothing", async () => {
      expect(await edges([{ path: "boot.php", content: "<?php\nrequire_once ABSPATH . 'lib.php';\n" }, ...LIBS])).toEqual([`${CALL} verified`]);
      expect(await edges([{ path: "boot.php", content: GUARD("require_once ABSPATH . 'lib.php';") }, ...LIBS])).toEqual([`${CALL} heuristic`]);
    });

    it("the same include with a path that names the file marks it", async () => {
      const boot = "<?php\nif (! class_exists('Other')) {\n    require_once __DIR__ . '/lib.php';\n}\n";
      expect(await edges([{ path: "boot.php", content: boot }, LIB, USER])).toEqual([`${CALL} heuristic`]);
    });
  });
});
