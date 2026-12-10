/**
 * The methods TestNG 7.12.0 scans under a class-level `@Test`, and the ones it leaves out: the entry point `main` (`ReflectionHelper.excludingMain`: a static void method named `main` whose first
 * parameter is an array that a `String[]` is an instance of, even with `@Test` on it), a method that returns a value (a Kotlin `suspend` function does, on the JVM), a synthetic method
 * (`@JvmSynthetic`) and a Kotlin inline function with a reified type parameter. A static public method is a test. What the worker cannot tell (a type variable that may erase to the array, a
 * `@JvmName`, a `@JvmStatic` `main`) is a guess, never `verified`. One case per caller of the shared rule: the annotated method of Java, the annotated method of Kotlin, and the class-level derivation.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession } from "./fixtures/kotlin/session.js";
import { analyzeJava, edges, names } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const java = (name: string, body: string, imports = ""): { path: string; content: string } => ({
  path: `src/test/java/p/${name}.java`,
  content: `package p;\nimport org.testng.annotations.Test;\n${imports}\n${body}\n`,
});

/** `Class.method resolution` of the CONTAINS edge of each test node. */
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

describe("TestNG and the entry point main", () => {
  it("leaves out a static void main whose first parameter is an array that a String[] is an instance of (class-level @Test)", async () => {
    const found = await javaTests([
      java("A", "@Test\npublic class A {\n  public static void main(String[] args) {}\n  public void keep() {}\n}"),
      java("B", "@Test\npublic class B {\n  public static void main(String... args) {}\n}"),
      java("C", "@Test\npublic class C {\n  public static void main(Object[] args, int n) {}\n}"),
      java("D", "@Test\npublic class D {\n  public static void main(java.io.Serializable[] args) {}\n}"),
    ]);
    expect(found).toEqual(["p.A.keep verified"]);
  });

  it("keeps a main that is not the entry point", async () => {
    const found = await javaTests([
      java("A", "@Test\npublic class A {\n  public static void main() {}\n}"),
      java("B", "@Test\npublic class B {\n  public static void main(int[] a) {}\n}"),
      java("C", "@Test\npublic class C {\n  public void main(String[] a) {}\n}"),
      java("D", "@Test\npublic class D {\n  public static void main(String[][] a) {}\n}"),
      java("E", "@Test\npublic class E {\n  public static void main(Number[] a) {}\n}"),
    ]);
    expect(found).toEqual(["p.A.main verified", "p.B.main verified", "p.C.main verified", "p.D.main verified", "p.E.main verified"]);
  });

  it("keeps a static method that is not main (a static public method is a test)", async () => {
    expect(await javaTests([java("A", "@Test\npublic class A {\n  public static void run() {}\n  static void hidden() {}\n}")])).toEqual(["p.A.run verified"]);
  });

  it("leaves out an @Test that is written on the entry point itself", async () => {
    const found = await javaTests([java("A", "public class A {\n  @Test public static void main(String[] args) {}\n  @Test public static void other() {}\n}")]);
    expect(found).toEqual(["p.A.other verified"]);
  });

  it("reads the type of the parameter through the names in scope", async () => {
    const found = await javaTests([
      java("A", "@Test\npublic class A {\n  public static void main(Comparable[] a) {}\n}"),
      { path: "src/main/java/p/Comparable.java", content: "package p;\npublic class Comparable {}\n" },
      java("B", "@Test\npublic class B {\n  public static void main(Serializable[] a) {}\n}", "import java.io.Serializable;"),
      java("C", "@Test\npublic class C {\n  public static void main(String[] a) {}\n  public void keep() {}\n}", "import java.util.*;"),
    ]);
    expect(found).toEqual(["p.A.main verified", "p.C.keep verified"]);
  });

  it("reads a type variable as its bound, and makes a guess when the bound is another type variable", async () => {
    const found = await javaTests([
      java("A", "@Test\npublic class A {\n  public static <T> void main(T[] a) {}\n}"),
      java("B", "@Test\npublic class B {\n  public static <T extends Number> void main(T[] a) {}\n}"),
      java("C", "@Test\npublic class C {\n  public static <T, U extends T> void main(U[] a) {}\n}"),
    ]);
    expect(found).toEqual(["p.B.main verified", "p.C.main heuristic"]);
  });
});

describe("TestNG and the methods Kotlin generates", () => {
  it("makes no test of a suspend function, a synthetic function or a reified inline function under a class-level @Test", async () => {
    const found = await kotlinTests(
      "package p\n\nimport org.testng.annotations.Test\n\n@Test\nclass KA {\n    fun a() { }\n    suspend fun sus() { }\n    @JvmSynthetic\n    fun synth() { }\n    inline fun <reified T> reif() { }\n    private fun hidden() { }\n}\n",
    );
    expect(found).toEqual(["p.KA.a verified"]);
  });

  it("makes no test of an annotated suspend function, and keeps an annotated function that Kotlin does not rename", async () => {
    const found = await kotlinTests("package p\n\nimport org.testng.annotations.Test\n\nclass KA {\n    @Test\n    suspend fun sus() { }\n    @Test\n    fun plain() { }\n}\n");
    expect(found).toEqual(["p.KA.plain verified"]);
  });

  it("makes a guess of a function that @JvmName renames and of a @JvmStatic main", async () => {
    const found = await kotlinTests(
      "package p\n\nimport org.testng.annotations.Test\n\n@Test\nclass KB {\n    @JvmName(\"renamed\")\n    fun original() { }\n    fun plain() { }\n}\n\n@Test\nobject KC {\n    @JvmStatic\n    fun main(args: Array<String>) { }\n}\n",
    );
    expect(found.filter((line) => line.endsWith(" verified"))).toEqual(["p.KB.plain verified"]);
  });
});
