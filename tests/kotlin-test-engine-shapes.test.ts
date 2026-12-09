/**
 * Four rules about when a Kotlin test is certain, measured with JUnit 6.1.3, JUnit 5.14.5, JUnit 4.13.2 (vintage) and TestNG 7.12.0 on kotlinc 2.5.0 classes:
 *  - `kotlin.test.Test` is the annotation of JUnit 5, JUnit 4 or TestNG by the classpath, and its test is certain only when every engine runs it. The type of an expression body
 *    (`fun t() = assertNotNull(x)`) is not known to the outline, so the answer of each engine is open, and three open answers are not a certain one; JUnit 4 rejects the whole class when one
 *    of its tests returns a value, so the other tests of the class are guesses as well;
 *  - TestNG's class-level `@Test` takes only the methods that are public in the bytecode, and an `override` that writes no visibility has the visibility of the member it overrides;
 *  - JUnit 4 and TestNG instantiate only a class that has one public constructor without parameters, where JUnit Jupiter resolves the parameters of the constructor, so a `kotlin.test` test of another class is a guess;
 *  - TestNG reaches a member class of an abstract or sealed top-level class through a concrete top-level class that extends it (`Class.getClasses` lists inherited public member classes).
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const SUT = "package p\n\nobject Sut {\n    fun work() {\n    }\n\n    fun ok(): Boolean = true\n}\n";

/** The resolutions of the CONTAINS and the TESTS edge of each test of the files (each a Kotlin source of package `p`; `Sut` is added), by name. */
async function resolutionsOf(sources: readonly string[]): Promise<Record<string, string>> {
  const files = [...sources.map((content, at) => ({ path: `src/test/kotlin/p/F${String(at)}.kt`, content })), { path: "src/test/kotlin/p/Sut.kt", content: SUT }];
  const response = await kotlin.analyze(files);
  const result: Record<string, string> = {};
  for (const node of response.nodes.filter((candidate) => candidate.kind === "Test")) {
    const contains = response.edges.find((edge) => edge.kind === "CONTAINS" && edge.to.qualifiedName === node.qualifiedName);
    const tests = response.edges.find((edge) => edge.kind === "TESTS" && edge.from.qualifiedName === node.qualifiedName);
    result[node.qualifiedName.replace(/^p\./u, "")] = `${contains?.resolution ?? "-"}/${tests?.resolution ?? "-"}`;
  }
  return result;
}

const KT = "package p\n\nimport kotlin.test.Test\nimport kotlin.test.assertEquals\nimport kotlin.test.assertFailsWith\nimport kotlin.test.assertNotNull\nimport kotlin.test.assertTrue\n\n";
const NG = "package p\n\nimport org.testng.annotations.Test\n\n";
const BLOCK = "{\n        Sut.work()\n    }";

describe("a kotlin.test test with an expression body is never certain", () => {
  it("makes a guess of a test whose expression body returns a value, and of the other tests of its class (JUnit 4 rejects the class)", async () => {
    const found = await resolutionsOf([
      `${KT}class K {\n    @Test\n    fun rejectsEmpty() = assertFailsWith<IllegalArgumentException> { require(false) }\n\n    @Test\n    fun parsesNumber() = assertNotNull("1".toIntOrNull())\n\n    @Test\n    fun sibling() ${BLOCK}\n}\n`,
    ]);
    expect(found).toEqual({ "K.rejectsEmpty": "heuristic/-", "K.parsesNumber": "heuristic/-", "K.sibling": "heuristic/heuristic" });
  });

  it.each([
    ["a runner", "fun runTest(block: () -> Unit) = block()\n\nclass K {\n    @Test\n    fun t() = runTest { Sut.work() }\n}\n"],
    ["Unit", "class K {\n    @Test\n    fun t() = Unit\n}\n"],
    ["an assertion", "class K {\n    @Test\n    fun t() = assertTrue(Sut.ok())\n}\n"],
    ["check", "class K {\n    @Test\n    fun t() = check(Sut.ok())\n}\n"],
    ["with", "class K {\n    @Test\n    fun t() = with(Sut) { work() }\n}\n"],
    ["a conditional", "class K {\n    @Test\n    fun t() = if (Sut.ok()) Unit else error(\"no\")\n}\n"],
    ["a class under an abstract base", "abstract class Base {\n    @Test\n    fun t() = assertTrue(Sut.ok())\n}\n\nclass K : Base()\n"],
  ])("makes a guess of an expression body that is %s, whatever it returns", async (_label, body) => {
    const found = await resolutionsOf([`${KT}${body}`]);
    expect(Object.values(found).length).toBe(1);
    expect(Object.values(found).every((value) => value.startsWith("heuristic/"))).toBe(true);
  });

  it("keeps a test certain whose expression body declares the type Unit, with its siblings", async () => {
    const found = await resolutionsOf([`${KT}class K {\n    @Test\n    fun a(): Unit = assertEquals(1, 1)\n\n    @Test\n    fun b() ${BLOCK}\n}\n`]);
    expect(found).toEqual({ "K.a": "verified/-", "K.b": "verified/verified" });
  });

  it("leaves the tests of JUnit Jupiter alone: only the test with the expression body is a guess, and JUnit 4 and TestNG name no sibling", async () => {
    const found = await resolutionsOf([
      `package p\n\nimport org.junit.jupiter.api.Test\nimport kotlin.test.assertFailsWith\n\nclass K {\n    @Test\n    fun rejectsEmpty() = assertFailsWith<IllegalArgumentException> { require(false) }\n\n    @Test\n    fun sibling() ${BLOCK}\n}\n`,
    ]);
    expect(found).toEqual({ "K.rejectsEmpty": "heuristic/-", "K.sibling": "verified/verified" });
  });

  it("does not reach into a nested class: its tests belong to a class that JUnit 4 accepts on its own", async () => {
    const found = await resolutionsOf([`${KT}class K {\n    @Test\n    fun a() = assertTrue(Sut.ok())\n\n    class Inner {\n        @Test\n        fun b() ${BLOCK}\n    }\n}\n`]);
    expect(found).toEqual({ "K.a": "heuristic/heuristic", "K.Inner.b": "verified/verified" });
  });
});

