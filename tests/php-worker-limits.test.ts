/**
 * Hostile and large input for the PHP analyzer, through the built production worker started with
 * the production command line: very deep nesting, very long chains, 100,000 siblings and calls,
 * a 1 MB single line, and a 1 MB generated workload whose time and peak memory are measured and
 * printed. Every source is generated in memory; nothing here is committed as a megabyte file.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUDGET_DIAGNOSTIC } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import { MAX_CYCLOMATIC, MAX_WALK_DEPTH } from "../adapters/jvm-php/src/worker/limits.js";
import { NESTING_SHAPES, nestedSource, singleLineComment, singleLineExpression, smallSource } from "./fixtures/tree-sitter/hostile-corpus.js";
import { buildGolden } from "./fixtures/php/golden.js";
import { analyzePhp } from "./fixtures/php/harness.js";
import { phpClassChain, phpEveryTraitDeclares, phpNestedAnonymous, phpTraitChain, phpTraitGraph } from "./fixtures/tree-sitter/budget-shapes.js";
import { expectAnswered, runShape } from "./fixtures/tree-sitter/shape-run.js";
import { WORKER_DIST_DIR, requestLine, runWorkerProcess } from "./helpers/tree-sitter-worker-process.js";

interface Response {
  readonly id: string;
  readonly status: string;
  readonly nodes: { kind: string; qualifiedName: string; attributes: Record<string, unknown> }[];
  readonly edges: { kind: string; resolution: string; from: { qualifiedName: string }; to: { qualifiedName: string } }[];
  readonly diagnostics: { relativePath: string; code: string; message: string }[];
  readonly warnings: string[];
}

const HERE = path.dirname(fileURLToPath(import.meta.url));

async function analyze(files: readonly { path: string; content: string }[], timeoutMs = 180_000): Promise<{ response: Response; stderr: string; exitCode: number | null }> {
  const run = await runWorkerProcess({ bundle: "production", language: "php", input: [requestLine("l", "php", files)], timeoutMs });
  expect(run.responses).toHaveLength(1);
  return { response: run.responses[0] as unknown as Response, stderr: run.stderr, exitCode: run.exitCode };
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
}

describe("php hostile input", () => {
  it("survives nesting 100,000 levels deep: one ADAPTER_INTERNAL per file, linear time, no crash", async () => {
    const requests: string[] = [requestLine("small", "php", [{ path: "small.php", content: smallSource("php") }])];
    for (const shape of NESTING_SHAPES) {
      requests.push(requestLine(`control-${shape}`, "php", [{ path: "control.php", content: nestedSource("php", shape, 10_000) }]));
    }
    for (const shape of NESTING_SHAPES) {
      requests.push(requestLine(`deep-${shape}`, "php", [{ path: "deep.php", content: nestedSource("php", shape, 100_000) }]));
    }
    const run = await runWorkerProcess({ bundle: "production", language: "php", input: requests, timeoutMs: 180_000 });
    expect(run.exitCode).toBe(0);
    expect(run.responses).toHaveLength(requests.length);
    const durations = run.responseTimesMs.map((time, index) => time - (run.responseTimesMs[index - 1] ?? 0));
    const small = durations[0] ?? 0;
    const responses = run.responses as unknown as Response[];
    for (const [index, shape] of NESTING_SHAPES.entries()) {
      const deep = responses[1 + NESTING_SHAPES.length + index] as Response;
      expect(deep.id).toBe(`deep-${shape}`);
      expect(deep.status, `deep ${shape}`).toBe("partial");
      expect(deep.diagnostics, `deep ${shape}`).toEqual([
        expect.objectContaining({ relativePath: "deep.php", code: "ADAPTER_INTERNAL", message: expect.stringContaining(String(MAX_WALK_DEPTH)) }),
      ]);
      const controlMs = Math.max((durations[1 + index] ?? 0) - small, 20);
      const deepMs = (durations[1 + NESTING_SHAPES.length + index] ?? 0) - small;
      expect(deepMs, `deep ${shape} took ${deepMs.toFixed(0)} ms, control ${controlMs.toFixed(0)} ms`).toBeLessThan(8 * 10 * controlMs + 4_000);
    }
  }, 240_000);

  it("reads 100,000 sibling statements and 100,000 calls in linear time and caps the complexity", async () => {
    const siblings = (name: string, count: number): string =>
      ["<?php", `function ${name}($a) {`, ...Array.from({ length: count }, () => "if ($a) {}"), "}", ""].join("\n");
    const calls = (name: string, target: string, count: number): string =>
      ["<?php", `function ${target}() {}`, `function ${name}() {`, ...Array.from({ length: count }, () => `${target}();`), "}", ""].join("\n");
    const files = [
      { path: "siblings-small.php", content: siblings("siblings_small", 10_000) },
      { path: "siblings-large.php", content: siblings("siblings_large", 100_000) },
      { path: "calls-small.php", content: calls("calls_small", "t_small", 10_000) },
      { path: "calls-large.php", content: calls("calls_large", "t_large", 100_000) },
    ];
    const started = process.hrtime.bigint();
    const { response } = await analyze(files);
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    expect(response.status).toBe("ready");
    const value = (name: string): unknown => response.nodes.find((node) => node.kind === "Function" && node.qualifiedName === name)?.attributes["cyclomatic"];
    expect(value("siblings_small")).toBe(10_001);
    expect(value("siblings_large")).toBe(MAX_CYCLOMATIC);
    // Repeated calls of one target give one edge each way; the 100,000 call sites do not become 100,000 edges.
    const callEdges = response.edges.filter((edge) => edge.kind === "CALLS");
    expect(callEdges.map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`).sort()).toEqual([
      "calls_large -> t_large",
      "calls_small -> t_small",
    ]);
    // Repeats of one call beyond the bound are dropped, and the file says so once.
    expect(response.warnings.filter((warning) => warning.includes("repeat more than 64 times"))).toHaveLength(2);
    expect(seconds, `took ${seconds.toFixed(1)} s`).toBeLessThan(60);
  }, 240_000);

  it("follows a chain of 5,000 route calls and ignores a chain that is longer than the bound", async () => {
    const longTail = "->name('n')".repeat(5_000);
    const longPrefix = "->prefix('p')".repeat(5_000);
    const content = [
      "<?php",
      "use Illuminate\\Support\\Facades\\Route;",
      `Route::get('/tail', 'App\\\\C@m')${longTail};`,
      `Route::get('/start', 'App\\\\C@m');`,
      `Route::prefix('a')${longPrefix}->get('/deep', 'App\\\\C@m');`,
      "",
    ].join("\n");
    const { response, exitCode } = await analyze([{ path: "routes.php", content }]);
    expect(exitCode).toBe(0);
    expect(["ready", "partial"]).toContain(response.status);
    const endpoints = response.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName);
    expect(endpoints).toContain("GET /tail");
    expect(endpoints).toContain("GET /start");
    // 5,000 prefix links are far beyond the 32 links a chain is followed: the route is not recognized, nothing blows up.
    expect(endpoints).not.toContain("GET /deep");
  }, 240_000);

  it("handles a 1 MB single-line expression and a 1 MB single-line comment", async () => {
    const expression = singleLineExpression("php", 1_000_000);
    const comment = singleLineComment("php", 1_000_000);
    const run = await runWorkerProcess({
      bundle: "production",
      language: "php",
      input: [
        requestLine("expression", "php", [{ path: "e.php", content: expression }]),
        requestLine("comment", "php", [{ path: "c.php", content: comment }]),
        requestLine("after", "php", [{ path: "s.php", content: smallSource("php") }]),
      ],
      timeoutMs: 180_000,
    });
    expect(run.exitCode).toBe(0);
    const [first, second, after] = run.responses as unknown as Response[];
    expect(["ready", "partial"]).toContain(first?.status);
    expect(second?.status).toBe("ready");
    expect(after?.status).toBe("ready");
    expect(run.stdoutLines.every((line) => line.startsWith("{"))).toBe(true);
  }, 240_000);

  it("keeps the warnings of one file bounded", async () => {
    const lines = Array.from({ length: 5_000 }, (_, index) => `Route::get($path${index}, 'A@b');`).join("\n");
    const { response } = await analyze([{ path: "routes.php", content: `<?php\nuse Illuminate\\Support\\Facades\\Route;\n${lines}\n` }]);
    expect(response.status).toBe("ready");
    expect(response.warnings.length).toBeLessThanOrEqual(250);
  }, 120_000);
});

/** Measured values of the golden run, printed so the numbers appear in the test output. */
interface GoldenRun {
  readonly seconds: number;
  readonly maxRssMiB: number;
  readonly response: Response;
}

