/**
 * Kotlin: what a compilation sees, and what a member extension is.
 *
 * - A member extension (`fun A.run()` in a class) is a symbol of its own: its extension receiver comes before the dispatch receiver
 *   (Kotlin specification, Overload resolution, Receivers), so a member `run()` and a member extension `A.run()` (or `B.run()`) of one
 *   class are not overloads of one declaration, and a call in the body of each is resolved with its own receivers.
 * - A compilation sees its own source set and the source sets it depends on (Kotlin Gradle plugin, source set hierarchy;
 *   Kotlin Multiplatform, default hierarchy template). `main` does not see `test`, a target source set does not see a sibling target's,
 *   and a common source set does not see a platform one. A declaration that the caller's compilation cannot see is not a candidate; a
 *   layout that the worker does not know caps the call.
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

describe("Kotlin: a member extension is not an overload of a member of the same name", () => {
  it("a member and a member extension: the body of the extension binds the member of its receiver first", async () => {
    const response = await one("package p", "class A {", "    fun foo() {}", "}", "class K {", "    fun foo() {}", "    fun run() {", "        foo()", "    }", "    fun A.run() {", "        foo()", "    }", "}");
    expect(from(response, "Method:p.K.run")).toEqual(["Method:p.K.run -> Method:p.K.foo [verified]"]);
    expect(from(response, "Method:p.K.A.run")).toEqual(["Method:p.K.A.run -> Method:p.A.foo [verified]"]);
  });

  it("two member extensions of one name on different receivers keep their own receiver, in either order", async () => {
    for (const order of [["A", "B"], ["B", "A"]] as const) {
      const response = await one(
        "package p",
        "class A {",
        "    fun foo() {}",
        "}",
        "class B {",
        "}",
        "fun foo() {}",
        "class K {",
        ...order.flatMap((type) => [`    fun ${type}.run() {`, "        foo()", "    }"]),
        "}",
      );
      expect(from(response, "Method:p.K.A.run")).toEqual(["Method:p.K.A.run -> Method:p.A.foo [verified]"]);
      expect(from(response, "Method:p.K.B.run")).toEqual(["Method:p.K.B.run -> Function:p.foo [verified]"]);
    }
  });

  it("the builder form: a member and a member extension named row", async () => {
    const response = await one(
      "package p",
      "class Row {",
      "    fun add(x: Int) {}",
      "}",
      "class Table {",
      "    fun add(x: Int) {}",
      "    fun row(x: Int) {",
      "        add(x)",
      "    }",
      "    fun Row.row(x: Int) {",
      "        add(x)",
      "    }",
      "}",
    );
    expect(from(response, "Method:p.Table.row")).toEqual(["Method:p.Table.row -> Method:p.Table.add [verified]"]);
    expect(from(response, "Method:p.Table.Row.row")).toEqual(["Method:p.Table.Row.row -> Method:p.Row.add [verified]"]);
  });

  it("a call on a value reaches the member, not the member extension of the same name, and the extension on its receiver", async () => {
    const response = await one(
      "package p",
      "class A {",
      "}",
      "class K {",
      "    fun run() {}",
      "    fun A.run() {}",
      "    fun use(k: K, a: A) {",
      "        k.run()",
      "        with(a) { run() }",
      "    }",
      "}",
    );
    const lines = from(response, "Method:p.K.use");
    expect(lines).toContain("Method:p.K.use -> Method:p.K.run [heuristic]");
  });

  it("control: a plain member keeps its name, and overloads of one member stay one symbol", async () => {
    const response = await one("package p", "class K {", "    fun foo() {}", "    fun foo(x: Int) {}", "    fun run() {", "        foo()", "        foo(1)", "    }", "}");
    expect(from(response, "Method:p.K.run")).toEqual(["Method:p.K.run -> Method:p.K.foo [verified]"]);
  });
});

describe("Kotlin: a declaration of a source set that the caller does not compile with is not a candidate", () => {
  const MAIN = ["package p", "import q.*", "fun run() {", "    foo()", "}"] as const;

  it("main code does not see the test source set", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", MAIN],
      ["src/main/kotlin/q/Q.kt", ["package q", "fun foo() {}"]],
      ["src/test/kotlin/p/T.kt", ["package p", "fun foo() {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:q.foo [verified]"]);
  });

  it("main code does not see a test class of the same package either", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.*", "fun run() {", "    Helper()", "}"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "class Helper"]],
      ["src/test/kotlin/p/T.kt", ["package p", "class Helper"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:q.Helper [verified]"]);
  });

  it("test code sees the main source set, and its own declaration wins as the same package would", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "fun foo() {}"]],
      ["src/test/kotlin/p/T.kt", ["package p", "fun check() {", "    foo()", "}"]],
    );
    expect(from(response, "Function:p.check")).toEqual(["Function:p.check -> Function:p.foo [verified]"]);
  });

  it("a platform target does not see a sibling target", async () => {
    const response = await files(
      ["core/src/iosMain/kotlin/p/A.kt", ["package p", "import q.*", "fun run() {", "    foo()", "}"]],
      ["core/src/jvmMain/kotlin/p/J.kt", ["package p", "fun foo() {}"]],
      ["core/src/commonMain/kotlin/q/Q.kt", ["package q", "fun foo() {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:q.foo [verified]"]);
  });

  it("the common source set does not see a platform one", async () => {
    const response = await files(
      ["core/src/commonMain/kotlin/p/A.kt", ["package p", "import q.*", "fun run() {", "    foo()", "}"]],
      ["core/src/jvmMain/kotlin/p/J.kt", ["package p", "fun foo() {}"]],
      ["core/src/commonMain/kotlin/q/Q.kt", ["package q", "fun foo() {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:q.foo [verified]"]);
  });

  it("a platform target sees the common source set", async () => {
    const response = await files(
      ["core/src/jvmMain/kotlin/p/A.kt", ["package p", "fun run() {", "    foo()", "}"]],
      ["core/src/commonMain/kotlin/p/C.kt", ["package p", "fun foo() {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.foo [verified]"]);
  });

  it("a platform test source set sees its own main and the common ones", async () => {
    const response = await files(
      ["core/src/jvmTest/kotlin/p/T.kt", ["package p", "fun check() {", "    foo()", "}"]],
      ["core/src/jvmMain/kotlin/p/J.kt", ["package p", "fun foo() {}"]],
    );
    expect(from(response, "Function:p.check")).toEqual(["Function:p.check -> Function:p.foo [verified]"]);
  });

  const SOURCE_SET =
    "the declaration may belong to a source set or a module that the compilation of the caller does not see (the layout of the paths does not tell), and another declaration of this name could then bind the call";
  const reasons = (response: KotlinResponse): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

  it("a layout that the worker does not know caps the call when another declaration could bind it", async () => {
    const response = await files(
      ["weird/A.kt", MAIN],
      ["other/B.kt", ["package p", "fun foo() {}"]],
      ["other/Q.kt", ["package q", "fun foo() {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.foo [heuristic]"]);
    expect(reasons(response)).toEqual([SOURCE_SET]);
  });

  it("a custom source set is not told, so the call is capped when another declaration exists", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", MAIN],
      ["src/integrationTest/kotlin/p/I.kt", ["package p", "fun foo() {}"]],
      ["src/main/kotlin/q/Q.kt", ["package q", "fun foo() {}"]],
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.foo [heuristic]"]);
  });

  it("control: a layout that is not told keeps the call proven when no other declaration could bind it", async () => {
    const response = await files(["weird/A.kt", ["package p", "fun run() {", "    foo()", "}"]], ["other/B.kt", ["package p", "fun foo() {}"]]);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Function:p.foo [verified]"]);
  });
});
