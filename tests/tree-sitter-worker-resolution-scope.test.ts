/**
 * Resolution rules of the Java, Kotlin and PHP analyzers that depend on scope and on what the
 * request holds: the Kotest spec decision (cost and declaration order), the lambda and anonymous
 * body guard on every unqualified target, imports of names declared in another namespace block, and
 * the incomplete request (files the host did not send). Each case feeds the failure scenario to the
 * real worker code (request validation, parser runtime, outline extraction and assembly).
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinEdgeLines, names as kotlinNames, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaEdgeLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpEdgeLines } from "./fixtures/php/harness.js";
import { RequestError, parseRequestLine, validateRequest } from "../adapters/jvm-php/src/worker/validate.js";
import { requestLine } from "./helpers/tree-sitter-worker-process.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

function kt(content: string, name = "Sample.kt", extra: Record<string, unknown> = {}): Promise<KotlinResponse> {
  return kotlin.analyze([{ path: `src/main/kotlin/${name}`, content }], extra);
}

const INCOMPLETE_REASON = "the request is incomplete; a closer declaration may be in a file that was not analyzed";

function ambiguityReasons(response: { edges: readonly { kind: string; ambiguity?: { reason: string } }[] }, kind: string): string[] {
  return response.edges.filter((edge) => edge.kind === kind && edge.ambiguity !== undefined).map((edge) => edge.ambiguity?.reason ?? "");
}

describe("Kotlin spec decision: cost", () => {
  /** `layers` layers of `width` interfaces; each interface extends every interface of the layer below; one class extends the top layer. */
  function layered(layers: number, width: number): string {
    const lines = ["package p"];
    for (let index = 0; index < width; index += 1) lines.push(`interface L0_${index}`);
    for (let layer = 1; layer < layers; layer += 1) {
      const below = Array.from({ length: width }, (_unused, index) => `L${layer - 1}_${index}`).join(", ");
      for (let index = 0; index < width; index += 1) lines.push(`interface L${layer}_${index} : ${below}`);
    }
    const top = Array.from({ length: width }, (_unused, index) => `L${layers - 1}_${index}`).join(", ");
    lines.push(`class X : ${top}`, "");
    return lines.join("\n");
  }

  it("answers a layered interface graph in linear time (the walk visits every type once)", async () => {
    const source = layered(10, 10);
    expect(Buffer.byteLength(source, "utf8")).toBeLessThan(16_000);
    const started = performance.now();
    const response = await kt(source);
    const elapsed = performance.now() - started;
    expect(response.status).not.toBe("failed");
    expect(response.diagnostics.map((item) => item.code)).toEqual([]);
    expect(kotlinNames(response, "Class")).toEqual(["p.X"]);
    expect(elapsed).toBeLessThan(2_000);
  }, 180_000);

  it("ends on a cycle of supertypes of the same file", async () => {
    const source = ["package p", "interface A : B", "interface B : A", "class X : A", "class Y : Z()", "open class Z : Y()", ""].join("\n");
    const started = performance.now();
    const response = await kt(source);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(kotlinNames(response, "Class")).toEqual(["p.X", "p.Y", "p.Z"]);
  });

  it("still finds a spec style at the bottom of a long chain", async () => {
    const lines = ["package p", "import io.kotest.core.spec.style.FunSpec", "abstract class C0 : FunSpec()"];
    for (let index = 1; index < 6; index += 1) lines.push(`abstract class C${index} : C${index - 1}()`);
    lines.push("class S : C5() {", '  init { test("works") { } }', "}", "");
    const response = await kt(lines.join("\n"));
    expect(kotlinNames(response, "Test")).toEqual(["p.S.works"]);
  });
});