function runGolden(requestJson: string): Promise<GoldenRun> {
  const bundle = path.join(WORKER_DIST_DIR, "worker.mjs");
  const driver = path.join(HERE, "fixtures", "php", "rss-driver.mjs");
  const args = [
    "--max-semi-space-size=8",
    "--max-old-space-size=1024",
    "--optimize-for-size",
    "--permission",
    `--allow-fs-read=${WORKER_DIST_DIR}`,
    `--allow-fs-read=${path.dirname(driver)}`,
    driver,
    bundle,
  ];
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const child = spawn(process.execPath, args, { shell: false, windowsHide: true, cwd: WORKER_DIST_DIR, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("golden run timed out"));
    }, 120_000);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      const stderr = Buffer.concat(err).toString("utf8");
      const match = /MAX_RSS_KB=(\d+)/u.exec(stderr);
      const lines = Buffer.concat(out).toString("utf8").split("\n").filter((line) => line !== "");
      if (match === null || lines.length !== 1) {
        reject(new Error(`golden run produced ${lines.length} response lines; stderr: ${stderr.slice(0, 500)}`));
        return;
      }
      resolve({ seconds, maxRssMiB: Number(match[1]) / 1024, response: JSON.parse(lines[0] as string) as Response });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(requestJson);
  });
}

