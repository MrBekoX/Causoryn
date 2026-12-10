/**
 * Three rules about the name a framework registers for a Kotlin test, and about the classes it reaches:
 *  - an `override` that writes no visibility takes the visibility of the member it overrides (Kotlin documentation, "Visibility modifiers", class members), so an override of an `internal`
 *    member is `internal` and is registered as `name$module`; where the overridden member is not in the request the name is not known;
 *  - a `kotlin.test.Test` test is `verified` only when every engine that the annotation may stand for (JUnit 5, JUnit 4, TestNG) runs it: TestNG reaches a member class only through a class it
 *    runs itself, which is neither abstract, sealed nor an interface, and only while every class in between is public;
 *  - a parameter of a type of the JDK is no value class (`java.time.Duration` is not `kotlin.time.Duration`); a type that the request cannot see may be one, which is worded as a possibility.
 * Measured with JUnit 6.1.3, JUnit 5.14.5, JUnit 4.13.2 (vintage) and TestNG 7.12.0 on kotlinc 2.5.0, 2.2.21 and 1.9.25 classes.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const SUT = "package p\n\nobject Sut {\n    fun work() {\n    }\n}\n";

interface Found {
  readonly contains: string;
  readonly tests: string;
  readonly reason: string;
}

/** The tests of the files (each a Kotlin source of package `p`; `Sut` is added) by name: the resolutions of the CONTAINS and the TESTS edge, and the reason of the first edge that has one. */
async function foundIn(sources: readonly string[]): Promise<Record<string, Found>> {
  const files = [...sources.map((content, at) => ({ path: `src/test/kotlin/p/F${String(at)}.kt`, content })), { path: "src/test/kotlin/p/Sut.kt", content: SUT }];
  const response = await kotlin.analyze(files);
  const result: Record<string, Found> = {};
  for (const node of response.nodes.filter((candidate) => candidate.kind === "Test")) {
    const contains = response.edges.find((edge) => edge.kind === "CONTAINS" && edge.to.qualifiedName === node.qualifiedName);
    const tests = response.edges.find((edge) => edge.kind === "TESTS" && edge.from.qualifiedName === node.qualifiedName);
    const ambiguity = (tests?.ambiguity ?? contains?.ambiguity) as { reason: string } | undefined;
    result[node.qualifiedName.replace(/^p\./u, "")] = { contains: contains?.resolution ?? "-", tests: tests?.resolution ?? "-", reason: ambiguity?.reason ?? "" };
  }
  return result;
}

const resolutions = (all: Record<string, Found>): Record<string, string> => Object.fromEntries(Object.entries(all).map(([name, value]) => [name, `${value.contains}/${value.tests}`]));

const J5 = "import org.junit.jupiter.api.Test\n\n";
const FRAMEWORKS = [J5, "import org.junit.Test\n\n", "import org.testng.annotations.Test\n\n", "import kotlin.test.Test\n\n"] as const;

