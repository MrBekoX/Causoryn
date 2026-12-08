/**
 * Decisions skip tree-sitter extras. The grammars of the worker list comments as extras: a comment is a named node that may stand between any two tokens of any rule, it is counted by
 * `namedChildCount`, returned by `namedChild(i)`, moves every position behind it and is part of the `.text` of the node around it. A call to `repo.save(/*a*\/ x)` is the call `repo.save(x)`.
 *
 * Each language has a source that holds the constructs the worker reads by position, by count or by text (qualified names, receivers, argument lists, parameters, type variables, annotations,
 * heritage, routes, tests). The same program is analysed without comments and with one after every token, before and after every token, one line comment after every token, and with one comment
 * at a time after each token; every response has to be the one of the program without comments: the same nodes, edges, resolutions, attributes and rationales.
 */
import { describe, expect, it } from "vitest";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import { around, commentPoints, withComments, type InjectionLanguage, type InjectionMode } from "./fixtures/tree-sitter/comment-injection.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

const SOURCES: Record<InjectionLanguage, Record<string, string>> = {
  java: {
    "a/Base.java": lines(
      "package a;",
      "import java.util.List;",
      "import static java.lang.Math.max;",
      "public class Base<T extends Comparable<T> & java.io.Serializable> implements Marker {",
      "  protected String name;",
      "  public void run(String... names) { }",
      "  public void arr(int a[], String[][] b, List<String> c) { }",
      "  public static <E extends Number> E pick(E x, int y) { return x; }",
      "  @Override public boolean equals(Object other) { return super.equals(other); }",
      "  public int hashCode() { return 1; }",
      "  public <K extends Base<String>> void bound(K k) { k.run(); }",
      "}",
      "interface Marker { default void mark() { } }",
      "enum Color { RED, GREEN; void paint() { values(); } }",
      "record Pt(int x, int y) { Pt { max(x, y); } int sum() { return x() + y(); } }",
    ),
    "a/Svc.java": lines(
      "package a;",
      "import org.springframework.web.bind.annotation.*;",
      "import org.junit.jupiter.api.Test;",
      "@RestController",
      '@RequestMapping(value = {"/api", "/v2"})',
      "public class Svc extends Base<String> {",
      "  private final Repo repo = new Repo();",
      '  @GetMapping(path = "/items/{id}", produces = {"application/json"})',
      '  public String item(int id) { repo.save(id); this.run("a", "b"); super.run(); Base.pick(1, 2); return name; }',
      "  class Inner { void go() { Svc.super.run(); Svc.this.item(1); } }",
      "  void make() { Inner i = this.new Inner(); i.go(); new Repo().save(1); a.Repo.of(2).save(3); }",
      "  void lambdas(java.util.List<Repo> all) { all.forEach(r -> r.save(1)); Repo.<String>make(); }",
      "  @Test void works() { Svc s = new Svc(); s.item(1); s.make(); }",
      "  @Override public boolean equals(Object o) { return o == this; }",
      "}",
      "class Repo { void save(int x) { } static Repo of(int x) { return new Repo(); } static <T> Repo make() { return new Repo(); } }",
    ),
    // Overrides that are told by parameter types only (an array by its dimensions, a variable arity, a type variable by its bound): a type read wrongly is an override missed, so a call is proven to the wrong member.
    "a/Over.java": lines(
      "package a;",
      "import java.util.List;",
      "class OverBase<Q extends Number> {",
      "  void f(int[] a) { }",
      "  void g(String[] rest) { }",
      "  void k(Number x) { }",
      "  void m(List x) { }",
      "  void q(Number x) { }",
      "  void p(int[][] x) { }",
      "}",
      "class Over<Q extends Number> extends OverBase<Q> {",
      "  void f(int a[]) { }",
      "  void g(String... rest) { }",
      "  <E extends Number> void k(E x) { }",
      "  <E extends List<String>> void m(E x) { }",
      "  void q(Q x) { }",
      "  void p(int[] x[]) { }",
      "  void use(int[] arr, int[][] two, Number n, List<String> l, String[] ss, Q w) { f(arr); g(ss); k(n); m(l); q(w); p(two); }",
      "}",
    ),
  },
  kotlin: {
    "k/Base.kt": lines(
      "package k",
      "import java.util.List as JList",
      "import k.sub.*",
      "interface Marker {",
      "    fun mark() { }",
      "}",
      "open class Base(open val name: String, var count: Int = 0) : Marker {",
      "    open fun run(vararg names: String) { }",
      "    open fun <T : Comparable<T>> pick(x: T, y: Int): T = x",
      "    override fun toString(): String = super.toString()",
      "}",
      "data class Pt(val x: Int, val y: Int)",
      "object Single {",
      "    fun go() { }",
      "}",
      "enum class Color {",
      "    RED, GREEN;",
      "    fun paint() { values() }",
      "}",
      "fun <T> Base.ext(x: T): Int = count",
    ),
    "k/Svc.kt": lines(
      "package k",
      "@RestController",
      '@RequestMapping("/api")',
      "class Svc(private val repo: Repo) : Base(\"n\") {",
      "    constructor() : this(Repo())",
      '    @GetMapping("/items/{id}")',
      '    fun item(id: Int): String { repo.save(id); this.run("a"); super.run(); Single.go(); Pt(1, 2).copy(); return name }',
      "    inner class Inner {",
      "        fun go() { this@Svc.item(1); super@Svc.run() }",
      "    }",
      "    fun String.ext(): Int = length",
      "    fun use(p: Pt?) { p!!.x; val q = Repo(); q.save(1); k.Repo().save(2); listOf(1).forEach { q.save(it) } }",
      "    override fun equals(other: Any?): Boolean = other === this",
      "}",
      "class Repo {",
      "    fun save(x: Int) { }",
      "}",
      "class SvcTest {",
      "    @Test fun works() { val s = Svc(); s.item(1) }",
      "}",
      'class Spec : StringSpec({ "name" { Single.go() } })',
    ),
  },
  php: {
    "app/helpers.php": lines("<?php", "namespace App;", "function helper($a = null) { return $a; }"),
    "app/Http/Base.php": lines(
      "<?php",
      "namespace App\\Http;",
      "use App\\Models\\User as U;",
      "use function App\\helper;",
      "interface Marker { public function mark(): void; }",
      "trait Greets { public function hi() { return $this->name(); } }",
      "abstract class Base implements Marker {",
      "    use Greets;",
      '    public function __construct(protected string $name = "x") {}',
      "    public function run(int ...$n) {}",
      "    public static function make(): static { return new static(); }",
      "    public function mark(): void {}",
      "}",
    ),
    "app/Http/UserController.php": lines(
      "<?php",
      "namespace App\\Http;",
      "use App\\Models\\User as U;",
      "use function App\\helper;",
      "final class UserController extends Base {",
      "    #[Route('/users/{id}', methods: ['GET'])]",
      "    public function show(int $id): string {",
      "        $u = new U(); $u->save(); self::make(); parent::run(); static::make(); helper(); $this->hi();",
      "        $f = function () use ($u) { $u->save(); }; $g = fn ($a) => helper($a);",
      "        return Util::fmt($id);",
      "    }",
      "    public function __toString(): string { return 'u'; }",
      "}",
      "class UserTest extends \\PHPUnit\\Framework\\TestCase { public function testShow(): void { $c = new UserController(); $c->show(1); } }",
    ),
  },
};