describe("php golden workload (1 MB)", () => {
  const files = buildGolden(1_000_000);
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0);

  it("is about 1 MB of generated source", () => {
    expect(bytes).toBeGreaterThanOrEqual(1_000_000);
    expect(bytes).toBeLessThan(1_030_000);
  });

  it("analyzes within the wall-time backstop and 450 MiB of peak memory, with pinned fact counts", async () => {
    const run = await runGolden(requestLine("golden", "php", files));
    const { response } = run;
    const nodeKinds = countBy(response.nodes, (node) => node.kind);
    const edgeKinds = countBy(response.edges, (edge) => `${edge.kind} ${edge.resolution}`);
    console.log(
      `php golden: ${files.length} files, ${bytes} bytes, ${run.seconds.toFixed(2)} s, peak RSS ${run.maxRssMiB.toFixed(0)} MiB\n` +
        `nodes ${JSON.stringify(nodeKinds)}\nedges ${JSON.stringify(edgeKinds)}`,
    );
    expect(response.status).toBe("ready");
    expect(response.diagnostics).toEqual([]);
    expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(30);
    expect(run.maxRssMiB, `peak RSS ${run.maxRssMiB.toFixed(0)} MiB`).toBeLessThan(450);
    // The worker places the routes of the `routes/web<N>.php` files under the loader of the workload (`bootstrap/app.php`), once every file is read. 553 endpoints, 462 with a handler: the
    // other 91 are arrow-function closures (90 `/mod<N>/closure` routes and one `/admin/panel` route: the last of the nine files replaces the others, as the router does).
    expect(nodeKinds).toEqual({
      Class: 658,
      Endpoint: 553,
      File: 292,
      Function: 94,
      Interface: 188,
      Method: 2444,
      Test: 658,
      UnknownExternal: 15,
    });
    expect(edgeKinds).toEqual({
      // 94 abstract Base$i::describe() -> $this->name() calls overridden by Service$i::name() are virtual dispatch (heuristic, GAP-03B).
      "CALLS heuristic": 2350,
      "CALLS unresolved": 1410,
      "CALLS verified": 4699,
      "CONTAINS verified": 4042,
      "IMPLEMENTS heuristic": 94,
      "IMPLEMENTS verified": 188,
      "IMPORTS heuristic": 386,
      "IMPORTS verified": 277,
      "INHERITS heuristic": 94,
      "INHERITS verified": 94,
      "ROUTES_TO verified": 462,
      "TESTS verified": 1786,
    });
  }, 180_000);

  it("gives the same counts in this process, where the analyzer runs once as in production", async () => {
    const response = await analyzePhp(files);
    expect(countBy(response.nodes, (node) => node.kind)).toMatchObject({ Endpoint: 553 });
    expect(countBy(response.edges, (edge) => `${edge.kind} ${edge.resolution}`)).toMatchObject({ "ROUTES_TO verified": 462 });
  }, 180_000);
});

describe("php interleaved use statements (250 KB)", () => {
  // One file whose `use` statements are interleaved with the functions that use them: each call is bound with the `use` statements written
  // before it, and the number of distinct tables a file needs is the number of its calls, so a design that builds a table per
  // position grows with the square of the file (round 10, finding 17: 5,000 pairs, 260 KB, exhausted the 1 GB heap of the worker).
  const PAIRS = 5000;
  const BS = String.fromCharCode(92);
  const library = `<?php\nnamespace Lib;\n${Array.from({ length: PAIRS }, (_, i) => `class B${String(i)} { public static function m() {} }\n`).join("")}`;
  const app = `<?php\nnamespace App;\n${Array.from({ length: PAIRS }, (_, i) => `use Lib${BS}B${String(i)}; function f${String(i)}() { return B${String(i)}::m(); }\n`).join("")}`;

  it("is about 250 KB of source, well under the file limit", () => {
    expect(Buffer.byteLength(app, "utf8")).toBeGreaterThan(240_000);
    expect(Buffer.byteLength(app, "utf8")).toBeLessThan(300_000);
  });

  it("is analyzed in linear time and memory under the production heap limit, every call bound to its own import", async () => {
    const run = await runGolden(requestLine("interleaved", "php", [{ path: "src/Lib.php", content: library }, { path: "src/App.php", content: app }]));
    process.stderr.write(`interleaved use statements: ${String(PAIRS)} pairs, ${run.seconds.toFixed(2)} s, peak RSS ${run.maxRssMiB.toFixed(0)} MiB\n`);
    expect(run.response.status).toBe("ready");
    const calls = run.response.edges.filter((edge) => edge.kind === "CALLS");
    expect(calls).toHaveLength(PAIRS);
    expect(calls.every((edge) => edge.resolution === "verified")).toBe(true);
    const numberOf = (name: string, pattern: RegExp): string | undefined => pattern.exec(name)?.[1];
    expect(calls.every((edge) => numberOf(edge.from.qualifiedName, /(\d+)$/u) === numberOf(edge.to.qualifiedName, /B(\d+)\.m$/u))).toBe(true);
    // A table per position is 5,000 x 5,000 steps, far over the budget of 1,000,000; the shared table costs 20,000 steps (measured).
    expect(run.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(30);
    expect(run.maxRssMiB, `peak RSS ${run.maxRssMiB.toFixed(0)} MiB`).toBeLessThan(450);
  }, 180_000);
});

describe("php trait with many users and many called names (38 KB)", () => {
  // The answer for a name asks which classes run the trait method, and the cost of the question for one name must not grow with the users of the trait times
  // the traits it uses: 1,000 classes, a trait that uses 200 traits, 300 names called in one method took 26 s when every name walked the whole closure of every user.
  const USERS = 1000;
  const NAMES = 300;
  const source = [
    "<?php",
    ...Array.from({ length: 200 }, (_, at) => `trait U${String(at)} {}`),
    `trait T { use ${Array.from({ length: 200 }, (_, at) => `U${String(at)}`).join(", ")};`,
    ...Array.from({ length: NAMES }, (_, at) => `  public function a${String(at)}() {}`),
    `  public function go() { ${Array.from({ length: NAMES }, (_, at) => `$this->a${String(at)}();`).join(" ")} } }`,
    ...Array.from({ length: USERS }, (_, at) => `class C${String(at)} { use T; }`),
    "",
  ].join("\n");

  it("is about 38 KB of source, well under the file limit", () => {
    expect(Buffer.byteLength(source, "utf8")).toBeGreaterThan(35_000);
    expect(Buffer.byteLength(source, "utf8")).toBeLessThan(45_000);
  });

  it("proves every call of the trait without spending the work budget, within the wall-time backstop", async () => {
    const started = performance.now();
    const { response } = await analyze([{ path: "src/a.php", content: source }], 120_000);
    const seconds = (performance.now() - started) / 1000;
    process.stderr.write(`php trait users: ${String(USERS)} users, ${String(NAMES)} names, ${seconds.toFixed(2)} s\n`);
    expect(response.status).toBe("ready");
    const calls = response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === "T.go");
    expect(calls).toHaveLength(NAMES);
    expect(calls.every((edge) => edge.resolution === "verified")).toBe(true);
    // Every name walking the whole closure of every user is 300 x 1,000 x 200 steps, far over the budget; the shared walk costs 3,304 steps (measured).
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(seconds, `took ${seconds.toFixed(2)} s`).toBeLessThan(30);
  }, 180_000);
});

