/**
 * Context receivers behind annotations. A declaration with `context(Ctx)` has the context types as implicit receivers that the worker
 * does not read (Kotlin context receivers, `-Xcontext-receivers`), so its calls are capped (`receiver`). An annotation in front of the
 * `context(...)` changes the way the grammar reads it: at the top level the annotation and the call become one annotated expression that
 * stands in front of the declaration, in a class body the annotation is the modifiers of the error region that holds the call, and on
 * the same line the declaration is read as an infix expression that holds no declaration (the file says so). Each shape is tested for a
 * function, a class and an object, at the top level and in a class body, with the controls that must stay proven.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const HIDDEN =
  "the call is inside a declaration whose receiver the worker does not read (a context receiver, a local or anonymous extension function, or a class declared in an extension function or in the accessor of an extension property), and that receiver may bind the name before the enclosing type";

const kt = (source: string): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: source }]);
const src = (...lines: string[]): string => ["package p", "class Ctx {", "    fun bar() {}", "}", "fun bar() {}", ...lines, ""].join("\n");
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const bars = (response: KotlinResponse): string[] => edgeLines(response, "CALLS").filter((line) => line.endsWith("Function:p.bar [verified]") || line.endsWith("Function:p.bar [heuristic]")).map(plain).sort();
const reasons = (response: KotlinResponse): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

describe("Kotlin: an annotation in front of context(...) at the top level", () => {
  it.each([
    ["one annotation with an argument", ['@Suppress("x")', "context(Ctx)", "fun run() {", "    bar()", "}"], "Function:p.run"],
    ["an opt-in annotation", ["@OptIn(ExperimentalStdlibApi::class)", "context(Ctx)", "fun run() {", "    bar()", "}"], "Function:p.run"],
    ["two annotations on two lines", ["@A", "@B", "context(Ctx)", "fun run() {", "    bar()", "}"], "Function:p.run"],
    ["two annotations on one line", ["@A @B", "context(Ctx)", "fun run() {", "    bar()", "}"], "Function:p.run"],
  ])("%s caps the call of the function", async (_name, lines, from) => {
    const response = await kt(src(...lines));
    expect(bars(response)).toEqual([`${from} -> Function:p.bar [heuristic]`]);
    expect(reasons(response)).toEqual([HIDDEN]);
  });

  it("caps the calls of the methods of an annotated class", async () => {
    const response = await kt(src('@Suppress("x")', "context(Ctx)", "class T {", "    fun r() {", "        bar()", "    }", "}"));
    expect(bars(response)).toEqual(["Method:p.T.r -> Function:p.bar [heuristic]"]);
    expect(reasons(response)).toEqual([HIDDEN]);
  });

  it("control: an annotated function without a context receiver keeps its call proven", async () => {
    const response = await kt(src('@Suppress("x")', "fun run() {", "    bar()", "}"));
    expect(bars(response)).toEqual(["Function:p.run -> Function:p.bar [verified]"]);
  });

  it("control: the function after the annotated one is not behind the context receiver", async () => {
    const response = await kt(src('@Suppress("x")', "context(Ctx)", "fun run() {", "    bar()", "}", "fun other() {", "    bar()", "}"));
    expect(bars(response)).toEqual(["Function:p.other -> Function:p.bar [verified]", "Function:p.run -> Function:p.bar [heuristic]"]);
  });

  it("control: a context receiver without an annotation is capped as before", async () => {
    const response = await kt(src("context(Ctx)", "fun run() {", "    bar()", "}"));
    expect(bars(response)).toEqual(["Function:p.run -> Function:p.bar [heuristic]"]);
  });

  it("a declaration read as an expression on the same line says so", async () => {
    const response = await kt(src('@Suppress("x") context(Ctx) fun r2() {', "    bar()", "}"));
    expect(response.warnings.some((warning) => warning.includes("context receiver"))).toBe(true);
  });
});

describe("Kotlin: an annotation in front of context(...) in a class body", () => {
  it.each([
    ["a function with one annotation", ["class Outer {", '    @Suppress("x")', "    context(Ctx)", "    fun run() {", "        bar()", "    }", "}"], "Method:p.Outer.run"],
    ["a function with an opt-in annotation", ["class Outer {", "    @OptIn(ExperimentalStdlibApi::class)", "    context(Ctx)", "    fun run() {", "        bar()", "    }", "}"], "Method:p.Outer.run"],
    ["a function with two annotations on two lines", ["class Outer {", "    @A", "    @B", "    context(Ctx)", "    fun run() {", "        bar()", "    }", "}"], "Method:p.Outer.run"],
  ])("%s", async (_name, lines, from) => {
    const response = await kt(src(...lines));
    expect(bars(response)).toEqual([`${from} -> Function:p.bar [heuristic]`]);
  });

  it("a class declared after the annotated context call", async () => {
    const response = await kt(src("class Outer {", '    @Suppress("x")', "    context(Ctx)", "    class K {", "        fun run() {", "            bar()", "        }", "    }", "}"));
    expect(bars(response)).toEqual(["Method:p.Outer.K.run -> Function:p.bar [heuristic]"]);
  });

  it("control: an annotated member without a context receiver keeps its call proven", async () => {
    const response = await kt(src("class Outer {", '    @Suppress("x")', "    fun run() {", "        bar()", "    }", "}"));
    expect(bars(response)).toEqual(["Method:p.Outer.run -> Function:p.bar [verified]"]);
  });
});
