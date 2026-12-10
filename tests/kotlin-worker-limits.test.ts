/**
 * Size and shape limits of the Kotlin analyzer: the complexity cap, hostile shapes that must stay
 * linear (very wide classes, bodies, argument lists, import lists, 100,000 siblings and a 100,000
 * long call chain), a body at the edge of the work budget, and the 1 MB generated golden run through
 * the built production bundle with `--liftoff-only`, with its time and peak child memory measured
 * and printed.
 */
import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeTreeSitterWorkspace, requestTimeoutMs } from "../adapters/jvm-php/src/index.js";
import { BUDGET_DIAGNOSTIC } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import { MAX_CYCLOMATIC } from "../adapters/jvm-php/src/worker/limits.js";
import { classWith, functionWith, generatedProject } from "./fixtures/kotlin/generated.js";
import { KotlinSession, attributesOf, edgeLines, names, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { kotlinBuilders, kotlinDeepReads, kotlinLocalClassReceivers, kotlinNamedObject, kotlinNestedExtends, kotlinNestedMembers } from "./fixtures/tree-sitter/budget-shapes.js";
import { NESTING_SHAPES, nestedSource } from "./fixtures/tree-sitter/hostile-corpus.js";
import { expectAnswered, runShape } from "./fixtures/tree-sitter/shape-run.js";
import { GOLDEN_STEPS, measureWork } from "./fixtures/tree-sitter/work-meter.js";
import { WORKER_DIST_DIR, requestLine, runWorkerProcess, type WorkerRun } from "./helpers/tree-sitter-worker-process.js";

/** The V8 flags the host puts on the Kotlin process. */
const KOTLIN_FLAGS = ["--liftoff-only", "--max-semi-space-size=4"];
const PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "kotlin", "max-rss-preload.cjs");
const session = new KotlinSession();
afterAll(async () => {
  await session.close();
});

function analyzeOne(content: string, name = "App.kt"): Promise<KotlinResponse> {
  return session.analyze([{ path: name, content }]);
}

function cyclomatic(response: KotlinResponse, qualifiedName: string): unknown {
  return attributesOf(response, "Method", qualifiedName)?.["cyclomatic"];
}

async function timed<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly ms: number }> {
  const started = performance.now();
  const value = await work();
  return { value, ms: performance.now() - started };
}

/** The production worker with the Kotlin process flags, optionally with the peak-memory preload. */
function runProduction(files: readonly { path: string; content: string }[], timeoutMs: number, measureMemory = false): Promise<WorkerRun> {
  return runWorkerProcess({
    bundle: "production",
    language: "kotlin",
    input: [requestLine("p", "kotlin", files)],
    timeoutMs,
    v8Flags: measureMemory ? [...KOTLIN_FLAGS, "--require", PRELOAD] : KOTLIN_FLAGS,
    ...(measureMemory ? { permission: false } : {}),
  });
}

