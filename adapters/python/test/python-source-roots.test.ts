import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyzePythonWorkspace } from "../src/index.js";

const pythonAvailable =
  spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempProject(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "causoryn-py-r06-"));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, ...rel.split("/"));
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

describe.skipIf(!pythonAvailable)("Python R-06 monorepo source roots & A-06(1) buildInputs isolation", () => {
  it("R-06: resolves relative and pyproject.toml package-dir/pythonpath imports under hyphenated service directories", async () => {
    const pyFiles = {
      "src/services/ai-agent-service/app/agent_core/__init__.py": "",
      "src/services/ai-agent-service/app/agent_core/adapters/__init__.py": "",
      "src/services/ai-agent-service/app/agent_core/adapters/config.py":
        "def build_model_provider_from_env():\n    return 'provider'\n",
      "src/services/ai-agent-service/app/agent_core/graph/__init__.py":
        "from .nodes import GraphDeps\n\ndef make_graph():\n    return GraphDeps()\n",
      "src/services/ai-agent-service/app/agent_core/graph/nodes.py":
        "class GraphDeps:\n    pass\n",
      "src/services/ai-agent-service/app/service_main.py": [
        "from agent_core.adapters.config import build_model_provider_from_env",
        "from agent_core.graph import make_graph",
        "",
        "def main():",
        "    build_model_provider_from_env()",
        "    return make_graph()",
        "",
      ].join("\n"),
      "src/services/ai-agent-service/tests/test_config.py": [
        "from agent_core.adapters.config import build_model_provider_from_env",
        "",
        "def test_provider():",
        "    assert build_model_provider_from_env() == 'provider'",
        "",
      ].join("\n"),
    };
    const root = makeTempProject({
      "src/services/ai-agent-service/pyproject.toml": [
        "[tool.setuptools]",
        'package-dir = {"" = "app"}',
        "",
        "[tool.pytest.ini_options]",
        'pythonpath = ["app"]',
        "",
      ].join("\n"),
      ...pyFiles,
    });

    const result = await analyzePythonWorkspace({
      workspaceId: "ws-r06-monorepo",
      workspaceRoot: root,
      files: Object.entries(pyFiles).map(([path, content]) => ({ path, content })),
    });

    expect(result.workerAvailable).toBe(true);

    const relImport = result.edges.find(
      (e) =>
        e.kind === "IMPORTS" &&
        e.from.qualifiedName === "src/services/ai-agent-service/app/agent_core/graph/__init__.py" &&
        e.to.qualifiedName === "src/services/ai-agent-service/app/agent_core/graph/nodes.py",
    );
    expect(relImport?.resolution, "relative from .nodes under hyphenated ancestor must be verified").toBe("verified");

    const cfgImport = result.edges.find(
      (e) =>
        e.kind === "IMPORTS" &&
        e.from.qualifiedName === "src/services/ai-agent-service/app/service_main.py" &&
        e.to.qualifiedName === "src/services/ai-agent-service/app/agent_core/adapters/config.py",
    );
    expect(cfgImport?.resolution, "absolute import via pyproject.toml package-dir/pythonpath must be verified").toBe(
      "verified",
    );

    const testImport = result.edges.find(
      (e) =>
        e.kind === "IMPORTS" &&
        e.from.qualifiedName === "src/services/ai-agent-service/tests/test_config.py" &&
        e.to.qualifiedName === "src/services/ai-agent-service/app/agent_core/adapters/config.py",
    );
    expect(testImport?.resolution, "test file import via service pythonpath must be verified").toBe("verified");

    const callToProvider = result.edges.find(
      (e) =>
        e.kind === "CALLS" &&
        e.from.qualifiedName.endsWith("service_main.main") &&
        e.to.kind === "Function" &&
        e.to.relativePath === "src/services/ai-agent-service/app/agent_core/adapters/config.py",
    );
    expect(callToProvider, "service_main.main() must link to workspace build_model_provider_from_env").toBeDefined();

    const testsEdge = result.edges.find(
      (e) =>
        e.kind === "TESTS" &&
        e.from.qualifiedName.endsWith("test_config.test_provider") &&
        e.to.kind === "Function" &&
        e.to.relativePath === "src/services/ai-agent-service/app/agent_core/adapters/config.py",
    );
    expect(testsEdge, "test_provider must emit TESTS edge to build_model_provider_from_env").toBeDefined();
  });

  it("A-06(1): when buildInputs is provided, never reads live-disk pytest.ini from workspaceRoot", async () => {
    const pyFiles = {
      "check_math.py": "def add(a, b):\n    return a + b\n\ndef check_add():\n    assert add(1, 2) == 3\n",
    };
    const root = makeTempProject({
      // Uncommitted live-disk pytest.ini that would turn check_add into a Test if leaked:
      "pytest.ini": "[pytest]\npython_files = check_*.py\npython_functions = check_*\n",
      ...pyFiles,
    });

    // Empty buildInputs simulates a historical commit that did NOT have pytest.ini
    const historical = await analyzePythonWorkspace({
      workspaceId: "ws-a06-history",
      workspaceRoot: root,
      buildInputs: [],
      files: Object.entries(pyFiles).map(([path, content]) => ({ path, content })),
    });
    expect(historical.workerAvailable).toBe(true);
    const historicalTest = historical.nodes.find(
      (n) => n.kind === "Test" && n.qualifiedName.includes("check_add"),
    );
    expect(historicalTest, "buildInputs=[] must NOT leak live-disk pytest.ini").toBeUndefined();

    // Passing committed pytest.ini in buildInputs DOES classify check_add as Test
    const withCommitted = await analyzePythonWorkspace({
      workspaceId: "ws-a06-committed",
      workspaceRoot: root,
      buildInputs: [
        {
          relativePath: "pytest.ini",
          content: "[pytest]\npython_files = check_*.py\npython_functions = check_*\n",
        },
      ],
      files: Object.entries(pyFiles).map(([path, content]) => ({ path, content })),
    });
    expect(withCommitted.workerAvailable).toBe(true);
    const committedTest = withCommitted.nodes.find(
      (n) => n.kind === "Test" && n.qualifiedName.includes("check_add"),
    );
    expect(committedTest, "committed pytest.ini in buildInputs must classify check_add as Test").toBeDefined();
  });

  it("hardening: malformed [tool.hatch.build] targets never crashes the Python worker", async () => {
    const pyFiles = {
      "app.py": "def helper():\n    return 1\n\ndef run():\n    return helper()\n",
    };
    const malformedConfigs = [
      '[tool.hatch.build]\ntargets = "oops"\n',
      '[tool.hatch]\nbuild = "oops"\n',
      '[tool.hatch.build.targets]\nwheel = 123\n',
    ];
    for (const [idx, toml] of malformedConfigs.entries()) {
      const result = await analyzePythonWorkspace({
        workspaceId: `ws-hatch-malformed-${String(idx)}`,
        buildInputs: [{ relativePath: "pyproject.toml", content: toml }],
        files: Object.entries(pyFiles).map(([path, content]) => ({ path, content })),
      });
      expect(result.workerAvailable, `malformed hatch config #${String(idx)} crashed worker`).toBe(true);
      const call = result.edges.find(
        (e) => e.kind === "CALLS" && e.from.qualifiedName === "app.run" && e.to.qualifiedName === "app.helper",
      );
      expect(call?.resolution).toBe("verified");
    }
  });

  it("hardening: caps adversarial pyproject.toml with thousands of pythonpath entries in bounded time", async () => {
    const fakeRoots = Array.from({ length: 5_000 }, (_, i) => `"nonexistent_${String(i)}"`).join(", ");
    const toml = `[tool.pytest.ini_options]\npythonpath = [${fakeRoots}]\n`;
    const pyFiles = Array.from({ length: 100 }, (_, i) => ({
      path: `pkg/m_${String(i)}.py`,
      content: `def f_${String(i)}():\n    return ${String(i)}\n`,
    }));

    const started = Date.now();
    const result = await analyzePythonWorkspace({
      workspaceId: "ws-source-roots-dos",
      buildInputs: [{ relativePath: "pyproject.toml", content: toml }],
      files: pyFiles,
    });
    const elapsedMs = Date.now() - started;

    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("ready");
    expect(elapsedMs, `adversarial 5000-entry pythonpath took ${String(elapsedMs)} ms`).toBeLessThan(15_000);
  });
});