describe("a class-level TestNG @Test takes only the methods that are public in the bytecode", () => {
  const base = (access: string): string => `abstract class Base {\n    ${access}open fun seed() {\n    }\n}\n\n`;
  const sub = (modifier = ""): string => `@Test\nclass K : Base() {\n    ${modifier}override fun seed() ${BLOCK}\n\n    fun runs() ${BLOCK}\n}\n`;

  it("takes no test from the override of a protected member, in the same file, across files and two levels down", async () => {
    expect(await resolutionsOf([`${NG}${base("protected ")}${sub()}`])).toEqual({ "K.runs": "verified/verified" });
    expect(await resolutionsOf([`${NG}${base("protected ")}`, `${NG}${sub()}`])).toEqual({ "K.runs": "verified/verified" });
    const mid = "abstract class Mid : Base() {\n    override fun seed() {\n    }\n}\n\n";
    expect(await resolutionsOf([`${NG}${base("protected ")}${mid}@Test\nclass K : Mid() {\n    override fun seed() ${BLOCK}\n\n    fun runs() ${BLOCK}\n}\n`])).toEqual({ "K.runs": "verified/verified" });
  });

  it("takes the override of a public member, of an interface member, and an override that writes public", async () => {
    expect(await resolutionsOf([`${NG}${base("")}${sub()}`])).toEqual({ "K.seed": "verified/verified", "K.runs": "verified/verified" });
    expect(await resolutionsOf([`${NG}${base("protected ")}${sub("public ")}`])).toEqual({ "K.seed": "verified/verified", "K.runs": "verified/verified" });
    const viaInterface = `${NG}interface Hook {\n    fun seed()\n}\n\n@Test\nclass K : Hook {\n    override fun seed() ${BLOCK}\n}\n`;
    expect(await resolutionsOf([viaInterface])).toEqual({ "K.seed": "verified/verified" });
  });

  it("makes a guess of the override of an internal member (it is public in the bytecode under another name)", async () => {
    expect(await resolutionsOf([`${NG}${base("internal ")}${sub()}`])).toEqual({ "K.seed": "heuristic/heuristic", "K.runs": "verified/verified" });
  });

  it("makes a guess of an override whose base is not in the request", async () => {
    expect(await resolutionsOf([`${NG}import q.Lib\n\n@Test\nclass K : Lib() {\n    override fun seed() ${BLOCK}\n\n    fun runs() ${BLOCK}\n}\n`])).toEqual({ "K.seed": "heuristic/heuristic", "K.runs": "verified/heuristic" });
  });

  it("does not make a test of the override of a protected member that a method-level @Test declares, but runs the inherited test", async () => {
    const found = await resolutionsOf([`${NG}abstract class Base {\n    @Test\n    protected open fun x() ${BLOCK}\n}\n\n@Test\nclass K : Base() {\n    override fun x() ${BLOCK}\n\n    fun y() ${BLOCK}\n}\n`]);
    expect(found["K.x"]).toBeUndefined();
    expect(found["K.y"]).toBe("verified/verified");
  });
});

