/**
 * Kotlin: the candidates of a call (Kotlin specification, Overload resolution). A call without an explicit receiver looks at the local
 * callables, then the implicit receivers, then the top-level callables (explicit imports, the package, star imports, default imports); a call
 * with an explicit receiver looks at its members, the local extensions, then the extensions in scope. A property whose type has an `invoke`
 * operator is a callable of the name, and so are an object, a companion object and an enum entry. The named arguments and the explicit type
 * arguments filter the candidates before one is selected. A candidate that the worker cannot rule out caps the call (`heuristic`, with the
 * fixed reason); a candidate it does not model is never dropped as "the same".
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const one = (...lines: string[]): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]);
const files = (...parts: readonly (readonly [string, readonly string[]])[]): Promise<KotlinResponse> =>
  kotlin.analyze(parts.map(([path, lines]) => ({ path, content: [...lines, ""].join("\n") })));
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const from = (response: KotlinResponse, caller: string): string[] => edgeLines(response, "CALLS").map(plain).filter((line) => line.startsWith(`${caller} ->`)).sort();
const reasons = (response: KotlinResponse): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

describe("Kotlin: named arguments filter the candidates", () => {
  it("an extension with other parameter names is a candidate of a call that names its argument (explicit receiver)", async () => {
    const response = await one("package p", "object Log { fun d(msg: String) {} }", "fun Log.d(text: String) {}", "fun run() { Log.d(text = \"a\") }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Log.d [heuristic]"]);
    expect(reasons(response).some((reason) => reason.includes("names an argument"))).toBe(true);
  });

  it("a farther function with other parameter names is a candidate of a bare call that names its argument", async () => {
    const response = await one("package p", "class C {", "    fun log(msg: String) {}", "    fun run() { log(text = \"a\") }", "}", "fun log(text: String) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [heuristic]"]);
  });

  it("the same names on both sides leave the nearer member proven when the call names an argument", async () => {
    const response = await one("package p", "class C {", "    fun log(msg: String) {}", "    fun run() { log(msg = \"a\") }", "}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [verified]"]);
  });

  it("a call without a named argument keeps the signature rule", async () => {
    const response = await one("package p", "class C {", "    fun log(msg: String) {}", "    fun run() { log(\"a\") }", "}", "fun log(text: String) {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [verified]"]);
  });

  it("a named argument that the declaration found does not have caps the call", async () => {
    const response = await one("package p", "fun f(a: Int) {}", "fun run() { f(b = 1) }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.f [heuristic]"]);
  });
});

describe("Kotlin: a property whose type has invoke is a candidate", () => {
  it("a top-level property of the package is a candidate of a call that no member takes", async () => {
    const response = await one("package p", "class C {", "    fun log(msg: String) {}", "    fun run(e: Exception) { log(e) }", "}", "val log: (Throwable) -> Unit = {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [heuristic]"]);
    expect(reasons(response)).toContain("a property of this name may bind the call through invoke; properties are not graph nodes");
  });

  it("a property of the receiver type is a candidate of a call with an explicit receiver", async () => {
    const response = await one("package p", "class Svc { val log: (Throwable) -> Unit = {}; fun log(msg: String) {} }", "fun run(s: Svc, e: Exception) { s.log(e) }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Svc.log [heuristic]"]);
  });

  it("this.f(x) sees a property of the class", async () => {
    const response = await one("package p", "class C {", "    val log: (Throwable) -> Unit = {}", "    fun log(msg: String) {}", "    fun run(e: Exception) { this.log(e) }", "}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [heuristic]"]);
  });

  it("a property of an object is a candidate of Obj.f(x)", async () => {
    const response = await one("package p", "object Log { val d: (Throwable) -> Unit = {}; fun d(msg: String) {} }", "fun run(e: Exception) { Log.d(e) }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Log.d [heuristic]"]);
  });

  it("a property of another file of the package, and one that a star import brings in", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.*", "class C {", "    fun log(msg: String) {}", "    fun run(e: Exception) { log(e) }", "}"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "val log: (Throwable) -> Unit = {}"]],
    );
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [heuristic]"]);
  });

  it("a property of an explicit import", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.log", "class C {", "    fun log(msg: String) {}", "    fun run(e: Exception) { log(e) }", "}"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "val log: (Throwable) -> Unit = {}"]],
    );
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [heuristic]"]);
  });

  it("a name that no property has stays proven", async () => {
    const response = await one("package p", "class C {", "    fun log(msg: String) {}", "    fun run() { log(\"a\") }", "}", "val other: (Throwable) -> Unit = {}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.log [verified]"]);
  });
});

describe("Kotlin: a local extension function is a candidate of a call with an explicit receiver", () => {
  it("Obj.f(x) with a local extension of the name", async () => {
    const response = await one("package p", "object Log { fun d(msg: String) {} }", "fun run(e: Exception) {", "    fun Log.d(x: Throwable) {}", "    Log.d(e)", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Log.d [heuristic]"]);
    expect(reasons(response).some((reason) => reason.includes("local extension"))).toBe(true);
  });

  it("this.f(x) with a local extension of the name", async () => {
    const response = await one("package p", "class C {", "    fun d(msg: String) {}", "    fun run(e: Exception) {", "        fun C.d(x: Throwable) {}", "        this.d(e)", "    }", "}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.d [heuristic]"]);
  });

  it("a local function without a receiver is no extension", async () => {
    const response = await one("package p", "object Log { fun d(msg: String) {} }", "fun run() {", "    fun d(x: Int) {}", "    Log.d(\"a\")", "}");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Log.d [verified]"]);
  });
});

describe("Kotlin: an enum has the synthetic statics valueOf, values and entries next to its companion", () => {
  it("E.valueOf(String) with a companion valueOf(Int)", async () => {
    const response = await one("package p", "enum class Status {", "    ACTIVE;", "    companion object {", "        fun valueOf(code: Int): Status = entries[code]", "    }", "}", "fun run() { Status.valueOf(\"ACTIVE\") }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Status.Companion.valueOf [heuristic]"]);
  });

  it("E.values() with a companion values()", async () => {
    const response = await one("package p", "enum class Status {", "    ACTIVE;", "    companion object {", "        fun values(): List<Status> = emptyList()", "    }", "}", "fun run() { Status.values() }");
    expect(from(response, "Function:p.run").every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("a name that the enum has no synthetic static of stays proven", async () => {
    const response = await one("package p", "enum class Status {", "    ACTIVE;", "    companion object {", "        fun parse(code: Int): Status = entries[code]", "    }", "}", "fun run() { Status.parse(1) }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.Status.Companion.parse [verified]"]);
  });
});

describe("Kotlin: sweep of the candidate kinds", () => {
  it("an object called like a function goes through its invoke operator", async () => {
    const response = await one("package p", "object Handler { operator fun invoke(x: Int) {} }", "fun run() { Handler(1) }");
    expect(from(response, "Function:p.run").every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("a class without a constructor that takes arguments, called with arguments, may be a companion invoke", async () => {
    const response = await one("package p", "class C {", "    companion object { operator fun invoke(x: Int): C = C() }", "}", "fun run() { C(1) }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:p.C [heuristic]"]);
  });

  it("a class called without arguments is its implicit constructor", async () => {
    const response = await one("package p", "class C", "fun run() { C() }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:p.C [verified]"]);
  });

  it("explicit type arguments that the function does not declare cap the call", async () => {
    const response = await one("package p", "fun f() {}", "fun run() { f<Int>() }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.f [heuristic]"]);
  });

  it("explicit type arguments of the declared count keep the call proven", async () => {
    const response = await one("package p", "fun <T> f() {}", "fun run() { f<Int>() }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.f [verified]"]);
  });

  it("explicit type arguments on a member call", async () => {
    const response = await one("package p", "class X { fun k() {} }", "fun run(x: X) { x.k<Int>() }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Method:p.X.k [heuristic]"]);
  });

  it("an enum entry called like a function is not a declaration of the request", async () => {
    const response = await one("package p", "enum class Op { ADD }", "fun run() { Op.ADD(1) }");
    expect(from(response, "Function:p.run").every((line) => !line.endsWith("[verified]"))).toBe(true);
  });

  it("a trailing lambda is an argument: the plain call stays proven", async () => {
    const response = await one("package p", "fun reg(block: () -> Unit) {}", "fun run() { reg { } }");
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.reg [verified]"]);
  });
});
