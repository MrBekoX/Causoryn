/**
 * Roslyn worker output bounds (security scan findings F9 and F29).
 *
 * The worker copies source-derived text (namespace prefixes, qualified names,
 * call texts) into nodes, keys, rationales and warnings. These tests prove that
 * a crafted .cs file cannot make one emitted string, the declaration walk or the
 * whole response grow without bound:
 * - every emitted name is capped at 1024 characters; a longer one keeps its
 *   first characters plus a `~<16 hex>` SHA-256 suffix, so distinct names stay
 *   distinct and the result is deterministic,
 * - the declaration walk stops at the traversal depth limit with one
 *   diagnostic per file,
 * - the response text has a total budget; reaching it truncates explicitly
 *   (RESPONSE_TRUNCATED, status "partial"), well below the adapter's default
 *   64M-character response cap.
 * Names at or below the cap are emitted unchanged (normal code is unaffected).
 *
 * Process safety: the worker runs as the literal `dotnet` executable with a
 * fixed argument array and shell:false; inputs only travel over stdin.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { buildRoslynWorkerBinary } from "./roslyn-worker-build.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DLL = join(REPO_ROOT, "native", "roslyn-worker", "bin", "Debug", "net10.0", "Causoryn.RoslynWorker.dll");

const MAX_NAME = 1024;
const CAPPED = /~[0-9a-f]{16}$/;
/** The adapter's default response cap (adapters/csharp-roslyn DEFAULT_RESPONSE_MAX_CHARS). */
const ADAPTER_RESPONSE_MAX_CHARS = 64 * 1024 * 1024;

interface NodeRef {
  kind: string;
  qualifiedName: string;
  relativePath?: string | null;
}

interface WorkerResponse {
  id: unknown;
  status: string;
  diagnostics?: Array<{ relativePath: string; code: string; message: string; line: number }>;
  nodes?: Array<NodeRef & { attributes: Record<string, unknown> }>;
  edges?: Array<{
    kind: string;
    from: NodeRef;
    to: NodeRef;
    resolution: string;
    evidence: Array<{ rationale: string }>;
    ambiguity?: { candidates: string[]; reason: string };
  }>;
  evidence?: Array<{ rationale: string }>;
  warnings?: string[];
  error?: { code: string; message: string };
}

const dotnetAvailable = spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!dotnetAvailable) {
  console.error("[roslyn-worker-limits] dotnet SDK not found: worker limit tests were not run (reported as not executed)");
}

/**
 * Runs the worker as if on a 2-processor machine. DOTNET_PROCESSOR_COUNT sizes
 * the .NET thread pool and Parallel.For, which Roslyn's parallel compile uses,
 * so the parallel compile uses the same number of threads on any machine. In this
 * setting, before the F29 thread-stack fix, each deep file used with it below
 * overflowed a pool thread when analyzed on its own (0xC00000FD on Windows).
 */
const TWO_PROCESSORS: Readonly<Record<string, string>> = { DOTNET_PROCESSOR_COUNT: "2" };

function analyzeRaw(
  id: string,
  files: ReadonlyArray<{ path: string; content: string }>,
  env?: Readonly<Record<string, string>>,
): string {
  const run = spawnSync("dotnet", ["exec", WORKER_DLL], {
    input: `${JSON.stringify({ id, type: "analyze", protocolVersion: "1", files })}\n`,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    shell: false,
    ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
  });
  if (run.status !== 0) {
    throw new Error(`worker exited with ${String(run.status)}: ${String(run.stderr).slice(-400)}`);
  }
  const line = String(run.stdout).split("\n").find((candidate) => candidate.trim().length > 0);
  if (line === undefined) throw new Error("worker wrote no response line");
  return line;
}

function analyze(
  id: string,
  files: ReadonlyArray<{ path: string; content: string }>,
  env?: Readonly<Record<string, string>>,
): WorkerResponse {
  return JSON.parse(analyzeRaw(id, files, env)) as WorkerResponse;
}

/** An ordinary file next to the deep ones: it must still be analyzed. */
const FLAT_FILE = { path: "Flat/Flat.cs", content: "namespace Flat { class Shallow { void M() { } } }\n" };

function depthLimitDiagnostics(response: WorkerResponse, relativePath: string): WorkerResponse["diagnostics"] {
  return (response.diagnostics ?? []).filter(
    (diag) => diag.relativePath === relativePath && diag.message.includes("declaration nesting depth exceeded the 1000 limit"),
  );
}