describe("complexity cap and work budget", () => {
  it("caps the cyclomatic value at 100000 for a body with more decisions", async () => {
    const source = functionWith(120_000, "if(b){};");
    expect(Buffer.byteLength(source, "utf8")).toBeLessThan(2_000_000);
    const { value, ms } = await timed(() => analyzeOne(source));
    expect(cyclomatic(value, "Big.f")).toBe(MAX_CYCLOMATIC);
    expect(value.status).toBe("ready");
    console.info(`kotlin limits: 120000 decisions in one body -> cyclomatic ${String(MAX_CYCLOMATIC)} in ${ms.toFixed(0)} ms`);
  }, 60_000);

  it("counts exactly below the cap", async () => {
    const response = await analyzeOne(functionWith(99_998, "if(b){};"));
    expect(cyclomatic(response, "Big.f")).toBe(99_999);
  }, 60_000);

  it("keeps the count of a very large body and does not report the cap for it", async () => {
    // Unary expression statements are the shape with the most visited nodes per byte; 250,000 of
    // them (750 KB) are the largest such body this grammar parses within the parser memory limit.
    const source = functionWith(250_000, "-b;");
    expect(Buffer.byteLength(source, "utf8")).toBeLessThan(800_000);
    const fresh = new KotlinSession();
    try {
      const { value, ms } = await timed(() => fresh.analyze([{ path: "App.kt", content: source }]));
      expect(value.status).toBe("ready");
      expect(cyclomatic(value, "Big.f")).toBe(1);
      console.info(`kotlin limits: ${String(Buffer.byteLength(source, "utf8"))} bytes in one body -> cyclomatic 1 in ${ms.toFixed(0)} ms`);
    } finally {
      await fresh.close();
    }
  }, 120_000);

  it("reports a body the parser cannot hold as one PARSE_ABORTED diagnostic instead of a wrong count", async () => {
    // A file of 1 MB of unary statements reaches the memory limit of the parser itself; the work
    // budget of a body is a second guard that only a smaller parser limit could reach. The aborted
    // parser cannot be reused, so this runs in a session of its own.
    const fresh = new KotlinSession();
    try {
      const value = await fresh.analyze([{ path: "App.kt", content: functionWith(330_000, "-b;") }]);
      expect(value.status).toBe("partial");
      expect(value.diagnostics.map((entry) => entry.code)).toEqual(["PARSE_ABORTED"]);
      expect(cyclomatic(value, "Big.f")).toBeUndefined();
    } finally {
      await fresh.close();
    }
  }, 120_000);

  it("adds the counts of overloads and caps the sum", async () => {
    const half = "if(b){};".repeat(60_000);
    const source = `class Two {\n    fun f(b: Boolean) {${half}}\n\n    fun f(b: Boolean, c: Int) {${half}}\n}\n`;
    const response = await analyzeOne(source);
    expect(cyclomatic(response, "Two.f")).toBe(MAX_CYCLOMATIC);
  }, 60_000);
});