describe("php traits that each declare the name they call (607 KB and 530 KB)", () => {
  // The answer for a name asks which classes run the trait method, and that must cost the classes that use the trait, not every type of the request that declares the name:
  // 8,000 traits that each declare `m` and call `$this->m()` took 54 s when each trait walked all 8,000 declarers (quadratic), against 2 s when the declarers of a name are read once.
  const TRAITS = 8000;
  const PAIRS = 4000;
  const alone = ["<?php", ...Array.from({ length: TRAITS }, (_, at) => `trait T${String(at)} { public function m() {} public function go() { $this->m(); } }`), ""].join("\n");
  const paired = ["<?php", ...Array.from({ length: PAIRS }, (_, at) => `trait T${String(at)} { public function label() { return 'x'; } public function show() { return $this->label(); } } class C${String(at)} { use T${String(at)}; }`), ""].join("\n");

  it("are about 607 KB and 530 KB of source, under the file limit", () => {
    expect(Buffer.byteLength(alone, "utf8")).toBeGreaterThan(600_000);
    expect(Buffer.byteLength(alone, "utf8")).toBeLessThan(620_000);
    expect(Buffer.byteLength(paired, "utf8")).toBeGreaterThan(520_000);
    expect(Buffer.byteLength(paired, "utf8")).toBeLessThan(540_000);
  });

  it("8,000 traits without users: every call is proven and the work budget is not spent (the quadratic walk took 43 s and 31 s)", async () => {
    const started = performance.now();
    const { response } = await analyze([{ path: "src/a.php", content: alone }], 120_000);
    const seconds = (performance.now() - started) / 1000;
    process.stderr.write(`php traits without users: ${String(TRAITS)} traits, ${seconds.toFixed(2)} s\n`);
    expect(response.status).toBe("ready");
    const calls = response.edges.filter((edge) => edge.kind === "CALLS");
    expect(calls).toHaveLength(TRAITS);
    expect(calls.every((edge) => edge.resolution === "verified")).toBe(true);
    // Each trait walking all 8,000 declarers is 64 million steps, far over the budget of 1,000,000 (the answer would be `partial` with heuristic calls); the shared walk costs 72,000 steps (measured).
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(seconds, `took ${seconds.toFixed(2)} s`).toBeLessThan(30);
  }, 180_000);

  it("4,000 traits with one user each: every call is proven and the work budget is not spent (the quadratic walk took 8 s at 3,000 and 31 s at 6,000)", async () => {
    const started = performance.now();
    const { response } = await analyze([{ path: "src/a.php", content: paired }], 120_000);
    const seconds = (performance.now() - started) / 1000;
    process.stderr.write(`php traits with one user: ${String(PAIRS)} traits, ${seconds.toFixed(2)} s\n`);
    expect(response.status).toBe("ready");
    const calls = response.edges.filter((edge) => edge.kind === "CALLS");
    expect(calls).toHaveLength(PAIRS);
    expect(calls.every((edge) => edge.resolution === "verified")).toBe(true);
    // 4,000 traits that each walk 4,000 declarers are 16 million steps, far over the budget; the shared walk costs 64,000 steps (measured).
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(seconds, `took ${seconds.toFixed(2)} s`).toBeLessThan(30);
  }, 180_000);
});