describe("a kotlin.test test is certain only in a class that has one public constructor without parameters (JUnit 4 and TestNG instantiate no other)", () => {
  const body = `    @Test\n    fun t() ${BLOCK}\n}\n`;
  const shape = (header: string, members = ""): string => `${KT}${header} {\n${members}${body}`;

  it.each([
    ["the implicit constructor", "class K", ""],
    ["a primary constructor without parameters", "class K()", ""],
    ["an annotated constructor without parameters", "class K @Deprecated(\"x\") constructor()", ""],
    ["an internal constructor without parameters", "class K internal constructor()", ""],
    ["one secondary constructor without parameters", "class K", "    constructor()\n\n"],
    ["an init block and a companion object", "class K", "    init {\n        Sut.work()\n    }\n\n    companion object {\n        const val NAME = \"x\"\n    }\n\n"],
    ["a lateinit property", "class K", "    lateinit var repo: Any\n\n"],
  ])("keeps a test certain in a class with %s", async (_label, header, members) => {
    expect(await resolutionsOf([shape(header, members)])).toEqual({ "K.t": "verified/verified" });
  });

  it.each([
    ["a parameter", "class K(private val repo: Any)", ""],
    ["a parameter with a default value (a second constructor)", "class K(private val size: Int = 3)", ""],
    ["a private primary constructor", "class K private constructor()", ""],
    ["a protected constructor", "open class K protected constructor()", ""],
    ["@JvmOverloads", "class K @JvmOverloads constructor(val a: Int = 1, val b: Int = 2)", ""],
    ["a vararg parameter", "class K(vararg names: String)", ""],
    ["a plain parameter that is no property", "class K(size: Int)", ""],
    ["an annotated constructor that takes a parameter", "class K @Deprecated(\"x\") constructor(val repo: Any)", ""],
    ["a secondary constructor with a parameter", "class K", "    constructor(size: Int)\n\n"],
    ["a primary and a secondary constructor", "class K()", "    constructor(size: Int) : this()\n\n"],
    ["two secondary constructors", "class K", "    constructor()\n\n    constructor(size: Int)\n\n"],
  ])("makes a guess of a kotlin.test test in a class with %s", async (_label, header, members) => {
    expect(await resolutionsOf([shape(header, members)])).toEqual({ "K.t": "heuristic/heuristic" });
  });

  it("leaves the tests that name JUnit 4, TestNG or JUnit Jupiter alone: a runner, a factory or an injector may feed the constructor", async () => {
    const header = "class K(private val repo: Any)";
    expect(await resolutionsOf([`package p\n\nimport org.junit.Test\n\n${header} {\n${body}`])).toEqual({ "K.t": "verified/verified" });
    expect(await resolutionsOf([`${NG}${header} {\n${body}`])).toEqual({ "K.t": "verified/verified" });
    expect(await resolutionsOf([`package p\n\nimport org.junit.jupiter.api.Test\n\n${header} {\n${body}`])).toEqual({ "K.t": "verified/verified" });
    expect(await resolutionsOf([`${NG}@Test\n${header} {\n    fun runs() ${BLOCK}\n}\n`])).toEqual({ "K.runs": "verified/verified" });
  });

  it("judges an inherited test by the constructor of the class that runs it", async () => {
    const base = `${KT}abstract class Base {\n${body}\n`;
    expect(await resolutionsOf([`${base}class K(val x: Int) : Base()\n`])).toEqual({ "Base.t": "heuristic/heuristic" });
    expect(await resolutionsOf([`${KT}abstract class Base(val x: Int) {\n${body}\nclass K : Base(1)\n`])).toEqual({ "Base.t": "verified/verified" });
    expect(await resolutionsOf([`${base}class K : Base()\n`])).toEqual({ "Base.t": "verified/verified" });
  });
});