describe("hostile shapes stay linear", () => {
  // Each shape is generated at two sizes, 10x apart. The counted steps of the work budget are the deterministic guard: the larger run takes at most 12x the steps of the smaller one (a
  // walk that grows with the square of the input takes 100x) and never spends the budget. The wall time compares two runs on the same machine, so a slow runner slows both: 25x the smaller run plus 3 s still guards the shapes that take no counted steps.
  const list = (count: number, piece: (index: number) => string, separator = ", "): string =>
    Array.from({ length: count }, (_, index) => piece(index)).join(separator);
  const SHAPES: readonly (readonly [string, (count: number) => string])[] = [
    ["members of one class", (count) => classWith(count, (index) => `    val field${String(index)}: Int = 0`)],
    ["methods of one class", (count) => classWith(count, (index) => `    fun m${String(index)}(a: Int) { m${String((index + 1) % count)}(a) }`)],
    ["overloads of one function name", (count) => classWith(count, (index) => `    fun same(${"a: Int, ".repeat(index % 8)}z: Int) { }`)],
    ["statements in one body", (count) => functionWith(count, "        g()\n")],
    ["arguments of one call", (count) => `class Big {\n    fun f() {\n        g(${"1, ".repeat(count)}1)\n    }\n}\n`],
    ["imports", (count) => `package p\n\n${list(count, (index) => `import a.b.T${String(index)}`, "\n")}\n\nclass Big\n`],
    ["enum entries", (count) => `enum class E {\n${list(count, (index) => `    C${String(index)}`, ",\n")}\n}\n`],
    ["nested types in a chain", (count) => `${list(count, (index) => `class N${String(index)} {`, "\n")}\n${"}\n".repeat(count)}`],
    ["annotations on one function", (count) => `class Big {\n    ${"@A ".repeat(count)}fun f() {\n    }\n}\n`],
    ["parameters of one function", (count) => `class Big {\n    fun f(${list(count, (index) => `p${String(index)}: Int`)}) {\n        g(p0)\n    }\n}\n`],
    ["locals in one body", (count) => functionWith(count, "        val x = Foo()\n        x.y()\n")],
    ["supertypes in one list", (count) => `class Big : ${list(count, (index) => `I${String(index)}`)} {\n}\n`],
    ["when entries in one body", (count) => `class Big {\n    fun f(a: Int) {\n        when (a) {\n${list(count, (index) => `            ${String(index)} -> g()`, "\n")}\n        }\n    }\n}\n`],
    ["lambdas in one body", (count) => functionWith(count, "        run { g() }\n")],
    ["string templates in one body", (count) => functionWith(count, '        val s = "a ${g()} b"\n')],
  ];

  for (const [label, make] of SHAPES) {
    it(`analyzes ${label} in about linear time`, async () => {
      const small = make(2_000);
      const large = make(20_000);
      const first = await timed(() => measureWork("kotlin", [{ path: "App.kt", content: small }]));
      const second = await timed(() => measureWork("kotlin", [{ path: "App.kt", content: large }]));
      expect(["ready", "partial"]).toContain(second.value.response.status);
      expect(second.value.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), `${label}: the work budget was spent`).toBe(false);
      expect(second.value.steps, `${label}: 2,000 took ${String(first.value.steps)} steps, 20,000 took ${String(second.value.steps)} steps`).toBeLessThanOrEqual(12 * first.value.steps + 16);
      expect(second.value.steps).toBeLessThan(GOLDEN_STEPS);
      expect(second.ms, `${label}: 2,000 took ${first.ms.toFixed(0)} ms, 20,000 took ${second.ms.toFixed(0)} ms`).toBeLessThan(25 * Math.max(first.ms, 40) + 3_000);
    }, 120_000);
  }

  it("resolves calls to 2,000 overloads of one name without spending the work budget", async () => {
    // The shared call resolver is linear in the number of calls however many declarations share the name: 2,000 self-calling overloads cost 4,007 steps (measured), and a return to
    // calls x candidates (4,000,000 pairs) is far over the budget of 1,000,000 steps. The wall time is only a backstop for a loaded runner (0.54-0.70 s on a quiet machine).
    const source = classWith(2_000, (index) => `    fun same(${"a: Int, ".repeat(index % 8)}z: Int) { same(1) }`);
    const { value, ms } = await timed(() => measureWork("kotlin", [{ path: "App.kt", content: source }]));
    expect(["ready", "partial"]).toContain(value.response.status);
    console.info(`kotlin limits: 2000 self-calling overloads in ${ms.toFixed(0)} ms`);
    expect(value.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(value.steps).toBeLessThan(GOLDEN_STEPS);
    expect(ms).toBeLessThan(30_000);
  }, 60_000);

  it("keeps 20,000 calls at the bottom of 1,500 nested lambdas cheap", async () => {
    const source = `class Big {\n    fun f() {\n${"run {\n".repeat(1_500)}${"g()\n".repeat(20_000)}${"}\n".repeat(1_500)}    }\n}\n`;
    const { value, ms } = await timed(() => measureWork("kotlin", [{ path: "App.kt", content: source }]));
    expect(["ready", "partial"]).toContain(value.response.status);
    expect(edgeLines(value.response as unknown as KotlinResponse, "CALLS").some((line) => line.startsWith("Method:Big.f -> UnknownExternal:g"))).toBe(true);
    console.info(`kotlin limits: 20000 calls in 1500 nested lambdas in ${ms.toFixed(0)} ms`);
    // About one step for each call and each lambda (21,506 measured); a walk of all 1,500 lambdas for each of the 20,000 calls is 30 million steps.
    expect(value.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(value.steps).toBeLessThan(GOLDEN_STEPS);
    expect(ms).toBeLessThan(30_000);
  }, 60_000);

  it("stops a chain of nested route blocks before the composed path grows without bound", async () => {
    const segment = '"/' + "a".repeat(40) + '"';
    const depth = 100;
    const source =
      "import io.ktor.server.routing.route\nimport io.ktor.server.routing.get\nimport io.ktor.server.routing.routing\n\nfun m() {\n    routing {\n" +
      `route(${segment}) {\n`.repeat(depth) +
      'get("/x") {\n}\n' +
      "}\n".repeat(depth) +
      "    }\n}\n";
    const response = await analyzeOne(source);
    expect(names(response, "Endpoint")).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("too long"))).toBe(true);
  }, 60_000);

  it("analyzes 100,000 sibling statements and a 100,000 long call chain in bounded time", async () => {
    const siblings = await timed(() => measureWork("kotlin", [{ path: "App.kt", content: functionWith(100_000, "        g()\n") }]));
    expect(["ready", "partial"]).toContain(siblings.value.response.status);
    const chain = await timed(() => measureWork("kotlin", [{ path: "App.kt", content: `class Big {\n    fun f() {\n        a${".m()".repeat(100_000)}\n    }\n}\n` }]));
    expect(["ready", "partial"]).toContain(chain.value.response.status);
    console.info(`kotlin limits: 100000 siblings in ${siblings.ms.toFixed(0)} ms, 100000 call chain in ${chain.ms.toFixed(0)} ms`);
    // The siblings cost one step each (61,045 measured); neither shape spends the work budget. The wall time is only a backstop for a loaded runner.
    for (const run of [siblings, chain]) expect(run.value.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(siblings.value.steps).toBeLessThan(GOLDEN_STEPS);
    expect(siblings.ms).toBeLessThan(30_000);
    expect(chain.ms).toBeLessThan(30_000);
  }, 120_000);
});

describe("production bundle", () => {
  it("ends 100,000 levels of nesting with one diagnostic per file and keeps the other files", async () => {
    for (const shape of NESTING_SHAPES) {
      const files = [
        { path: "Deep.kt", content: nestedSource("kotlin", shape, 100_000) },
        { path: "After.kt", content: "class After {\n    fun ok() {\n    }\n}\n" },
      ];
      const run = await runProduction(files, 120_000);
      expect(run.exitCode, `${shape}: ${run.stderr}`).toBe(0);
      const response = run.responses[0] as unknown as KotlinResponse;
      expect(names(response, "File"), shape).toEqual(["After.kt", "Deep.kt"]);
      expect(response.diagnostics.filter((entry) => entry.relativePath === "Deep.kt"), shape).toHaveLength(1);
      expect(response.status, shape).toBe("partial");
      expect(names(response, "Class"), shape).toContain("After");
    }
  }, 240_000);
});

describe("1 MB generated golden through the production bundle", () => {
  it("analyzes about 1 MB of Kotlin with the production V8 flags, the child under 300 MiB, and gives the same answer twice", async () => {
    const source = generatedProject(1_000_000);
    const bytes = Buffer.byteLength(source, "utf8");
    expect(bytes).toBeGreaterThanOrEqual(1_000_000);
    expect(bytes).toBeLessThan(1_100_000);
    const started = performance.now();
    const run = await runProduction([{ path: "Gen.kt", content: source }], 180_000, true);
    const wallMs = performance.now() - started;
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.responses).toHaveLength(1);
    const response = run.responses[0] as unknown as KotlinResponse;
    const maxRssKiB = Number(/test: maxrss (\d+)/u.exec(run.stderr)?.[1]);
    expect(Number.isFinite(maxRssKiB), run.stderr).toBe(true);
    const rssMiB = maxRssKiB / 1024;
    const responseMs = run.responseTimesMs[0] ?? wallMs;

    const nodeCounts: Record<string, number> = {};
    for (const entry of response.nodes) nodeCounts[entry.kind] = (nodeCounts[entry.kind] ?? 0) + 1;
    const edgeCounts: Record<string, number> = {};
    for (const entry of response.edges) edgeCounts[entry.kind] = (edgeCounts[entry.kind] ?? 0) + 1;
    console.info(
      `kotlin golden: ${String(bytes)} bytes, response in ${responseMs.toFixed(0)} ms (process ${wallMs.toFixed(0)} ms), peak child RSS ${rssMiB.toFixed(1)} MiB, ` +
        `status ${response.status}, nodes ${JSON.stringify(nodeCounts)}, edges ${JSON.stringify(edgeCounts)}, diagnostics ${String(response.diagnostics.length)}`,
    );

    expect(response.status).toBe("ready");
    expect(response.diagnostics).toEqual([]);
    // The parse alone peaks at about 116 MiB; the rest is the facts, the encoded 26 MB response and the young
    // generation of the heap. Without --max-semi-space-size the same run peaks at 384-398 MiB; with it, at about
    // 272 MiB (Windows, before the chunked response writer); with the writer and --optimize-for-size, 175 MiB on
    // Windows and 176-177 MiB on Linux.
    expect(rssMiB).toBeLessThan(300);
    expect(wallMs).toBeLessThan(60_000);
    for (const kind of ["TESTS", "ROUTES_TO", "INHERITS", "IMPLEMENTS", "CALLS", "CONTAINS"]) {
      expect(edgeLines(response, kind).length, kind).toBeGreaterThan(0);
    }
    expect(names(response, "Test").some((name) => name.includes("Spec0.adds"))).toBe(true);
    expect(names(response, "Endpoint")).toContain("GET /k/0");

    const again = await runProduction([{ path: "Gen.kt", content: source }], 180_000);
    expect(again.stdoutLines).toEqual(run.stdoutLines);
  }, 300_000);
});