describe("an override without a written visibility takes the visibility of the member it overrides", () => {
  const base = (access: string): string => `abstract class Base {\n    ${access}abstract fun r()\n}\n`;
  const sub = (imports: string, modifier = ""): string => `${imports}class K : Base() {\n    @Test\n    ${modifier}override fun r() {\n        Sut.work()\n    }\n}\n`;

  it("makes a guess of the override of an internal member, in every framework, in the same file and in another one", async () => {
    for (const imports of FRAMEWORKS) {
      const same = await foundIn([`package p\n\n${imports}${base("internal ")}\n${sub("")}`]);
      expect(resolutions(same), imports).toEqual({ "K.r": "heuristic/heuristic" });
      expect(same["K.r"]?.reason, imports).toContain("`name$module`");
      const other = await foundIn([`package p\n\n${base("internal ")}`, `package p\n\n${sub(imports)}`]);
      expect(resolutions(other), imports).toEqual({ "K.r": "heuristic/heuristic" });
    }
  });

  it("follows the chain of overrides that write no visibility, two and three levels down", async () => {
    const two = await foundIn([`package p\n\n${J5}${base("internal ")}\nabstract class Mid : Base() {\n    override fun r() {\n    }\n}\n\nclass K : Mid() {\n    @Test\n    override fun r() {\n        Sut.work()\n    }\n}\n`]);
    expect(resolutions(two)).toEqual({ "K.r": "heuristic/heuristic" });
    const three = await foundIn([
      `package p\n\n${J5}${base("internal ")}\nabstract class A : Base() {\n    override fun r() {\n    }\n}\n\nabstract class B : A() {\n    override fun r() {\n    }\n}\n\nclass K : B() {\n    @Test\n    override fun r() {\n        Sut.work()\n    }\n}\n`,
    ]);
    expect(resolutions(three)).toEqual({ "K.r": "heuristic/heuristic" });
  });

  it("keeps an override verified when a visibility is written or the overridden member is public", async () => {
    expect(resolutions(await foundIn([`package p\n\n${J5}${base("internal ")}\n${sub("", "public ")}`]))).toEqual({ "K.r": "verified/verified" });
    expect(resolutions(await foundIn([`package p\n\n${J5}${base("")}\n${sub("")}`]))).toEqual({ "K.r": "verified/verified" });
    expect(resolutions(await foundIn([`package p\n\n${J5}${base("public ")}\n${sub("")}`]))).toEqual({ "K.r": "verified/verified" });
    const middle = await foundIn([`package p\n\n${J5}${base("internal ")}\nabstract class Mid : Base() {\n    public override fun r() {\n    }\n}\n\nclass K : Mid() {\n    @Test\n    override fun r() {\n        Sut.work()\n    }\n}\n`]);
    expect(resolutions(middle)).toEqual({ "K.r": "verified/verified" });
  });

  it("makes a guess of the override of an internal member of an interface", async () => {
    const all = await foundIn([`package p\n\n${J5}interface Checks {\n    internal fun r()\n}\n\nclass K : Checks {\n    @Test\n    override fun r() {\n        Sut.work()\n    }\n}\n`]);
    expect(resolutions(all)).toEqual({ "K.r": "heuristic/heuristic" });
  });

  it("makes a guess when the overridden member is not in the request, with a reason that does not state the name", async () => {
    const all = await foundIn([`package p\n\n${J5}import lib.Base\n\nclass K : Base() {\n    @Test\n    override fun r() {\n        Sut.work()\n    }\n}\n`]);
    expect(resolutions(all)).toEqual({ "K.r": "heuristic/heuristic" });
    expect(all["K.r"]?.reason).toContain("takes the visibility of the member it overrides");
  });

  it("makes a guess of a TestNG test that a class-level @Test makes of an override of an internal member", async () => {
    const all = await foundIn([`package p\n\nimport org.testng.annotations.Test\n\n${base("internal ")}\n@Test\nclass K : Base() {\n    override fun r() {\n        Sut.work()\n    }\n    fun other() {\n        Sut.work()\n    }\n}\n`]);
    expect(resolutions(all)).toEqual({ "K.other": "verified/verified", "K.r": "heuristic/heuristic" });
  });

  it("keeps an override verified when the member is public in an interface that an abstract class redeclares", async () => {
    const both = `package p\n\n${J5}interface I {\n    fun r()\n}\n\nabstract class B : I {\n    abstract override fun r()\n}\n\nclass K : B() {\n    @Test\n    override fun r() {\n        Sut.work()\n    }\n}\n`;
    expect(resolutions(await foundIn([both]))).toEqual({ "K.r": "verified/verified" });
  });
});