describe("Kotlin spec decision: declaration order", () => {
  const BOOT = [
    "class Boot : Base() {",
    "  fun expect(n: String, b: () -> Unit) {}",
    "  fun warm() {}",
    '  init { expect("warm") { warm() } }',
    "}",
  ];

  it("keeps builder-shaped calls ordinary when the local base class is declared after the class", async () => {
    const response = await kt(["package p", ...BOOT, "open class Base", ""].join("\n"));
    const calls = kotlinEdgeLines(response, "CALLS");
    expect(kotlinNames(response, "Test")).toEqual([]);
    expect(calls).toContain("Method:p.Boot.Boot -> Method:p.Boot.expect [verified]");
    expect(calls).toContain("Method:p.Boot.Boot -> Method:p.Boot.warm [heuristic]");
    expect(calls.some((line) => line.startsWith("Method:p.Boot.warm ->"))).toBe(false);
  });

  it("gives the same facts in both declaration orders", async () => {
    const before = await kt(["package p", "open class Base", ...BOOT, ""].join("\n"));
    const after = await kt(["package p", ...BOOT, "open class Base", ""].join("\n"));
    expect(kotlinEdgeLines(after, "CALLS")).toEqual(kotlinEdgeLines(before, "CALLS"));
    expect(kotlinNames(after, "Test")).toEqual(kotlinNames(before, "Test"));
  });

  it("reads the constructor lambda of a spec whose style base is declared after the class", async () => {
    const response = await kt(
      [
        "package p",
        "import io.kotest.core.spec.style.FunSpec",
        "class S : BaseSpec({ test(\"works\") { } })",
        "abstract class BaseSpec(body: () -> Unit = {}) : FunSpec(body)",
        "",
      ].join("\n"),
    );
    expect(kotlinNames(response, "Test")).toEqual(["p.S.works"]);
  });

  it("keeps the spec behaviour for a base class of another file (the request-wide hierarchy decides)", async () => {
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/Boot.kt", content: ["package p", "class Boot : Lib() {", "  fun expect(n: String, b: () -> Unit) {}", '  init { expect("warm") { } }', "}", ""].join("\n") },
      { path: "src/main/kotlin/Lib.kt", content: "package p\nopen class Lib\n" },
    ]);
    // The builder is read as a spec builder first; the base reaches no style, so no test is accepted.
    expect(kotlinNames(response, "Test")).toEqual([]);
  });
});

describe("a name inside a lambda or an anonymous body", () => {
  it("is heuristic for a function of the same package inside a Kotlin lambda (with)", async () => {
    const response = await kt(
      [
        "package p",
        "class Repo {",
        "  fun save(o: Int) {}",
        "}",
        "fun save(o: Int) {}",
        "class Svc(val repo: Repo) {",
        "  fun place(o: Int) { with(repo) { save(o) } }",
        "  fun direct(o: Int) { save(o) }",
        "}",
        "",
      ].join("\n"),
    );
    const calls = kotlinEdgeLines(response, "CALLS");
    expect(calls).toContain("Method:p.Svc.place -> Function:p.save [heuristic]");
    expect(calls).toContain("Method:p.Svc.direct -> Function:p.save [verified]");
    expect(ambiguityReasons(response, "CALLS")).toContain(
      "the call is inside a lambda, and a lambda receiver may bind the name instead of the enclosing type",
    );
  });

  it("is heuristic for an explicitly imported and a wildcard-imported function inside a Kotlin lambda", async () => {
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/util/Util.kt", content: "package q\nfun one(a: Int) {}\nfun two(a: Int) {}\n" },
      {
        path: "src/main/kotlin/App.kt",
        content: [
          "package p",
          "import q.one",
          "import q.*",
          "class App {",
          "  fun f() { run { one(1); two(2) } }",
          "  fun g() { one(1); two(2) }",
          "}",
          "",
        ].join("\n"),
      },
    ]);
    const calls = kotlinEdgeLines(response, "CALLS").filter((line) => line.includes("p.App.") && !line.endsWith("[unresolved]"));
    expect(calls).toEqual([
      "Method:p.App.f -> Function:q.one [heuristic]",
      "Method:p.App.f -> Function:q.two [heuristic]",
      "Method:p.App.g -> Function:q.one [verified]",
      "Method:p.App.g -> Function:q.two [verified]",
    ]);
  });

  it("keeps a qualified call on a named type at its level inside a lambda", async () => {
    const response = await kt(
      [
        "package p",
        "object Audit {",
        "  fun log(m: String) {}",
        "}",
        "class Svc {",
        "  fun go(xs: List<String>) { xs.forEach { Audit.log(it) } }",
        "}",
        "",
      ].join("\n"),
    );
    expect(kotlinEdgeLines(response, "CALLS")).toContain("Method:p.Svc.go -> Method:p.Audit.log [verified]");
  });

  it("is heuristic for a single static import and a static wildcard inside a Java anonymous body", async () => {
    const response = await analyzeJava([
      { path: "p/Util.java", content: "package p;\npublic class Util { public static void cancel() {} public static void stop() {} }\n" },
      {
        path: "p/Job.java",
        content: [
          "package p;",
          "import static p.Util.cancel;",
          "import static p.Util.*;",
          "class Job {",
          "  void schedule(Object timer) { timer.schedule(new TimerTask() { public void run() { cancel(); stop(); } }, 10); }",
          "  void direct() { cancel(); stop(); }",
          "}",
          "",
        ].join("\n"),
      },
    ]);
    const calls = javaEdgeLines(response, "CALLS").filter((line) => line.startsWith("p.Job."));
    expect(calls).toContain("p.Job.schedule -> p.Util.cancel heuristic");
    expect(calls).toContain("p.Job.schedule -> p.Util.stop heuristic");
    expect(calls).toContain("p.Job.direct -> p.Util.cancel verified");
    expect(calls).toContain("p.Job.direct -> p.Util.stop verified");
  });
});

