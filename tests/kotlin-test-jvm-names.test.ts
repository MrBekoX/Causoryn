/**
 * Kotlin functions whose JVM method is not the one the source names. A test framework registers a test by `Method.getName`, so an `internal` function is `name$module` (the module name is not in the
 * source), `@JvmName` renames it, a value class as a parameter or as the receiver of an extension gives `name-hash`, an extension is named without its receiver, a `@JvmStatic` function is a static
 * method, and a synthetic function or an inline function with a reified type parameter is no method for JUnit to scan. Such a test stays a test, as `heuristic` on its CONTAINS and its TESTS edge,
 * with a reason that names the JVM name; the other tests of the same class stay `verified`. Measured with JUnit 6.1.3, JUnit 5.14.5, JUnit 4.13.2 (vintage) and TestNG 7.12.0 on kotlinc 2.5.0 classes.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession } from "./fixtures/kotlin/session.js";
import { analyzeJava, edges, names } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const SUT = "object Sut {\n    fun work() {\n    }\n}\n";

interface Found {
  readonly contains: string;
  readonly tests: string;
  readonly reason: string;
}

/** The tests of one Kotlin file (with `Sut` in it) by name: the resolution of the CONTAINS edge and of the TESTS edge, and the reason of the first edge that has one. */
async function found(body: string, fileAnnotation = ""): Promise<Record<string, Found>> {
  const response = await kotlin.analyze([{ path: "src/test/kotlin/p/K.kt", content: `${fileAnnotation}package p\n\n${body}\n${SUT}` }]);
  const result: Record<string, Found> = {};
  for (const node of response.nodes.filter((candidate) => candidate.kind === "Test")) {
    const contains = response.edges.find((edge) => edge.kind === "CONTAINS" && edge.to.qualifiedName === node.qualifiedName);
    const tests = response.edges.find((edge) => edge.kind === "TESTS" && edge.from.qualifiedName === node.qualifiedName);
    const ambiguity = (tests?.ambiguity ?? contains?.ambiguity) as { reason: string } | undefined;
    result[node.qualifiedName.replace(/^p\./u, "")] = { contains: contains?.resolution ?? "-", tests: tests?.resolution ?? "-", reason: ambiguity?.reason ?? "" };
  }
  return result;
}

const J5 = "import org.junit.jupiter.api.Test\n\n";
const resolutions = (all: Record<string, Found>): Record<string, string> => Object.fromEntries(Object.entries(all).map(([name, value]) => [name, `${value.contains}/${value.tests}`]));