describe("php trait users and parent:: lookups of the reviewers' shapes (312 KB, 278 KB and 618 KB)", () => {
  // The answer for a name asks which classes run a trait method, and the memory of that answer must not grow with the names times the users: a trait of 3,000 methods
  // used by 4,000 classes, with one other class that declares the same 3,000 names, kept a map of every user for every name and exhausted the 1 GB heap of the worker.
  // A `parent::` lookup reads the trait graph of the parent chain, which does not depend on the name: it is read once per class, not once per name.
  const names = Array.from({ length: 3000 }, (_, at) => `m${String(at)}`);
  const users = 4000;
  const shared = [
    "<?php",
    `trait T {${names.map((name) => ` public function ${name}() { $this->${name}(); }`).join("")} }`,
    ...Array.from({ length: users }, (_, at) => `class C${String(at)} { use T; }`),
    `class X {${names.map((name) => ` public function ${name}() {}`).join("")} }`,
    "",
  ].join("\n");
  const wide = 256;
  const deep = 16;
  const parentNames = Array.from({ length: 4000 }, (_, at) => `m${String(at)}`);
  const parented = [
    "<?php",
    ...Array.from({ length: wide }, (_, at) => `trait T${String(at)} { use ${Array.from({ length: deep }, (_unused, inner) => `U${String(at)}_${String(inner)}`).join(", ")}; }`),
    ...Array.from({ length: wide }, (_, at) => Array.from({ length: deep }, (_unused, inner) => `trait U${String(at)}_${String(inner)} {}`).join(" ")),
    `class B { use ${Array.from({ length: wide }, (_, at) => `T${String(at)}`).join(", ")};${parentNames.map((name) => ` public function ${name}() {}`).join("")} }`,
    `class C extends B { public function g() {${parentNames.map((name) => ` parent::${name}();`).join("")} } }`,
    "",
  ].join("\n");
  // Names that a trait and two other traits declare, 300 classes that use the first trait through lists of 22 traits of their own, and 3,000 classes that use each of the others:
  // the question of every name costs about 6,000 steps whichever side it is asked from, so the shared budget of the request runs out after about 3,300 of the 3,500 names.
  const budgetNames = Array.from({ length: 3500 }, (_, at) => `m${String(at)}`);
  const budgeted = [
    "<?php",
    `trait T {${budgetNames.map((name) => ` public function ${name}() { $this->${name}(); }`).join("")} }`,
    ...["Y1", "Y2"].map((trait) => `trait ${trait} {${budgetNames.map((name) => ` public function ${name}() {}`).join("")} }`),
    ...Array.from({ length: 300 }, (_, at) => `${Array.from({ length: 20 }, (_unused, inner) => `trait S${String(at)}_${String(inner)} {}`).join(" ")} class C${String(at)} { use T, ${Array.from({ length: 20 }, (_unused, inner) => `S${String(at)}_${String(inner)}`).join(", ")}; }`),
    ...Array.from({ length: 3000 }, (_, at) => `class D${String(at)} { use Y1; } class E${String(at)} { use Y2; }`),
    "",
  ].join("\n");

  it("are about 312 KB, 278 KB and 618 KB of source, under the file limit", () => {
    expect(Buffer.byteLength(shared, "utf8")).toBeGreaterThan(300_000);
    expect(Buffer.byteLength(shared, "utf8")).toBeLessThan(330_000);
    expect(Buffer.byteLength(parented, "utf8")).toBeGreaterThan(270_000);
    expect(Buffer.byteLength(parented, "utf8")).toBeLessThan(310_000);
    expect(Buffer.byteLength(budgeted, "utf8")).toBeGreaterThan(600_000);
    expect(Buffer.byteLength(budgeted, "utf8")).toBeLessThan(650_000);
  });

  it("3,000 names, 4,000 users and a class that declares the same names: every call is proven, under the 1 GB heap, without spending the work budget", async () => {
    const run = await runGolden(requestLine("shared", "php", [{ path: "src/a.php", content: shared }]));
    process.stderr.write(`php trait users x names: 3000 names, ${String(users)} users, ${run.seconds.toFixed(2)} s, peak RSS ${run.maxRssMiB.toFixed(0)} MiB\n`);
    expect(run.response.status).toBe("ready");
    const calls = run.response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName.startsWith("T."));
    expect(calls).toHaveLength(3000);
    expect(calls.every((edge) => edge.resolution === "verified")).toBe(true);
    // A map of every user for every name is 3,000 x 4,000 steps, far over the budget; the shared answer costs 24,003 steps (measured).
    expect(run.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(30);
    expect(run.maxRssMiB, `peak RSS ${run.maxRssMiB.toFixed(0)} MiB`).toBeLessThan(700);
  }, 180_000);

  it("4,000 distinct names called with parent:: over 4,352 traits: the graph is read once and the work budget is not spent (it took 19 s)", async () => {
    const run = await runGolden(requestLine("parented", "php", [{ path: "src/a.php", content: parented }]));
    process.stderr.write(`php parent:: names x traits: 4000 names, ${String(wide * (deep + 1))} traits, ${run.seconds.toFixed(2)} s, peak RSS ${run.maxRssMiB.toFixed(0)} MiB\n`);
    expect(run.response.status).toBe("ready");
    expect(run.response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === "C.g")).toHaveLength(4000);
    // The graph read once for each of the 4,000 names is 4,000 x 4,352 steps, far over the budget; reading it once costs 62,213 steps (measured).
    expect(run.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(30);
    expect(run.maxRssMiB, `peak RSS ${run.maxRssMiB.toFixed(0)} MiB`).toBeLessThan(700);
  }, 180_000);

  it("the work budget: when the steps of the request are spent, the names still asked are unknown, not proven, in bounded time", async () => {
    const run = await runGolden(requestLine("budgeted", "php", [{ path: "src/a.php", content: budgeted }]));
    process.stderr.write(`php trait work budget: 3500 names, 300 distinct users, ${run.seconds.toFixed(2)} s, peak RSS ${run.maxRssMiB.toFixed(0)} MiB\n`);
    // The trait questions pay to the one budget of the request: when it runs out the request is `partial`, with one diagnostic that says so.
    expect(run.response.status).toBe("partial");
    expect(run.response.diagnostics.filter((entry) => entry.message === BUDGET_DIAGNOSTIC && entry.relativePath === "")).toHaveLength(1);
    const calls = run.response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName.startsWith("T."));
    expect(calls).toHaveLength(3500);
    const proven = calls.filter((edge) => edge.resolution === "verified").length;
    expect(proven, `${String(proven)} of 3500 calls were proven`).toBeGreaterThan(0);
    expect(proven, `${String(proven)} of 3500 calls were proven`).toBeLessThan(3500);
    expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(30);
    expect(run.maxRssMiB, `peak RSS ${run.maxRssMiB.toFixed(0)} MiB`).toBeLessThan(700);
  }, 180_000);
});

