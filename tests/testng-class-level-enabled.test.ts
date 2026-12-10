/**
 * The `enabled` of a class-level TestNG `@Test` for the plain methods that the annotation makes tests of. A method with no annotation of its own takes its attributes from the nearest
 * class-level `@Test` above the class that declares it (`MethodHelper.isEnabled` asks `AnnotationHelper.findTest(finder, m.getDeclaringClass())`, which walks the superclasses), so a class
 * that is switched off makes no test of the plain methods it declares and of the ones declared below it, and a value that is not a literal is a guess. A method that TestNG does not run
 * is never a test node with a `verified` CONTAINS edge; a guess shows its doubt on that edge too.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession } from "./fixtures/kotlin/session.js";
import { analyzeJava, edges, names } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const IMPORT = "package p;\nimport org.testng.annotations.Test;\n\n";
const BASE = { path: "src/test/java/p/AbstractRepoTest.java", content: `${IMPORT}@Test\npublic abstract class AbstractRepoTest {\n  public void saves() {}\n  public void reads() {}\n}\n` };
const java = (name: string, body: string, head = IMPORT): { path: string; content: string } => ({ path: `src/test/java/p/${name}.java`, content: `${head}${body}\n` });

/** The resolution of the CONTAINS edge of each test node: `Class.method -> resolution`. */
async function tests(files: readonly { path: string; content: string }[]): Promise<string[]> {
  const response = await analyzeJava(files);
  return names(response, "Test")
    .map((name) => `${name} ${edges(response, "CONTAINS", undefined, name)[0]?.resolution ?? "-"}`)
    .sort();
}

describe("the class-level @Test of TestNG and its enabled", () => {
  it("makes no test of an override declared in a class that is switched off", async () => {
    const found = await tests([
      BASE,
      java("MemRepoTest", "@Test(enabled = false)\npublic class MemRepoTest extends AbstractRepoTest {\n  @Override public void saves() {}\n}"),
      java("PgRepoTest", "public class PgRepoTest extends AbstractRepoTest {}", "package p;\n\n"),
    ]);
    expect(found.filter((line) => line.startsWith("p.MemRepoTest"))).toEqual([]);
    expect(found).toEqual(["p.AbstractRepoTest.reads heuristic", "p.AbstractRepoTest.saves heuristic"]);
  });

  it("lets the nearest class-level annotation decide for the classes below a switched-off class", async () => {
    const found = await tests([
      BASE,
      java("MemRepoTest", "@Test(enabled = false)\npublic class MemRepoTest extends AbstractRepoTest {\n  public void mem() {}\n}"),
      java("DeepRepoTest", "public class DeepRepoTest extends MemRepoTest {\n  public void deep() {}\n}", "package p;\n\n"),
      java("SubRepoTest", "@Test\npublic class SubRepoTest extends MemRepoTest {\n  public void more() {}\n}"),
    ]);
    expect(found).toEqual(["p.AbstractRepoTest.reads heuristic", "p.AbstractRepoTest.saves heuristic", "p.SubRepoTest.more verified"]);
  });

  it("switches off the plain methods of a base whose class-level annotation is switched off", async () => {
    const found = await tests([
      java("AbstractRepoTest", "@Test(enabled = false)\npublic abstract class AbstractRepoTest {\n  public void saves() {}\n}"),
      java("MemRepoTest", "@Test\npublic class MemRepoTest extends AbstractRepoTest {\n  public void own() {}\n}"),
      java("PgRepoTest", "public class PgRepoTest extends AbstractRepoTest {\n  public void other() {}\n}", "package p;\n\n"),
    ]);
    expect(found).toEqual(["p.MemRepoTest.own verified"]);
  });

  it("caps a value of enabled that is not a literal: the methods stay, with a heuristic CONTAINS edge", async () => {
    const found = await tests([
      { path: "src/test/java/p/Flags.java", content: "package p;\n\npublic final class Flags {\n  public static final boolean ON = false;\n}\n" },
      BASE,
      java("MemRepoTest", "@Test(enabled = Flags.ON)\npublic class MemRepoTest extends AbstractRepoTest {\n  @Override public void saves() {}\n  public void own() {}\n}"),
      java("FlagRepoTest", "@Test(enabled = Flags.ON)\npublic class FlagRepoTest {\n  public void flagged() {}\n}"),
    ]);
    expect(found.some((line) => line.endsWith(" verified"))).toBe(false);
    expect(found).toContain("p.MemRepoTest.saves heuristic");
    expect(found).toContain("p.MemRepoTest.own heuristic");
    expect(found).toContain("p.FlagRepoTest.flagged heuristic");
  });

  it("keeps a method with an override annotation under a wildcard import: @Override is not an annotation of TestNG", async () => {
    const wild = "package p;\nimport org.testng.annotations.*;\n\n";
    const found = await tests([
      java("PlainTest", "@Test\npublic class PlainTest implements Runnable {\n  @Override public void run() {}\n  @BeforeMethod public void before() {}\n  @DataProvider public void data() {}\n}", wild),
    ]);
    expect(found).toEqual(["p.PlainTest.run verified"]);
  });

  it("says the same for Kotlin", async () => {
    const response = await kotlin.analyze([
      { path: "src/test/kotlin/p/AbstractRepoTest.kt", content: "package p\n\nimport org.testng.annotations.Test\n\n@Test\nabstract class AbstractRepoTest {\n  open fun saves() {}\n  open fun reads() {}\n}\n" },
      { path: "src/test/kotlin/p/MemRepoTest.kt", content: "package p\n\nimport org.testng.annotations.Test\n\n@Test(enabled = false)\nclass MemRepoTest : AbstractRepoTest() {\n  override fun saves() {}\n}\n" },
    ]);
    const found = response.nodes.filter((candidate) => candidate.kind === "Test").map((candidate) => candidate.qualifiedName).sort();
    // `saves` is replaced by the override of the only subclass, which is switched off: nothing runs it.
    expect(found).toEqual(["p.AbstractRepoTest.reads"]);
    for (const name of found) expect(response.edges.find((edge) => edge.kind === "CONTAINS" && edge.to.qualifiedName === name)?.resolution).toBe("heuristic");
  });
});