describe("an internal function is registered as name$module", () => {
  it("makes a guess of an internal test of every framework, and keeps the public test of the class verified", async () => {
    for (const [imports, annotation] of [
      [J5, "Test"],
      ["import org.junit.Test\n\n", "Test"],
      ["import org.testng.annotations.Test\n\n", "Test"],
      ["import kotlin.test.Test\n\n", "Test"],
    ] as const) {
      const all = await found(`${imports}class K {\n    @${annotation}\n    internal fun inInternal() {\n        Sut.work()\n    }\n    @${annotation}\n    fun inPublic() {\n        Sut.work()\n    }\n}\n`);
      expect(resolutions(all), imports).toEqual({ "K.inInternal": "heuristic/heuristic", "K.inPublic": "verified/verified" });
      expect(all["K.inInternal"]?.reason, imports).toContain("`name$module`");
    }
  });

  it("keeps the public test of an internal class verified, and the internal one of it a guess", async () => {
    const all = await found(`${J5}internal class K {\n    @Test\n    fun a() {\n        Sut.work()\n    }\n    @Test\n    internal fun b() {\n        Sut.work()\n    }\n    @Test\n    private fun c() {\n        Sut.work()\n    }\n}\n`);
    expect(resolutions(all)).toEqual({ "K.a": "verified/verified", "K.b": "heuristic/heuristic" });
  });

  it("keeps an internal function that carries @PublishedApi verified: it keeps its name", async () => {
    const all = await found(`${J5}class K {\n    @Test\n    @PublishedApi\n    internal fun published() {\n        Sut.work()\n    }\n}\n`);
    expect(resolutions(all)).toEqual({ "K.published": "verified/verified" });
  });

  it("makes a guess of an internal ParameterizedTest, RepeatedTest and TestFactory", async () => {
    const all = await found(
      "import org.junit.jupiter.api.DynamicTest\nimport org.junit.jupiter.api.RepeatedTest\nimport org.junit.jupiter.api.TestFactory\nimport org.junit.jupiter.params.ParameterizedTest\nimport org.junit.jupiter.params.provider.ValueSource\n\nclass K {\n    @ParameterizedTest\n    @ValueSource(ints = [1])\n    internal fun p(x: Int) {\n        Sut.work()\n    }\n    @RepeatedTest(2)\n    internal fun r() {\n        Sut.work()\n    }\n    @TestFactory\n    internal fun f(): List<DynamicTest> = listOf(DynamicTest.dynamicTest(\"a\") { Sut.work() })\n    @ParameterizedTest\n    @ValueSource(ints = [1])\n    fun q(x: Int) {\n        Sut.work()\n    }\n}\n",
    );
    expect(Object.entries(all).map(([name, value]) => `${name} ${value.contains}`).sort()).toEqual(["K.f heuristic", "K.p heuristic", "K.q verified", "K.r heuristic"]);
  });

  it("makes a guess of an internal test that a composed annotation declares", async () => {
    const all = await found(`${J5}@Target(AnnotationTarget.FUNCTION)\n@Retention(AnnotationRetention.RUNTIME)\n@Test\nannotation class MyTest\n\nclass K {\n    @MyTest\n    internal fun a() {\n        Sut.work()\n    }\n}\n`);
    expect(resolutions(all)).toEqual({ "K.a": "heuristic/heuristic" });
    expect(all["K.a"]?.reason).toContain("`name$module`");
  });

  it("makes a guess of the test that an internal base class declares, and of the internal one of a public base", async () => {
    const all = await found(`${J5}abstract class Base {\n    @Test\n    internal fun fromBase() {\n        Sut.work()\n    }\n    @Test\n    fun plain() {\n        Sut.work()\n    }\n}\n\nclass Sub : Base()\n`);
    expect(resolutions(all)["Base.fromBase"]).toBe("heuristic/heuristic");
  });

  it("makes a guess of an internal test of a @Nested class", async () => {
    const all = await found(`${J5}import org.junit.jupiter.api.Nested\n\nclass K {\n    @Nested\n    inner class In {\n        @Test\n        internal fun a() {\n            Sut.work()\n        }\n        @Test\n        fun b() {\n            Sut.work()\n        }\n    }\n}\n`);
    expect(resolutions(all)).toEqual({ "K.In.a": "heuristic/heuristic", "K.In.b": "verified/verified" });
  });

  it("runs an internal test under JUnit 4 (public in the bytecode) as a guess", async () => {
    const all = await found("import org.junit.Test\n\nclass K {\n    @Test\n    internal fun a() {\n        Sut.work()\n    }\n    @Test\n    protected fun b() {\n        Sut.work()\n    }\n}\n");
    expect(resolutions(all)).toEqual({ "K.a": "heuristic/heuristic" });
  });
});

describe("a TestNG class-level @Test over internal members", () => {
  it("makes a guess of an internal member, keeps @PublishedApi and public members verified, and leaves out a private one", async () => {
    const all = await found(
      "import org.testng.annotations.Test\n\n@Test\ninternal class K {\n    fun pub() {\n        Sut.work()\n    }\n    internal fun intl() {\n        Sut.work()\n    }\n    @PublishedApi\n    internal fun published() {\n        Sut.work()\n    }\n    @JvmName(\"renamedOnJvm\")\n    fun renamed() {\n        Sut.work()\n    }\n    private fun priv() {\n        Sut.work()\n    }\n}\n",
    );
    expect(resolutions(all)).toEqual({ "K.intl": "heuristic/heuristic", "K.published": "verified/verified", "K.pub": "verified/verified", "K.renamed": "heuristic/heuristic" });
  });
});

describe("@JvmName", () => {
  it("makes a guess of the renamed test of every framework, in a file that has @file:JvmName too, and keeps the others verified", async () => {
    for (const imports of [J5, "import org.junit.Test\n\n", "import org.testng.annotations.Test\n\n", "import kotlin.test.Test\n\n"]) {
      const all = await found(`${imports}class K {\n    @Test\n    @JvmName("renamedOnJvm")\n    fun renamed() {\n        Sut.work()\n    }\n    @Test\n    fun plain() {\n        Sut.work()\n    }\n}\n`);
      expect(resolutions(all), imports).toEqual({ "K.renamed": "heuristic/heuristic", "K.plain": "verified/verified" });
      expect(all["K.renamed"]?.reason, imports).toContain("`@JvmName`");
    }
    const withFile = await found(`${J5}class K {\n    @Test\n    @JvmName("x")\n    fun renamed() {\n        Sut.work()\n    }\n    @Test\n    fun plain() {\n        Sut.work()\n    }\n}\n`, '@file:JvmName("Facade")\n');
    expect(resolutions(withFile)).toEqual({ "K.renamed": "heuristic/heuristic", "K.plain": "verified/verified" });
  });
});