describe("a kotlin.test test that only some of the engines it may stand for run", () => {
  const outer = (keyword: string, nested: string): string => `package p\n\nimport kotlin.test.Test\n\n${keyword} class Contract {\n    @Test\n    fun saves() {\n        Sut.work()\n    }\n\n${nested}}\n`;

  it("makes a guess of a test that only nested subclasses of an abstract or a sealed class run (TestNG reaches none of them)", async () => {
    for (const keyword of ["abstract", "sealed"]) {
      const all = await foundIn([outer(keyword, "    class InMemory : Contract()\n\n    class Cached : Contract()\n")]);
      expect(resolutions(all), keyword).toEqual({ "Contract.saves": "heuristic/heuristic" });
    }
  });

  it("is verified when a concrete top-level class extends the abstract class too (TestNG reaches the nested ones through it), and for JUnit 5's own annotation", async () => {
    const reached = await foundIn([outer("abstract", "    class InMemory : Contract()\n"), "package p\n\nclass Direct : Contract()\n"]);
    expect(reached["Contract.saves"]?.contains).toBe("verified");
    const own = await foundIn([outer("abstract", "    class InMemory : Contract()\n").replace("kotlin.test.Test", "org.junit.jupiter.api.Test")]);
    expect(resolutions(own)).toEqual({ "Contract.saves": "verified/verified" });
  });

  it("keeps a test verified when a concrete top-level class holds the member class", async () => {
    const all = await foundIn(["package p\n\nimport kotlin.test.Test\n\nclass Holder {\n    class In {\n        @Test\n        fun t() {\n            Sut.work()\n        }\n    }\n}\n"]);
    expect(resolutions(all)).toEqual({ "Holder.In.t": "verified/verified" });
  });

  it("makes a guess of a test in a class inside a protected class, in a class inside an interface, and of a test of a protected member class", async () => {
    const protectedOuter = await foundIn(["package p\n\nimport kotlin.test.Test\n\nopen class Outer {\n    protected class Prot {\n        class Pub {\n            @Test\n            fun deep() {\n                Sut.work()\n            }\n        }\n    }\n}\n"]);
    expect(resolutions(protectedOuter)).toEqual({ "Outer.Prot.Pub.deep": "heuristic/heuristic" });
    const inInterface = await foundIn(["package p\n\nimport kotlin.test.Test\n\ninterface Spec {\n    class Impl {\n        @Test\n        fun t() {\n            Sut.work()\n        }\n    }\n}\n"]);
    expect(resolutions(inInterface)).toEqual({ "Spec.Impl.t": "heuristic/heuristic" });
    const protectedClass = await foundIn(["package p\n\nimport kotlin.test.Test\n\nopen class Outer {\n    protected class Prot {\n        @Test\n        fun t() {\n            Sut.work()\n        }\n    }\n}\n"]);
    expect(resolutions(protectedClass)).toEqual({ "Outer.Prot.t": "heuristic/heuristic" });
  });
});

describe("a kotlin.test function or class that only some of the engines it may stand for run", () => {
  const member = (imports: string, text: string): string => `package p\n\n${imports}\nopen class K {\n${text}}\n`;
  const fn = (modifier: string, parameters: string, result: string): string => `    @Test\n    ${modifier}fun t(${parameters})${result} {\n        Sut.work()\n    }\n`;

  it("makes a guess of a protected, a private and a parameterized function: JUnit 4 and JUnit 5 do not agree on them", async () => {
    for (const [modifier, parameters] of [["protected ", ""], ["private ", ""], ["", "x: Int"]] as const) {
      expect(resolutions(await foundIn([member("import kotlin.test.Test\n", fn(modifier, parameters, ""))])), `${modifier}${parameters}`).toEqual({ "K.t": "heuristic/heuristic" });
    }
  });

  it("leaves a function that no engine runs out, and keeps the same functions as JUnit 5's own annotation does", async () => {
    expect(resolutions(await foundIn([member("import kotlin.test.Test\n", fn("", "", ": Int"))]))).toEqual({});
    expect(resolutions(await foundIn([member("import org.junit.jupiter.api.Test\n", fn("protected ", "", ""))]))).toEqual({ "K.t": "verified/verified" });
    expect(resolutions(await foundIn([member("import org.junit.jupiter.api.Test\n", fn("private ", "", ""))]))).toEqual({});
  });

  it("makes a guess of a test in an object, and of one that only an object inherits (JUnit 4 does not run an object)", async () => {
    const direct = await foundIn(["package p\n\nimport kotlin.test.Test\n\nobject O {\n    @Test\n    fun t() {\n        Sut.work()\n    }\n}\n"]);
    expect(resolutions(direct)).toEqual({ "O.t": "heuristic/heuristic" });
    const inherited = await foundIn(["package p\n\nimport kotlin.test.Test\n\nabstract class Base {\n    @Test\n    fun t() {\n        Sut.work()\n    }\n}\n\nobject O : Base()\n"]);
    expect(resolutions(inherited)).toEqual({ "Base.t": "heuristic/heuristic" });
    const own = await foundIn(["package p\n\nimport org.junit.jupiter.api.Test\n\nobject O {\n    @Test\n    fun t() {\n        Sut.work()\n    }\n}\n"]);
    expect(resolutions(own)).toEqual({ "O.t": "verified/verified" });
  });

  it("keeps a test in a member class of an abstract member class of a concrete class verified: TestNG reaches it", async () => {
    const all = await foundIn(["package p\n\nimport kotlin.test.Test\n\nclass Top {\n    abstract class Mid {\n        class Leaf {\n            @Test\n            fun t() {\n                Sut.work()\n            }\n        }\n    }\n}\n"]);
    expect(resolutions(all)).toEqual({ "Top.Mid.Leaf.t": "verified/verified" });
  });
});

