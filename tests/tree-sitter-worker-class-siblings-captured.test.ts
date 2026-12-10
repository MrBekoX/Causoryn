/**
 * The siblings of the Java rules for captured variables and inherited fields (see `tree-sitter-worker-class-java-captured.test.ts`).
 * - Kotlin: a local class or an object expression reads the parameters and locals of the functions around it (Kotlin specification, Declarations, Classifier
 *   declaration: local classifiers; Scopes and identifiers), a value binds before a type of the same name, and a supertype outside the request may declare a property of the name.
 * - PHP: a class name before `::` is never a variable, a constant or an inherited property, so a supertype outside the request does not hide it; `use` of a closure
 *   binds a variable, and `$K->m()` is a call on that variable.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinEdges, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzePhp, edgeLines as phpEdges } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const onLog = (response: KotlinResponse): string[] => kotlinEdges(response, "CALLS").map(plain).filter((line) => line.includes("-> Method:p.Log.d"));
const run = (...lines: string[]): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]);
const BASE = ["package p", "class Other {", "    fun d(msg: String) {}", "}", "object Log {", "    fun d(msg: String) {}", "}"];

describe("Kotlin: a value of the functions around a local class binds before a type of the same name", () => {
  it("a parameter, in a local class", async () => {
    const response = await run(...BASE, "fun run(Log: Other) {", "    class L {", "        fun g() {", "            Log.d(\"x\")", "        }", "    }", "}");
    expect(onLog(response)).toEqual([]);
  });

  it("a local value, in a local class", async () => {
    const response = await run(...BASE, "fun run() {", "    val Log = Other()", "    class L {", "        fun g() {", "            Log.d(\"x\")", "        }", "    }", "}");
    expect(onLog(response)).toEqual([]);
  });

  it("a parameter, in an object expression", async () => {
    const response = await run(...BASE, "fun run(Log: Other) {", "    val o = object {", "        fun g() {", "            Log.d(\"x\")", "        }", "    }", "}");
    expect(onLog(response).every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("a parameter, in a member of a local class and in a local class of its method", async () => {
    const member = await run(...BASE, "fun run(Log: Other) {", "    class L {", "        inner class M {", "            fun g() {", "                Log.d(\"x\")", "            }", "        }", "    }", "}");
    expect(onLog(member)).toEqual([]);
    const nested = await run(...BASE, "fun run(Log: Other) {", "    class L {", "        fun n() {", "            class L2 {", "                fun g() {", "                    Log.d(\"x\")", "                }", "            }", "        }", "    }", "}");
    expect(onLog(nested)).toEqual([]);
  });

  it("control: a parameter of another name leaves the object proven", async () => {
    const response = await run(...BASE, "fun run(other: Other) {", "    class L {", "        fun g() {", "            Log.d(\"x\")", "        }", "    }", "}");
    expect(onLog(response).length).toBe(1);
    expect(onLog(response).every((line) => line.endsWith("[verified]"))).toBe(true);
  });
});

describe("Kotlin: a supertype outside the request may declare a property of the name of a nested object", () => {
  const nested = (supertype: string): string[] => ["package p", `class C : ${supertype} {`, "    object K {", "        fun s() {}", "    }", "    fun run() {", "        K.s()", "    }", "}"];
  const toK = (response: KotlinResponse): string[] => kotlinEdges(response, "CALLS").map(plain).filter((line) => line.includes("-> Method:p.C.K.s"));

  it("a superclass outside the request", async () => {
    expect(toK(await run(...nested("Outside()"))).every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("an interface outside the request", async () => {
    expect(toK(await run(...nested("Outside2"))).every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("control: no supertype outside the request", async () => {
    const response = await run("package p", "class C {", "    object K {", "        fun s() {}", "    }", "    fun run() {", "        K.s()", "    }", "}");
    expect(toK(response)).toEqual(["Method:p.C.run -> Method:p.C.K.s [verified]"]);
  });
});

describe("PHP: a class name before :: is not a variable and no supertype hides it", () => {
  const php = (...lines: string[]) => analyzePhp([{ path: "src/a.php", content: ["<?php", ...lines].join("\n") }]);
  const calls = (response: Awaited<ReturnType<typeof php>>, caller: string): string[] => phpEdges(response, "CALLS").filter((line) => line.startsWith(`${caller} ->`));

  it("a class that extends a class outside the request", async () => {
    const response = await php("class K { public static function s() {} }", "class A extends Outside { public function g() { K::s(); } }");
    expect(calls(response, "A.g")).toEqual(["A.g -> K.s verified"]);
  });

  it("a constant of the class with the name of a class", async () => {
    const response = await php("class K { public static function s() {} }", "class A { const K = 1; public function g() { K::s(); } }");
    expect(calls(response, "A.g")).toEqual(["A.g -> K.s verified"]);
  });

  it("a variable of the same name is a call on the variable, not on the class", async () => {
    const response = await php("class K { public static function s() {} }", "class H { public function s() {} }", "class A { public function m(H $K) { return $K->s(); } }");
    expect(calls(response, "A.m")).toEqual(["A.m -> H.s heuristic"]);
  });

  it("a variable that a closure binds with use", async () => {
    const response = await php("class K { public static function s() {} }", "class H { public function s() {} }", "function f(H $K) { return function () use ($K) { return $K->s(); }; }");
    expect(phpEdges(response, "CALLS").filter((line) => line.includes("-> K.s"))).toEqual([]);
  });
});
