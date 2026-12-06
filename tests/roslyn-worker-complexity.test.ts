/**
 * Roslyn worker cyclomatic complexity (WP9c, feature gap D20): the golden
 * fixture of tests/fixtures/csharp-complexity pins the expected integer of
 * every Function / Method / Test node, a body-less declaration carries no key,
 * and the bounds (iterative walk, cap 100000) are proven on large generated
 * bodies.
 *
 * The decision-point table is shared by every analyzer; the node contract is
 * documented in native/roslyn-worker/PROTOCOL.md.
 * Processes run via spawnSync with a literal "dotnet" executable, an argument
 * array and shell: false; the DLL path is a repo-constant.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildRoslynWorkerBinary } from "./roslyn-worker-build.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DLL = join(REPO_ROOT, "native", "roslyn-worker", "bin", "Debug", "net10.0", "Causoryn.RoslynWorker.dll");
const FIXTURE_DIR = join(REPO_ROOT, "tests", "fixtures", "csharp-complexity");

interface WorkerNode {
  kind: string;
  qualifiedName: string;
  relativePath?: string | null;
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

const dotnetAvailable = spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!dotnetAvailable) {
  console.error("[roslyn-worker-complexity] dotnet SDK not found: complexity tests were not run (reported as not executed)");
} else {
  const build = buildRoslynWorkerBinary();
  if (build.status !== 0 || !existsSync(WORKER_DLL)) {
    throw new Error(
      `worker build failed (exit=${String(build.status)}); complexity tests are not run against a stale binary` +
        (build.stdout ? ` [stdout]: ${build.stdout.slice(-400)}` : ""),
    );
  }
}

function fixtureFiles(): SourceFile[] {
  return readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith(".cs"))
    .sort()
    .map((name) => ({ path: name, content: readFileSync(join(FIXTURE_DIR, name), "utf8") }));
}

function analyze(files: SourceFile[]): WorkerResponse {
  const result = spawnSync("dotnet", ["exec", WORKER_DLL], {
    input: `${JSON.stringify({ id: "complexity", type: "analyze", protocolVersion: "1", files })}\n`,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    shell: false,
    timeout: 240_000,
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

/** One method whose body is `body` (a block's statements). */
function singleMethod(body: string): SourceFile {
  return { path: "Gen.cs", content: `public class Gen\n{\n    public bool Target(bool a)\n    {\n${body}\n    }\n}\n` };
}