describe("php thousands of subclasses that add a trait or an interface of their own to a class with a large trait graph (750 to 870 KB)", () => {
  // The same 8,448 traits are used by one class, and 8,000 subclasses of it each use a trait of their own, implement an interface, or both, and call a method that the class
  // declares. The graph of a subclass is its own type in front of the graphs of its supertypes, each kept once, so the cost does not grow with the size of the parent's graph
  // for each subclass (the shape with a trait took 181 s). The calls are not proven: the graph is larger than the scan that proves a call reads.
  const wide = 256;
  const deep = 32;
  const subclasses = 8000;
  const source = (clause: string, body: string): string => {
    const lines = ["<?php", "trait X {}", "interface I {}"];
    for (let at = 0; at < wide; at += 1) {
      lines.push(`trait T${String(at)} { use ${Array.from({ length: deep }, (_unused, inner) => `U${String(at)}_${String(inner)}`).join(", ")}; }`);
      for (let inner = 0; inner < deep; inner += 1) lines.push(`trait U${String(at)}_${String(inner)} {}`);
    }
    lines.push(`class B { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")}; public function m() {} }`);
    for (let at = 0; at < subclasses; at += 1) lines.push(`class C${String(at)} extends B${clause} { ${body}public function g() { $this->m(); } }`);
    return `${lines.join("\n")}\n`;
  };

  it.each([
    { label: "use a trait", clause: "", body: "use X; " },
    { label: "implement an interface", clause: " implements I", body: "" },
    { label: "use a trait and implement an interface", clause: " implements I", body: "use X; " },
  ])("subclasses that $label: the work budget is not spent, and no call is proven", async ({ label, clause, body }) => {
    const content = source(clause, body);
    expect(content.length).toBeGreaterThan(650_000);
    expect(content.length).toBeLessThan(900_000);
    const run = await runGolden(requestLine(`subclasses-extra-${label.replace(/ /gu, "-")}`, "php", [{ path: "src/a.php", content }]));
    process.stderr.write(`php 8000 subclasses that ${label}: ${run.seconds.toFixed(2)} s, peak RSS ${run.maxRssMiB.toFixed(0)} MiB
`);
    expect(["ready", "partial"]).toContain(run.response.status);
    const calls = run.response.edges.filter((edge) => edge.kind === "CALLS" && /^C\d+\.g$/u.test(edge.from.qualifiedName));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((edge) => edge.resolution === "verified")).toHaveLength(0);
    // The graph of each subclass is its own type in front of the graphs of its supertypes, each kept once: 98,888 to 146,891 steps (measured); a graph collected again for each of the 8,000 subclasses is 8,000 x 8,448 steps.
    expect(run.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(30);
    expect(run.maxRssMiB, `peak RSS ${run.maxRssMiB.toFixed(0)} MiB`).toBeLessThan(700);
  }, 240_000);
});

