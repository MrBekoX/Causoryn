/**
 * Kotlin: the classifier scope of a class, and receivers that cannot be read.
 * - The nested classifiers of the companion object of a class (classes and nested type aliases) are in the classifier scope of the class body, nearer than the classes of
 *   the package and the imports (Kotlin specification, Declarations, Classifier declaration scopes and Companion objects; Scopes and identifiers, Linked scopes). An
 *   extension receiver, or a receiver of an extension property, written with such a name is that classifier, never the class of the package.
 * - A receiver type wrapped in more parentheses and nullable marks than the reader follows is not read: it is opaque (it may name any type), never a library type.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const one = (...lines: string[]): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]);
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const from = (response: KotlinResponse, caller: string): string[] => edgeLines(response, "CALLS").map(plain).filter((line) => line.startsWith(`${caller} ->`)).sort();
const notVerified = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => !line.endsWith("[verified]"));
const WRAPPED = `${"(".repeat(8)}Any${")".repeat(8)}`;
const WRAPPED_NULLABLE = `${"(".repeat(7)}Any?${")".repeat(7)}`;

describe("Kotlin: the nested classifiers of the companion object are in the classifier scope of the class (c1-c4, d3)", () => {
  it("c1: a class of the companion object is the receiver of an extension of the class body, not the class of the package", async () => {
    const response = await one("package p", "class A", "class C {", "    companion object {", "        class A {", "            fun g() {}", "        }", "    }", "    fun g() {}", "    fun A.run() {", "        g()", "    }", "}");
    // The extension receiver is the nearest implicit receiver and the class of the companion object has the member `g`; the class of the package is not the receiver.
    expect(from(response, "Method:p.C.A;run")).toEqual(["Method:p.C.A;run -> Method:p.C.Companion.A.g [verified]"]);
  });

  it("c2: a nested type alias of the companion object is the receiver", async () => {
    const response = await one("package p", "class A", "open class H {", "    fun g() {}", "}", "class C {", "    companion object {", "        typealias A = H", "    }", "    fun g() {}", "    fun A.run() {", "        g()", "    }", "}");
    expect(notVerified(from(response, "Method:p.C.A;run"))).toBe(true);
  });

  it("c3: a nested type alias of the companion object, as the receiver of an extension that a nearer implicit receiver has", async () => {
    const response = await one("package p", "class A", "open class B {", "    fun g() {}", "}", "class C : B() {", "    companion object {", "        typealias A = Any", "    }", "    fun A.g() {}", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}");
    expect(notVerified(from(response, "Method:p.C.I.run"))).toBe(true);
  });

  it("c4: a class of the companion object is the receiver of an extension that no nearer implicit receiver is a type of: the member of the class is the callee", async () => {
    const response = await one("package p", "class A", "open class B {", "    fun g() {}", "}", "class C : B() {", "    companion object {", "        open class A", "    }", "    fun A.g() {}", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}");
    expect(from(response, "Method:p.C.I.run")).toEqual(["Method:p.C.I.run -> Method:p.B.g [verified]"]);
  });

  it("d3: a nested type alias of the companion object, as the receiver of an extension property", async () => {
    const response = await one("package p", "class A", "class Other {", "    fun d(msg: String) {}", "}", "object Log {", "    fun d(msg: String) {}", "}", "class C {", "    companion object {", "        typealias A = Any", "    }", "    val A.Log: Other get() = Other()", "    fun run() {", "        Log.d(\"x\")", "    }", "}");
    expect(notVerified(from(response, "Method:p.C.run"))).toBe(true);
  });

  it("a class of the companion object is read from a nested class of the class too (the scope of the class holds the scope of the nested class)", async () => {
    const response = await one("package p", "class A", "open class B {", "    fun g() {}", "}", "class C : B() {", "    companion object {", "        typealias A = Any", "    }", "    inner class J {", "        fun A.g() {}", "        fun run() {", "            g()", "        }", "    }", "}");
    expect(notVerified(from(response, "Method:p.C.J.run"))).toBe(true);
  });

  it("control: a companion object that declares no such classifier leaves the class of the package bound", async () => {
    const response = await one("package p", "class A {", "    fun g() {}", "}", "class C {", "    companion object {", "        class Other", "    }", "    fun g() {}", "    fun A.run() {", "        g()", "    }", "}");
    expect(from(response, "Method:p.C.A;run").length).toBeGreaterThan(0);
  });

  it("control: the class of the companion object that is a member of another class is not in scope", async () => {
    const response = await one("package p", "class A", "open class B {", "    fun g() {}", "}", "class D {", "    companion object {", "        typealias A = Any", "    }", "}", "class C : B() {", "    fun A.g() {}", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}");
    // The extension is on the class A of the package: it does not apply to the implicit receiver of the call, so B.g is the callee (the call is open only for the unmodelled receivers).
    expect(from(response, "Method:p.C.I.run").length).toBeGreaterThan(0);
  });
});

describe("Kotlin: a receiver wrapped deeper than the reader follows is opaque, never a library type (a1, a1b, d2, d4)", () => {
  const SHAPE = (receiver: string): string[] => ["package p", "open class B {", "    fun g() {}", "}", "class C : B() {", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}", `fun ${receiver}.g() {}`];

  it("a1: eight parentheses around Any", async () => {
    expect(notVerified(from(await one(...SHAPE(WRAPPED)), "Method:p.C.I.run"))).toBe(true);
  });

  it("d4: seven parentheses around a nullable Any", async () => {
    expect(notVerified(from(await one(...SHAPE(WRAPPED_NULLABLE)), "Method:p.C.I.run"))).toBe(true);
  });

  it("a1b control: one parenthesis around Any is read, and capped", async () => {
    expect(notVerified(from(await one(...SHAPE("(Any)")), "Method:p.C.I.run"))).toBe(true);
  });

  it("d2: an extension property whose receiver is eight parentheses around Any", async () => {
    const response = await one("package p", "class Other {", "    fun d(msg: String) {}", "}", "object Log {", "    fun d(msg: String) {}", "}", `val ${WRAPPED}.Log: Other get() = Other()`, "class C {", "    fun run() {", "        Log.d(\"x\")", "    }", "}");
    expect(notVerified(from(response, "Method:p.C.run"))).toBe(true);
  });

  it("a function type receiver is still a function type: an extension on it does not apply to a class", async () => {
    const response = await one("package p", "open class B {", "    fun g() {}", "}", "class C : B() {", "    inner class I {", "        fun run() {", "            g()", "        }", "    }", "}", "fun (() -> Unit).g() {}");
    expect(from(response, "Method:p.C.I.run")).toEqual(["Method:p.C.I.run -> Method:p.B.g [verified]"]);
  });
});

describe("Kotlin: a search that stops at its bound does not fall back to a concrete type", () => {
  const nested = (depth: number): string[] => [
    "package p",
    "class Holder {",
    "    companion object {",
    "        fun make() {}",
    "    }",
    "}",
    ...Array.from({ length: depth }, (_unused, at) => `${"    ".repeat(at)}class N${String(at)} {`),
    `${"    ".repeat(depth)}fun run() {`,
    `${"    ".repeat(depth + 1)}Holder.make()`,
    `${"    ".repeat(depth)}}`,
    ...Array.from({ length: depth }, (_unused, at) => `${"    ".repeat(depth - 1 - at)}}`),
  ];

  it("a call on a type name made 40 classes deep is not proven: a nested type of the name may hold the companion that the search did not reach", async () => {
    const response = await one(...nested(40));
    const lines = edgeLines(response, "CALLS").filter((line) => line.includes("Holder"));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("control: the same call 5 classes deep goes through the companion and is proven", async () => {
    const response = await one(...nested(5));
    expect(edgeLines(response, "CALLS").some((line) => line.includes("Holder.Companion.make") && line.endsWith("[verified]"))).toBe(true);
  });
});