describe("TestNG reaches the member classes of an abstract top-level class through a concrete top-level subclass", () => {
  const contract = (keyword: string, extra: string): string => `${KT}${keyword} Contract {\n    @Test\n    fun evicts() ${BLOCK}\n\n${extra}}\n\n`;

  it.each([
    ["an abstract class", "abstract class", "    class Nested : Contract()\n", "class Top : Contract()\n"],
    ["a sealed class", "sealed class", "    class Nested : Contract()\n", "class Top : Contract()\n"],
    ["a chain of abstract classes", "abstract class", "    class Nested : Contract()\n", "abstract class Mid : Contract()\n\nclass Top : Mid()\n"],
    ["a class nested in a nested class", "abstract class", "    class Mid {\n        class Leaf : Contract()\n    }\n", "class Top : Contract()\n"],
    ["a private subclass", "abstract class", "    class Nested : Contract()\n", "private class Top : Contract()\n"],
  ])("keeps the inherited test certain with %s", async (_label, keyword, nested, top) => {
    expect(await resolutionsOf([`${contract(keyword, nested)}${top}`])).toEqual({ "Contract.evicts": "verified/verified" });
  });

  it("keeps the inherited test certain when the concrete subclass is in another file", async () => {
    expect(await resolutionsOf([contract("abstract class", "    class Nested : Contract()\n"), `${KT}class Top : Contract()\n`])).toEqual({ "Contract.evicts": "verified/verified" });
  });

  it.each([
    ["only abstract subclasses at the top level", "abstract class", "    class Nested : Contract()\n", "abstract class Other : Contract()\n"],
    ["an interface (it passes none of its member classes on)", "interface", "    class Nested : Contract\n", "class Top : Contract\n"],
    ["a protected nested subclass", "abstract class", "    protected class Hidden : Contract()\n", "class Top : Contract()\n"],
    ["a concrete subclass that is itself nested", "abstract class", "    class Nested : Contract()\n", "private class Holder {\n    class Top : Contract()\n}\n"],
    ["no subclass at the top level", "abstract class", "    class Nested : Contract()\n", "class Other {\n    @Test\n    fun x() {\n        Sut.work()\n    }\n}\n"],
  ])("keeps the inherited test a guess with %s", async (_label, keyword, nested, top) => {
    const found = await resolutionsOf([`${contract(keyword, nested)}${top}`]);
    expect(found["Contract.evicts"]).toBe("heuristic/heuristic");
  });
});

describe("JUnit 4 rejects the classes around a class that holds a kotlin.test method it does not accept", () => {
  const ok = `    @Test\n    fun ok() ${BLOCK}\n`;

  it("makes a guess of the tests that a subclass inherits when the subclass holds a private test method", async () => {
    const found = await resolutionsOf([`${KT}abstract class Base {\n${ok}}\n\nclass K : Base() {\n    @Test\n    private fun hidden() ${BLOCK}\n}\n`]);
    expect(found["Base.ok"]).toBe("heuristic/heuristic");
    expect(found["K.hidden"]).toBe("heuristic/heuristic");
  });

  it("makes a guess of the tests of a subclass when a superclass holds a protected, parameterized or value-returning test method, in the same file and in another one", async () => {
    const bases = ["    @Test\n    protected fun hook() {\n    }\n", "    @Test\n    fun withParam(x: Int) {\n    }\n", "    @Test\n    fun bad(): Int = 1\n"];
    for (const member of bases) {
      const same = await resolutionsOf([`${KT}open class Base {\n${member}}\n\nclass K : Base() {\n${ok}}\n`]);
      expect(same["K.ok"], member).toBe("heuristic/heuristic");
      const other = await resolutionsOf([`${KT}open class Base {\n${member}}\n`, `${KT}class K : Base() {\n${ok}}\n`]);
      expect(other["K.ok"], member).toBe("heuristic/heuristic");
    }
  });

  it("reaches through two levels of superclasses, and leaves a class that is not below the one that is rejected alone", async () => {
    const chain = await resolutionsOf([`${KT}abstract class A {\n    @Test\n    fun bad(): Int = 1\n}\n\nabstract class B : A() {\n${ok.replace("ok", "midOk")}}\n\nclass K : B() {\n${ok}}\n`]);
    expect(chain["K.ok"]).toBe("heuristic/heuristic");
    expect(chain["B.midOk"]).toBe("heuristic/heuristic");
    const apart = await resolutionsOf([`${KT}class Other {\n    @Test\n    private fun bad() ${BLOCK}\n}\n\nclass K {\n${ok}}\n`]);
    expect(apart["K.ok"]).toBe("verified/verified");
  });

  it("keeps the inherited test of an abstract class certain under a subclass that is not rejected, next to one that is", async () => {
    const found = await resolutionsOf([`${KT}abstract class Base {\n${ok}}\n\nclass Good : Base()\n\nclass Bad : Base() {\n    @Test\n    fun bad(x: Int) ${BLOCK}\n}\n`]);
    expect(found["Base.ok"]).toBe("heuristic/heuristic");
    const alone = await resolutionsOf([`${KT}abstract class Base {\n${ok}}\n\nclass Good : Base()\n`]);
    expect(alone["Base.ok"]).toBe("verified/verified");
  });
});
