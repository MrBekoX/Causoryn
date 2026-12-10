/**
 * The class predicates of JUnit Jupiter (`TestClassPredicates`, `ClassSelectorResolver`) for every test annotation that may reach the engine: JUnit 5's own and `kotlin.test.Test`, which is the
 * annotation of JUnit 5, JUnit 4 or TestNG by the classpath. A class that Jupiter never runs is a fact for JUnit 5's own annotation only when no engine runs it either (a private member class); for
 * `kotlin.test.Test` it stays as a guess when TestNG or JUnit 4 runs it (an `inner` class without `@Nested` is run by TestNG with its enclosing instance, a public class inside a private one by JUnit 4,
 * a local class by JUnit 4). A class that only `@Nested` lets Jupiter run is a guess for `kotlin.test.Test`. A `@Nested` class of an abstract class is run through each concrete class that runs and inherits the abstract one
 * (`ReflectionUtils.visitAllNestedClasses` looks in the superclasses and the interfaces too).
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession } from "./fixtures/kotlin/session.js";
import { analyzeJava, edges, names } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const java = (name: string, body: string): { path: string; content: string } => ({ path: `src/test/java/p/${name}.java`, content: `package p;\nimport org.junit.jupiter.api.*;\n\n${body}\n` });

async function javaTests(files: readonly { path: string; content: string }[]): Promise<string[]> {
  const response = await analyzeJava(files);
  return names(response, "Test")
    .map((name) => `${name} ${edges(response, "CONTAINS", undefined, name)[0]?.resolution ?? "-"}`)
    .sort();
}

async function kotlinTests(content: string): Promise<string[]> {
  const response = await kotlin.analyze([{ path: "src/test/kotlin/p/K.kt", content }]);
  return response.nodes
    .filter((candidate) => candidate.kind === "Test")
    .map((candidate) => `${candidate.qualifiedName} ${response.edges.find((edge) => edge.kind === "CONTAINS" && edge.to.qualifiedName === candidate.qualifiedName)?.resolution ?? "-"}`)
    .sort();
}

const CONTRACT = java("AbstractContractTest", "abstract class AbstractContractTest {\n  @Test void saves() {}\n}");

describe("kotlin.test.Test under the class predicates of Jupiter", () => {
  const base = "package p\n\nimport kotlin.test.Test\n\nabstract class Base {\n    @Test\n    fun saves() { }\n}\n";

  it("drops the test of a private nested class, and keeps the one of an inner class as a guess (TestNG runs it)", async () => {
    const found = await kotlinTests(
      "package p\n\nimport kotlin.test.Test\n\nclass Holder {\n    private class Priv {\n        @Test\n        fun a() { }\n    }\n    inner class Inn {\n        @Test\n        fun b() { }\n    }\n    class Stat {\n        @Test\n        fun c() { }\n    }\n    @Test\n    fun own() { }\n}\n",
    );
    expect(found).toEqual(["p.Holder.Inn.b heuristic", "p.Holder.Stat.c verified", "p.Holder.own verified"]);
  });

  it("keeps the inherited test of an inner subclass without @Nested as a guess (TestNG runs the inner class)", async () => {
    expect(await kotlinTests(`${base}\nclass Holder {\n    inner class InnerSub : Base() {\n    }\n}\n`)).toEqual(["p.Base.saves heuristic"]);
  });

  it("keeps the inherited test of a subclass that Jupiter runs and drops the other ones", async () => {
    const found = await kotlinTests(`${base}\nclass Holder {\n    private class PrivSub : Base() {\n    }\n    class StaticSub : Base() {\n    }\n}\n`);
    expect(found).toEqual(["p.Base.saves verified"]);
  });

  it("makes a guess of a test that only @Nested lets Jupiter run", async () => {
    const found = await kotlinTests(
      "package p\n\nimport kotlin.test.Test\nimport org.junit.jupiter.api.Nested\n\nclass Holder {\n    @Nested\n    inner class Nes {\n        @Test\n        fun t() { }\n    }\n}\n",
    );
    expect(found.every((line) => line.endsWith(" heuristic"))).toBe(true);
    expect(found.length).toBe(1);
  });
});

describe("the class shapes that another engine runs (kotlin.test.Test is the annotation of JUnit 5, JUnit 4 or TestNG)", () => {
  const shape = (body: string, imports = "import kotlin.test.Test\n"): string => `package p\n\n${imports}\n${body}\n`;
  const test = "@Test\n        fun t() { }\n";

  it("keeps a test of an inner class without @Nested as a guess: TestNG runs it, JUnit 5 and JUnit 4 do not", async () => {
    expect(await kotlinTests(shape(`class O {\n    inner class F {\n        ${test}    }\n}\n`))).toEqual(["p.O.F.t heuristic"]);
  });

  it("keeps a test of a public class inside a private class as a guess: JUnit 5 and JUnit 4 run it, TestNG does not reach it", async () => {
    expect(await kotlinTests(shape(`class O {\n    private class P {\n        class F {\n            ${test}        }\n    }\n}\n`))).toEqual(["p.O.P.F.t heuristic"]);
  });

  it("keeps the test of a class inside a private class verified for JUnit 5's own annotation (Jupiter runs a static nested class that stands on its own)", async () => {
    expect(await kotlinTests(shape(`class O {\n    private class P {\n        class F {\n            ${test}        }\n    }\n}\n`, "import org.junit.jupiter.api.Test\n"))).toEqual(["p.O.P.F.t verified"]);
  });

  it("drops the test of a private member class, and of an inner class that a private class holds: no engine runs them", async () => {
    expect(await kotlinTests(shape(`class O {\n    private class F {\n        ${test}    }\n}\n`))).toEqual([]);
    expect(await kotlinTests(shape(`class O {\n    private class P {\n        inner class F {\n            ${test}        }\n    }\n}\n`))).toEqual([]);
  });

  it("keeps a test of a local class as a guess (JUnit 4 runs it) for kotlin.test.Test only", async () => {
    const local = (imports: string): string => shape(`class O {\n    fun make() {\n        class F {\n            ${test}        }\n    }\n}\n`, imports);
    const guessed = await kotlinTests(local("import kotlin.test.Test\n"));
    expect(guessed.length).toBe(1);
    expect(guessed[0]?.endsWith(" heuristic")).toBe(true);
    expect(await kotlinTests(local("import org.junit.jupiter.api.Test\n"))).toEqual([]);
  });

  it("drops an inner class without @Nested for JUnit 5's own annotation", async () => {
    expect(await kotlinTests(shape(`class O {\n    inner class F {\n        ${test}    }\n}\n`, "import org.junit.jupiter.api.Test\n"))).toEqual([]);
  });
});

describe("a @Nested class of an abstract class", () => {
  const outer = java("BaseOuterTest", "abstract class BaseOuterTest {\n  @Nested class InMemory extends AbstractContractTest { }\n}");

  it("runs the inherited test through a concrete class two levels below the abstract outer class", async () => {
    const found = await javaTests([CONTRACT, outer, java("Mid", "abstract class Mid extends BaseOuterTest { }"), java("Real", "class Real extends Mid { }")]);
    expect(found).toEqual(["p.AbstractContractTest.saves verified"]);
  });

  it("makes a guess when no concrete class extends the abstract outer class, or only a class that Jupiter does not run", async () => {
    expect(await javaTests([CONTRACT, outer])).toEqual(["p.AbstractContractTest.saves heuristic"]);
    const found = await javaTests([CONTRACT, outer, java("Holder", "class Holder {\n  private static class Real extends BaseOuterTest { }\n}")]);
    expect(found.every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("keeps a test declared in the @Nested class when a concrete class extends the outer one, and not otherwise", async () => {
    const nested = java("BaseOuterTest", "abstract class BaseOuterTest {\n  @Nested class InMemory { @Test void own() { } }\n}");
    expect(await javaTests([nested, java("Real", "class Real extends BaseOuterTest { }")])).toEqual(["p.BaseOuterTest.InMemory.own verified"]);
    expect(await javaTests([nested])).toEqual(["p.BaseOuterTest.InMemory.own heuristic"]);
  });

  it("applies the predicates to every Jupiter annotation of a class that Jupiter refuses", async () => {
    const found = await javaTests([
      java(
        "Holder",
        "public class Holder {\n  private static class Priv {\n    @Test void t() { }\n    @RepeatedTest(2) void r() { }\n    @TestFactory java.util.stream.Stream<DynamicTest> f() { return null; }\n  }\n  class Inn {\n    @Test void t() { }\n    @RepeatedTest(2) void r() { }\n  }\n  static class Stat {\n    @RepeatedTest(2) void r() { }\n  }\n}",
      ),
    ]);
    expect(found).toEqual(["p.Holder.Stat.r verified"]);
  });
  it("keeps the declaration of an interface test proven when a class that Jupiter runs implements the interface", async () => {
    const contract = java("Contract", "interface Contract {\n  @Test default void c() { }\n  @RepeatedTest(2) default void r() { }\n}");
    expect(await javaTests([contract, java("Real", "class Real implements Contract { }")])).toEqual(["p.Contract.c verified", "p.Contract.r verified"]);
  });
  it("never makes a verified fact of a test that a composed annotation names in a class that Jupiter refuses", async () => {
    const composed = { path: "src/test/java/p/MyTest.java", content: "package p;\nimport java.lang.annotation.*;\nimport org.junit.jupiter.api.Test;\n@Target(ElementType.METHOD) @Retention(RetentionPolicy.RUNTIME) @Test public @interface MyTest {}\n" };
    const holder = java("Holder", "public class Holder {\n  private static class Priv { @MyTest void a() { } }\n  class Inn { @MyTest void b() { } }\n  static class Stat { @MyTest void c() { } }\n}");
    const found = await javaTests([composed, holder]);
    expect(found.filter((line) => line.startsWith("p.Holder.Priv") || line.startsWith("p.Holder.Inn"))).toEqual(["p.Holder.Inn.b heuristic", "p.Holder.Priv.a heuristic"]);
  });
});
