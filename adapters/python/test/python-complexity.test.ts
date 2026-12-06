/**
 * adapters/python cyclomatic complexity (WP9c, gap D20): the worker's
 * `attributes.cyclomatic` reaches the adapter result and a published
 * snapshot (createSnapshot) unchanged; a node without a body would carry no
 * key. The worker itself is pinned by tests/python-worker-complexity.test.ts.
 *
 * The real python worker runs (fixed command, argument array, shell: false).
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it, beforeAll } from "vitest";
import { createSnapshot } from "@causoryn/domain";
import { analyzePythonWorkspace, PYTHON_WORKER_ADAPTER_VERSION, type PythonAdapterResult } from "../src/index.js";

const pythonAvailable = spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!pythonAvailable) {
  console.error("[python-complexity] python not found; the suite is skipped (not run)");
}

const FILES = [
  {
    path: "pkg/service.py",
    content: [
      "class Service:",
      "    def run(self, a, b):",
      "        if a and b:",
      "            return 1",
      "        return 0",
      "",
      "    def stub(self):",
      "        ...",
      "",
      "",
      "def top(items):",
      "    return [x for x in items if x]",
      "",
    ].join("\n"),
  },
  {
    path: "pkg/test_service.py",
    content: ["def test_top():", "    for item in range(3):", "        assert item >= 0", ""].join("\n"),
  },
];

describe.skipIf(!pythonAvailable)("adapters/python complexity (WP9c)", () => {
  let result: PythonAdapterResult;

  beforeAll(async () => {
    result = await analyzePythonWorkspace({ workspaceId: "adapter-python-complexity", files: FILES });
  }, 60_000);

  it("the adapter version that enters the fingerprint matches the worker (0.2.0)", () => {
    expect(PYTHON_WORKER_ADAPTER_VERSION).toBe("0.2.0");
    expect(result.analyzerVersion).toBe("0.2.0");
  });

  it("the adapter result carries attributes.cyclomatic on Method, Function and Test nodes", () => {
    const value = (kind: string, name: string): unknown =>
      result.nodes.find((node) => node.kind === kind && node.qualifiedName === name)?.attributes?.["cyclomatic"];
    expect(value("Method", "pkg.service.Service.run")).toBe(3);
    expect(value("Method", "pkg.service.Service.stub")).toBe(1);
    expect(value("Function", "pkg.service.top")).toBe(3); // comprehension for + if clause
    expect(value("Test", "pkg.test_service.test_top")).toBe(2);
  });

  it("the attribute survives createSnapshot into the published snapshot", () => {
    const snapshot = createSnapshot({
      workspaceId: "adapter-python-complexity-snapshot",
      revision: { id: "rev-complexity", sequence: 0 },
      configHash: "adapter-python-complexity-config",
      analyzerFingerprint: `python-worker@${result.analyzerVersion}`,
      state: result.state === "partial" ? "partial" : "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
      nodes: result.nodes,
      edges: result.edges,
      evidence: result.evidence,
    });
    const carrying = snapshot.nodes.filter((node) => typeof node.attributes["cyclomatic"] === "number");
    expect(carrying.map((node) => `${node.kind}:${node.qualifiedName}=${String(node.attributes["cyclomatic"])}`).sort()).toEqual([
      "Function:pkg.service.top=3",
      "Method:pkg.service.Service.run=3",
      "Method:pkg.service.Service.stub=1",
      "Test:pkg.test_service.test_top=2",
    ]);
    // Class and File nodes never carry the metric.
    expect(snapshot.nodes.filter((node) => ["Class", "File"].includes(node.kind)).some((node) => "cyclomatic" in node.attributes)).toBe(false);
  });
});