describe("top-level declarations with annotation arguments (a quadratic shape of the pinned grammar)", () => {
  /** `count` declarations of the shape `@A(1) class C0`; the grammar parses them in time that grows with the square of `count`. */
  const hostileSource = (count: number): string => Array.from({ length: count }, (_, index) => `@A(1) class C${String(index)}\n`).join("");
  const NEIGHBOURS = [
    { path: "src/Before.kt", content: "class Before {\n    fun a() {\n        b()\n    }\n\n    fun b() {\n    }\n}\n" },
    { path: "src/After.kt", content: "class After {\n    fun ok() {\n    }\n}\n" },
  ];

  /** The request through the host adapter and the production bundle, the way the indexing service sends it. */
  async function analyzeWithHostile(count: number): Promise<{
    readonly wallMs: number;
    readonly timeoutMs: number;
    readonly result: Awaited<ReturnType<typeof analyzeTreeSitterWorkspace>>;
  }> {
    const files = [...NEIGHBOURS, { path: "src/Hostile.kt", content: hostileSource(count) }];
    const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0);
    const started = performance.now();
    const result = await analyzeTreeSitterWorkspace("kotlin", {
      workspaceId: "hostile",
      files,
      options: { workerPath: path.join(WORKER_DIST_DIR, "worker.mjs") },
    });
    return { wallMs: performance.now() - started, timeoutMs: requestTimeoutMs(bytes), result };
  }

  const classNames = (result: Awaited<ReturnType<typeof analyzeTreeSitterWorkspace>>): string[] =>
    result.nodes.filter((node) => node.kind === "Class").map((node) => node.qualifiedName);

  it("analyzes 2,000 of them among normal files inside the request time, and the other files keep their facts", async () => {
    const { wallMs, timeoutMs, result } = await analyzeWithHostile(2_000);
    console.info(`kotlin limits: 2000 annotated top-level declarations among normal files in ${wallMs.toFixed(0)} ms (request time ${String(timeoutMs)} ms)`);
    expect(result.workerAvailable, result.warnings.join("\n")).toBe(true);
    expect(wallMs).toBeLessThan(timeoutMs);
    expect(result.diagnostics).toEqual([]);
    const classes = classNames(result);
    expect(classes).toEqual(expect.arrayContaining(["Before", "After", "C0", "C1999"]));
    expect(result.edges.some((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === "Before.a" && edge.to.qualifiedName === "Before.b")).toBe(true);
  }, 120_000);

  // Measured on the development machine (through the production bundle, with one file of this shape
  // and two small ones): 4,000 declarations (71 KB) take 9.9 s, 6,000 (107 KB) take 20.3 s and
  // 8,000 (143 KB) take about 30 s. The parse tick budget does not see this: the parser makes about
  // 0.65 progress callbacks per declaration (one per 13 bytes, linear), far below the budget of
  // 10,000 + bytes / 16, while the time of each callback grows with the number of declarations. The
  // parse time budget of a file (5 s + bytes / 64 ms) ends it: 12,000 declarations (215 KB) would
  // take about a minute, and the budget for that size is 8.4 s.
  it("ends 12,000 of them in one file with PARSE_TIME_EXCEEDED, inside the request time, and the other files keep their facts", async () => {
    const { wallMs, timeoutMs, result } = await analyzeWithHostile(12_000);
    console.info(`kotlin limits: 12000 annotated top-level declarations among normal files in ${wallMs.toFixed(0)} ms (request time ${String(timeoutMs)} ms)`);
    expect(result.workerAvailable, result.warnings.join("\n")).toBe(true);
    expect(result.state).toBe("partial");
    expect(result.diagnostics.map((entry) => [entry.relativePath, entry.code])).toEqual([["src/Hostile.kt", "PARSE_TIME_EXCEEDED"]]);
    expect(wallMs).toBeLessThan(timeoutMs);
    const classes = classNames(result);
    expect(classes).toEqual(expect.arrayContaining(["Before", "After"]));
    expect(classes).not.toContain("C0");
    expect(result.nodes.some((node) => node.kind === "File" && node.relativePath === "src/Hostile.kt")).toBe(true);
    expect(result.edges.some((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === "Before.a" && edge.to.qualifiedName === "Before.b")).toBe(true);
  }, 120_000);

  it("answers before the host kills the worker when several such files outlast the request: the files finished by then keep their facts, the rest carry REQUEST_DEADLINE_EXCEEDED", async () => {
    // The request time is set to 12 s, so the worker may spend 7 s; its parse phase ends at half of that.
    const requestTimeout = 12_000;
    const files = [
      { path: "src/A.kt", content: NEIGHBOURS[0]?.content ?? "" },
      { path: "src/B-hostile.kt", content: hostileSource(12_000) },
      { path: "src/C-hostile.kt", content: hostileSource(12_000) },
      { path: "src/D.kt", content: NEIGHBOURS[1]?.content ?? "" },
    ];
    const started = performance.now();
    const result = await analyzeTreeSitterWorkspace("kotlin", {
      workspaceId: "deadline",
      files,
      options: { workerPath: path.join(WORKER_DIST_DIR, "worker.mjs"), requestTimeoutMs: requestTimeout },
    });
    const wallMs = performance.now() - started;
    console.info(`kotlin limits: two hostile files and two normal files, request time ${String(requestTimeout)} ms: answered in ${wallMs.toFixed(0)} ms`);
    expect(result.workerAvailable, result.warnings.join("\n")).toBe(true);
    expect(wallMs).toBeLessThan(requestTimeout);
    expect(result.state).toBe("partial");
    expect(result.diagnostics.map((entry) => [entry.relativePath, entry.code])).toEqual([
      ["src/B-hostile.kt", "REQUEST_DEADLINE_EXCEEDED"],
      ["src/C-hostile.kt", "REQUEST_DEADLINE_EXCEEDED"],
      ["src/D.kt", "REQUEST_DEADLINE_EXCEEDED"],
    ]);
    expect(classNames(result)).toEqual(["Before"]);
    expect(result.edges.some((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === "Before.a" && edge.to.qualifiedName === "Before.b")).toBe(true);
    expect(result.nodes.filter((node) => node.kind === "File").map((node) => node.relativePath)).toEqual([
      "src/A.kt",
      "src/B-hostile.kt",
      "src/C-hostile.kt",
      "src/D.kt",
    ]);
  }, 120_000);
});

describe("kotlin walks the input makes long: each shape is answered through the production command line, within the wall-time backstop", () => {
  // The classifiers of a file, the companion objects around a read and the classes around a call are walked for each call; every step is paid to one budget of the request, and a
  // shape that spends it is answered with heuristic calls and one diagnostic. The request is never an error.
  it.each([
    [2000, "split"],
    [8000, "split"],
    [4000, "inline"],
  ] as const)("%i functions each declare a class that one function reads as a type receiver (%s): the request is answered", async (count, form) => {
    const run = await runShape("kotlin", kotlinLocalClassReceivers(count, form), `local-classes-${String(count)}-${form}`);
    expectAnswered(run);
  }, 120_000);

  it.each([150, 201, 250, 300])("a nested object whose name is %i characters long: the call is proven and a name that is cut is announced", async (length) => {
    const run = await runShape("kotlin", kotlinNamedObject(`L${"b".repeat(length - 1)}`), `object-${String(length)}`);
    expectAnswered(run);
    expect(run.verified).toBe(1);
    expect(run.response.status).toBe(length > 200 ? "partial" : "ready");
  }, 120_000);

  it.each([450, 5000])("%i nested classes that each extend a class: no ADAPTER_INTERNAL status, the request is ready or partial", async (depth) => {
    const run = await runShape("kotlin", kotlinNestedExtends(depth), `nested-extends-${String(depth)}`);
    expectAnswered(run);
  }, 120_000);

  it.each([450, 5000])("%i nested member classes that each extend a class with the called member: the request is ready or partial", async (depth) => {
    const run = await runShape("kotlin", kotlinNestedMembers(depth), `nested-members-${String(depth)}`);
    expectAnswered(run);
  }, 120_000);

  it("thousands of classes read from the innermost of 100 nested classes: the request is answered", async () => {
    const run = await runShape("kotlin", kotlinDeepReads(100, 4000), "deep-reads");
    expectAnswered(run);
    expect(run.calls.length).toBe(4000);
  }, 120_000);
});

describe("kotlin thousands of classes that each declare and read a nested Builder", () => {
  it("2,000 classes that each declare a nested Builder and read it: every call is proven and the work budget is not spent", async () => {
    const run = await runShape("kotlin", kotlinBuilders(2000), "builders-2000");
    expectAnswered(run);
    expect(run.response.status).toBe("ready");
    expect(run.budgetDiagnostics).toBe(0);
    expect(run.verified).toBeGreaterThanOrEqual(2 * 2000);
  }, 120_000);
});

describe("kotlin comment markers inside one long raw string that the parser puts in the type of a receiver", () => {
  // The receiver of `f` is a type node (an annotated type in parentheses) whose text holds a raw string of `/*a` openers and no closer. The name of the receiver is a digest of that text
  // with the comments taken out. A pattern for block comments retried at every opener and took the square of the length: 2.7 s at 240 KB, 12 s at 480 KB and 45 s at 960 KB, while the work budget
  // could not stop it because the time was spent inside one step. The scan is linear, so four times the input takes about the same time (the parse dominates). The guard compares the two runs on
  // the same machine; the 30 s backstop only ends a hung run.
  const shape = (openers: number): string => {
    const wrap = (text: string): string => `${"(".repeat(10)}${text}${")".repeat(10)}`;
    const raw = `"""\n${"/*a".repeat(openers)}\n"""`;
    return `annotation class A(val v: String)\nfun ${wrap(`@A(${raw}) Unknown`)}.f() {}\nfun g() { f() }\n`;
  };

  it("analyzes 80 KB and 320 KB of it in about the same time, and does not spend the work budget", async () => {
    const small = await timed(() => measureWork("kotlin", [{ path: "App.kt", content: shape(26_000) }]));
    const large = await timed(() => measureWork("kotlin", [{ path: "App.kt", content: shape(104_000) }]));
    expect(["ready", "partial"]).toContain(large.value.response.status);
    expect(large.value.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(large.value.steps, `${String(small.value.steps)} steps, then ${String(large.value.steps)}`).toBeLessThanOrEqual(6 * small.value.steps + 16);
    expect(large.ms, `80 KB took ${small.ms.toFixed(0)} ms, 320 KB took ${large.ms.toFixed(0)} ms`).toBeLessThan(8 * Math.max(small.ms, 300));
    expect(large.ms).toBeLessThan(30_000);
  }, 180_000);
});