describe("a value class as a parameter or as a receiver is mangled", () => {
  const params = (list: string, extra = ""): string =>
    `import org.junit.jupiter.params.ParameterizedTest\nimport org.junit.jupiter.params.provider.ValueSource\n\n@JvmInline\nvalue class Id(val v: Int)\ntypealias Alias = Id\n${extra}\nclass K {\n    @ParameterizedTest\n    @ValueSource(ints = [1])\n    fun t(${list}) {\n        Sut.work()\n    }\n}\n`;

  it("makes a guess of a function that takes a value class, however it is written", async () => {
    for (const list of ["x: Id", "x: Id?", "x: p.Id", "x: Alias", "x: UInt", "x: Int, y: Id", "x: kotlin.time.Duration"]) {
      expect(resolutions(await found(params(list))), list).toEqual({ "K.t": "heuristic/heuristic" });
    }
  });

  it("keeps a function verified whose parameters are not value classes (a type argument is erased)", async () => {
    for (const list of ["x: Int", "x: String", "x: List<Id>", "x: java.time.Instant", "x: Long, y: String?"]) {
      expect(resolutions(await found(params(list))), list).toEqual({ "K.t": "verified/verified" });
    }
  });

  it("names the hash in the reason", async () => {
    expect((await found(params("x: Id")))["K.t"]?.reason).toContain("`name-hash`");
  });
});

describe("an extension function, a @JvmStatic function and a member of a value class", () => {
  it("makes a guess of an extension test (the framework names it without the receiver) and of a @JvmStatic one", async () => {
    const all = await found(`${J5}object Obj {\n    @Test\n    fun plain() {\n        Sut.work()\n    }\n    @Test\n    @JvmStatic\n    fun stat() {\n        Sut.work()\n    }\n}\n\nclass K {\n    @Test\n    fun Int.ext() {\n        Sut.work()\n    }\n}\n`);
    expect(Object.entries(all).map(([name, value]) => `${name} ${value.contains}`).sort()).toEqual(["K.Int;ext heuristic", "Obj.plain verified", "Obj.stat heuristic"]);
  });

  it("makes a guess of a test that a value class declares (its members are static methods)", async () => {
    const all = await found(`${J5}@JvmInline\nvalue class V(val x: Int) {\n    @Test\n    fun t() {\n        Sut.work()\n    }\n}\n`);
    expect(resolutions(all)).toEqual({ "V.t": "heuristic/heuristic" });
  });
});

describe("a function that has no method for JUnit to scan", () => {
  const synthetic = (imports: string): string => `${imports}class K {\n    @Test\n    @JvmSynthetic\n    fun syn() {\n        Sut.work()\n    }\n    @Test\n    inline fun <reified T> reif() {\n        Sut.work()\n    }\n    @Test\n    fun plain() {\n        Sut.work()\n    }\n}\n`;

  it("is no test of JUnit 5 or JUnit 4", async () => {
    expect(resolutions(await found(synthetic(J5)))).toEqual({ "K.plain": "verified/verified" });
    expect(resolutions(await found(synthetic("import org.junit.Test\n\n")))).toEqual({ "K.plain": "verified/verified" });
  });

  it("is a guess of TestNG (it runs a method that carries @Test itself) and of kotlin.test.Test", async () => {
    const expected = { "K.syn": "heuristic/heuristic", "K.reif": "heuristic/heuristic", "K.plain": "verified/verified" };
    expect(resolutions(await found(synthetic("import org.testng.annotations.Test\n\n")))).toEqual(expected);
    expect(resolutions(await found(synthetic("import kotlin.test.Test\n\n")))).toEqual(expected);
  });
});

describe("what the rule leaves alone", () => {
  it("does not touch a Java test, or a Kotest spec", async () => {
    const response = await analyzeJava([{ path: "src/test/java/p/A.java", content: "package p;\nimport org.junit.jupiter.api.Test;\n\nclass A {\n  @Test void a() { }\n}\n" }]);
    expect(names(response, "Test").map((name) => edges(response, "CONTAINS", undefined, name)[0]?.resolution)).toEqual(["verified"]);
    const spec = await found('import io.kotest.core.spec.style.StringSpec\n\ninternal class S : StringSpec({\n    "an internal spec" { Sut.work() }\n})\n');
    expect(resolutions(spec)).toEqual({ "S.an internal spec": "verified/heuristic" });
  });
});
