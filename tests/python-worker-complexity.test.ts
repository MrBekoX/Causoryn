/**
 * Python worker cyclomatic complexity (WP9c, feature gap D20): the golden
 * fixture of tests/fixtures/python-complexity pins the expected integer of
 * every Function / Method / Test node; the bounds (iterative walk, work
 * budget, cap 100000) are proven on large generated bodies.
 *
 * The decision-point table is shared by every analyzer; the node contract is
 * documented in native/python-worker/PROTOCOL.md.
 * Processes run via spawnSync with a literal "python" executable, the
 * isolated interpreter flags and shell: false; source travels on stdin only.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DIR = join(REPO_ROOT, "native", "python-worker");
const WORKER_SCRIPT = join(WORKER_DIR, "worker.py");
const FIXTURE_DIR = join(REPO_ROOT, "tests", "fixtures", "python-complexity");

interface WorkerNode {
  kind: string;
  qualifiedName: string;
  relativePath?: string;
  attributes: Record<string, unknown>;
}

interface WorkerResponse {
  status: string;
  worker: { analyzerId: string; analyzerVersion: string };
  diagnostics: Array<{ code: string; message: string }>;
  nodes: WorkerNode[];
  evidence: Array<{ analyzerVersion: string }>;
}

interface SourceFile {
  path: string;
  content: string;
}

const pythonAvailable = spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!pythonAvailable) {
  console.error("[python-worker-complexity] python not found: complexity tests were not run (reported as not executed)");
}

function fixtureFiles(): SourceFile[] {
  return readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith(".py") && statSync(join(FIXTURE_DIR, name)).isFile())
    .sort()
    .map((name) => ({ path: name, content: readFileSync(join(FIXTURE_DIR, name), "utf8") }));
}

function analyze(files: SourceFile[]): WorkerResponse {
  const result = spawnSync("python", ["-I", "-B", "-X", "utf8", WORKER_SCRIPT], {
    input: `${JSON.stringify({ id: "complexity", type: "analyze", protocolVersion: "1", files })}\n`,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    shell: false,
    timeout: 120_000,
  });
  expect(result.status).toBe(0);
  const line = (typeof result.stdout === "string" ? result.stdout : "").split("\n").find((l) => l.trim().length > 0) ?? "";
  return JSON.parse(line) as WorkerResponse;
}

function nodeOf(response: WorkerResponse, qualifiedName: string): WorkerNode | undefined {
  return response.nodes.find((node) => node.qualifiedName === qualifiedName);
}

function cyclomaticOf(response: WorkerResponse, qualifiedName: string): unknown {
  return nodeOf(response, qualifiedName)?.attributes["cyclomatic"];
}

/** One module-level function whose body is `body` (already indented by 4). */
function singleFunction(body: string): SourceFile {
  return { path: "gen.py", content: `def target(a):\n${body}` };
}

