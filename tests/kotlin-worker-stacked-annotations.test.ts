/**
 * Annotations at the top level of a Kotlin file that the parser reads as one expression with the declaration after them. A top-level expression is not valid Kotlin outside a script, so
 * such an expression is a declaration that the annotations swallowed: its name and its calls are missing, and a call of the same package must not bind to a function of a star import
 * that the swallowed declaration would hide. The file is damaged and says so. Not damaged: annotations that end in an argument list (the declaration after them is read as a declaration),
 * an annotation class of the simple form, a `context(...)` prefix the worker reads back, and a script.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, names, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const WARNING = "annotations and the declaration after them are read by the parser as one expression; declarations and calls in the damaged region may be missing";
const OTHER = { path: "src/main/kotlin/other/Other.kt", content: "package other\n\nfun f() {}\n" };
const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const HEAD = ["package p", "", "import other.*", "", "annotation class A", "annotation class B", 'annotation class C(val v: String = "")', ""];
const USE = ["", "fun use() = f()"];

function run(body: readonly string[], path = "src/main/kotlin/p/Decl.kt"): Promise<KotlinResponse> {
  return kotlin.analyze([OTHER, { path, content: lines(...HEAD, ...body, ...USE) }]);
}

const damaged = (response: KotlinResponse): boolean => response.warnings.some((warning) => warning.endsWith(WARNING));

describe("stacked annotations that hide a top-level function", () => {
  it("flags annotations on separate lines in front of a function with a block body", async () => {
    const response = await run(["@A", "@B", "internal fun f() {", "    println()", "}"]);
    expect(damaged(response)).toBe(true);
    expect(edgeLines(response, "CALLS").filter((line) => line.includes("use"))).not.toContain("Function:p.use -> Function:other.f [verified]");
  });

  it("flags annotations on one line, with and without an argument list on an earlier one", async () => {
    expect(damaged(await run(["@A @B internal fun f() {", "    println()", "}"]))).toBe(true);
    expect(damaged(await run(['@C("x") @B internal fun f() {', "    println()", "}"]))).toBe(true);
    expect(damaged(await run(['@C("x")', "@B", "internal fun f() {", "    println()", "}"]))).toBe(true);
  });

  it("flags stacked annotations in front of a class", async () => {
    expect(damaged(await run(["@A", "@B", "class K {", "    fun g() {", "        println()", "    }", "}"]))).toBe(true);
  });

  it("does not flag annotations that end in an argument list in front of a class with a constructor, which is read as a declaration", async () => {
    const response = await run(["@A", '@C("x")', "class K(val n: Int) {", "    fun g() {", "        println()", "    }", "}"]);
    expect(damaged(response)).toBe(false);
    expect(names(response, "Class")).toContain("p.K");
  });

  it("does not flag an annotated function that the parser reads as a declaration", async () => {
    const response = await run(["@A", "internal fun f(): Int = 1"]);
    expect(damaged(response)).toBe(false);
    expect(edgeLines(response, "CALLS")).toContain("Function:p.use -> Function:p.f [verified]");
  });

  it("does not flag a context prefix on its own line, which is read back as the declaration that follows", async () => {
    const response = await run(["class Ctx", "", "@A", "@B", "context(Ctx)", "internal fun f() {", "    println()", "}"]);
    expect(damaged(response)).toBe(false);
  });

  it("flags stacked annotations in front of a function with an expression body, which the parser reads as an assignment", async () => {
    for (const body of [
      ["@A", "@B", "internal fun f() = println()"],
      ["@A", "@B", "private fun f() = g {", "    println()", "}"],
      ["@A @B inline fun f() = println()"],
      ['@C("x")', "@B", "operator fun f() = println()"],
      ["@A", "@B", "internal fun String.f() = length"],
    ]) {
      const response = await run(body);
      expect(damaged(response), body.join(" / ")).toBe(true);
      expect(edgeLines(response, "CALLS").filter((line) => line.includes("use"))).not.toContain("Function:p.use -> Function:other.f [verified]");
    }
  });

  it("flags annotations in front of a constant or a property without a type that the parser reads as an assignment, and not a property with a type, which it reads as a declaration", async () => {
    expect(damaged(await run(["@A", "@B", "const val LIMIT = 1"]))).toBe(true);
    expect(damaged(await run(["@A", "const val LIMIT = 1"]))).toBe(true);
    expect(damaged(await run(["@A", "@B", "internal val flag = true"]))).toBe(true);
    expect(damaged(await run(["@A", "@B", "internal val flag: Boolean = true"]))).toBe(false);
  });

  it("does not flag one annotation in front of a function with an expression body, which is read as a declaration", async () => {
    const response = await run(["@A", "internal fun f() = println()"]);
    expect(damaged(response)).toBe(false);
    expect(edgeLines(response, "CALLS")).toContain("Function:p.use -> Function:p.f [verified]");
  });

  it("does not flag a script expression", async () => {
    const response = await run(["@A", "@B", 'val x = "a"'], "src/main/kotlin/p/Decl.kts");
    expect(damaged(response)).toBe(false);
  });
});

describe("top-level nodes of a file", () => {
  it("does not flag a file that starts with a shebang line, which the grammar reads as its own node", async () => {
    const tool = { path: "src/main/kotlin/p/Tool.kt", content: lines("#!/usr/bin/env kotlin", "package p", "", 'fun greet(): String = "hi"', "", "fun main() {", "    println(greet())", "}") };
    const user = { path: "src/main/kotlin/p/Use.kt", content: lines("package p", "", "fun use(): String = greet()") };
    const response = await kotlin.analyze([tool, user]);
    expect(damaged(response)).toBe(false);
    expect(response.warnings).toEqual([]);
    expect(edgeLines(response, "CALLS")).toContain("Function:p.use -> Function:p.greet [verified]");
  });

  it("flags a top-level expression after a shebang line", async () => {
    const tool = { path: "src/main/kotlin/p/Tool.kt", content: lines("#!/usr/bin/env kotlin", "package p", "", "@A", "@B", "const val LIMIT = 1") };
    expect(damaged(await kotlin.analyze([tool]))).toBe(true);
  });
});
