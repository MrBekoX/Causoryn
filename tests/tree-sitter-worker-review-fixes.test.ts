/**
 * Review fixes of the shared fact machinery of the tree-sitter worker: how a call is bound (PHP bare
 * calls, anonymous bodies, Kotlin lambdas, constructors), how candidates are counted, which
 * imports resolve, and the linear-time guarantees of the import, call and test stages. The facts come
 * from the real worker code with the real grammars; the hostile cases run through the built
 * production bundle.
 */
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { assembleFacts, settingsOf } from "../adapters/jvm-php/src/worker/assemble.js";
import { ResponseBuilder } from "../adapters/jvm-php/src/worker/facts.js";
import type { OutlineFile } from "../adapters/jvm-php/src/worker/types.js";
import { analyzeJava, edges as javaEdges, edgeLines as javaEdgeLines } from "./fixtures/java/harness.js";
import { KotlinSession, edgeLines as kotlinEdgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzePhp, edgeLines as phpEdgeLines } from "./fixtures/php/harness.js";
import { parseOnlyLanguage } from "./helpers/parse-only-language.js";
import { requestLine, runWorkerProcess } from "./helpers/tree-sitter-worker-process.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const kt = (content: string, name = "Sample.kt"): Promise<KotlinResponse> => kotlin.analyze([{ path: `src/main/kotlin/${name}`, content }]);
const java = (content: string, name = "App.java") => analyzeJava([{ path: name, content }]);
const php = (content: string, name = "file.php") => analyzePhp([{ path: name, content }]);

