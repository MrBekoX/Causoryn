/**
 * Python worker graph facts (WP3-Python, gap-closure CD2): Test nodes and
 * TESTS edges (gate 6), INHERITS (A6/G7) and file-level IMPORTS (A6).
 *
 * Conventions mirror adapters/typescript: a Test replaces the definition's
 * Function/Method node, the Test's calls become CALLS and TESTS, INHERITS and
 * IMPORTS carry `verified` only when an in-workspace target is proven, and an
 * external or unresolved target is an explicit UnknownExternal node.
 *
 * Processes run via spawnSync with a literal "python" executable, the
 * isolated interpreter flags and shell: false; source travels on stdin only.
 * Fixture project: tests/fixtures/python-graph-facts.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_SCRIPT = join(REPO_ROOT, "native", "python-worker", "worker.py");
const FIXTURE_DIR = join(REPO_ROOT, "tests", "fixtures", "python-graph-facts");

interface NodeRef {
  kind: string;
  qualifiedName: string;
  relativePath?: string;
}

interface WorkerNode extends NodeRef {
  attributes: Record<string, unknown>;
}

interface WorkerEdge {
  kind: string;
  from: NodeRef;
  to: NodeRef;
  resolution: string;
  evidence: Array<{ kind: string; rationale: string; span?: { startLine: number; endLine: number } }>;
  ambiguity?: { candidates: string[]; reason: string };
}

interface WorkerResponse {
  status: string;
  capabilities: Record<string, unknown>;
  coverageRatio: number;
  warnings: string[];
  diagnostics: Array<{ code: string }>;
  nodes: WorkerNode[];
  edges: WorkerEdge[];
  evidence: unknown[];
}

interface SourceFile {
  path: string;
  content: string;
}

const pythonAvailable = spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!pythonAvailable) {
  console.error("[python-worker-graph-facts] python not found: graph-facts tests were not run (reported as not executed)");
}

function collectFixture(dir: string, prefix: string, out: SourceFile[]): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectFixture(full, relative, out);
    } else if (entry.isFile() && entry.name.endsWith(".py")) {
      out.push({ path: relative, content: readFileSync(full, "utf8") });
    }
  }
}

function fixtureFiles(): SourceFile[] {
  const files: SourceFile[] = [];
  collectFixture(FIXTURE_DIR, "", files);
  return files;
}

function analyzeRaw(files: SourceFile[], extra: Record<string, unknown> = {}): { line: string; response: WorkerResponse } {
  const result = spawnSync("python", ["-I", "-B", "-X", "utf8", WORKER_SCRIPT], {
    input: `${JSON.stringify({ id: "graph-facts", type: "analyze", protocolVersion: "1", files, ...extra })}\n`,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
    timeout: 120_000,
  });
  expect(result.status).toBe(0);
  const line = (typeof result.stdout === "string" ? result.stdout : "").split("\n").find((l) => l.trim().length > 0) ?? "";
  return { line, response: JSON.parse(line) as WorkerResponse };
}

function analyze(files: SourceFile[], extra: Record<string, unknown> = {}): WorkerResponse {
  return analyzeRaw(files, extra).response;
}

const keyOf = (ref: NodeRef): string => `${ref.kind}|${ref.qualifiedName}|${ref.relativePath ?? ""}`;

function edgesOf(response: WorkerResponse, kind: string): WorkerEdge[] {
  return response.edges.filter((edge) => edge.kind === kind);
}

function findEdge(
  response: WorkerResponse,
  kind: string,
  from: string,
  to: string,
): WorkerEdge | undefined {
  return response.edges.find(
    (edge) => edge.kind === kind && edge.from.qualifiedName === from && edge.to.qualifiedName === to,
  );
}

function nodeOf(response: WorkerResponse, qualifiedName: string, kind?: string): WorkerNode | undefined {
  return response.nodes.find(
    (node) => node.qualifiedName === qualifiedName && (kind === undefined || node.kind === kind),
  );
}

describe.skipIf(!pythonAvailable)("python worker graph facts (WP3-Python)", () => {
  const files = fixtureFiles();
  const first = analyzeRaw(files);
  const response = first.response;

  it("fixture is ready, advertises importEdges, and keeps the response well-formed (no dangling edges)", () => {
    expect(response.status).toBe("ready");
    expect(response.diagnostics).toEqual([]);
    expect(response.capabilities["importEdges"]).toBe(true);
    const nodeKeys = new Set(response.nodes.map(keyOf));
    for (const edge of response.edges) {
      expect(nodeKeys.has(keyOf(edge.from))).toBe(true);
      expect(nodeKeys.has(keyOf(edge.to))).toBe(true);
      expect(edge.evidence.length).toBeGreaterThan(0);
    }
  });

  describe("Test nodes (AC-1, AC-2, AC-3)", () => {
    const expectedTests = [
      "tests.test_orders.test_create_order",
      "tests.test_orders.test_async_flow",
      "tests.test_orders.testimony",
      "tests.test_orders.TestOrders.test_inner",
      "tests.test_unittest_styles.DirectCase.test_direct",
      "tests.test_unittest_styles.AliasedCase.test_aliased",
      "tests.test_unittest_styles.FromImportCase.test_from_import",
      "tests.test_unittest_styles.AsyncCase.test_async",
      "tests.test_unittest_styles.FrameworkCase.test_framework",
      "tests.test_unittest_styles.ChainedCase.test_chained",
      "lib.base_case.LibCase.test_from_library",
    ];

    it("emits exactly the discoverable tests as Test nodes", () => {
      const tests = response.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName).sort();
      expect(tests).toEqual([...expectedTests].sort());
    });

    it("a Test replaces the Function/Method node of the definition (one node per definition)", () => {
      for (const name of expectedTests) {
        expect(response.nodes.filter((node) => node.qualifiedName === name)).toHaveLength(1);
      }
    });

    it("pytest function tests: CONTAINS from the File; framework attribute pytest", () => {
      const test = nodeOf(response, "tests.test_orders.test_create_order", "Test");
      expect(test?.relativePath).toBe("tests/test_orders.py");
      // A body without a decision point has cyclomatic complexity 1 (WP9c).
      expect(test?.attributes).toEqual({ framework: "pytest", cyclomatic: 1 });
      const contains = findEdge(response, "CONTAINS", "tests/test_orders.py", "tests.test_orders.test_create_order");
      expect(contains?.resolution).toBe("verified");
      expect(contains?.from.kind).toBe("File");
      expect(contains?.to.kind).toBe("Test");
    });

    it("async def tests and the pytest 'test' prefix rule (testimony) are collected", () => {
      expect(nodeOf(response, "tests.test_orders.test_async_flow", "Test")).toBeDefined();
      expect(nodeOf(response, "tests.test_orders.testimony", "Test")).toBeDefined();
    });

    it("pytest class tests: CONTAINS from the Class", () => {
      const contains = findEdge(
        response,
        "CONTAINS",
        "tests.test_orders.TestOrders",
        "tests.test_orders.TestOrders.test_inner",
      );
      expect(contains?.from.kind).toBe("Class");
      expect(contains?.to.kind).toBe("Test");
      expect(contains?.resolution).toBe("verified");
    });

    it("negatives stay Function/Method: helper, __init__ class, non-Test class, nested def, conftest, non-test module", () => {
      const stays: Array<[string, string]> = [
        ["tests.test_orders.helper_not_a_test", "Function"],
        ["tests.test_orders.TestWithInit.test_never_collected", "Method"],
        ["tests.test_orders.Helper.test_not_in_test_class", "Method"],
        ["tests.test_orders.outer.test_nested", "Function"],
        ["tests.conftest.test_fixture_helper", "Function"],
        ["lib.base_case.test_connection", "Function"],
        ["lib.base_case.TestHarness.test_not_collected_outside_test_module", "Method"],
        ["tests.test_unittest_styles.UnknownBase.test_not_a_test", "Method"],
        ["tests.test_orders.TestOrders.build", "Method"],
      ];
      for (const [name, kind] of stays) {
        expect(nodeOf(response, name, kind), `${name} must be a ${kind}`).toBeDefined();
        expect(nodeOf(response, name, "Test"), `${name} must not be a Test`).toBeUndefined();
      }
    });

    it("unittest: verified through unittest.TestCase, alias, from-import, IsolatedAsyncioTestCase and an in-workspace chain", () => {
      for (const name of [
        "tests.test_unittest_styles.DirectCase.test_direct",
        "tests.test_unittest_styles.AliasedCase.test_aliased",
        "tests.test_unittest_styles.FromImportCase.test_from_import",
        "tests.test_unittest_styles.AsyncCase.test_async",
        "tests.test_unittest_styles.ChainedCase.test_chained",
      ]) {
        expect(nodeOf(response, name, "Test")?.attributes, name).toEqual({ framework: "unittest", cyclomatic: 1 });
      }
    });

    it("unittest: a TestCase in a file that neither pytest nor unittest discovery reads is heuristic (table TST-UT-02, TST-UT-04)", () => {
      // lib/base_case.py matches neither `test_*.py` / `*_test.py` nor `test*.py`.
      expect(nodeOf(response, "lib.base_case.LibCase.test_from_library", "Test")?.attributes).toEqual({
        framework: "unittest",
        cyclomatic: 1,
        classification: "heuristic",
      });
    });

    it("unittest: an external *TestCase base is heuristic", () => {
      expect(nodeOf(response, "tests.test_unittest_styles.FrameworkCase.test_framework", "Test")?.attributes).toEqual({
        framework: "unittest",
        classification: "heuristic",
        cyclomatic: 1,
      });
    });

    it("TestCase subclasses are tests in any file, not only test modules", () => {
      expect(nodeOf(response, "lib.base_case.LibCase.test_from_library", "Test")?.relativePath).toBe("lib/base_case.py");
    });
  });

  describe("TESTS edges (AC-4)", () => {
    it("Test -> in-workspace symbol reuses the CALLS resolution and ambiguity", () => {
      const tests = findEdge(response, "TESTS", "tests.test_orders.test_create_order", "pkg.services.orders.Order");
      expect(tests?.resolution).toBe("heuristic");
      expect(tests?.from.kind).toBe("Test");
      expect(tests?.to.kind).toBe("Class");
      expect(tests?.ambiguity?.candidates).toEqual(["pkg.services.orders.Order"]);
      expect(tests?.evidence[0]?.kind).toBe("ast-span");
      expect(tests?.evidence[0]?.rationale.startsWith("TESTS:")).toBe(true);
      const calls = findEdge(response, "CALLS", "tests.test_orders.test_create_order", "pkg.services.orders.Order");
      expect(calls?.from.kind).toBe("Test");
      expect(calls?.resolution).toBe(tests?.resolution);
    });

    it("a module imported with 'from pkg import module' resolves its attribute call into the workspace", () => {
      expect(
        findEdge(response, "TESTS", "tests.test_orders.test_create_order", "pkg.services.helpers.normalize")?.resolution,
      ).toBe("heuristic");
      expect(findEdge(response, "TESTS", "tests.test_orders.test_create_order", "pkg.models.Base")?.resolution).toBe(
        "heuristic",
      );
    });

    it("self.method inside a test class is a verified TESTS edge to the Method", () => {
      const edge = findEdge(
        response,
        "TESTS",
        "tests.test_orders.TestOrders.test_inner",
        "tests.test_orders.TestOrders.build",
      );
      expect(edge?.resolution).toBe("verified");
      expect(edge?.to.kind).toBe("Method");
    });

    it("no TESTS edge to external or unresolved targets (CALLS stays)", () => {
      for (const edge of edgesOf(response, "TESTS")) {
        expect(edge.from.kind).toBe("Test");
        expect(edge.to.kind).not.toBe("UnknownExternal");
        expect(edge.to.kind).not.toBe("Test");
      }
      expect(findEdge(response, "CALLS", "tests.test_orders.test_create_order", "unknown_helper")?.resolution).toBe(
        "unresolved",
      );
      expect(findEdge(response, "TESTS", "tests.test_orders.test_create_order", "unknown_helper")).toBeUndefined();
      expect(findEdge(response, "TESTS", "tests.test_orders.test_create_order", "len")).toBeUndefined();
    });

    it("a heuristic TestCase classification weakens a verified call; a verified one keeps it", () => {
      expect(
        findEdge(
          response,
          "TESTS",
          "tests.test_unittest_styles.DirectCase.test_direct",
          "tests.test_unittest_styles.local_helper",
        )?.resolution,
      ).toBe("verified");
      const weakened = findEdge(
        response,
        "TESTS",
        "tests.test_unittest_styles.FrameworkCase.test_framework",
        "tests.test_unittest_styles.local_helper",
      );
      expect(weakened?.resolution).toBe("heuristic");
      expect(weakened?.ambiguity?.reason).toContain("TestCase");
      expect(
        findEdge(
          response,
          "CALLS",
          "tests.test_unittest_styles.FrameworkCase.test_framework",
          "tests.test_unittest_styles.local_helper",
        )?.resolution,
      ).toBe("verified");
    });

    it("non-test callers never produce TESTS", () => {
      expect(
        edgesOf(response, "TESTS").every((edge) => edge.from.qualifiedName.startsWith("tests.") || edge.from.qualifiedName.startsWith("lib.")),
      ).toBe(true);
      expect(edgesOf(response, "TESTS").some((edge) => edge.from.qualifiedName.startsWith("pkg."))).toBe(false);
    });
  });

  describe("INHERITS (AC-5)", () => {
    it("same-module base: verified Class -> Class with evidence on the base expression", () => {
      const edge = findEdge(response, "INHERITS", "pkg.models.Repo", "pkg.models.Base");
      expect(edge?.resolution).toBe("verified");
      expect(edge?.from.kind).toBe("Class");
      expect(edge?.to.kind).toBe("Class");
      expect(edge?.to.relativePath).toBe("pkg/models.py");
      expect(edge?.evidence[0]?.kind).toBe("ast-span");
      expect(edge?.evidence[0]?.span?.startLine).toBeGreaterThan(0);
      expect(findEdge(response, "INHERITS", "pkg.models.Resource", "pkg.models.Closeable")?.resolution).toBe("verified");
    });

    it("imported / aliased-module / dotted-chain bases across packages are verified", () => {
      const pairs: Array<[string, string]> = [
        ["pkg.services.orders.OrderBase", "pkg.models.Base"],
        ["pkg.services.orders.Order", "pkg.services.orders.OrderBase"],
        ["pkg.services.orders.Order", "pkg.models.Shape"],
        ["pkg.services.orders.ChainedOrder", "pkg.models.Repo"],
        ["tests.test_unittest_styles.ChainedCase", "lib.base_case.LibCase"],
      ];
      for (const [from, to] of pairs) {
        expect(findEdge(response, "INHERITS", from, to)?.resolution, `${from} -> ${to}`).toBe("verified");
      }
    });

    it("a base re-exported through a package __init__ is followed (verified)", () => {
      const edge = findEdge(response, "INHERITS", "pkg.services.orders.ReExported", "pkg.models.Base");
      expect(edge?.resolution).toBe("verified");
      expect(edge?.evidence[0]?.rationale).toContain("re-export");
    });

    it("external bases are heuristic UnknownExternal with ambiguity; Protocol/ABC/Generic are INHERITS", () => {
      for (const [from, to] of [
        ["pkg.models.Shape", "abc.ABC"],
        ["pkg.models.Closeable", "typing.Protocol"],
        ["pkg.models.Repo", "typing.Generic"],
        ["pkg.services.orders.OrderError", "json.JSONDecodeError"],
      ] as const) {
        const edge = findEdge(response, "INHERITS", from, to);
        expect(edge?.resolution, `${from} -> ${to}`).toBe("heuristic");
        expect(edge?.to.kind).toBe("UnknownExternal");
        expect(edge?.ambiguity?.candidates).toEqual([to]);
      }
      expect(edgesOf(response, "IMPLEMENTS")).toEqual([]);
    });

    it("builtin bases are heuristic builtins.<name>; 'object' and keywords produce nothing", () => {
      expect(findEdge(response, "INHERITS", "pkg.models.AppError", "builtins.Exception")?.resolution).toBe("heuristic");
      expect(findEdge(response, "INHERITS", "pkg.services.orders.OrderError", "builtins.Exception")?.resolution).toBe(
        "heuristic",
      );
      expect(edgesOf(response, "INHERITS").filter((edge) => edge.from.qualifiedName === "pkg.models.Plain")).toEqual([]);
      expect(edgesOf(response, "INHERITS").some((edge) => edge.to.qualifiedName.includes("ABCMeta"))).toBe(false);
    });

    it("unresolved bases: unresolved UnknownExternal + warning, no invented target", () => {
      const call = findEdge(response, "INHERITS", "pkg.services.orders.Weird", "make_base()");
      expect(call?.resolution).toBe("unresolved");
      expect(call?.to.kind).toBe("UnknownExternal");
      expect(findEdge(response, "INHERITS", "pkg.services.orders.Undefined", "Missing")?.resolution).toBe("unresolved");
      expect(findEdge(response, "INHERITS", "tests.test_unittest_styles.UnknownBase", "SomethingElse")?.resolution).toBe(
        "unresolved",
      );
      expect(response.warnings.some((warning) => warning.startsWith("INHERITS unresolved:") && warning.includes("Missing"))).toBe(true);
    });
  });

  describe("IMPORTS (AC-6)", () => {
    const importEdge = (from: string, to: string): WorkerEdge | undefined =>
      response.edges.find(
        (edge) =>
          edge.kind === "IMPORTS" &&
          edge.from.qualifiedName === from &&
          edge.to.qualifiedName === to,
      );

    it("File -> File verified for import a.b, import a.b as m, from a.b import c, from . import x, from ..a import y", () => {
      const verified: Array<[string, string]> = [
        ["pkg/services/orders.py", "pkg/models.py"],
        ["pkg/services/orders.py", "pkg/services/helpers.py"],
        ["pkg/services/orders.py", "pkg/__init__.py"],
        ["pkg/__init__.py", "pkg/models.py"],
        ["tests/test_orders.py", "pkg/models.py"],
        ["tests/test_orders.py", "pkg/services/helpers.py"],
        ["tests/test_orders.py", "pkg/services/orders.py"],
        ["tests/test_unittest_styles.py", "lib/base_case.py"],
        ["tests/test_unittest_styles.py", "pkg/services/helpers.py"],
      ];
      for (const [from, to] of verified) {
        const edge = importEdge(from, to);
        expect(edge?.resolution, `${from} -> ${to}`).toBe("verified");
        expect(edge?.from.kind).toBe("File");
        expect(edge?.to.kind).toBe("File");
        expect(edge?.to.relativePath).toBe(to);
        expect(edge?.evidence[0]?.kind).toBe("ast-span");
      }
    });

    it("several statements to one file merge into one edge with several evidence spans", () => {
      const edge = importEdge("pkg/services/orders.py", "pkg/models.py");
      expect(edge?.evidence.length).toBeGreaterThanOrEqual(3);
      expect(
        edgesOf(response, "IMPORTS").filter(
          (candidate) =>
            candidate.from.qualifiedName === "pkg/services/orders.py" &&
            candidate.to.qualifiedName === "pkg/models.py",
        ),
      ).toHaveLength(1);
    });

    it("external modules are heuristic UnknownExternal (module name) with ambiguity", () => {
      for (const [from, to] of [
        ["pkg/services/orders.py", "json"],
        ["pkg/services/orders.py", "os.path"],
        ["pkg/models.py", "abc"],
        ["pkg/models.py", "typing"],
        ["tests/test_unittest_styles.py", "unittest"],
        ["tests/test_unittest_styles.py", "django.test"],
        ["tests/conftest.py", "pytest"],
      ] as const) {
        const edge = importEdge(from, to);
        expect(edge?.resolution, `${from} -> ${to}`).toBe("heuristic");
        expect(edge?.to.kind).toBe("UnknownExternal");
        expect(edge?.ambiguity?.candidates).toEqual([to]);
      }
    });

    it("relative imports that cannot be resolved are unresolved (never external) with a warning", () => {
      const missing = importEdge("pkg/services/orders.py", "pkg.services.missing");
      expect(missing?.resolution).toBe("unresolved");
      expect(missing?.to.kind).toBe("UnknownExternal");
      const beyond = importEdge("pkg/services/orders.py", "....deep");
      expect(beyond?.resolution).toBe("unresolved");
      expect(response.warnings.some((warning) => warning.startsWith("IMPORTS unresolved:"))).toBe(true);
    });

    it("no self edge and no IMPORTS from a file that imports nothing", () => {
      for (const edge of edgesOf(response, "IMPORTS")) {
        expect(edge.from.qualifiedName).not.toBe(edge.to.qualifiedName);
      }
      expect(edgesOf(response, "IMPORTS").some((edge) => edge.from.qualifiedName === "pkg/services/helpers.py")).toBe(false);
    });
  });

  describe("package and layout cases (AC-6)", () => {
    it("relative import inside __init__.py resolves against the package itself", () => {
      const result = analyze([
        { path: "pkg/__init__.py", content: "" },
        { path: "pkg/sub/__init__.py", content: "from . import leaf\nfrom .leaf import VALUE\nfrom .. import top\n" },
        { path: "pkg/sub/leaf.py", content: "VALUE = 1\n" },
        { path: "pkg/top.py", content: "X = 1\n" },
      ]);
      const targets = edgesOf(result, "IMPORTS")
        .filter((edge) => edge.from.qualifiedName === "pkg/sub/__init__.py")
        .map((edge) => `${edge.to.qualifiedName}:${edge.resolution}`)
        .sort();
      expect(targets).toEqual(["pkg/sub/leaf.py:verified", "pkg/top.py:verified"]);
    });

    it("CALLS through a relative import inside __init__.py resolve against the package itself", () => {
      const result = analyze([
        { path: "pkg/sub/__init__.py", content: "from .leaf import helper\n\ndef go():\n    return helper()\n" },
        { path: "pkg/sub/leaf.py", content: "def helper():\n    return 1\n" },
      ]);
      const call = findEdge(result, "CALLS", "pkg.sub.go", "pkg.sub.leaf.helper");
      expect(call?.resolution).toBe("heuristic");
      expect(call?.to.relativePath).toBe("pkg/sub/leaf.py");
    });

    it("a package directory wins over a same-named module; namespace packages (no __init__) resolve submodules", () => {
      const result = analyze([
        { path: "a.py", content: "X = 1\n" },
        { path: "a/__init__.py", content: "Y = 1\n" },
        { path: "ns/mod.py", content: "Z = 1\n" },
        { path: "main.py", content: "import a\nfrom ns import mod\nimport ns.mod\n" },
      ]);
      const targets = edgesOf(result, "IMPORTS")
        .filter((edge) => edge.from.qualifiedName === "main.py")
        .map((edge) => `${edge.to.qualifiedName}:${edge.resolution}`)
        .sort();
      expect(targets).toEqual(["a/__init__.py:verified", "ns/mod.py:verified"]);
    });

    it("a PEP 420 namespace package (directory of modules without __init__) is heuristic with no warning", () => {
      const result = analyze([
        { path: "ns/mod.py", content: "Z = 1\n" },
        { path: "ns/deep/leaf.py", content: "W = 1\n" },
        { path: "main.py", content: "import ns\nimport ns.deep\nfrom ns import absent\nfrom ns import mod\n" },
      ]);
      const edges = edgesOf(result, "IMPORTS").filter((edge) => edge.from.qualifiedName === "main.py");
      const byTarget = new Map(edges.map((edge) => [edge.to.qualifiedName, edge] as const));
      for (const name of ["ns", "ns.deep"]) {
        const edge = byTarget.get(name);
        expect(edge?.resolution, name).toBe("heuristic");
        expect(edge?.to.kind).toBe("UnknownExternal");
        expect(edge?.ambiguity?.reason).toContain("namespace");
      }
      expect(byTarget.get("ns/mod.py")?.resolution).toBe("verified");
      expect(edges.some((edge) => edge.resolution === "unresolved")).toBe(false);
      expect(result.warnings.filter((warning) => warning.startsWith("IMPORTS unresolved:"))).toEqual([]);
    });

    it("a relative import without a module part names the imported name, so misses do not collapse", () => {
      const result = analyze([
        { path: "top/a.py", content: "from . import missing\nfrom .. import zzz\nfrom . import other\n" },
      ]);
      const targets = edgesOf(result, "IMPORTS")
        .map((edge) => `${edge.to.qualifiedName}:${edge.resolution}`)
        .sort();
      expect(targets).toEqual([".missing:unresolved", ".other:unresolved", "..zzz:unresolved"].sort());
    });

    it("a missing submodule of a workspace package is unresolved, an unrelated root is external", () => {
      const result = analyze([
        { path: "app/__init__.py", content: "" },
        { path: "main.py", content: "import app.nothing\nimport requests\nfrom app import absent\n" },
      ]);
      const byTarget = new Map(
        edgesOf(result, "IMPORTS").map((edge) => [edge.to.qualifiedName, edge.resolution] as const),
      );
      expect(byTarget.get("app.nothing")).toBe("unresolved");
      expect(byTarget.get("requests")).toBe("heuristic");
      // 'absent' is an attribute of the package: the import resolves to the package file.
      expect(byTarget.get("app/__init__.py")).toBe("verified");
    });

    it("conditional module-level imports (try/if) are edges; function-level imports are not", () => {
      const result = analyze([
        { path: "compat.py", content: "X = 1\n" },
        { path: "late.py", content: "Y = 1\n" },
        {
          path: "main.py",
          content:
            "try:\n    import compat\nexcept ImportError:\n    compat = None\n\nif True:\n    from compat import X\n\ndef f():\n    import late\n",
        },
      ]);
      const targets = edgesOf(result, "IMPORTS").map((edge) => edge.to.qualifiedName);
      expect(targets).toContain("compat.py");
      expect(targets).not.toContain("late.py");
    });

    it("an import of the file's own module produces no edge", () => {
      const result = analyze([{ path: "selfie.py", content: "import selfie\nfrom selfie import thing\n" }]);
      expect(edgesOf(result, "IMPORTS")).toEqual([]);
    });
  });

  describe("pytest discovery edge cases (AC-1, AC-2)", () => {
    it("file name rules: test_*.py, *_test.py, tests.py and tests/test directories", () => {
      const body = "def test_x():\n    return 1\n";
      const paths = [
        "test_a.py",
        "b_test.py",
        "tests.py",
        "proj/tests/helpers.py",
        "proj/test/util.py",
        "proj/tests/conftest.py",
        "proj/utils.py",
        "proj/latest.py",
        "proj/tests/__init__.py",
      ];
      const result = analyze(paths.map((path) => ({ path, content: body })));
      const testFiles = result.nodes
        .filter((node) => node.kind === "Test")
        .map((node) => node.relativePath)
        .sort();
      expect(testFiles).toEqual(["b_test.py", "proj/test/util.py", "proj/tests/helpers.py", "test_a.py", "tests.py"]);
      // Only test_*.py and *_test.py are pytest's default discovery
      // (docs.pytest.org goodpractices, "Conventions for Python test
      // discovery"); the tests.py / tests-directory convention is heuristic.
      const classification = new Map(
        result.nodes
          .filter((node) => node.kind === "Test")
          .map((node) => [node.relativePath ?? "", node.attributes["classification"] ?? "verified"] as const),
      );
      expect(classification.get("test_a.py")).toBe("verified");
      expect(classification.get("b_test.py")).toBe("verified");
      expect(classification.get("tests.py")).toBe("heuristic");
      expect(classification.get("proj/tests/helpers.py")).toBe("heuristic");
      expect(classification.get("proj/test/util.py")).toBe("heuristic");
    });

    it("tests found through the tests.py / tests-directory convention weaken their TESTS edges", () => {
      const result = analyze([
        { path: "lib.py", content: "def target():\n    return 1\n" },
        { path: "tests.py", content: "from lib import target\n\ndef local():\n    return 1\n\ndef test_a():\n    local()\n    target()\n" },
        { path: "test_b.py", content: "def local():\n    return 1\n\ndef test_b():\n    local()\n" },
      ]);
      expect(findEdge(result, "TESTS", "tests.test_a", "tests.local")?.resolution).toBe("heuristic");
      expect(findEdge(result, "TESTS", "test_b.test_b", "test_b.local")?.resolution).toBe("verified");
    });

    it("a Test* class of a convention-only test module is heuristic, its methods too", () => {
      const result = analyze([
        { path: "proj/tests/helpers.py", content: "class TestBox:\n    def test_a(self):\n        pass\n" },
      ]);
      expect(nodeOf(result, "proj.tests.helpers.TestBox.test_a", "Test")?.attributes).toEqual({
        framework: "pytest",
        classification: "heuristic",
        cyclomatic: 1,
      });
    });

    it("a Test* class defining __new__ is not collected; plain Test* class without __init__ is", () => {
      const result = analyze([
        {
          path: "test_cls.py",
          content:
            "class TestNew:\n    def __new__(cls):\n        return object.__new__(cls)\n    def test_a(self):\n        pass\n\n" +
            "class TestOk:\n    def test_b(self):\n        pass\n    def check(self):\n        pass\n",
        },
      ]);
      const tests = result.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName);
      expect(tests).toEqual(["test_cls.TestOk.test_b"]);
    });

    it("nested Test* classes inside a collected class are collected; inside a plain class they are not", () => {
      const result = analyze([
        {
          path: "test_nest.py",
          content:
            "class TestOuter:\n    class TestInner:\n        def test_a(self):\n            pass\n\n" +
            "class Plain:\n    class TestHidden:\n        def test_b(self):\n            pass\n",
        },
      ]);
      const tests = result.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName);
      expect(tests).toEqual(["test_nest.TestOuter.TestInner.test_a"]);
    });

    it("TestCase subclasses are found at module level only; their __init__ rule does not apply", () => {
      const result = analyze([
        {
          path: "cases.py",
          content:
            "import unittest\n\nclass WithInit(unittest.TestCase):\n    def __init__(self, *args):\n        super().__init__(*args)\n    def test_a(self):\n        pass\n\n" +
            "def factory():\n    class Inner(unittest.TestCase):\n        def test_b(self):\n            pass\n    return Inner\n",
        },
      ]);
      const tests = result.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName);
      expect(tests).toEqual(["cases.WithInit.test_a"]);
    });

    it("a long TestCase chain is classified up to the 16-hop cap and stays unproven beyond it", () => {
      const lines = ["import unittest", "class C0(unittest.TestCase):", "    def test_0(self):", "        pass"];
      for (let index = 1; index <= 40; index += 1) {
        lines.push(`class C${String(index)}(C${String(index - 1)}):`, `    def test_${String(index)}(self):`, "        pass");
      }
      const result = analyze([{ path: "chain.py", content: `${lines.join("\n")}\n` }]);
      expect(result.status).toBe("ready");
      // C0 names TestCase itself; C16 is 16 hops from it. The proof is a pure
      // function of the hop distance, never of the order classes were declared in.
      const tests = result.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName);
      expect(tests).toHaveLength(17);
      expect(tests).toContain("chain.C16.test_16");
      expect(tests).not.toContain("chain.C17.test_17");
    });

    it("a 20-class TestCase chain is classified within the depth cap in either declaration order", () => {
      // A base class must be bound before the class statement that names it (a
      // forward reference is a NameError), so the declaration order of the
      // files is what varies: the lower half of the chain lives in a module
      // that sorts before or after the module with the upper half.
      const classes = (from: number, to: number): string[] =>
        Array.from({ length: to - from + 1 }, (_, offset) => {
          const index = to - offset;
          const base = index === 19 ? "unittest.TestCase" : `C${String(index + 1)}`;
          return `class C${String(index)}(${base}):\n    def test_${String(index)}(self):\n        pass\n`;
        });
      const upper = `import unittest\n\n${classes(10, 19).join("\n")}`;
      const run = (upperPath: string, lowerPath: string): string[] => {
        const upperModule = upperPath.replace(".py", "");
        const lower = `from ${upperModule} import C10\n\n${classes(0, 9).join("\n")}`;
        return analyze([
          { path: upperPath, content: upper },
          { path: lowerPath, content: lower },
        ]).nodes
          .filter((node) => node.kind === "Test")
          .map((node) => node.qualifiedName.replace(/^[a-z_]+\./, ""))
          .sort();
      };
      const upperFirst = run("a_upper.py", "z_lower.py");
      const lowerFirst = run("z_upper.py", "a_lower.py");
      // C19 is the TestCase; C3..C19 are within 16 hops of it. C0..C2 are 17-19
      // hops away: past MAX_BASE_CHAIN_DEPTH in either order, never half-cached.
      expect(upperFirst).toEqual(lowerFirst);
      for (let index = 3; index <= 19; index += 1) {
        expect(upperFirst).toContain(`C${String(index)}.test_${String(index)}`);
      }
    });

    it("an inheritance cycle between classes terminates (no TestCase proof, no crash)", () => {
      const result = analyze([
        { path: "test_cycle.py", content: "class A(B):\n    def test_a(self):\n        pass\n\nclass B(A):\n    def test_b(self):\n        pass\n" },
      ]);
      expect(result.status).toBe("ready");
      expect(result.nodes.filter((node) => node.kind === "Test")).toEqual([]);
    });
  });

  describe("determinism and bounds (AC-8)", () => {
    it("same input -> byte-identical response line", () => {
      expect(analyzeRaw(files).line).toBe(first.line);
    });

    it("request file order does not change the result", () => {
      const reversed = analyzeRaw([...files].reverse());
      expect(reversed.line).toBe(first.line);
    });

    it("a node budget keeps the graph free of dangling edges", () => {
      const small = analyze(files, { maxNodes: 25 });
      expect(small.nodes.length).toBeLessThanOrEqual(25);
      const keys = new Set(small.nodes.map(keyOf));
      for (const edge of small.edges) {
        expect(keys.has(keyOf(edge.from))).toBe(true);
        expect(keys.has(keyOf(edge.to))).toBe(true);
      }
    });

    it("a very long import origin used by thousands of bases stays bounded", () => {
      const origin = Array.from({ length: 4000 }, (_, index) => `p${String(index)}`).join(".");
      const classes = Array.from({ length: 3000 }, (_, index) => `class K${String(index)}(m.X${String(index)}):\n    pass`).join("\n");
      const started = Date.now();
      const result = analyze([{ path: "origin.py", content: `import ${origin} as m\n${classes}\n` }]);
      expect(result.status === "ready" || result.status === "partial").toBe(true);
      expect(result.nodes.filter((node) => node.kind === "Class")).toHaveLength(3000);
      expect(Date.now() - started).toBeLessThan(60_000);
    });

    it("unresolved IMPORTS/INHERITS warnings are capped per request and the cut is announced once", () => {
      const classes = Array.from({ length: 300 }, (_, index) => `class U${String(index)}(Undefined${String(index)}):\n    pass`).join("\n");
      const result = analyze([{ path: "many.py", content: `${classes}\n` }]);
      const unresolved = result.warnings.filter((warning) => warning.startsWith("INHERITS unresolved:"));
      expect(unresolved).toHaveLength(200);
      expect(result.warnings.filter((warning) => warning.startsWith("further unresolved IMPORTS/INHERITS warnings"))).toHaveLength(1);
      // The edges themselves are not capped.
      expect(edgesOf(result, "INHERITS")).toHaveLength(300);
    });

    it("a class with thousands of bases and a very long dotted base stay bounded", () => {
      const bases = Array.from({ length: 3000 }, (_, index) => `B${String(index)}`).join(", ");
      const long = Array.from({ length: 400 }, (_, index) => `s${String(index)}`).join(".");
      const result = analyze([
        { path: "wide.py", content: `class Wide(${bases}):\n    pass\n\nclass Long(${long}):\n    pass\n` },
      ]);
      expect(result.status === "ready" || result.status === "partial").toBe(true);
      for (const node of result.nodes) {
        expect(node.qualifiedName.length).toBeLessThanOrEqual(520);
      }
    });

    it("a class with 20000 distinct bases is cut at 256 with one bounded warning, quickly", () => {
      const bases = Array.from({ length: 20_000 }, (_, index) => `B${String(index)}`).join(", ");
      const started = Date.now();
      const result = analyze([
        { path: "huge.py", content: `import unittest\n\nclass Huge(${bases}):\n    def test_a(self):\n        pass\n` },
      ]);
      const elapsed = Date.now() - started;
      expect(result.status === "ready" || result.status === "partial").toBe(true);
      const outgoing = edgesOf(result, "INHERITS").filter((edge) => edge.from.qualifiedName === "huge.Huge");
      expect(outgoing).toHaveLength(256);
      const notices = result.warnings.filter((warning) => warning.startsWith("INHERITS bases truncated:"));
      expect(notices).toHaveLength(1);
      expect(notices[0]?.length ?? 0).toBeLessThan(400);
      expect(elapsed).toBeLessThan(20_000);
    });

    it("a class repeating one base 20000 times yields one edge with one evidence, quickly", () => {
      const bases = Array.from({ length: 20_000 }, () => "Missing").join(", ");
      const started = Date.now();
      const result = analyze([{ path: "dup.py", content: `class Dup(${bases}):\n    pass\n` }]);
      const elapsed = Date.now() - started;
      const outgoing = edgesOf(result, "INHERITS").filter((edge) => edge.from.qualifiedName === "dup.Dup");
      expect(outgoing).toHaveLength(1);
      expect(outgoing[0]?.evidence).toHaveLength(1);
      expect(result.warnings.filter((warning) => warning.startsWith("INHERITS unresolved:"))).toHaveLength(1);
      expect(elapsed).toBeLessThan(20_000);
    });

    it("imports that alone exhaust the response budget never cost the pre-existing CALLS edges", () => {
      // Facts that existed before the graph facts (CALLS) keep budget priority:
      // the calls pass runs first, so a flood of IMPORTS is what gets cut.
      const filler = "x".repeat(450);
      const importFile = (tag: string): SourceFile => ({
        path: `a_${tag}.py`,
        content: `${Array.from({ length: 4_000 }, (_, index) => `import ${tag}${String(index)}_${filler}`).join("\n")}\n`,
      });
      const calls: SourceFile = {
        path: "z_calls.py",
        content:
          "def helper():\n    return 1\n\n" +
          Array.from({ length: 40 }, (_, index) => `def caller_${String(index)}():\n    return helper()\n`).join("\n"),
      };
      // Five files of 4000 long, distinct imports (each file stays under the 2 MB cap).
      const result = analyze([...["p", "q", "r", "s", "t"].map(importFile), calls]);
      expect(result.status).toBe("partial");
      expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain("RESPONSE_TRUNCATED");
      const callEdges = edgesOf(result, "CALLS").filter((edge) => edge.from.qualifiedName.startsWith("z_calls."));
      expect(callEdges).toHaveLength(40);
      // The cut hit the import flood, not the calls: some IMPORTS were not emitted.
      expect(edgesOf(result, "IMPORTS").length).toBeLessThan(20_000);
      const keys = new Set(result.nodes.map(keyOf));
      for (const edge of result.edges) {
        expect(keys.has(keyOf(edge.from)) && keys.has(keyOf(edge.to))).toBe(true);
      }
    }, 180_000);

    it("50000 import statements stay bounded in time and output", () => {
      const imports = Array.from({ length: 50_000 }, (_, index) => `import ext${String(index)}`).join("\n");
      const started = Date.now();
      const result = analyze([{ path: "many_imports.py", content: `${imports}\n` }]);
      expect(result.status === "ready" || result.status === "partial").toBe(true);
      expect(JSON.stringify(result).length).toBeLessThan(40 * 1024 * 1024);
      expect(Date.now() - started).toBeLessThan(60_000);
    });
  });

  describe("builtin base table and module registration hygiene", () => {
    it("builtin class names come from a fixed table, not the running interpreter", () => {
      // PythonFinalizationError exists only on Python 3.13+: the table is the
      // union over every supported version, so it resolves on any interpreter.
      const result = analyze([
        {
          path: "builtin_bases.py",
          content:
            "class A(PythonFinalizationError):\n    pass\n\nclass B(ExceptionGroup):\n    pass\n\nclass C(EncodingWarning):\n    pass\n\nclass D(print):\n    pass\n",
        },
      ]);
      const byOwner = new Map(
        edgesOf(result, "INHERITS").map((edge) => [edge.from.qualifiedName, edge.to.qualifiedName] as const),
      );
      expect(byOwner.get("builtin_bases.A")).toBe("builtins.PythonFinalizationError");
      expect(byOwner.get("builtin_bases.B")).toBe("builtins.ExceptionGroup");
      expect(byOwner.get("builtin_bases.C")).toBe("builtins.EncodingWarning");
      // `print` is a builtin function, not a class: never a builtin base.
      expect(findEdge(result, "INHERITS", "builtin_bases.D", "print")?.resolution).toBe("unresolved");
    });

    it("the fixed table covers every builtin class of the running interpreter", () => {
      const probe = spawnSync(
        "python",
        [
          "-I",
          "-B",
          "-X",
          "utf8",
          "-c",
          "import sys, builtins; sys.path.insert(0, sys.argv[1]); " +
            "from causoryn_pyworker.heritage import BUILTIN_CLASSES; " +
            "runtime = {n for n in dir(builtins) if isinstance(getattr(builtins, n), type) and n != 'object' and not n.startswith('_')}; " +
            "print(sorted(runtime - BUILTIN_CLASSES)); print('object' in BUILTIN_CLASSES)",
          join(REPO_ROOT, "native", "python-worker"),
        ],
        { encoding: "utf8", shell: false },
      );
      expect(probe.status).toBe(0);
      expect(probe.stdout.trim().split(/\r?\n/)).toEqual(["[]", "False"]);
    });

    it("a file whose name is not an importable module is not registered as a module", () => {
      const result = analyze([
        { path: "settings.local.py", content: "X = 1\n" },
        { path: "my-pkg/mod.py", content: "Y = 1\n" },
        { path: "main.py", content: "import settings.local\nimport my\n" },
      ]);
      const edges = edgesOf(result, "IMPORTS").filter((edge) => edge.from.qualifiedName === "main.py");
      // `settings.local.py` would otherwise claim to be the module settings.local
      // and `my-pkg/mod.py` to make `my` a workspace root.
      expect(edges.some((edge) => edge.resolution === "verified")).toBe(false);
      expect(edges.some((edge) => edge.resolution === "unresolved")).toBe(false);
      expect(edges.map((edge) => edge.to.qualifiedName).sort()).toEqual(["my", "settings.local"]);
    });

    it("a class defined inside a function is not a module attribute for base resolution", () => {
      const result = analyze([
        { path: "factory.py", content: "def build():\n    class Hidden:\n        pass\n    return Hidden\n" },
        {
          path: "user.py",
          content:
            "import factory\nfrom factory import build\n\nclass A(factory.build.Hidden):\n    pass\n\nclass B(build.Hidden):\n    pass\n",
        },
        { path: "local.py", content: "def f():\n    class K:\n        pass\n    return K\n\nclass L(K):\n    pass\n" },
      ]);
      for (const owner of ["user.A", "user.B", "local.L"]) {
        const edge = edgesOf(result, "INHERITS").find((candidate) => candidate.from.qualifiedName === owner);
        expect(edge?.resolution, owner).not.toBe("verified");
        expect(edge?.to.kind, owner).toBe("UnknownExternal");
      }
    });
  });
});