describe("php thousands of subclasses of a class that uses a large trait graph (702 KB)", () => {
  // 256 traits that each use 32 traits (8,448 traits) are used by one class, and 8,000 subclasses of it each call a method that the class declares. The graph of each subclass is
  // the graph of its one parent: it is built once, not once per subclass (it took 205 s and 857 MB for `$this->`; `parent::` was 80 s and 420 MB).
  const wide = 256;
  const deep = 32;
  const subclasses = 8000;
  const source = (call: string): string => {
    const lines = ["<?php"];
    for (let at = 0; at < wide; at += 1) {
      lines.push(`trait T${String(at)} { use ${Array.from({ length: deep }, (_unused, inner) => `U${String(at)}_${String(inner)}`).join(", ")}; }`);
      for (let inner = 0; inner < deep; inner += 1) lines.push(`trait U${String(at)}_${String(inner)} {}`);
    }
    lines.push(`class B { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")}; public function m() {} }`);
    for (let at = 0; at < subclasses; at += 1) lines.push(`class C${String(at)} extends B { public function g() { ${call} } }`);
    return `${lines.join("\n")}\n`;
  };

  it.each([
    ["$this->m();", "this"],
    ["self::m();", "self"],
    ["parent::m();", "parent"],
  ])("%s from each of 8,000 subclasses: the work budget is not spent, and no call is proven (the graph is not read to its end)", async (call, label) => {
    const content = source(call);
    expect(content.length).toBeGreaterThan(650_000);
    expect(content.length).toBeLessThan(750_000);
    const run = await runGolden(requestLine(`subclasses-${label}`, "php", [{ path: "src/a.php", content }]));
    process.stderr.write(`php ${label} calls from ${String(subclasses)} subclasses of a class with ${String(wide * (deep + 1))} traits: ${run.seconds.toFixed(2)} s, peak RSS ${run.maxRssMiB.toFixed(0)} MiB\n`);
    // The response of 8,448 traits and 8,000 classes is larger than the response budget, so it ends in a notice (`partial`), as it did before; what is emitted is read.
    expect(["ready", "partial"]).toContain(run.response.status);
    const calls = run.response.edges.filter((edge) => edge.kind === "CALLS" && /^C\d+\.g$/u.test(edge.from.qualifiedName));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((edge) => edge.resolution === "verified")).toHaveLength(0);
    // The graph of a subclass is the graph of its one parent, built once: 98,888 steps (measured); built for each of the 8,000 subclasses it is 8,000 x 8,448 steps.
    expect(run.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), "the work budget was spent").toBe(false);
    expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(30);
    expect(run.maxRssMiB, `peak RSS ${run.maxRssMiB.toFixed(0)} MiB`).toBeLessThan(700);
  }, 240_000);
});

describe("php walks the input makes long: each shape is answered through the production command line, within the wall-time backstop", () => {
  // The lookup of a method in the traits and the parents of a class walks a graph that the input controls, for each subclass that calls it. The graph is built once, and the
  // steps of each walk are paid to one budget of the request: a call whose walk was cut is heuristic, never verified. The request is never an error.
  it.each([
    { label: "an unknown method", call: "$this->z()", expectVerified: 0 },
    { label: "an unknown method, subclasses that use a trait", call: "$this->z()", extra: "use X; ", expectVerified: 0 },
    { label: "a method of the last trait of the graph", call: "$this->m()", deepMethod: true, expectVerified: 0 },
  ])("1500 subclasses of a class with a graph of 4,352 traits call $label", async ({ label, call, extra, deepMethod, expectVerified }) => {
    const run = await runShape("php", phpTraitGraph(256, 16, 1500, { call, ...(extra === undefined ? {} : { extra }), ...(deepMethod === true ? { deepMethod } : {}) }), label.replace(/[^a-z]+/gu, "-"));
    expectAnswered(run);
    expect(run.calls.length).toBeGreaterThan(0);
    expect(run.verified).toBe(expectVerified);
  }, 120_000);

  it.each(["$this->m()", "parent::m()"])("1500 classes that extend a subclass of the class with the graph call %s of the parent: the request is answered", async (call) => {
    const run = await runShape("php", phpTraitGraph(256, 16, 1500, { call, parentMethod: true, twoLevels: true }), `two-levels-${call.replace(/[^a-z]+/gu, "-")}`);
    expectAnswered(run);
    expect(run.calls.length).toBeGreaterThan(0);
    expect(run.verified).toBe(0);
  }, 120_000);

  it.each([450, 5000])("a chain of %i classes that each extend the one before: the request is answered", async (length) => {
    const run = await runShape("php", phpClassChain(length), `class-chain-${String(length)}`);
    expectAnswered(run);
  }, 120_000);

  it.each([450, 5000])("a chain of %i traits that each use the one before: the request is answered", async (length) => {
    const run = await runShape("php", phpTraitChain(length), `trait-chain-${String(length)}`);
    expectAnswered(run);
  }, 120_000);

  it.each([450, 5000])("%i anonymous classes nested, each extends a class: the request is ready or partial", async (depth) => {
    const run = await runShape("php", phpNestedAnonymous(depth), `anonymous-${String(depth)}`);
    expectAnswered(run);
  }, 120_000);
});