describe.skipIf(!pythonAvailable)("python worker cyclomatic complexity (WP9c)", () => {
  const response = analyze(fixtureFiles());

  it("the analyzer version that enters the fingerprint is bumped to 0.2.0", () => {
    expect(response.worker).toEqual({ analyzerId: "python-worker", analyzerVersion: "0.2.0" });
    for (const item of response.evidence) {
      expect(item.analyzerVersion).toBe("0.2.0");
    }
  });

  describe("golden fixture: one function per decision-point row (spec section 2)", () => {
    const expected: Array<[string, string, number]> = [
      ["no decision point", "cases.plain", 1],
      ["if / elif (else adds nothing)", "cases.branches", 3],
      ["conditional expression", "cases.ternary", 2],
      ["for + while (else clauses add nothing)", "cases.loops", 3],
      ["async for + async comprehension", "cases.async_loops", 3],
      ["comprehension for clauses and if clauses", "cases.comprehensions", 8],
      ["case arms, guard, wildcard arm adds nothing", "cases.matches", 5],
      ["wildcard arm with a guard: guard only; capture arm counts", "cases.wildcard_guard", 3],
      ["each except handler (else / finally add nothing)", "cases.handlers", 3],
      ["and / or operators: values - 1 per BoolOp", "cases.booleans", 7],
      ["assert, with, try/finally, walrus, chained compare, plain lambda", "cases.not_counted", 1],
      ["method with a short-circuit condition", "cases.Service.run", 3],
      ["property getter + setter are one merged node: 1 + sum of D", "cases.Service.value", 3],
      ["abstract method whose body is `...` has a body", "cases.Service.abstract_stub", 1],
      ["docstring-only method has a body", "cases.Service.doc_only", 1],
      ["pass-only method has a body", "cases.Service.pass_only", 1],
      ["redefined function: both declarations, 1 + sum of D", "cases.redefined", 3],
    ];

    for (const [label, qualifiedName, value] of expected) {
      it(`${qualifiedName} = ${String(value)} (${label})`, () => {
        expect(cyclomaticOf(response, qualifiedName)).toBe(value);
      });
    }

    it("exactly the functions, methods and tests of the fixture carry the metric (no Class, File or Endpoint node)", () => {
      const carrying = response.nodes.filter((node) => "cyclomatic" in node.attributes);
      for (const node of carrying) {
        expect(["Function", "Method", "Test"]).toContain(node.kind);
      }
      expect(carrying.map((node) => node.qualifiedName).sort()).toEqual(
        [
          ...expected.map(([, qualifiedName]) => qualifiedName),
          "cases.outer",
          "cases.outer.inner",
          "cases.factory",
          "cases.factory.Local.method",
          "cases.decorated_nested",
          "cases.decorated_nested.inner",
          "cases.conditional_def",
          "test_sample.test_branches",
          "test_sample.test_loop_and_bool",
          "test_sample.CaseTests.test_try",
        ].sort(),
      );
      for (const node of response.nodes.filter((entry) => ["Class", "File"].includes(entry.kind))) {
        expect("cyclomatic" in node.attributes).toBe(false);
      }
    });
  });

  describe("nested constructs (spec section 3)", () => {
    it("a nested def that is a direct statement is its own Function node; the outer keeps its lambda", () => {
      expect(nodeOf(response, "cases.outer.inner")?.kind).toBe("Function");
      expect(cyclomaticOf(response, "cases.outer.inner")).toBe(3); // `x and flag` + `if`
      expect(cyclomaticOf(response, "cases.outer")).toBe(3); // `if` + the lambda's conditional expression (lambda is no node)
    });

    it("a class nested in a function: its method is a Method node, its class body belongs to no function", () => {
      expect(nodeOf(response, "cases.factory.Local")?.kind).toBe("Class");
      expect(nodeOf(response, "cases.factory.Local")?.attributes).toEqual({});
      expect(cyclomaticOf(response, "cases.factory.Local.method")).toBe(2);
      expect(cyclomaticOf(response, "cases.factory")).toBe(2); // only the final conditional expression
    });

    it("decorators and default values of a nested def are evaluated by the enclosing function", () => {
      expect(cyclomaticOf(response, "cases.decorated_nested.inner")).toBe(2); // its own conditional expression
      expect(cyclomaticOf(response, "cases.decorated_nested")).toBe(3); // decorator + default
    });

    it("a def declared under an `if` is no node: its decision points count toward the enclosing function", () => {
      expect(nodeOf(response, "cases.conditional_def.hidden")).toBeUndefined();
      expect(cyclomaticOf(response, "cases.conditional_def")).toBe(3);
    });
  });

  describe("Test nodes carry the metric next to their framework", () => {
    it("pytest function tests and unittest methods", () => {
      expect(nodeOf(response, "test_sample.test_branches")?.attributes).toEqual({ framework: "pytest", cyclomatic: 2 });
      expect(nodeOf(response, "test_sample.test_loop_and_bool")?.attributes).toEqual({ framework: "pytest", cyclomatic: 3 });
      expect(nodeOf(response, "test_sample.CaseTests.test_try")?.attributes).toEqual({ framework: "unittest", cyclomatic: 2 });
    });
  });

  it("two runs over the same files are byte-identical (determinism)", () => {
    expect(JSON.stringify(analyze(fixtureFiles()))).toBe(JSON.stringify(response));
  });

  describe("bounds (spec section 4)", () => {
    it("an elif chain deeper than the interpreter recursion limit is counted without recursion", () => {
      const chain = 2500;
      const body = `    if a:\n        pass\n${Array.from({ length: chain }, (_, i) => `    elif a == ${String(i)}:\n        pass\n`).join("")}`;
      const result = analyze([singleFunction(body)]);
      expect(cyclomaticOf(result, "gen.target")).toBe(chain + 2);
    }, 120_000);

    it("a flat boolean chain just below the cap is exact", () => {
      const result = analyze([singleFunction(`    return ${Array.from({ length: 99_999 }, () => "a").join(" and ")}\n`)]);
      expect(cyclomaticOf(result, "gen.target")).toBe(99_999);
    }, 120_000);

    it("a flat boolean chain above the cap is capped at 100000", () => {
      const result = analyze([singleFunction(`    return ${Array.from({ length: 150_000 }, () => "a").join(" or ")}\n`)]);
      expect(cyclomaticOf(result, "gen.target")).toBe(100_000);
      expect(result.diagnostics.filter((entry) => entry.code !== "ADAPTER_INTERNAL")).toEqual([]);
    }, 120_000);

    it("100001 sequential ifs are capped at 100000 without a new diagnostic", () => {
      const result = analyze([singleFunction("    if a: pass\n".repeat(100_001))]);
      expect(cyclomaticOf(result, "gen.target")).toBe(100_000);
      expect(result.status).toBe("ready");
      expect(result.diagnostics).toEqual([]);
    }, 120_000);

    it("the counting walk uses no recursion (a tiny recursion limit does not matter) and honours its work budget", () => {
      const script = [
        "import ast, sys",
        "sys.path.insert(0, sys.argv[1])",
        "from causoryn_pyworker.complexity import cyclomatic, MAX_CYCLOMATIC",
        "src = 'def f(a):\\n    if a:\\n        pass\\n' + ''.join('    elif a == %d:\\n        pass\\n' % i for i in range(1500))",
        "fn = ast.parse(src).body[0]",
        "sys.setrecursionlimit(60)",
        "print(cyclomatic(fn))",
        "print(cyclomatic(fn, work_budget=10))",
        "print(MAX_CYCLOMATIC)",
      ].join("\n");
      const result = spawnSync("python", ["-I", "-B", "-c", script, WORKER_DIR], { encoding: "utf8", shell: false, timeout: 60_000 });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout.trim().split(/\r?\n/)).toEqual(["1502", "100000", "100000"]);
    });
  });
});