const ktCalls = (response: KotlinResponse): string[] =>
  response.edges
    .filter((edge) => edge.kind === "CALLS")
    .map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} [${edge.resolution}]`)
    .sort();

function ktReason(response: KotlinResponse, from: string, to: string): string | undefined {
  return response.edges.find((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === from && edge.to.qualifiedName === to)?.ambiguity?.reason;
}

// ---------------------------------------------------------------------------------------------
// PHP: a bare function call never reaches a method
// ---------------------------------------------------------------------------------------------

describe("php: an unqualified call is a function call, never a method call", () => {
  it("does not turn trim() inside a method named trim into a verified self-call", async () => {
    const response = await php(
      "<?php\nnamespace App\\Support;\nclass Str { public function trim(string $v): string { return trim($v); } }\n",
    );
    expect(phpEdgeLines(response, "CALLS")).toEqual(["App\\Support\\Str.trim -> trim unresolved"]);
  });

  it("binds a bare call to the function of the namespace or the global function, not to a same-named method", async () => {
    const response = await analyzePhp([
      { path: "helpers.php", content: "<?php\nfunction view($n) { return $n; }\n" },
      { path: "C.php", content: "<?php\nnamespace App;\nclass C { public function view($n) { return view($n); } public function again($n) { return $this->view($n); } }\n" },
    ]);
    expect(phpEdgeLines(response, "CALLS")).toEqual(["App\\C.again -> App\\C.view verified", "App\\C.view -> view verified"]);
  });

  it("still resolves $this->m(), self::m() and static::m() to the members of the type", async () => {
    const response = await php(
      "<?php\nclass A { public function m() {} public function a() { $this->m(); self::m(); static::m(); } }\n",
    );
    expect(phpEdgeLines(response, "CALLS")).toEqual(["A.a -> A.m verified"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Java and Kotlin: anonymous bodies and lambdas
// ---------------------------------------------------------------------------------------------

describe("java: calls inside an anonymous class body", () => {
  const SOURCE = [
    "class Job {",
    "  void cancel() {}",
    "  void direct() { cancel(); this.cancel(); }",
    "  void schedule() {",
    "    timer.schedule(new TimerTask() { public void run() { cancel(); this.cancel(); } }, 10);",
    "  }",
    "}",
    "",
  ].join("\n");

  it("never verifies cancel() against the outer class when an anonymous class may bind it", async () => {
    const response = await java(SOURCE);
    const lines = javaEdgeLines(response, "CALLS");
    expect(lines).toContain("Job.direct -> Job.cancel verified");
    expect(lines).toContain("Job.schedule -> Job.cancel heuristic");
    expect(lines).not.toContain("Job.schedule -> Job.cancel verified");
    // `this` inside the anonymous body is the anonymous instance, not Job.
    expect(lines).toContain("Job.schedule -> this.cancel unresolved");
    const heuristic = javaEdges(response, "CALLS", "Job.schedule", "Job.cancel").map((edge) => edge.ambiguity?.reason ?? "");
    expect(heuristic).toHaveLength(1);
    expect(heuristic[0]).toMatch(/anonymous class/u);
  });

  it("keeps a call in a lambda body verified (a Java lambda does not rebind names)", async () => {
    const response = await java("class Job {\n  void cancel() {}\n  void run() { Runnable r = () -> cancel(); }\n}\n");
    expect(javaEdgeLines(response, "CALLS")).toEqual(["Job.run -> Job.cancel verified"]);
  });
});

describe("kotlin: calls inside object expressions and lambdas", () => {
  it("never verifies a bare call inside an object expression against the outer class", async () => {
    const response = await kt(
      [
        "package p",
        "class Job {",
        "  fun cancel() {}",
        "  fun direct() { cancel() }",
        "  fun schedule() { val t = object : TimerTask() { override fun run() { cancel(); this.cancel() } } }",
        "}",
        "",
      ].join("\n"),
    );
    const lines = ktCalls(response);
    expect(lines).toContain("p.Job.direct -> p.Job.cancel [verified]");
    expect(lines).toContain("p.Job.schedule -> p.Job.cancel [heuristic]");
    expect(lines).not.toContain("p.Job.schedule -> p.Job.cancel [verified]");
    expect(lines).toContain("p.Job.schedule -> ...cancel [unresolved]");
    expect(ktReason(response, "p.Job.schedule", "p.Job.cancel")).toMatch(/anonymous class body or an object expression/u);
    expect(ktReason(response, "p.Job.direct", "p.Job.cancel")).toBeUndefined();
  });

  it("marks a member match inside any lambda as heuristic, because a lambda receiver may bind the name", async () => {
    const response = await kt(
      [
        "package p",
        "class Repo { fun save(o: Int) {} }",
        "class OrderService(private val repo: Repo) {",
        "  fun save(o: Int) {}",
        "  fun place(o: Int) { with(repo) { save(o) } }",
        "  fun viaThis(o: Int) { run { this.save(o) } }",
        "  fun explicit(o: Int) { run { repo.save(o) } }",
        "  fun plain(o: Int) { save(o) }",
        "}",
        "",
      ].join("\n"),
    );
    const lines = ktCalls(response);
    expect(lines).toContain("p.OrderService.place -> p.OrderService.save [heuristic]");
    expect(lines).toContain("p.OrderService.viaThis -> p.OrderService.save [heuristic]");
    // An explicit receiver is not affected, and a call outside every lambda stays verified.
    expect(lines).toContain("p.OrderService.explicit -> p.Repo.save [heuristic]");
    expect(lines).toContain("p.OrderService.plain -> p.OrderService.save [verified]");
    expect(ktReason(response, "p.OrderService.place", "p.OrderService.save")).toMatch(/lambda receiver/u);
    expect(ktReason(response, "p.OrderService.plain", "p.OrderService.save")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// Constructors
// ---------------------------------------------------------------------------------------------

describe("java and kotlin: a constructor call never reaches a supertype constructor", () => {
  it("java: new GiftOrder() with no declared constructor reaches the implicit constructor of GiftOrder", async () => {
    const response = await java(
      "class Order { Order() {} }\nclass GiftOrder extends Order { void wrap() {} }\nclass Shop { void sell() { new GiftOrder(); } }\n",
    );
    const lines = javaEdgeLines(response, "CALLS");
    expect(lines).toEqual(["Shop.sell -> GiftOrder verified"]);
    expect(javaEdges(response, "CALLS")[0]?.evidence[0]?.rationale).toMatch(/no declared constructor|implicit constructor/u);
  });

  it("java: a declared constructor that matches stays verified; one that does not match is heuristic with a reason", async () => {
    const response = await java(
      "class Box { Box(int a) {} }\nclass Shop { void ok() { new Box(1); } void bad() { new Box(1, 2); } }\n",
    );
    expect(javaEdgeLines(response, "CALLS")).toEqual(["Shop.bad -> Box heuristic", "Shop.ok -> Box.Box verified"]);
    const reason = javaEdges(response, "CALLS", "Shop.bad", "Box")[0]?.ambiguity?.reason ?? "";
    expect(reason).toMatch(/constructors/u);
    expect(reason).toMatch(/argument/u);
  });

  it("kotlin: Child() of `class Child : Base()` reaches Child, not Base", async () => {
    const response = await kt(
      ["package p", "open class Base(val x: Int)", "class Child : Base(1)", "fun make() = Child()", ""].join("\n"),
    );
    const lines = ktCalls(response);
    expect(lines).toContain("p.make -> p.Child [verified]");
    expect(lines.some((line) => line.includes("p.Base.Base"))).toBe(false);
  });

  it("php: __construct is inherited, so new Child() reaches the constructor of the nearest supertype that has one", async () => {
    const response = await php(
      "<?php\nclass Base { public function __construct(int $x) {} }\nclass Child extends Base {}\nfunction make() { return new Child(1); }\n",
    );
    expect(phpEdgeLines(response, "CALLS")).toEqual(["make -> Base.__construct verified"]);
  });
});

describe("php: parent::__construct()", () => {
  it("resolves to the constructor of the nearest supertype in the request", async () => {
    const response = await php(
      [
        "<?php",
        "class Base { public function __construct(int $x) {} }",
        "class Child extends Base { public function __construct() { parent::__construct(1); } }",
        "class Grand extends Child { public function __construct() { parent::__construct(); } }",
        "",
      ].join("\n"),
    );
    expect(phpEdgeLines(response, "CALLS")).toEqual(["Child.__construct -> Base.__construct verified", "Grand.__construct -> Child.__construct verified"]);
  });

  it("walks past a parent without a constructor, and stays unresolved for a parent outside the request", async () => {
    const response = await php(
      [
        "<?php",
        "class Base { public function __construct() {} }",
        "class Mid extends Base {}",
        "class Leaf extends Mid { public function __construct() { parent::__construct(); } }",
        "class Outside extends \\Vendor\\Thing { public function __construct() { parent::__construct(); } }",
        "",
      ].join("\n"),
    );
    expect(phpEdgeLines(response, "CALLS")).toEqual(["Leaf.__construct -> Base.__construct verified", "Outside.__construct -> parent::__construct unresolved"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Candidates are counted per node
// ---------------------------------------------------------------------------------------------

describe("overloads that share one node are one candidate", () => {
  it("java: constructors and static imports of overloads with the same arity stay verified", async () => {
    const response = await analyzeJava([
      { path: "p/Money.java", content: "package p;\npublic class Money { public Money(long c) {} public Money(String s) {} }\n" },
      { path: "p/Util.java", content: "package p;\npublic class Util { public static int max(int a, int b) { return a; } public static long max(long a, long b) { return a; } }\n" },
      {
        path: "q/Use.java",
        content: "package q;\nimport p.Money;\nimport static p.Util.max;\nclass Use { void a() { new Money(5); } void b() { max(1, 2); } }\n",
      },
    ]);
    expect(javaEdgeLines(response, "CALLS")).toEqual(["q.Use.a -> p.Money.Money verified", "q.Use.b -> p.Util.max verified"]);
    expect(response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined)).toEqual([]);
  });

  it("kotlin: top-level overloads with the same arity stay verified", async () => {
    const response = await kt(["package p", "fun f(a: Int) {}", "fun f(a: String) {}", "fun g() { f(1) }", ""].join("\n"));
    expect(ktCalls(response)).toEqual(["p.g -> p.f [verified]"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Kotlin imports of names that are not classes
// ---------------------------------------------------------------------------------------------

describe("kotlin: an import of a top-level function that is not a class", () => {
  it("resolves an import of an extension function to its file, with no warning", async () => {
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/a.kt", content: "package com.shop.util\nfun String.toMoney(): Long = 0\nfun plain(): Int = 1\n" },
      { path: "src/main/kotlin/b.kt", content: "package com.shop\nimport com.shop.util.toMoney\nimport com.shop.util.plain\nclass B\n" },
    ]);
    expect(kotlinEdgeLines(response, "IMPORTS")).toEqual([
      "File:src/main/kotlin/b.kt -> File:src/main/kotlin/a.kt [verified]",
    ]);
    expect(response.warnings.filter((warning) => warning.includes("was not found"))).toEqual([]);
  });

  it("still warns for a name that the package of the request does not declare", async () => {
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/a.kt", content: "package com.shop.util\nfun plain(): Int = 1\n" },
      { path: "src/main/kotlin/b.kt", content: "package com.shop\nimport com.shop.util.missing\nclass B\n" },
    ]);
    expect(response.warnings.some((warning) => warning.includes("com.shop.util.missing was not found"))).toBe(true);
    expect(kotlinEdgeLines(response, "IMPORTS")).toEqual(["File:src/main/kotlin/b.kt -> UnknownExternal:com.shop.util.missing [unresolved]"]);
  });
});

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function outlineOf(path: string, namespace: string, parts: Partial<OutlineFile> = {}): OutlineFile {
  return {
    path,
    language: "kotlin",
    hash: sha(path),
    namespace,
    symbols: [],
    imports: [],
    heritage: [],
    callSites: [],
    tests: [],
    routes: [],
    referencedNames: [],
    warnings: [],
    ...parts,
  };
}

describe("an import of a name that has no node of its own (property, constant, type alias)", () => {
  it("resolves to the file that declares the name, and warns only when no file does", () => {
    const builder = new ResponseBuilder({ language: "kotlin", analyzerId: "kotlin-worker", analyzerVersion: "0.1.0", routeDetection: "none", unsupportedConstructs: [] });
    const util = outlineOf("a.kt", "com.shop.util", { topLevelNames: ["MAX", "Money"] });
    const user = outlineOf("b.kt", "com.shop", {
      imports: [
        { form: "type", target: "com.shop.util.MAX", line: 2 },
        { form: "type", target: "com.shop.util.Money", line: 3 },
        { form: "type", target: "com.shop.util.Nope", line: 4 },
      ],
    });
    assembleFacts([util, user], settingsOf(parseOnlyLanguage("kotlin")), builder);
    const response = builder.build("t", undefined);
    const lines = response.edges.map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} [${edge.resolution}]`).sort();
    expect(lines).toEqual(["b.kt -> a.kt [verified]", "b.kt -> com.shop.util.Nope [unresolved]"]);
    expect(response.warnings).toEqual(["b.kt: import com.shop.util.Nope was not found in the package com.shop.util of the request"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Linear time
// ---------------------------------------------------------------------------------------------

const timings: string[] = [];

async function timed(language: "java" | "kotlin" | "php", files: readonly { path: string; content: string }[]) {
  const started = process.hrtime.bigint();
  const run = await runWorkerProcess({ bundle: "production", language, input: [requestLine("h", language, files)], timeoutMs: 280_000 });
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  expect(run.exitCode).toBe(0);
  expect(run.responses).toHaveLength(1);
  return { seconds, response: run.responses[0] as unknown as KotlinResponse & { status: string; diagnostics: { code: string }[] } };
}

/**
 * Each hostile shape is run next to a control of the same size without the quadratic ingredient, so a
 * loaded machine slows both. Linear work keeps the hostile run within a small multiple of the control;
 * the quadratic code of the review took 6 to 10 times as long.
 */
async function compare(
  language: "java" | "kotlin" | "php",
  label: string,
  control: readonly { path: string; content: string }[],
  hostile: readonly { path: string; content: string }[],
): Promise<void> {
  const base = await timed(language, control);
  const heavy = await timed(language, hostile);
  timings.push(`${label}: hostile ${heavy.seconds.toFixed(1)} s, control ${base.seconds.toFixed(1)} s`);
  expect(heavy.response.diagnostics.map((diagnostic) => diagnostic.code)).not.toContain("REQUEST_DEADLINE_EXCEEDED");
  expect(heavy.seconds, `${label}: hostile ${heavy.seconds.toFixed(1)} s, control ${base.seconds.toFixed(1)} s`).toBeLessThan(3 * base.seconds + 5);
}

describe("hostile shapes are linear per file (production bundle)", () => {
  it("wildcard imports: 1,000 wildcard imports in a file with 300,000 referenced names", async () => {
    const packages: { path: string; content: string }[] = [];
    for (let index = 0; index < 1000; index += 1) packages.push({ path: `p${index}/C.java`, content: `package p${index};\n class C {}\n` });
    const names = Array.from({ length: 300_000 }, (_unused, index) => `x${index.toString(36)}`).join(",");
    const user = (imports: number): { path: string; content: string } => ({
      path: "X.java",
      content: `${Array.from({ length: imports }, (_unused, index) => `import p${index}.*;`).join("\n")}\n class X { int[] v = {${names}}; }\n`,
    });
    await compare("java", "wildcard imports", [...packages, user(1)], [...packages, user(1000)]);
  }, 600_000);

  it("calls: 20,000 same-named top-level functions that each call themselves", async () => {
    const source = (name: (index: number) => string): { path: string; content: string }[] => [
      { path: "a.kt", content: ["package p", ...Array.from({ length: 20_000 }, (_unused, index) => `fun ${name(index)}() { ${name(index)}() }`), ""].join("\n") },
    ];
    await compare("kotlin", "same-named function calls", source((index) => `f${index}`), source(() => "f"));
  }, 600_000);

  it("tests: 44,000 classes with one test method and one heritage entry each in one file", async () => {
    const source = (heritage: string): { path: string; content: string }[] => [
      { path: "T.php", content: ["<?php", ...Array.from({ length: 44_000 }, (_unused, index) => `class a${index}${heritage}{function testA(){}}`), ""].join("\n") },
    ];
    await compare("php", "test acceptance", source(" "), source(" extends B"));
  }, 600_000);

  afterAll(() => {
    console.info(`linear-time shapes through the production bundle` + "\n" + timings.join("\n"));
  });
});