const LINE_KEYS: ReadonlySet<string> = new Set(["startLine", "endLine", "line"]);

/**
 * The response without what a comment may change by itself: the source hash always, the line numbers when a line comment adds lines, and the warning that a file has syntax errors (a
 * comment can make the grammar report a recovered error in a tree whose code nodes are those of the code without it; every node and edge is still compared). The sources have no warning at all
 * (asserted in the first test of each language), so the filter can only apply to a variant with comments in it: of the 1 412 variants of the sweep one does (Kotlin, a block comment before and after every token).
 */
function normalized(response: BuiltResponse, byLine: boolean): string {
  const replacer = (key: string, value: unknown): unknown => (key === "sourceHash" || (!byLine && LINE_KEYS.has(key)) ? undefined : value);
  // Without line numbers two pieces of evidence of one edge that differ by their lines (two calls on two lines) are one: the list is read as a set.
  const evidenceSet = (row: unknown): unknown => {
    const evidence = (row as { evidence?: readonly unknown[] }).evidence;
    return byLine || evidence === undefined ? row : { ...(row as object), evidence: [...new Set(evidence.map((item) => JSON.stringify(item, replacer)))] };
  };
  const sorted = (rows: readonly unknown[]): string[] => rows.map((row) => JSON.stringify(evidenceSet(row), replacer)).sort();
  return JSON.stringify({ status: response.status, nodes: sorted(response.nodes), edges: sorted(response.edges), warnings: response.warnings.filter((warning) => !warning.includes("syntax errors")), diagnostics: response.diagnostics }, replacer);
}