describe("php every trait declares the method that thousands of subclasses call (331 KB and 656 KB)", () => {
  // 256 traits that each use 16 or 32 traits, every one of them and the class declaring `m`, and thousands of subclasses that call `$this->m()`: the declarations of the name that the
  // graph holds were collected again for every subclass (35 s and 115 s). They are kept once for the graph and each subclass adds its own, so the shape is answered in seconds. The
  // larger shape takes about 3.4 s on the production command line started by hand and about twice that in this harness (parsing and emitting 12,000 declarations is most of it). The
  // counted steps are the guard (48,918 and 95,782 measured, no budget diagnostic); the wall time is a backstop of five times the time on a development machine, at least 30 s.
  it.each([
    [16, 2000, 30],
    [32, 4000, 60],
  ] as const)("256 traits of %i traits each, %i subclasses: every call is capped as several and none is left out, within %i s", async (deep, subclasses, limit) => {
    const run = await runShape("php", phpEveryTraitDeclares(256, deep, subclasses), `every-trait-declares-${String(deep)}`);
    expect(run.response.error, JSON.stringify(run.response.error)).toBeUndefined();
    expect(run.response.status).toBe("ready");
    expect(run.budgetDiagnostics).toBe(0);
    expect(run.calls).toHaveLength(subclasses);
    expect(run.calls.every((edge) => edge.resolution === "heuristic" && edge.to.qualifiedName === "B.m")).toBe(true);
    expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(limit);
  }, 120_000);
});

describe("php names that a request checks for existence and files that it includes, past the caps that the reader keeps (one file with more than 1,024 checks, one with more than 2,048 includes)", () => {
  const callsOf = (response: Response): string[] =>
    response.edges
      .filter((edge) => edge.kind === "CALLS" && !edge.to.qualifiedName.startsWith("$"))
      .map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`)
      .sort();

  /** `count` classes in one file, a file that checks `checks` of their names, and a function that calls the first and the last class. */
  const checkedRequest = (count: number, checks: number): { path: string; content: string }[] => [
    { path: "src/classes.php", content: `<?php\n${Array.from({ length: count }, (_unused, at) => `class Chk_${String(at)} { public static function id() { return ${String(at)}; } }`).join("\n")}\n` },
    { path: "src/guards.php", content: `<?php\n${Array.from({ length: checks }, (_unused, at) => `if (! class_exists('Chk_${String(at)}', false)) { $unused = ${String(at)}; }`).join("\n")}\n` },
    { path: "src/use.php", content: `<?php\nfunction use_chk() { return Chk_0::id() . Chk_${String(count - 1)}::id(); }\n` },
  ];

  it("a file that checks as many names as it keeps leaves a class that it does not name proven", async () => {
    const { response } = await analyze(checkedRequest(1100, 1000));
    expect(callsOf(response)).toEqual(["use_chk -> Chk_0.id heuristic", "use_chk -> Chk_1099.id verified"]);
    expect(response.warnings.filter((warning) => warning.includes("checked for existence"))).toEqual([]);
  }, 120_000);

  it("a file that checks more names than it keeps says so, and every class of the request is capped, the names it kept and the names it dropped", async () => {
    const { response } = await analyze(checkedRequest(1100, 1100));
    expect(callsOf(response)).toEqual(["use_chk -> Chk_0.id heuristic", "use_chk -> Chk_1099.id heuristic"]);
    expect(response.warnings.some((warning) => warning.startsWith("src/guards.php") && warning.includes("1024 names are checked for existence"))).toBe(true);
  }, 120_000);

  /** A file that includes `count` files under a guard each (the first one holds the class `Inc_0`), a file that no include names, and a function that calls both. */
  const includingRequest = (count: number): { path: string; content: string }[] => [
    { path: "src/load.php", content: `<?php\n${Array.from({ length: count }, (_unused, at) => `if (! defined('INC_${String(at)}')) { require __DIR__ . '/lib/l${String(at)}.php'; }`).join("\n")}\n` },
    ...Array.from({ length: count }, (_unused, at) => ({ path: `src/lib/l${String(at)}.php`, content: `<?php\nclass Inc_${String(at)} { public static function id() { return ${String(at)}; } }\n` })),
    { path: "src/plain.php", content: "<?php\nclass Plain_Inc { public static function id() { return 1; } }\n" },
    { path: "src/use.php", content: `<?php\nfunction use_inc() { return Inc_${String(count - 1)}::id() . Plain_Inc::id(); }\n` },
  ];

  it("a file whose includes are all kept caps the files they name and leaves the file that nothing includes proven", async () => {
    const { response } = await analyze(includingRequest(2000));
    expect(callsOf(response)).toEqual(["use_inc -> Inc_1999.id heuristic", "use_inc -> Plain_Inc.id verified"]);
    expect(response.warnings.filter((warning) => warning.includes("include statements"))).toEqual([]);
  }, 120_000);

  it("a file with more include statements than it keeps says so, and no file of the request is read as an entry point any more", async () => {
    const { response } = await analyze(includingRequest(2100));
    expect(callsOf(response)).toEqual(["use_inc -> Inc_2099.id heuristic", "use_inc -> Plain_Inc.id heuristic"]);
    expect(response.warnings.some((warning) => warning.startsWith("src/load.php") && warning.includes("more than 2048 include statements"))).toBe(true);
  }, 120_000);
});
