/**
 * A small project of each language with one edge of every kind that the worker emits besides CONTAINS: CALLS, TESTS, IMPORTS, INHERITS, IMPLEMENTS and ROUTES_TO. The
 * tests that claim something about "every edge kind" (a spent work budget, a capped receiver) run these files, so the claim is checked for the kinds that are recorded
 * after the point where it starts to matter, not for the calls only. `root` is the package (the namespace, upper-cased, in PHP) and the top folder of the files, so a
 * project can be put before or after the files of a hostile shape (the files of a request are resolved in the order of their paths).
 */
import type { ShapeFile } from "./budget-shapes.js";

const LF = String.fromCharCode(10);
const lines = (...rows: string[]): string => `${rows.join(LF)}${LF}`;

/** The kinds of edge that these projects have, besides CONTAINS. */
export const EDGE_KINDS = ["CALLS", "TESTS", "IMPORTS", "INHERITS", "IMPLEMENTS", "ROUTES_TO"] as const;
export type EdgeKindName = (typeof EDGE_KINDS)[number];

/** Java: an interface, a base class, a class that extends and implements them and calls one, a helper it imports, a JUnit test of it, and a Spring controller. */
export function javaEveryKind(root = "n"): ShapeFile[] {
  return [
    { path: `${root}/Api.java`, content: lines(`package ${root};`, "public interface Api { void run(); }") },
    { path: `${root}/Base.java`, content: lines(`package ${root};`, "public class Base { public void ping() {} }") },
    { path: `${root}/util/Helper.java`, content: lines(`package ${root}.util;`, "public class Helper {}") },
    { path: `${root}/Impl.java`, content: lines(`package ${root};`, `import ${root}.util.Helper;`, "public class Impl extends Base implements Api {", "  public void run() { ping(); }", "}") },
    { path: `${root}/ImplTest.java`, content: lines(`package ${root};`, "import org.junit.jupiter.api.Test;", "class ImplTest {", "  @Test void runs() { new Impl().run(); }", "}") },
    {
      path: `${root}/Ctl.java`,
      content: lines(`package ${root};`, "import org.springframework.web.bind.annotation.GetMapping;", "import org.springframework.web.bind.annotation.RestController;", "@RestController", "class Ctl {", '  @GetMapping("/ping") void ping() {}', "}"),
    },
  ];
}

/** Kotlin: the same project. */
export function kotlinEveryKind(root = "n"): ShapeFile[] {
  return [
    { path: `src/main/kotlin/${root}/Api.kt`, content: lines(`package ${root}`, "interface Api { fun run() }") },
    { path: `src/main/kotlin/${root}/Base.kt`, content: lines(`package ${root}`, "open class Base { fun ping() {} }") },
    { path: `src/main/kotlin/${root}/util/Helper.kt`, content: lines(`package ${root}.util`, "class Helper") },
    { path: `src/main/kotlin/${root}/Impl.kt`, content: lines(`package ${root}`, `import ${root}.util.Helper`, "class Impl : Base(), Api {", "    override fun run() { ping() }", "}") },
    { path: `src/test/kotlin/${root}/ImplTest.kt`, content: lines(`package ${root}`, "import org.junit.jupiter.api.Test", "class ImplTest {", "    @Test fun runs() { Impl().run() }", "}") },
    {
      path: `src/main/kotlin/${root}/Ctl.kt`,
      content: lines(`package ${root}`, "import org.springframework.web.bind.annotation.GetMapping", "import org.springframework.web.bind.annotation.RestController", "@RestController", "class Ctl {", '    @GetMapping("/ping") fun ping() {}', "}"),
    },
  ];
}

/** PHP: the same project, with a Laravel route and a PHPUnit test. */
export function phpEveryKind(root = "n"): ShapeFile[] {
  const ns = root.toUpperCase();
  return [
    { path: `src/${root}/Api.php`, content: lines("<?php", `namespace ${ns};`, "interface Api { public function run(); }") },
    { path: `src/${root}/Base.php`, content: lines("<?php", `namespace ${ns};`, "class Base { public function ping() {} }") },
    { path: `src/${root}/Util/Helper.php`, content: lines("<?php", `namespace ${ns}\\Util;`, "class Helper {}") },
    { path: `src/${root}/Impl.php`, content: lines("<?php", `namespace ${ns};`, `use ${ns}\\Util\\Helper;`, "class Impl extends Base implements Api {", "    public function run() { $this->ping(); }", "}") },
    {
      path: `tests/${root}/ImplTest.php`,
      content: lines("<?php", `namespace ${ns}\\Tests;`, "use PHPUnit\\Framework\\TestCase;", `use ${ns}\\Impl;`, "class ImplTest extends TestCase {", "    public function testRuns() { $impl = new Impl(); $impl->run(); }", "}"),
    },
    { path: `src/${root}/Ctl.php`, content: lines("<?php", `namespace ${ns};`, "class Ctl { public function ping() {} }") },
    { path: `${root}/routes/web.php`, content: lines("<?php", "use Illuminate\\Support\\Facades\\Route;", `use ${ns}\\Ctl;`, "Route::get('/ping', [Ctl::class, 'ping']);") },
    // The code that loads the routes file: without it nothing says under which prefix the route is registered, so the route would be `heuristic`.
    { path: `${root}/bootstrap/app.php`, content: lines("<?php", "use Illuminate\\Foundation\\Application;", "return Application::configure(basePath: dirname(__DIR__))", "    ->withRouting(web: __DIR__.'/../routes/web.php')", "    ->create();") },
  ];
}