describe("an import of a name declared in another namespace block of the file", () => {
  const MULTI = "<?php\nnamespace A { class X {} }\nnamespace B { class Y {} }\n";

  it("stays unresolved, with its warning, when the first namespace of the file is the one written", async () => {
    const response = await analyzePhp([
      { path: "multi.php", content: MULTI },
      { path: "use.php", content: "<?php\nnamespace C;\nuse A\\Y;\n" },
    ]);
    expect(phpEdgeLines(response, "IMPORTS")).toEqual(["use.php -> A\\Y unresolved"]);
    expect(response.warnings.some((warning) => warning.includes("A\\Y") && warning.includes("was not found"))).toBe(true);
  });

  it("resolves the name that the block declares, and the first block's own names", async () => {
    const response = await analyzePhp([
      { path: "multi.php", content: MULTI },
      { path: "use.php", content: "<?php\nnamespace C;\nuse B\\Y;\nuse A\\X;\n" },
    ]);
    expect(phpEdgeLines(response, "IMPORTS")).toEqual(["use.php -> multi.php verified"]);
    expect(response.warnings.filter((warning) => warning.includes("was not found"))).toEqual([]);
  });
});

describe("an incomplete request", () => {
  const GLOBAL = { path: "src/global.php", content: '<?php\nfunction format($x) { return "g"; }\n' };
  const CHECKOUT = {
    path: "src/Shop/Checkout.php",
    content: "<?php\nnamespace Shop;\nclass Checkout { function run() { return format(1); } }\n",
  };
  const OTHER = { path: "src/Shop/Other.php", content: "<?php\nnamespace Shop;\nclass Other {}\n" };
  const FILES = [GLOBAL, CHECKOUT, OTHER];

  it("keeps the PHP global fallback verified when nothing is missing", async () => {
    const response = await analyzePhp(FILES);
    expect(phpEdgeLines(response, "CALLS")).toEqual(["Shop\\Checkout.run -> format verified"]);
  });

  it("caps the PHP global fallback at heuristic when the host withheld a file", async () => {
    const response = await analyzePhp(FILES, { incomplete: true });
    expect(phpEdgeLines(response, "CALLS")).toEqual(["Shop\\Checkout.run -> format heuristic"]);
    expect(ambiguityReasons(response, "CALLS")).toEqual([INCOMPLETE_REASON]);
  });

  it("caps it when a file was skipped by the host as well", async () => {
    const response = await analyzePhp(FILES, { skipPaths: [OTHER.path] });
    expect(phpEdgeLines(response, "CALLS")).toEqual(["Shop\\Checkout.run -> format heuristic"]);
    expect(ambiguityReasons(response, "CALLS")).toEqual([INCOMPLETE_REASON]);
  });

  it("treats an empty skipPaths list and an absent field as complete", async () => {
    expect(phpEdgeLines(await analyzePhp(FILES, { skipPaths: [] }), "CALLS")).toEqual(["Shop\\Checkout.run -> format verified"]);
  });

  it("keeps the targets that do not rest on an absence verified", async () => {
    const response = await analyzePhp(
      [
        { path: "src/Lib.php", content: "<?php\nnamespace Lib;\nfunction util() {}\nclass Tool { static function make() {} }\n" },
        {
          path: "src/App.php",
          content: [
            "<?php",
            "namespace App;",
            "use function Lib\\util;",
            "use Lib\\Tool;",
            "function local() {}",
            "function run() { util(); local(); Tool::make(); }",
            "",
          ].join("\n"),
        },
      ],
      { incomplete: true },
    );
    expect(phpEdgeLines(response, "CALLS")).toEqual([
      "App\\run -> App\\local verified",
      "App\\run -> Lib\\Tool.make verified",
      "App\\run -> Lib\\util verified",
    ]);
  });

  it("caps a function of a wildcard import (Kotlin) and a static wildcard member (Java)", async () => {
    const kotlinFiles = [
      { path: "src/main/kotlin/util/Util.kt", content: "package q\nfun two(a: Int) {}\n" },
      { path: "src/main/kotlin/App.kt", content: "package p\nimport q.*\nfun f() { two(2) }\n" },
    ];
    expect(kotlinEdgeLines(await kotlin.analyze(kotlinFiles), "CALLS")).toEqual(["Function:p.f -> Function:q.two [verified]"]);
    const incompleteKotlin = await kotlin.analyze(kotlinFiles, { incomplete: true });
    expect(kotlinEdgeLines(incompleteKotlin, "CALLS")).toEqual(["Function:p.f -> Function:q.two [heuristic]"]);
    expect(ambiguityReasons(incompleteKotlin, "CALLS")).toEqual([INCOMPLETE_REASON]);

    const javaFiles = [
      { path: "p/Util.java", content: "package p;\npublic class Util { public static void stop() {} }\n" },
      { path: "p/Job.java", content: "package p;\nimport static p.Util.*;\nclass Job { void direct() { stop(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(javaFiles), "CALLS")).toEqual(["p.Job.direct -> p.Util.stop verified"]);
    expect(javaEdgeLines(await analyzeJava(javaFiles, { incomplete: true }), "CALLS")).toEqual(["p.Job.direct -> p.Util.stop heuristic"]);
  });

  it("caps a type bound through a wildcard import (static call, constructor, supertype)", async () => {
    const files = [
      { path: "q/Tool.java", content: "package q;\npublic class Tool { public Tool() {} public static void make() {} }\n" },
      {
        path: "p/App.java",
        content: "package p;\nimport q.*;\nclass App extends Tool { void f() { Tool.make(); new Tool(); } }\n",
      },
    ];
    const complete = await analyzeJava(files);
    expect(javaEdgeLines(complete, "CALLS")).toEqual(["p.App.f -> q.Tool.Tool verified", "p.App.f -> q.Tool.make verified"]);
    expect(javaEdgeLines(complete, "INHERITS")).toEqual(["p.App -> q.Tool verified"]);
    const incomplete = await analyzeJava(files, { incomplete: true });
    expect(javaEdgeLines(incomplete, "CALLS")).toEqual(["p.App.f -> q.Tool.Tool heuristic", "p.App.f -> q.Tool.make heuristic"]);
    expect(javaEdgeLines(incomplete, "INHERITS")).toEqual(["p.App -> q.Tool heuristic"]);
  });

  it("keeps a type of the same package or of an explicit import verified", async () => {
    const files = [
      { path: "q/Tool.java", content: "package q;\npublic class Tool { public static void make() {} }\n" },
      { path: "p/Own.java", content: "package p;\nclass Own { static void go() {} }\n" },
      { path: "p/App.java", content: "package p;\nimport q.Tool;\nclass App { void f() { Tool.make(); Own.go(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(files, { incomplete: true }), "CALLS")).toEqual([
      "p.App.f -> p.Own.go verified",
      "p.App.f -> q.Tool.make verified",
    ]);
  });

  it("caps a member of an outer type when a nearer type has a supertype outside the request", async () => {
    const open = [
      "package p;",
      "class Outer {",
      "  void ping() {}",
      "  class Inner extends Missing { void run() { ping(); } }",
      "}",
      "",
    ].join("\n");
    const closed = ["package p;", "class Outer {", "  void ping() {}", "  class Inner { void run() { ping(); } }", "}", ""].join("\n");
    const files = (content: string) => [{ path: "p/Outer.java", content }];
    // The supertype outside the request may declare `ping` itself, so the member of the outer type is not proven in either mode.
    expect(javaEdgeLines(await analyzeJava(files(open)), "CALLS")).toEqual(["p.Outer.Inner.run -> p.Outer.ping heuristic"]);
    expect(javaEdgeLines(await analyzeJava(files(open), { incomplete: true }), "CALLS")).toEqual(["p.Outer.Inner.run -> p.Outer.ping heuristic"]);
    expect(javaEdgeLines(await analyzeJava(files(closed), { incomplete: true }), "CALLS")).toEqual(["p.Outer.Inner.run -> p.Outer.ping verified"]);
  });

  it("caps a member that a class inherits next to an interface outside the request, and keeps its own member verified", async () => {
    // The interface outside the request may declare `foo` too, and overriding is not modelled; the member of `C` itself keeps its level.
    const source = [
      "package p;",
      "class Base { void foo() {} }",
      "class C extends Base implements Missing {",
      "  void own() {}",
      "  void run() { foo(); own(); this.own(); this.foo(); }",
      "}",
      "",
    ].join("\n");
    const files = [{ path: "p/C.java", content: source }];
    for (const extra of [{}, { incomplete: true }]) {
      expect(javaEdgeLines(await analyzeJava(files, extra), "CALLS").filter((line) => line.startsWith("p.C.run"))).toEqual([
        "p.C.run -> p.Base.foo heuristic",
        "p.C.run -> p.C.own verified",
      ]);
    }
  });

  it("caps a default method of an interface of the request next to a supertype outside the request", async () => {
    const source = [
      "package p;",
      "interface Base { default void foo() {} }",
      "class C implements Base, Missing {",
      "  void own() {}",
      "  void run() { foo(); own(); }",
      "}",
      "",
    ].join("\n");
    const files = [{ path: "p/C.java", content: source }];
    for (const extra of [{}, { incomplete: true }]) {
      expect(javaEdgeLines(await analyzeJava(files, extra), "CALLS").filter((line) => line.startsWith("p.C.run"))).toEqual([
        "p.C.run -> p.Base.foo heuristic",
        "p.C.run -> p.C.own verified",
      ]);
    }
  });
});

describe("the incomplete request field", () => {
  const files = [{ path: "a.php", content: "<?php\n" }];
  const validate = (extra: Record<string, unknown>) => validateRequest(parseRequestLine(Buffer.from(requestLine("v", "php", files, extra), "utf8")), "php", true);

  it("accepts true and an absent field", () => {
    expect(validate({ incomplete: true }).incomplete).toBe(true);
    expect(validate({}).incomplete).not.toBe(true);
  });

  it.each([["false", false], ["a string", "true"], ["a number", 1], ["null", null], ["an object", {}], ["an array", [true]]])(
    "rejects %s",
    (_label, value) => {
      let thrown: unknown;
      try {
        validate({ incomplete: value });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RequestError);
      expect((thrown as RequestError).code).toBe("INVALID_ARGUMENT");
    },
  );
});