async function analyze(language: InjectionLanguage, files: Record<string, string>): Promise<BuiltResponse> {
  return (await measureWork(language, Object.entries(files).map(([path, content]) => ({ path, content })))).response;
}

async function everywhere(language: InjectionLanguage, mode: InjectionMode): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [path, source] of Object.entries(SOURCES[language])) out[path] = await withComments(language, source, mode);
  return out;
}

function firstDifference(a: string, b: string): string {
  const left = a.split('","');
  const right = b.split('","');
  const at = left.findIndex((part, index) => part !== right[index]);
  return `${left[at] ?? "(missing)"}  <>  ${right[at] ?? "(missing)"}`;
}

for (const language of ["java", "kotlin", "php"] as const) {
  describe(`${language}: a comment between tokens changes no decision`, () => {
    it("the sources are rich enough: the base response has verified calls, inheritance and containment", async () => {
      const response = await analyze(language, SOURCES[language]);
      expect(response.status).toBe("ready");
      // The sources are code without comments: no file of them has a syntax error, so the filter of `normalized` can only apply to a variant with comments in it.
      expect(response.warnings).toEqual([]);
      expect(response.edges.filter((edge) => edge.kind === "CALLS" && edge.resolution === "verified").length).toBeGreaterThanOrEqual(5);
      expect(response.edges.some((edge) => edge.kind === "INHERITS")).toBe(true);
      expect(response.edges.some((edge) => edge.kind === "CONTAINS")).toBe(true);
    });

    const TITLES: Record<InjectionMode, string> = {
      block: "a block comment after every token",
      both: "a block comment before and after every token",
      line: "a line comment after every token",
      flood: "thirteen block comments after every token (more than any positional read looks at)",
    };
    for (const mode of ["block", "both", "line", "flood"] as const) {
      it(`${TITLES[mode]}: the response is the one of the code without comments`, async () => {
        const base = normalized(await analyze(language, SOURCES[language]), mode !== "line");
        const commented = normalized(await analyze(language, await everywhere(language, mode)), mode !== "line");
        if (base !== commented) throw new Error(`${language}/${mode}: ${firstDifference(base, commented)}`);
        expect(commented).toBe(base);
      });
    }

    it("one block comment at a time after each token: no single position changes the response", async () => {
      const base = normalized(await analyze(language, SOURCES[language]), true);
      let positions = 0;
      const failures: string[] = [];
      for (const [path, source] of Object.entries(SOURCES[language])) {
        for (const point of await commentPoints(language, source, "block")) {
          positions += 1;
          const files = { ...SOURCES[language], [path]: await withComments(language, source, "block", [point]) };
          const got = normalized(await analyze(language, files), true);
          if (got !== base) failures.push(`${path} after ${JSON.stringify(point.token)} ${around(source, point.offset)}: ${firstDifference(base, got)}`);
        }
      }
      expect(positions).toBeGreaterThan(150);
      expect(failures).toEqual([]);
    });
  });
}