describe("a parameter of a library type is not read as a standard value class", () => {
  const params = (imports: string, list: string): string => `package p\n\nimport org.junit.jupiter.params.ParameterizedTest\nimport org.junit.jupiter.params.provider.ValueSource\n${imports}\nclass K {\n    @ParameterizedTest\n    @ValueSource(ints = [1])\n    fun t(${list}) {\n        Sut.work()\n    }\n}\n`;

  it("keeps a test verified whose parameter is a type of the JDK, written with an import, a qualified name or an import on demand", async () => {
    for (const [imports, list] of [
      ["import java.time.Duration\n", "x: Duration"],
      ["import java.time.Duration as Span\n", "x: Span"],
      ["", "x: java.time.Duration"],
      ["import java.time.Duration\nimport kotlin.time.Duration.Companion.seconds\n", "x: Duration?"],
    ] as const) {
      expect(resolutions(await foundIn([params(imports, list)])), `${imports}${list}`).toEqual({ "K.t": "verified/verified" });
    }
  });

  it("keeps the declaration of a test verified whose parameter is a type that an import on demand brings from the JDK (the call it makes stays open: an unseen type could be called Sut)", async () => {
    const all = await foundIn([params("import java.time.*\n", "x: Duration")]);
    expect(all["K.t"]?.contains).toBe("verified");
  });

  it("still makes a guess of kotlin.time.Duration and of the unsigned types, with the reason stated as a fact", async () => {
    for (const [imports, list] of [
      ["import kotlin.time.Duration\n", "x: Duration"],
      ["import kotlin.time.*\n", "x: Duration"],
      ["", "x: kotlin.time.Duration"],
      ["import kotlin.time.Duration as Span\n", "x: Span"],
      ["", "x: UInt"],
    ] as const) {
      const all = await foundIn([params(imports, list)]);
      expect(resolutions(all), `${imports}${list}`).toEqual({ "K.t": "heuristic/heuristic" });
      expect(all["K.t"]?.reason, `${imports}${list}`).toContain("takes a value class");
    }
  });

  it("makes a guess of a type the request cannot see, with the reason worded as a possibility", async () => {
    for (const [imports, list] of [
      ["import io.vertx.core.Vertx\n", "x: Vertx"],
      ["import io.vertx.core.*\n", "x: Vertx"],
      ["import io.vertx.core.Duration\n", "x: Duration"],
      ["", "x: Duration"],
    ] as const) {
      const all = await foundIn([params(imports, list)]);
      expect(resolutions(all), `${imports}${list}`).toEqual({ "K.t": "heuristic/heuristic" });
      expect(all["K.t"]?.reason, `${imports}${list}`).toContain("may take a value class");
    }
  });
});

describe("a kotlin.test class that JUnit 4 rejects whole", () => {
  const klass = (sibling: string): string => `package p\n\nimport kotlin.test.Test\n\nclass K {\n    ${sibling}\n\n    @Test\n    fun ok() {\n        Sut.work()\n    }\n}\n`;

  it("makes a guess of every test of a class that has a private, protected, parameterized or value-returning test method", async () => {
    for (const sibling of ["@Test\n    private fun t() {\n    }", "@Test\n    protected fun t() {\n    }", "@Test\n    fun t(x: Int) {\n    }", "@Test\n    fun t(): Int = 1"]) {
      const all = await foundIn([klass(sibling)]);
      expect(all["K.ok"]?.contains, sibling).toBe("heuristic");
    }
  });

  it("keeps a test of a class whose test methods are all valid, and of one whose other methods are not tests", async () => {
    expect((await foundIn([klass("@Test\n    internal fun t() {\n    }")]))["K.ok"]?.contains).toBe("verified");
    expect((await foundIn([klass("private fun helper() {\n    }")]))["K.ok"]?.contains).toBe("verified");
    expect((await foundIn([klass("@Test\n    @JvmSynthetic\n    fun syn() {\n    }")]))["K.ok"]?.contains).toBe("verified");
  });
});