describe.skipIf(!dotnetAvailable)("roslyn worker cyclomatic complexity (WP9c)", () => {
  const response = analyze(fixtureFiles());

  it("the analyzer version that enters the fingerprint is bumped to 0.2.0", () => {
    expect(response.worker).toEqual({ analyzerId: "roslyn-worker", analyzerVersion: "0.2.0" });
    for (const item of response.evidence) {
      expect(item.analyzerVersion).toBe("0.2.0");
    }
  });

  describe("golden fixture: one member per decision-point row (spec section 2)", () => {
    const expected: Array<[string, string, number]> = [
      ["constructor with an if", "Acme.Cases.Cases.constructor", 2],
      ["expression-bodied property with ?:", "Acme.Cases.Cases.Computed", 2],
      ["property accessors: get if, set if + &&", "Acme.Cases.Cases.Guarded", 4],
      ["expression-bodied method, no decision point", "Acme.Cases.Cases.Plain", 1],
      ["if / else if (else adds nothing)", "Acme.Cases.Cases.Branches", 3],
      ["conditional expression", "Acme.Cases.Cases.Ternary", 2],
      ["for, foreach, foreach deconstruction, while, do", "Acme.Cases.Cases.Loops", 6],
      ["case labels each count, default adds nothing", "Acme.Cases.Cases.SwitchStatement", 4],
      ["pattern labels, when clauses, discard label with a when", "Acme.Cases.Cases.PatternSwitch", 5],
      ["`case _:` adds nothing", "Acme.Cases.Cases.DiscardLabel", 2],
      ["switch expression arms, when, discard arms, `or` pattern", "Acme.Cases.Cases.SwitchExpression", 6],
      ["each catch and each catch filter (finally adds nothing)", "Acme.Cases.Cases.Handlers", 5],
      ["&& and || operators", "Acme.Cases.Cases.Booleans", 4],
      ["?. ?? ??= is-or patterns try/finally using lock add nothing", "Acme.Cases.Cases.NotCounted", 1],
      ["overloads are one merged node: 1 + sum of D", "Acme.Cases.Overloads.Pick", 4],
      ["partial method: the declaring part has no body, the implementing part is counted", "Acme.Cases.Parted.Hook", 2],
    ];

    for (const [label, qualifiedName, value] of expected) {
      it(`${qualifiedName} = ${String(value)} (${label})`, () => {
        expect(cyclomaticOf(response, qualifiedName)).toBe(value);
      });
    }

    it("declarations without a body carry no cyclomatic key (never 0)", () => {
      const bodyless = [
        "Acme.Cases.Cases.Count", // auto-property
        "Acme.Cases.Cases.Seeded", // auto-property: the initializer is outside every body
        "Acme.Cases.IShape.Area",
        "Acme.Cases.IShape.Perimeter",
        "Acme.Cases.Base.Abstract",
        "Acme.Cases.Base.AbstractProperty",
        "Acme.Cases.Base.External",
        "Acme.Cases.Parted.OnlyDeclared", // partial declaration without an implementation in the set
      ];
      for (const name of bodyless) {
        const node = nodeOf(response, name);
        expect(node, name).toBeDefined();
        expect(node?.attributes, name).toEqual({});
      }
    });

    it("exactly the bodied functions, methods and tests of the fixture carry the metric", () => {
      const carrying = response.nodes.filter((node) => "cyclomatic" in node.attributes);
      for (const node of carrying) {
        expect(["Function", "Method", "Test"]).toContain(node.kind);
      }
      expect(carrying.map((node) => node.qualifiedName).sort()).toEqual(
        [
          ...expected.map(([, qualifiedName]) => qualifiedName),
          "Acme.Cases.Cases.Host",
          "Acme.Cases.Cases.Helper",
          "Program.Twice",
          "Acme.Tests.CasesTests.Adds",
        ].sort(),
      );
      for (const node of response.nodes.filter((entry) => !["Function", "Method", "Test"].includes(entry.kind))) {
        expect("cyclomatic" in node.attributes).toBe(false);
      }
    });
  });

  describe("nested constructs (spec section 3)", () => {
    it("a called local function is its own Function node; the host keeps lambdas and uncalled local functions", () => {
      expect(nodeOf(response, "Acme.Cases.Cases.Helper")?.kind).toBe("Function");
      expect(cyclomaticOf(response, "Acme.Cases.Cases.Helper")).toBe(3); // `x > 0 && flag` + `if`
      // foreach + if + (flag ? 1 : 0) + lambda ?: + the never-called local function's ?:
      expect(cyclomaticOf(response, "Acme.Cases.Cases.Host")).toBe(6);
      expect(nodeOf(response, "Acme.Cases.Cases.Unused")).toBeUndefined();
    });

    it("a local function of top-level statements is a Function node; the statements themselves belong to no node", () => {
      expect(nodeOf(response, "Program.Twice")?.kind).toBe("Function");
      expect(cyclomaticOf(response, "Program.Twice")).toBe(2);
    });
  });

  describe("Test nodes carry the metric next to their framework", () => {
    it("an xUnit [Fact]", () => {
      expect(nodeOf(response, "Acme.Tests.CasesTests.Adds")?.kind).toBe("Test");
      expect(nodeOf(response, "Acme.Tests.CasesTests.Adds")?.attributes).toEqual({ framework: "xunit", cyclomatic: 3 });
    });
  });

  it("two runs over the same files are byte-identical (determinism)", () => {
    expect(JSON.stringify(analyze(fixtureFiles()))).toBe(JSON.stringify(response));
  }, 120_000);

  describe("one node, several bodies (spec section 1)", () => {
    // Local functions are keyed `<Type>.<name>` without their host method, so same-named local functions
    // of different methods share a node by naming only: the value is the MAX of their own 1 + D, never
    // the sum. Overloads of one method are one unit: 1 + sum of D.
    const localsSource: SourceFile = {
      path: "Locals.cs",
      content: [
        "namespace N;",
        "public class A",
        "{",
        "    public int M1(int x)",
        "    {",
        "        int Outer(int v) { if (v > 0) { return 1; } return 0; }",
        "        return Outer(x);",
        "    }",
        "    public int M2(int x)",
        "    {",
        "        int Outer(int v) { if (v > 0) { } if (v > 1) { } if (v > 2) { } return v; }",
        "        return Outer(x);",
        "    }",
        "    public int M3(int x)",
        "    {",
        "        int Outer(int v) { if (v > 0) { } if (v > 1) { } return v; }",
        "        return Outer(x);",
        "    }",
        "    public int Solo(int x)",
        "    {",
        "        int Once(int v) { if (v > 0) { } if (v > 1) { } return v; }",
        "        return Once(x);",
        "    }",
        "    public int Pair1(int x) { int Twice(int v) => v > 0 ? 1 : 0; return Twice(x); }",
        "    public int Pair2(int x) { int Twice(int v) { if (v > 0 && v < 5) { return 1; } return 0; } return Twice(x); }",
        "    public int Add(int a) { if (a > 0) { return 1; } return 0; }",
        "    public int Add(long a) { if (a > 0) { } if (a > 1) { } return 0; }",
        "}",
        "",
      ].join("\n"),
    };
    const locals = analyze([localsSource]);

    it("three same-named local functions in different methods: the max of their own values (4), not the sum (7)", () => {
      expect(nodeOf(locals, "N.A.Outer")?.kind).toBe("Function");
      expect(cyclomaticOf(locals, "N.A.Outer")).toBe(4);
    });

    it("two same-named local functions in different methods: the max (3), not the sum (4)", () => {
      expect(cyclomaticOf(locals, "N.A.Twice")).toBe(3);
    });

    it("a local function declared once is unchanged", () => {
      expect(cyclomaticOf(locals, "N.A.Once")).toBe(3);
    });

    it("the host methods keep only their own bodies", () => {
      for (const host of ["M1", "M2", "M3", "Solo", "Pair1", "Pair2"]) {
        expect(cyclomaticOf(locals, `N.A.${host}`), host).toBe(1);
      }
    });

    it("overloads of one method still add up: 1 + 1 + 2", () => {
      expect(cyclomaticOf(locals, "N.A.Add")).toBe(4);
    });

    it("same-named local functions inside two top-level-statement functions share `Program.Helper`: the max (4), not the sum (5)", () => {
      const program = analyze([
        {
          path: "Program.cs",
          content: [
            "int Run(int x)",
            "{",
            "    int Helper(int v) { if (v > 0) { } return v; }",
            "    return Helper(x);",
            "}",
            "int Other(int x)",
            "{",
            "    int Helper(int v) { if (v > 0) { } if (v > 1) { } if (v > 2) { } return v; }",
            "    return Helper(x);",
            "}",
            "System.Console.WriteLine(Run(1) + Other(2));",
            "",
          ].join("\n"),
        },
      ]);
      expect(nodeOf(program, "Program.Helper")?.kind).toBe("Function");
      expect(cyclomaticOf(program, "Program.Helper")).toBe(4);
      expect(cyclomaticOf(program, "Program.Run")).toBe(1);
      expect(cyclomaticOf(program, "Program.Other")).toBe(1);
    });
  });

  describe("bounds (spec section 4)", () => {
    it("a very long && chain (deep left-leaning syntax tree) is counted exactly without stack growth", () => {
      const result = analyze([singleMethod(`return ${Array.from({ length: 30_000 }, () => "true").join(" && ")};`)]);
      expect(cyclomaticOf(result, "Gen.Target")).toBe(30_000);
    }, 240_000);

    it("a flat sequence of ifs just below the cap is exact", () => {
      const result = analyze([singleMethod("if(true){}\n".repeat(99_998) + "return a;")]);
      expect(cyclomaticOf(result, "Gen.Target")).toBe(99_999);
    }, 240_000);

    it("100001 sequential ifs are capped at 100000 without a new diagnostic", () => {
      const result = analyze([singleMethod("if(true){}\n".repeat(100_001) + "return a;")]);
      expect(cyclomaticOf(result, "Gen.Target")).toBe(100_000);
      expect(result.status).toBe("ready");
      expect(result.diagnostics).toEqual([]);
    }, 240_000);

    it("a && chain above the cap is capped at 100000", () => {
      const result = analyze([singleMethod(`return ${Array.from({ length: 100_002 }, () => "true").join(" && ")};`)]);
      expect(cyclomaticOf(result, "Gen.Target")).toBe(100_000);
    }, 240_000);
  });
});
