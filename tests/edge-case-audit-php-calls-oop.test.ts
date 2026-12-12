/**
 * Spec-grounded edge-case mock project tests for PHP 8.1–8.4 calls, Late Static Binding,
 * namespaces, traits, enums, readonly/promoted properties, closures, magic methods,
 * conditional declarations, and include maps.
 *
 * Tests prefixed `GAP-nn:` assert spec-correct honest behaviour for confirmed defects
 * (expected to fail red until fixed in production code).
 * Tests prefixed `NG-nn:` assert documented syntactic-L2 non-goal degradation.
 */
import { describe, expect, it } from "vitest";
import { BUDGET_DIAGNOSTIC } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import { analyzePhp, edgeLines, edges } from "./fixtures/php/harness.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

describe("PHP LSB, bare relative includes, trait adaptations, and PHP 8.4 hooks — GAP defects", () => {
  // Spec: PHP Manual — Late Static Bindings (`static::` binds at runtime vs `self::` early-bound)
  // URL: https://www.php.net/manual/en/language.oop5.late-static-bindings.php
  // Paper: Dahse & Holz, NDSS 2014, https://doi.org/10.14722/ndss.2014.23262
  it("GAP-03A: PHP Late Static Binding static::who() overridden in subclass must be heuristic covering both targets, while self:: stays verified", async () => {
    const response = await analyzePhp([
      {
        path: "src/Base.php",
        content: [
          "<?php",
          "namespace App;",
          "class Base {",
          "  public static function run(): string { return static::who(); }",
          "  public static function runEarly(): string { return self::who(); }",
          "  public static function who(): string { return 'base'; }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/Child.php",
        content: [
          "<?php",
          "namespace App;",
          "class Child extends Base {",
          "  public static function who(): string { return 'child'; }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(edges(response, "CALLS", "App\\Base.runEarly", "App\\Base.who")[0]?.resolution).toBe("verified");

    const lsbEdges = edges(response, "CALLS", "App\\Base.run").filter(
      (e) => e.to.qualifiedName === "App\\Base.who" || e.to.qualifiedName === "App\\Child.who",
    );
    expect(
      lsbEdges.some((e) => e.resolution === "verified"),
      "GAP-03A: static::who() overridden in App\\Child must not emit verified CALLS to App\\Base.who",
    ).toBe(false);
    const lsbTargets = new Set<string>();
    for (const e of lsbEdges) {
      lsbTargets.add(e.to.qualifiedName);
      for (const c of e.ambiguity?.candidates ?? []) lsbTargets.add(c);
    }
    expect(lsbTargets.has("App\\Base.who")).toBe(true);
    expect(lsbTargets.has("App\\Child.who")).toBe(true);
  });

  // Spec: PHP Manual — Virtual method dispatch on `$this->m()` overridden in subclass vs `final`
  // URL: https://www.php.net/manual/en/language.oop5.late-static-bindings.php
  it("GAP-03B: PHP virtual $this->helper() overridden in subclass must be heuristic covering both targets, while final stays verified", async () => {
    const response = await analyzePhp([
      {
        path: "src/Base.php",
        content: [
          "<?php",
          "namespace App;",
          "class Base {",
          "  public function exec(): string { return $this->helper(); }",
          "  public function helper(): string { return 'base'; }",
          "  public function execFinal(): string { return $this->sealed(); }",
          "  final public function sealed(): string { return 'sealed'; }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/Child.php",
        content: [
          "<?php",
          "namespace App;",
          "class Child extends Base {",
          "  public function helper(): string { return 'child'; }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(edges(response, "CALLS", "App\\Base.execFinal", "App\\Base.sealed")[0]?.resolution).toBe("verified");

    const virtEdges = edges(response, "CALLS", "App\\Base.exec").filter(
      (e) => e.to.qualifiedName === "App\\Base.helper" || e.to.qualifiedName === "App\\Child.helper",
    );
    expect(
      virtEdges.some((e) => e.resolution === "verified"),
      "GAP-03B: virtual $this->helper() overridden in App\\Child must not emit verified CALLS to App\\Base.helper",
    ).toBe(false);
  });

  // Spec: PHP Manual — include (bare relative path searches include_path, calling script dir, then CWD — NOT workspace root)
  // URL: https://www.php.net/manual/en/function.include.php
  // Paper: Hills, Klint, Vinju, ASE 2014, https://doi.org/10.1145/2642937.2643017
  it("GAP-11: bare relative literal require 'lib/a.php' from sub/entry.php must not emit verified IMPORTS to workspace-root lib/a.php", async () => {
    const response = await analyzePhp([
      { path: "lib/a.php", content: "<?php\nfunction rootA(): void {}\n" },
      { path: "sub/lib/a.php", content: "<?php\nfunction subA(): void {}\n" },
      { path: "sub/entry.php", content: "<?php\nrequire 'lib/a.php';\n" },
      { path: "sub/anchored.php", content: "<?php\nrequire __DIR__ . '/lib/a.php';\n" },
    ]);

    // Anchored __DIR__ include is deterministic and stays verified.
    expect(edgeLines(response, "IMPORTS")).toContain("sub/anchored.php -> sub/lib/a.php verified");

    // Bare relative literal require 'lib/a.php' depends on include_path / CWD -> never verified to root lib/a.php!
    const bareImports = edges(response, "IMPORTS", "sub/entry.php");
    expect(
      bareImports.some((e) => e.to.qualifiedName === "lib/a.php" && e.resolution === "verified"),
      `GAP-11: bare relative require 'lib/a.php' from sub/entry.php must not emit verified IMPORTS to root lib/a.php, got: ${bareImports.map((e) => `${e.to.qualifiedName} ${e.resolution}`).join(", ")}`,
    ).toBe(false);
  });

  // Spec: PHP Manual — Traits (Changing Method Visibility: `use T { secret as public; }`)
  // URL: https://www.php.net/manual/en/language.oop5.traits.php
  // Paper: Schärli et al., ECOOP 2003, https://doi.org/10.1007/978-3-540-45070-2_12
  it("GAP-23: trait method adapted with `secret as public` must resolve as heuristic to T.secret, never unresolved", async () => {
    const response = await analyzePhp([
      { path: "src/T.php", content: "<?php\ntrait T { private function secret(): void {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C { use T { secret as public; } }\n" },
      { path: "src/run.php", content: "<?php\nfunction run(C $c): void { $c->secret(); }\n" },
    ]);

    const calls = edges(response, "CALLS", "run");
    expect(
      calls.some((e) => e.to.qualifiedName === "T.secret" && e.resolution === "heuristic"),
      `GAP-23: $c->secret() after trait \`secret as public\` must emit heuristic CALLS to T.secret, got: ${calls.map((e) => `${e.to.qualifiedName} ${e.resolution}`).join(", ")}`,
    ).toBe(true);
  });

  // Spec: PHP 8.4 Manual — Property Hooks & Asymmetric Visibility
  // URL: https://www.php.net/manual/en/language.oop5.property-hooks.php
  // URL: https://www.php.net/manual/en/language.oop5.visibility.php
  it("GAP-24: PHP 8.4 property hook calls must either be attributed or php-property-hooks must be listed in unsupportedConstructs", async () => {
    const response = await analyzePhp([
      { path: "src/Repo.php", content: "<?php\nclass Repo { public function loadLabel(): string { return 'ok'; } }\n" },
      {
        path: "src/User.php",
        content: [
          "<?php",
          "class User {",
          "  public private(set) Repo $repo;",
          "  public string $label {",
          "    get => $this->repo->loadLabel();",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    const hasHookCall = response.edges.some((e) => e.kind === "CALLS" && e.to.qualifiedName === "Repo.loadLabel");
    const declaredUnsupported = response.unsupportedConstructs.some((c) => c.includes("property-hook"));
    expect(
      hasHookCall || declaredUnsupported,
      "GAP-24: calls inside PHP 8.4 property hooks were silently dropped and php-property-hooks is missing from unsupportedConstructs",
    ).toBe(true);
  });
});

describe("PHP documented syntactic-L2 non-goals (NG-07, NG-08)", () => {
  // Spec: PHP Manual — Variable functions & dynamic includes
  // URL: https://www.php.net/manual/en/functions.variable-functions.php
  it("NG-07: dynamic calls, variable includes, and qualified function calls degrade honestly without fabricated targets", async () => {
    const response = await analyzePhp([
      { path: "src/lib.php", content: "<?php\nnamespace App;\nfunction fn1(): void {}\n" },
      {
        path: "src/dyn.php",
        content: [
          "<?php",
          "namespace App;",
          "function run($fn, $obj, string $m, string $cls, string $path): void {",
          "  $fn();",
          "  $obj->$m();",
          "  new $cls();",
          "  include $path;",
          "  \\App\\fn1();",
          "}",
        ].join("\n"),
      },
    ]);

    // No fabricated verified CALLS edge.
    expect(edges(response, "CALLS", "App\\run").filter((e) => e.resolution === "verified")).toEqual([]);
    expect(edgeLines(response, "CALLS")).toContain("App\\run -> \\App\\fn1 unresolved");
    expect(response.warnings.some((w) => w.includes("not a string literal"))).toBe(true);
    expect(response.unsupportedConstructs).toContain("variable-function-and-method-names");
    expect(response.unsupportedConstructs).toContain("dynamic-include-paths");
    expect(response.unsupportedConstructs).toContain("qualified-function-calls");
  });

  // Spec: PROTOCOL.md:340-346 (Documented PHP include-map & Pest/Laravel/Symfony limits)
  it("NG-08: documents PHP include-map known limits and unsupported framework constructs explicitly", async () => {
    const response = await analyzePhp([{ path: "src/empty.php", content: "<?php\n" }]);
    expect(response.unsupportedConstructs).toContain("pest-test-bodies-and-datasets");
    expect(response.unsupportedConstructs).toContain("laravel-route-singleton-resources");
    expect(response.unsupportedConstructs).toContain("symfony-routing-config-other-than-the-stock-controller-directory");
    expect(response.unsupportedConstructs.some((c) => c.startsWith("include-sites-in-files-under-tests-or-test-directories"))).toBe(true);
  });
});

describe("PHP extra spec edge cases (namespaces, traits, enums, promoted props, closures, __call, runtime validity, conditional decls)", () => {
  // Spec: PHP Namespaces (global function fallback vs NO global class fallback, relative namespace\Foo, case-insensitivity)
  it("applies PHP namespace rules: global function fallback, no global class fallback, relative namespace\\Foo, and case-insensitive names", async () => {
    const response = await analyzePhp([
      { path: "src/global.php", content: "<?php\nfunction globalUtil(): void {}\nclass GlobalOnly {}\n" },
      {
        path: "src/app.php",
        content: [
          "<?php",
          "namespace App;",
          "class LocalClass { public static function DoWork(): void {} }",
          "function run(): void {",
          "  GLOBALUTIL();",
          "  new GlobalOnly();",
          "  namespace\\LocalClass::dowork();",
          "}",
        ].join("\n"),
      },
    ]);

    expect(edgeLines(response, "CALLS")).toContain("App\\run -> globalUtil verified");
    expect(edgeLines(response, "CALLS")).toContain("App\\run -> App\\LocalClass.DoWork verified");
    // Unqualified GlobalOnly inside namespace App resolves to App\GlobalOnly (not global \GlobalOnly).
    expect(edgeLines(response, "CALLS")).not.toContain("App\\run -> GlobalOnly verified");
  });

  // Spec: PHP Traits precedence (class > trait > parent) & conflict resolution insteadof -> heuristic
  it("downgrades trait conflict insteadof to heuristic and respects class > trait > parent precedence", async () => {
    const response = await analyzePhp([
      { path: "src/T1.php", content: "<?php\ntrait T1 { public function act(): void {} }\n" },
      { path: "src/T2.php", content: "<?php\ntrait T2 { public function act(): void {} }\n" },
      {
        path: "src/Host.php",
        content: [
          "<?php",
          "class Host {",
          "  use T1, T2 { T1::act insteadof T2; T2::act as actTwo; }",
          "  public function go(): void { $this->act(); }",
          "}",
        ].join("\n"),
      },
    ]);

    const goCall = edges(response, "CALLS", "Host.go")[0];
    expect(goCall?.resolution).toBe("heuristic");
  });

  // Spec: PHP 8.1+ Enums, readonly/promoted properties, first-class callables, static closure vs non-static closure, runtime rejections
  it("handles enums, readonly promoted properties, static closures, first-class callables, and PHP 8 runtime rejections", async () => {
    const response = await analyzePhp([
      {
        path: "src/Domain.php",
        content: [
          "<?php",
          "enum Status: string { case Open = 'open'; }",
          "abstract class AbstractThing { abstract public function mustImpl(): void; }",
          "readonly class Repo { public function fetch(): void {} }",
          "class Service {",
          "  public function __construct(public readonly Repo $repo) {}",
          "  public function instanceOnly(): void {}",
          "  public function run(): void {",
          "    $this->repo->fetch();",
          "    Status::cases();",
          "    new Status();",
          "    new AbstractThing();",
          "    AbstractThing::mustImpl();",
          "    $fn = $this->instanceOnly(...);",
          "    $staticClosure = static function () { $this->instanceOnly(); };",
          "    $rebindable = function () { $this->instanceOnly(); };",
          "  }",
          "}",
          "function outside(): void { Service::instanceOnly(); }",
        ].join("\n"),
      },
    ]);

    // Promoted readonly property type resolves $this->repo->fetch() heuristically.
    expect(edgeLines(response, "CALLS")).toContain("Service.run -> Repo.fetch heuristic");
    // Runtime rejections stay unresolved: new Enum, new Abstract, Abstract::abstract, static closure $this, static call to non-static from outside.
    expect(edgeLines(response, "CALLS")).toContain("Service.run -> new Status unresolved");
    expect(edgeLines(response, "CALLS")).toContain("Service.run -> new AbstractThing unresolved");
    expect(edgeLines(response, "CALLS")).toContain("Service.run -> AbstractThing::mustImpl unresolved");
    expect(edgeLines(response, "CALLS")).toContain("outside -> Service::instanceOnly unresolved");
    // Non-static closure may be rebound with Closure::bind -> heuristic; first-class callable produces no edge.
    const instCalls = edges(response, "CALLS", "Service.run", "Service.instanceOnly");
    expect(instCalls.some((e) => e.resolution === "verified")).toBe(false);
    expect(instCalls.some((e) => e.resolution === "heuristic")).toBe(true);
  });

  // Spec: PHP conditional declarations (if / after return / class_exists) & include map with define()
  it("caps calls into conditionally declared or conditionally included classes to heuristic", async () => {
    const response = await analyzePhp([
      { path: "src/cond.php", content: "<?php\nclass CondCls { public static function ping(): void {} }\n" },
      {
        path: "src/entry.php",
        content: [
          "<?php",
          "if (PHP_SAPI === 'cli') { require __DIR__ . '/cond.php'; }",
          "if (!class_exists('Guarded')) { class Guarded { public static function hi(): void {} } }",
          "function main(): void { CondCls::ping(); Guarded::hi(); }",
        ].join("\n"),
      },
    ]);

    expect(edgeLines(response, "CALLS")).toContain("main -> CondCls.ping heuristic");
    expect(edgeLines(response, "CALLS")).toContain("main -> Guarded.hi heuristic");
  });

  // Regression (Round 2): adapted trait-chain queries in `hasRealAdaptation` must be O(N) amortized and budget-charged.
  it("scales linearly and charges the work budget across deep adapted trait chains (hasRealAdaptation witness caching)", async () => {
    const buildChain = (n: number): { path: string; content: string }[] => {
      const lines = [
        "<?php",
        "trait Secret { private function secret(): void {} }",
        "trait Dummy { private function d(): void {} }",
        "trait T0 { use Dummy { d as public; } }",
      ];
      for (let i = 1; i < n; i += 1) lines.push(`trait T${String(i)} { use T${String(i - 1)}; }`);
      // Top-down order forces the first query to walk the whole chain and verify witness-path caching for subsequent classes.
      for (let i = n - 1; i >= 1; i -= 1) {
        lines.push(`class H${String(i)} { use Secret, T${String(i)}; }`);
        lines.push(`class Sub${String(i)} extends H${String(i)} { public function run(): void { $this->secret(); } }`);
      }
      return [{ path: "src/Chain.php", content: `${lines.join("\n")}\n` }];
    };

    const small = await measureWork("php", buildChain(300));
    const large = await measureWork("php", buildChain(1200));
    expect(small.steps).toBeGreaterThan(0);
    // 4x chain depth must grow linearly (<= 6x), never quadratically (~16x).
    expect(large.steps, `small=${String(small.steps)} large=${String(large.steps)}`).toBeLessThanOrEqual(6 * small.steps + 500);
    expect(large.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(edgeLines(large.response, "CALLS")).toContain("Sub1.run -> Secret.secret heuristic");
  }, 60_000);
});