function allEmittedNames(response: WorkerResponse): string[] {
  return [
    ...(response.nodes ?? []).map((node) => node.qualifiedName),
    ...(response.edges ?? []).flatMap((edge) => [edge.from.qualifiedName, edge.to.qualifiedName]),
  ];
}

function longest(values: readonly string[]): number {
  return values.reduce((max, value) => Math.max(max, value.length), 0);
}

/** `count` dotted segments of `segmentLength` characters: no identifier exceeds the C# 512-character limit. */
function longNamespace(count: number, segmentLength: number): string {
  return Array.from({ length: count }, (_, index) => `S${String(index)}${"x".repeat(segmentLength - 1 - String(index).length)}`).join(".");
}

describe.skipIf(!dotnetAvailable)("roslyn-worker emitted text bounds (F9 / F29)", () => {
  beforeAll(() => {
    const build = buildRoslynWorkerBinary();
    if (build.status !== 0 || !existsSync(WORKER_DLL)) {
      throw new Error(`worker build failed (exit=${String(build.status)}): ${build.stdout.slice(-400)}`);
    }
  }, 300_000);

  it("F29: declarations nested deeper than the traversal limit are skipped with one diagnostic per file", () => {
    const depth = 1100;
    const content = `${"namespace a { ".repeat(depth)}class Deep { void M() { } }${" }".repeat(depth)}\n`;
    const response = analyze("nesting-depth", [{ path: "Deep/Nested.cs", content }]);
    expect(response.status).toBe("partial");
    const depthDiagnostics = (response.diagnostics ?? []).filter((diag) =>
      diag.message.includes("declaration nesting depth exceeded the 1000 limit"),
    );
    expect(depthDiagnostics).toHaveLength(1);
    expect(depthDiagnostics[0]?.relativePath).toBe("Deep/Nested.cs");
    expect(depthDiagnostics[0]?.code).toBe("ADAPTER_INTERNAL");
    expect((response.nodes ?? []).some((node) => node.qualifiedName.endsWith("Deep"))).toBe(false);
    expect(longest(allEmittedNames(response))).toBeLessThanOrEqual(MAX_NAME);
  }, 120_000);

  it("F29: a file whose declarations nest deeper than the limit, dotted namespace parts included, is removed before compiling", () => {
    // Roslyn builds and completes namespace and type declarations recursively
    // without a stack guard. Nested declarations and a dotted namespace name
    // (each part is a nested namespace symbol) both crashed the worker.
    const depth = 8000;
    const response = analyze(
      "declaration-depth",
      [
        { path: "Deep/Namespaces.cs", content: `${"namespace a { ".repeat(depth)}class Deep { }${" }".repeat(depth)}\n` },
        { path: "Deep/Dotted.cs", content: `namespace ${"a.".repeat(depth - 1)}a { class Deep { } }\n` },
        FLAT_FILE,
      ],
      TWO_PROCESSORS,
    );
    expect(response.status).toBe("partial");
    for (const relativePath of ["Deep/Namespaces.cs", "Deep/Dotted.cs"]) {
      const diagnostics = depthLimitDiagnostics(response, relativePath);
      expect(diagnostics, relativePath).toHaveLength(1);
      expect(diagnostics?.[0]?.code).toBe("ADAPTER_INTERNAL");
      expect(diagnostics?.[0]?.message).toContain("removed from the analysis set");
      expect((response.nodes ?? []).some((node) => node.relativePath === relativePath), relativePath).toBe(false);
    }
    expect((response.nodes ?? []).some((node) => node.qualifiedName === "Flat.Shallow")).toBe(true);
  }, 300_000);

  it("F29: the densest nesting the file size limit allows is removed before compiling", () => {
    // 222,222 nested classes fill the 2,000,000-byte file limit. Even on the
    // worker's 256 MB thread, Roslyn's declaration tree builder overflowed at
    // about 106,000 levels (a crash on the worker's own thread, not a pool one).
    const depth = 222_222;
    const content = `${"class a{".repeat(depth)}${"}".repeat(depth)}\n`;
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(2_000_000);
    const response = analyze("densest-nesting", [{ path: "Deep/Classes.cs", content }, FLAT_FILE]);
    expect(response.status).toBe("partial");
    expect(depthLimitDiagnostics(response, "Deep/Classes.cs")).toHaveLength(1);
    expect((response.nodes ?? []).some((node) => node.relativePath === "Deep/Classes.cs")).toBe(false);
    expect((response.nodes ?? []).some((node) => node.qualifiedName === "Flat.Shallow")).toBe(true);
  }, 300_000);

  it("F29: deep expressions and type arguments are compiled in parallel without a crash", () => {
    // Roslyn compiles in parallel on .NET thread-pool threads, and some of its
    // recursion has no stack guard. With the default pool stack (1.5 MB on
    // Windows and macOS), 8,000 chained calls, 1,000 nested lambdas and 8,000
    // nested generic type arguments each overflowed a pool thread (first
    // crashes measured at about 3,000, 216 and 768 levels); pool threads now
    // get the worker's 256 MB stack. The lambdas stay at 1,000 because binding
    // them takes super-linear time: 8,000 took over 200 s. Their declarations
    // are shallow, so they stay in the analysis set.
    const deep = 8000;
    const lambdas = 1000;
    const response = analyze(
      "parallel-depth",
      [
        { path: "Deep/Chain.cs", content: `class Chain { Chain a() => this; void M() { this${".a()".repeat(deep)}; } }\n` },
        { path: "Deep/Lambda.cs", content: `class Lambda { System.Func<int> F = ${"() => ".repeat(lambdas)}1; }\n` },
        { path: "Deep/Generic.cs", content: `class G<T> { } class Generic { ${"G<".repeat(deep)}int${">".repeat(deep)} F; }\n` },
        FLAT_FILE,
      ],
      TWO_PROCESSORS,
    );
    const classes = (response.nodes ?? []).filter((node) => node.kind === "Class").map((node) => node.qualifiedName);
    expect(classes).toEqual(expect.arrayContaining(["Chain", "Lambda", "Generic", "Flat.Shallow"]));
  }, 300_000);

  it("F29: a long namespace prefix is shared by nested declarations as one bounded, distinct name each", () => {
    const content = [
      `namespace ${"N".repeat(100_000)} {`,
      `${"namespace a { ".repeat(300)}class Inner { void M() { } }${" }".repeat(300)}`,
      "class Outer { void M() { } }",
      "}",
      "",
    ].join("\n");
    const raw = analyzeRaw("long-prefix", [{ path: "Long/Prefix.cs", content }]);
    expect(analyzeRaw("long-prefix", [{ path: "Long/Prefix.cs", content }])).toBe(raw);
    const response = JSON.parse(raw) as WorkerResponse;
    const classes = (response.nodes ?? []).filter((node) => node.kind === "Class");
    const methods = (response.nodes ?? []).filter((node) => node.kind === "Method");
    expect(classes).toHaveLength(2);
    expect(methods).toHaveLength(2);
    for (const node of [...classes, ...methods]) {
      expect(node.qualifiedName.length).toBeLessThanOrEqual(MAX_NAME);
      expect(node.qualifiedName).toMatch(CAPPED);
      expect(node.qualifiedName.startsWith("NNNN")).toBe(true);
    }
    expect(new Set(classes.map((node) => node.qualifiedName)).size).toBe(2);
    expect(new Set(methods.map((node) => node.qualifiedName)).size).toBe(2);
    expect(longest(allEmittedNames(response))).toBeLessThanOrEqual(MAX_NAME);
    expect(longest((response.evidence ?? []).map((e) => e.rationale))).toBeLessThanOrEqual(3 * MAX_NAME);
  }, 120_000);

  it("F9: members of a type inside a long namespace get bounded names and rationales", () => {
    const ns = longNamespace(40, 400);
    const content = [
      `namespace ${ns};`,
      "public class Holder",
      "{",
      "    public Holder() { }",
      "    public int Value { get; set; }",
      "    public void First() { }",
      "    public void Second() { }",
      `    public void ${"L".repeat(3000)}() { }`,
      "}",
      "",
    ].join("\n");
    const response = analyze("long-members", [{ path: "Long/Members.cs", content }]);
    const members = (response.nodes ?? []).filter((node) => node.kind === "Method");
    expect(members).toHaveLength(5);
    expect(new Set(members.map((node) => node.qualifiedName)).size).toBe(5);
    for (const node of members) {
      expect(node.qualifiedName.length).toBe(MAX_NAME);
      expect(node.qualifiedName).toMatch(CAPPED);
    }
    const contains = (response.edges ?? []).filter((edge) => edge.kind === "CONTAINS" && edge.to.kind === "Method");
    expect(contains).toHaveLength(5);
    for (const edge of response.edges ?? []) {
      for (const evidence of edge.evidence) expect(evidence.rationale.length).toBeLessThanOrEqual(3 * MAX_NAME);
    }
    expect(longest(allEmittedNames(response))).toBeLessThanOrEqual(MAX_NAME);
  }, 120_000);

  it("F9: names at the cap are emitted unchanged; one character more is capped", () => {
    const atCap = `${"a".repeat(MAX_NAME - "N.".length)}`;
    const content = [`namespace N { class ${atCap} { } }`, `namespace N { class ${atCap}b { } }`, ""].join("\n");
    const response = analyze("cap-boundary", [{ path: "Cap/Boundary.cs", content }]);
    const names = (response.nodes ?? []).filter((node) => node.kind === "Class").map((node) => node.qualifiedName).sort();
    expect(names).toHaveLength(2);
    expect(names).toContain(`N.${atCap}`);
    const capped = names.find((name) => name !== `N.${atCap}`) ?? "";
    expect(capped.length).toBe(MAX_NAME);
    expect(capped).toMatch(CAPPED);
    expect(capped.startsWith(`N.${atCap.slice(0, MAX_NAME - 2 - 17)}`)).toBe(true);
  }, 120_000);

  it("F9: unresolved fluent call chains emit bounded call texts, rationales and warnings", () => {
    const chain = `missing${".Next(arg)".repeat(400)}`;
    const content = ["class Chains", "{", "    void Run(int arg)", "    {", `        ${chain};`, "    }", "}", ""].join("\n");
    const response = analyze("call-chain", [{ path: "Chains/Chain.cs", content }]);
    const externals = (response.nodes ?? []).filter((node) => node.kind === "UnknownExternal");
    expect(externals.length).toBeGreaterThan(100);
    expect(longest(externals.map((node) => node.qualifiedName))).toBeLessThanOrEqual(MAX_NAME);
    expect(externals.some((node) => CAPPED.test(node.qualifiedName))).toBe(true);
    expect(longest(allEmittedNames(response))).toBeLessThanOrEqual(MAX_NAME);
    expect(longest((response.evidence ?? []).map((e) => e.rationale))).toBeLessThanOrEqual(3 * MAX_NAME);
    expect(longest(response.warnings ?? [])).toBeLessThanOrEqual(MAX_NAME + 256);
  }, 120_000);

  it("F9: an ambiguous call lists a bounded number of bounded candidates and says how many were left out", () => {
    const count = 100;
    const ns = longNamespace(4, 400);
    const content = [
      `namespace ${ns};`,
      ...Array.from({ length: count }, (_, index) => `class A${String(index)} { }`),
      "class Host",
      "{",
      ...Array.from({ length: count }, (_, index) => `    static void M(A${String(index)} a) { }`),
      "    void Run() { M(null); }",
      "}",
      "",
    ].join("\n");
    const response = analyze("ambiguity", [{ path: "Amb/Amb.cs", content }]);
    const ambiguous = (response.edges ?? []).find((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined);
    expect(ambiguous?.resolution).toBe("unresolved");
    expect(ambiguous?.ambiguity?.candidates).toHaveLength(64);
    expect(longest(ambiguous?.ambiguity?.candidates ?? [])).toBeLessThanOrEqual(MAX_NAME);
    expect(ambiguous?.ambiguity?.reason).toContain("first 64 of 100 candidates");
  }, 120_000);

  it("F9: the response size budget truncates explicitly instead of growing with the input", () => {
    const methods = Array.from({ length: 20_000 }, (_, index) => `    public void m${String(index).padStart(5, "0")}() { }`);
    const content = [`namespace ${longNamespace(2, 500)};`, "public class Wide", "{", ...methods, "}", ""].join("\n");
    const raw = analyzeRaw("text-budget", [{ path: "Wide/Wide.cs", content }]);
    expect(raw.length).toBeLessThan(ADAPTER_RESPONSE_MAX_CHARS);
    const response = JSON.parse(raw) as WorkerResponse;
    expect(response.status).toBe("partial");
    const truncated = (response.diagnostics ?? []).find((diag) => diag.code === "RESPONSE_TRUNCATED");
    expect(truncated?.message).toContain("response size budget");
    const nodes = response.nodes ?? [];
    expect(nodes.length).toBeGreaterThan(1000);
    expect(nodes.length).toBeLessThan(20_000);
    expectNoDanglingEdges(response);
  }, 300_000);

  // Round 2: the budget is the SERIALIZED response size (field names, kinds, spans,
  // source hashes and escaping included), so a truncated response stays below the
  // adapter's 64M-character line cap for short and medium names as well.
  it.each([
    ["short names", "Short", 45_000],
    ["medium (~100-character) names", longNamespace(2, 45), 30_000],
  ])("F9: with %s a truncated response still fits the adapter's response cap", (_label, ns, count) => {
    const methods = Array.from({ length: count }, (_, index) => {
      const name = `m${String(index).padStart(5, "0")}`;
      const next = `m${String(index + 1).padStart(5, "0")}`;
      return index + 1 < count ? `    public void ${name}() { ${next}(); }` : `    public void ${name}() { }`;
    });
    const content = [`namespace ${ns};`, "public class Chain", "{", ...methods, "}", ""].join("\n");
    const raw = analyzeRaw(`size-budget-${String(count)}`, [{ path: "Chain/Chain.cs", content }]);
    expect(raw.length).toBeLessThan(ADAPTER_RESPONSE_MAX_CHARS);
    const response = JSON.parse(raw) as WorkerResponse;
    expect(response.status).toBe("partial");
    expect((response.diagnostics ?? []).some((diag) => diag.code === "RESPONSE_TRUNCATED")).toBe(true);
    expect((response.nodes ?? []).length).toBeGreaterThan(1000);
    expectNoDanglingEdges(response);
  }, 600_000);

  // K-036 emission priority: IMPORTS is the last phase, so a response that runs out of
  // budget loses the new file-level IMPORTS edges before any CALLS edge, node or
  // CONTAINS edge, and the cut is announced after the last phase.
  it("F9/K-036: when the response budget runs out, CALLS keep their budget and the cut IMPORTS are announced", () => {
    const count = 45_000;
    const methods = Array.from({ length: count }, (_, index) => {
      const name = `m${String(index).padStart(5, "0")}`;
      const next = `m${String(index + 1).padStart(5, "0")}`;
      return index + 1 < count ? `    public void ${name}() { ${next}(); }` : `    public void ${name}() { }`;
    });
    const files = [
      { path: "A/Other.cs", content: "namespace A;\n\npublic class Other { public void Run() { } }\n" },
      { path: "A/Small.cs", content: "namespace A;\n\npublic class Small { public void M() { new Other().Run(); } }\n" },
      { path: "Z/Chain.cs", content: ["namespace Short;", "public class Chain", "{", ...methods, "}", ""].join("\n") },
    ];
    const raw = analyzeRaw("budget-priority", files);
    expect(raw.length).toBeLessThan(ADAPTER_RESPONSE_MAX_CHARS);
    const response = JSON.parse(raw) as WorkerResponse;
    expect(response.status).toBe("partial");
    const truncated = (response.diagnostics ?? []).find((diag) => diag.code === "RESPONSE_TRUNCATED");
    expect(truncated?.message).toContain("response size budget");
    const edges = response.edges ?? [];
    // The file processed before the budget ran out kept its CALLS edge ...
    expect(edges.some((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === "A.Small.M" && edge.to.qualifiedName === "A.Other")).toBe(true);
    expect(edges.filter((edge) => edge.kind === "CALLS").length).toBeGreaterThan(1000);
    // ... and no IMPORTS edge displaced any of them: the phase that runs last is skipped.
    expect(edges.filter((edge) => edge.kind === "IMPORTS")).toEqual([]);
    expectNoDanglingEdges(response);
  }, 600_000);

  it("F9: compiler diagnostics and unresolved-call warnings are part of the response size budget", () => {
    const calls = Array.from({ length: 60_000 }, (_, index) => `        u${String(index).padStart(5, "0")}();`);
    const content = ["class Unresolved", "{", "    void Run()", "    {", ...calls, "    }", "}", ""].join("\n");
    const raw = analyzeRaw("size-budget-unresolved", [{ path: "Bad/Unresolved.cs", content }]);
    expect(raw.length).toBeLessThan(ADAPTER_RESPONSE_MAX_CHARS);
    const response = JSON.parse(raw) as WorkerResponse;
    expect(response.status).toBe("partial");
    expect((response.diagnostics ?? []).some((diag) => diag.code === "RESPONSE_TRUNCATED")).toBe(true);
    expect((response.diagnostics ?? []).some((diag) => diag.code === "CS0103")).toBe(true);
    expectNoDanglingEdges(response);
  }, 600_000);
});

function expectNoDanglingEdges(response: WorkerResponse): void {
  const key = (node: NodeRef): string => `${node.kind}\u001f${node.qualifiedName}\u001f${node.relativePath ?? ""}`;
  const emitted = new Set((response.nodes ?? []).map(key));
  for (const edge of response.edges ?? []) {
    expect(emitted.has(key(edge.from))).toBe(true);
    expect(emitted.has(key(edge.to))).toBe(true);
  }
}
