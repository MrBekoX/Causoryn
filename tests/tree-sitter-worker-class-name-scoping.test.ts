/**
 * Name scoping by block and file part. A PHP `use` binds names in its namespace block only, because every
 * `namespace` declaration resets the import tables (manual, Namespaces, Using namespaces). A Kotlin type alias is a
 * classifier of its package and comes before the star imports (Kotlin specification, Packages and imports). A
 * Kotlin module is read from the part of the path before the last `src/<source set>/(kotlin|java)/` segment, and a
 * source set that is not associated with main leaves the module unknown (Kotlin specification, Declaration
 * visibility; Kotlin Gradle plugin, associated compilations).
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const INTERNAL =
  "an internal declaration may belong to another module and be invisible here, and another declaration of this name could then bind the call";

type Reasoned = { edges: readonly { kind: string; ambiguity?: { reason: string } }[] };
const reasons = (response: Reasoned): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

const LIB = { path: "src/Lib.php", content: "<?php\nnamespace Lib;\nfunction helper() {}\nclass Bar {\n  public static function make() {}\n}\n" };
const B2 = { path: "src/B2.php", content: "<?php\nnamespace B;\nfunction helper() {}\nclass Bar {\n  public static function make() {}\n}\n" };
const php = (content: string) => analyzePhp([LIB, B2, { path: "src/M.php", content }]);
const ofRun = (lines: string[]): string[] => lines.filter((line) => line.startsWith("B\\run ") || line.startsWith("A\\run "));

describe("PHP: the imports of a namespace block do not apply to the next block", () => {
  it("braced blocks: a function import and a class import of block A are not in block B", async () => {
    const response = await php("<?php\nnamespace A {\n  use function Lib\\helper;\n  use Lib\\Bar;\n  function a() {}\n}\nnamespace B {\n  function run() { helper(); return Bar::make(); }\n}\n");
    expect(ofRun(phpLines(response, "CALLS"))).toEqual(["B\\run -> B\\Bar.make verified", "B\\run -> B\\helper verified"]);
  });

  it("unbraced blocks give the same result", async () => {
    const response = await php("<?php\nnamespace A;\nuse function Lib\\helper;\nuse Lib\\Bar;\nfunction a() {}\nnamespace B;\nfunction run() { helper(); return Bar::make(); }\n");
    expect(ofRun(phpLines(response, "CALLS"))).toEqual(["B\\run -> B\\Bar.make verified", "B\\run -> B\\helper verified"]);
  });

  it("the block that holds the import still binds it (braced)", async () => {
    const response = await php("<?php\nnamespace A {\n  use function Lib\\helper;\n  use Lib\\Bar;\n  function run() { helper(); return Bar::make(); }\n}\nnamespace B {\n  function other() {}\n}\n");
    expect(ofRun(phpLines(response, "CALLS"))).toEqual(["A\\run -> Lib\\Bar.make verified", "A\\run -> Lib\\helper verified"]);
  });

  it("the block that holds the import still binds it (unbraced)", async () => {
    const response = await php("<?php\nnamespace A;\nuse function Lib\\helper;\nuse Lib\\Bar;\nfunction run() { helper(); return Bar::make(); }\nnamespace B;\nfunction other() {}\n");
    expect(ofRun(phpLines(response, "CALLS"))).toEqual(["A\\run -> Lib\\Bar.make verified", "A\\run -> Lib\\helper verified"]);
  });

  it("each of two blocks binds its own import of the same name", async () => {
    const lib2 = { path: "src/Lib2.php", content: "<?php\nnamespace Lib2;\nclass Bar {\n  public static function make() {}\n}\n" };
    const source = "<?php\nnamespace A {\n  use Lib\\Bar;\n  function run() { return Bar::make(); }\n}\nnamespace B {\n  use Lib2\\Bar;\n  function run() { return Bar::make(); }\n}\n";
    const response = await analyzePhp([LIB, lib2, { path: "src/M.php", content: source }]);
    expect(phpLines(response, "CALLS")).toEqual(["A\\run -> Lib\\Bar.make verified", "B\\run -> Lib2\\Bar.make verified"]);
  });

  it("two blocks of the same namespace name keep their imports apart", async () => {
    const source = "<?php\nnamespace B {\n  use Lib\\Bar;\n  function one() { return Bar::make(); }\n}\nnamespace B {\n  function two() { return Bar::make(); }\n}\n";
    const response = await analyzePhp([LIB, B2, { path: "src/M.php", content: source }]);
    expect(phpLines(response, "CALLS")).toEqual(["B\\one -> Lib\\Bar.make verified", "B\\two -> B\\Bar.make verified"]);
  });

  it("a method of a class in the second block does not see the import of the first", async () => {
    const response = await php("<?php\nnamespace A {\n  use Lib\\Bar;\n  function a() {}\n}\nnamespace B {\n  class K {\n    public function run() { return Bar::make(); }\n  }\n}\n");
    expect(phpLines(response, "CALLS")).toEqual(["B\\K.run -> B\\Bar.make verified"]);
  });

  it("a typed receiver in the second block binds the class of its own namespace", async () => {
    const response = await php("<?php\nnamespace A {\n  use Lib\\Bar;\n  function a() {}\n}\nnamespace B {\n  function run(Bar $b) { return $b::make(); }\n  function r2() { return new Bar(); }\n}\n");
    const lines = phpLines(response, "CALLS").filter((line) => line.startsWith("B\\"));
    expect(lines.some((line) => line.includes("Lib\\"))).toBe(false);
  });
});

describe("Kotlin: a type alias is a classifier of its package and comes before the star imports", () => {
  const files = (a: string, b = "package q\nclass Foo {\n  companion object {\n    fun create() {}\n  }\n}\n") => [
    { path: "src/main/kotlin/p/A.kt", content: a },
    { path: "src/main/kotlin/q/B.kt", content: b },
  ];

  it("Foo() is the alias of p, not the star-imported class", async () => {
    const response = await kotlin.analyze(files("package p\nimport q.*\nclass Bar\ntypealias Foo = Bar\nfun b() {\n  Foo()\n}\n"));
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("q.Foo"))).toEqual([]);
  });

  it("a static receiver written with the alias is not the star-imported class", async () => {
    const response = await kotlin.analyze(files("package p\nimport q.*\nclass Bar\ntypealias Foo = Bar\nfun b() {\n  Foo.create()\n}\n"));
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("q.Foo"))).toEqual([]);
  });

  it("an explicit import comes before the alias of the package", async () => {
    const response = await kotlin.analyze(files("package p\nimport q.Foo\nclass Bar\ntypealias Foo = Bar\nfun b() {\n  Foo()\n}\n"));
    expect(kotlinLines(response, "CALLS")).toContain("Function:p.b -> Class:q.Foo [verified]");
  });

  it("an alias of another package that a star import brings in is not shadowed by a class of a second star import", async () => {
    const third = { path: "src/main/kotlin/r/C.kt", content: "package r\nclass Bar\ntypealias Foo = Bar\n" };
    const response = await kotlin.analyze([...files("package p\nimport q.*\nimport r.*\nfun b() {\n  Foo()\n}\n"), third]);
    expect(kotlinLines(response, "CALLS").filter((line) => line.includes("q.Foo"))).toEqual([]);
  });

  it("control: without an alias the star-imported class is the constructor", async () => {
    const response = await kotlin.analyze(files("package p\nimport q.*\nclass Bar\nfun b() {\n  Foo()\n}\n"));
    expect(kotlinLines(response, "CALLS")).toContain("Function:p.b -> Class:q.Foo [verified]");
  });

  it("control: an alias of a package that is not imported does not shadow the star import", async () => {
    const other = { path: "src/main/kotlin/r/C.kt", content: "package r\nclass Bar\ntypealias Foo = Bar\n" };
    const response = await kotlin.analyze([...files("package p\nimport q.*\nfun b() {\n  Foo()\n}\n"), other]);
    expect(kotlinLines(response, "CALLS")).toContain("Function:p.b -> Class:q.Foo [verified]");
  });
});

describe("Kotlin: the module of a path is read from the last source root", () => {
  const OWNER = "package p\nopen class B {\n  internal fun foo() {}\n}\n";
  const USER = "package q\nimport p.B\nfun foo() {}\nclass C : B() {\n  fun run() {\n    foo()\n  }\n}\n";
  const run = async (ownerPath: string, userPath: string) => {
    const response = await kotlin.analyze([
      { path: ownerPath, content: OWNER },
      { path: userPath, content: USER },
    ]);
    return { lines: kotlinLines(response, "CALLS").filter((line) => line.includes("C.run")), response };
  };

  it("modules kept under a src folder are different modules", async () => {
    const { lines } = await run("src/core/src/main/kotlin/p/B.kt", "src/app/src/main/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Function:q.foo [verified]"]);
  });

  it("modules nested under a folder named src are different modules", async () => {
    const { lines } = await run("apps/src/web/src/main/kotlin/p/B.kt", "apps/src/api/src/main/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Function:q.foo [verified]"]);
  });

  it("control: two ordinary modules are different modules", async () => {
    const { lines } = await run("core/src/main/kotlin/p/B.kt", "app/src/main/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Function:q.foo [verified]"]);
  });

  it("main and test of one module are one module", async () => {
    const { lines } = await run("core/src/main/kotlin/p/B.kt", "core/src/test/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [verified]"]);
  });

  it("a module under a src folder: main and test of it are one module", async () => {
    const { lines } = await run("src/core/src/main/kotlin/p/B.kt", "src/core/src/test/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [verified]"]);
  });

  it("a custom source set that is not associated with main leaves the module unknown", async () => {
    const { lines, response } = await run("core/src/main/kotlin/p/B.kt", "core/src/integrationTest/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
    expect(reasons(response)).toContain(INTERNAL);
  });

  it("a custom source set under a src folder leaves the module unknown", async () => {
    const { lines } = await run("src/core/src/main/kotlin/p/B.kt", "src/core/src/integrationTest/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
  });

  it("two files of the same custom source set are one module", async () => {
    const { lines } = await run("core/src/integrationTest/kotlin/p/B.kt", "core/src/integrationTest/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [verified]"]);
  });

  it("Multiplatform: commonMain and jvmMain of one module are one module", async () => {
    const { lines } = await run("shared/src/commonMain/kotlin/p/B.kt", "shared/src/jvmMain/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [verified]"]);
  });

  it("Multiplatform: jvmTest sees the internal members of commonMain", async () => {
    const { lines } = await run("shared/src/commonMain/kotlin/p/B.kt", "shared/src/jvmTest/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [verified]"]);
  });

  it("Multiplatform: two modules are different modules", async () => {
    const { lines } = await run("shared/src/commonMain/kotlin/p/B.kt", "other/src/commonMain/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Function:q.foo [verified]"]);
  });

  it("an integrationTest source set is not a Multiplatform target", async () => {
    const { lines } = await run("shared/src/commonMain/kotlin/p/B.kt", "shared/src/integrationTest/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
  });

  it("Multiplatform: a custom compilation of a target (jvmIntegrationTest) is not associated with main", async () => {
    const { lines, response } = await run("core/src/jvmMain/kotlin/p/B.kt", "core/src/jvmIntegrationTest/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
    expect(reasons(response)).toContain(INTERNAL);
  });

  it("Multiplatform: a custom intermediate source set (desktopMain) is not part of the default hierarchy", async () => {
    const { lines } = await run("shared/src/commonMain/kotlin/p/B.kt", "shared/src/desktopMain/kotlin/q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
  });

  it("Multiplatform: a build variant source set of a target (androidDebug, jvmBenchmark) is unknown", async () => {
    const debug = await run("shared/src/androidMain/kotlin/p/B.kt", "shared/src/androidDebug/kotlin/q/C.kt");
    expect(debug.lines).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
    const benchmark = await run("shared/src/jvmMain/kotlin/p/B.kt", "shared/src/jvmBenchmarkTest/kotlin/q/C.kt");
    expect(benchmark.lines).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
  });

  it("Multiplatform: every source set of the default hierarchy template is one module with commonMain", async () => {
    for (const set of ["commonTest", "jvmTest", "nativeMain", "appleMain", "iosMain", "iosArm64Main", "iosSimulatorArm64Test", "linuxX64Main", "mingwX64Test", "androidNativeArm64Main", "watchosTest", "macosArm64Main", "tvosMain", "jsMain", "wasmJsMain", "wasmWasiTest", "androidMain", "androidUnitTest", "androidInstrumentedTest"]) {
      const { lines } = await run("shared/src/commonMain/kotlin/p/B.kt", `shared/src/${set}/kotlin/q/C.kt`);
      expect({ set, lines }).toEqual({ set, lines: ["Method:q.C.run -> Method:p.B.foo [verified]"] });
    }
  });

  it("a path without the layout leaves the module unknown", async () => {
    const { lines } = await run("p/B.kt", "q/C.kt");
    expect(lines).toEqual(["Method:q.C.run -> Method:p.B.foo [heuristic]"]);
  });
});
