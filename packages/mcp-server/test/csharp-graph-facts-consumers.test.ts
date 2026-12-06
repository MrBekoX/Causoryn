/**
 * C# graph facts as the query tools see them (consumer level of WP3-cs).
 *
 * The real Roslyn worker analyses a small in-memory workspace; its output goes
 * through `createSnapshot` and then through the consumers that read it by
 * qualifiedName: the symbol resolver of the MCP tools, the impact analysis and
 * the preflight test plan. A C# test method is ONE node of kind Test (it replaces
 * the Method node, as in the Go, Python and Rust sidecars), so
 * - its qualifiedName resolves without AMBIGUOUS_SYMBOL,
 * - impact analysis and the test plan list it once, not once as a Method and once
 *   as a Test.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { analyzeCSharpWorkspace, type RoslynAdapterResult } from "@causoryn/adapter-csharp-roslyn";
import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";
import { analyzeImpact } from "@causoryn/graph";
import { deriveTestPlan } from "@causoryn/preflight";
import { buildRoslynWorkerBinary } from "../../../tests/roslyn-worker-build.js";
import { resolveSymbolNode } from "../src/tools/shared/symbol-resolve.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKER_DLL = join(REPO_ROOT, "native", "roslyn-worker", "bin", "Debug", "net10.0", "Causoryn.RoslynWorker.dll");

const dotnetAvailable = spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!dotnetAvailable) {
  console.error("[csharp-graph-facts-consumers] dotnet SDK not found; the suite is skipped (not run)");
} else {
  const build = buildRoslynWorkerBinary();
  if (build.status !== 0 || !existsSync(WORKER_DLL)) {
    throw new Error(`worker build failed (exit=${String(build.status)}); consumer tests are not run against a stale binary`);
  }
}

const FILES = [
  {
    path: "Stubs/Xunit.cs",
    content: [
      "namespace Xunit",
      "{",
      "    public class FactAttribute : System.Attribute { }",
      "    public static class Assert { public static void Equal(int expected, int actual) { } }",
      "}",
      "",
    ].join("\n"),
  },
  {
    path: "src/Calculator.cs",
    content: [
      "namespace Acme.Core;",
      "",
      "public class Calculator",
      "{",
      "    public int Add(int a, int b) => a + b;",
      "",
      "    public int Twice(int a) => Add(a, a);",
      "}",
      "",
    ].join("\n"),
  },
  {
    path: "tests/CalcTests.cs",
    content: [
      "using Acme.Core;",
      "using Xunit;",
      "",
      "namespace Acme.Tests;",
      "",
      "public class CalcTests",
      "{",
      "    [Fact]",
      "    public void AddsNumbers()",
      "    {",
      "        Assert.Equal(3, new Calculator().Add(1, 2));",
      "    }",
      "",
      "    [Fact]",
      "    public void TwiceUsesAdd()",
      "    {",
      "        new Calculator().Twice(1);",
      "    }",
      "}",
      "",
    ].join("\n"),
  },
];

const TEST_NAME = "Acme.Tests.CalcTests.AddsNumbers";

describe.skipIf(!dotnetAvailable)("csharp graph facts through the query consumers", () => {
  let result: RoslynAdapterResult;
  let snapshot: SnapshotGraph;

  beforeAll(async () => {
    result = await analyzeCSharpWorkspace({
      workspaceId: "graph-facts-consumers",
      files: FILES,
      options: { requestTimeoutMs: 60_000 },
    });
    expect(result.workerAvailable).toBe(true);
    snapshot = createSnapshot({
      workspaceId: "graph-facts-consumers",
      revision: { id: "rev-consumers", sequence: 0 },
      configHash: "graph-facts-consumers-config",
      analyzerFingerprint: `roslyn-worker@${result.analyzerVersion}`,
      state: result.state === "partial" ? "partial" : "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
      nodes: result.nodes,
      edges: result.edges,
      evidence: result.evidence,
    });
  }, 120_000);

  it("a test method is one node: no Method twin with the same qualifiedName", () => {
    const named = snapshot.nodes.filter((node) => node.qualifiedName === TEST_NAME);
    expect(named.map((node) => node.kind)).toEqual(["Test"]);
  });

  it("resolves the test method by qualifiedName without AMBIGUOUS_SYMBOL", () => {
    const node = resolveSymbolNode(snapshot, TEST_NAME);
    expect(node.kind).toBe("Test");
    expect(node.qualifiedName).toBe(TEST_NAME);
  });

  it("impact analysis of the tested method lists the test once, with no Method twin", () => {
    const impact = analyzeImpact(snapshot, { targets: ["Acme.Core.Calculator.Add"] });
    expect(impact.unresolvedTargets).toEqual([]);
    const listed = impact.affectedNodes.filter((node) => node.qualifiedName === TEST_NAME);
    expect(listed.map((node) => node.kind)).toEqual(["Test"]);
    // The test method can also be the impact target itself.
    const asTarget = analyzeImpact(snapshot, { targets: [TEST_NAME] });
    expect(asTarget.unresolvedTargets).toEqual([]);
    expect(asTarget.targets.map((target) => target.kind)).toEqual(["Test"]);
  });

  it("the preflight test plan proposes each test once per changed symbol (direct and call-site)", () => {
    const plan = deriveTestPlan(snapshot, { changedSymbols: ["Acme.Core.Calculator.Add"] });
    expect(plan.unresolvedSymbols).toEqual([]);
    const forAddsNumbers = plan.candidates.filter((candidate) => candidate.testQualifiedName === TEST_NAME);
    expect(forAddsNumbers).toHaveLength(1);
    expect(forAddsNumbers[0]?.testKind).toBe("Test");
    expect(forAddsNumbers[0]?.matchLevel).toBe("direct");
    // TwiceUsesAdd reaches Add through Calculator.Twice: a call-site candidate, one per test.
    const viaTwice = plan.candidates.filter((candidate) => candidate.testQualifiedName === "Acme.Tests.CalcTests.TwiceUsesAdd");
    expect(viaTwice).toHaveLength(1);
    expect(plan.candidates.every((candidate) => candidate.testKind === "Test")).toBe(true);
  });

  it("each CALLS edge of a test body has one caller and one evidence entry (no double charge)", () => {
    const test = snapshot.nodes.find((node) => node.kind === "Test" && node.qualifiedName === TEST_NAME);
    const add = snapshot.nodes.find((node) => node.qualifiedName === "Acme.Core.Calculator.Add");
    expect(test).toBeDefined();
    expect(add).toBeDefined();
    const calls = snapshot.edges.filter((edge) => edge.kind === "CALLS" && edge.to === add?.id);
    const fromTest = calls.filter((edge) => edge.from === test?.id);
    expect(fromTest).toHaveLength(1);
    expect(fromTest[0]?.evidenceIds).toHaveLength(1);
    // No other caller carries the test's name.
    const callerNames = calls
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.from)?.qualifiedName)
      .filter((name) => name === TEST_NAME);
    expect(callerNames).toHaveLength(1);
  });
});
