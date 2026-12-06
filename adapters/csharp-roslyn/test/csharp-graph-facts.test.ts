/**
 * adapters/csharp-roslyn graph facts — gate 6 (Test / TESTS), A6 (file-level
 * IMPORTS) and the INHERITS / IMPLEMENTS conformance check (CD2: same node
 * kinds, edge direction, resolution labels and evidence as the TypeScript
 * adapter).
 *
 * The real Roslyn worker runs (fixed `dotnet exec`, argument array, no shell)
 * on small in-memory workspaces. Test frameworks are declared in a stub source
 * file under their real namespaces, so the attributes bind through the
 * SemanticModel exactly as they would with restored packages; the same
 * workspace without that stub file models "packages not restored" (the
 * attribute types do not bind and the heuristic fallback applies).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createSnapshot, type SnapshotEdgeInput } from "@causoryn/domain";
import { buildRoslynWorkerBinary } from "../../../tests/roslyn-worker-build.js";
import { analyzeCSharpWorkspace, type RoslynAdapterResult } from "../src/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKER_DLL = join(
  REPO_ROOT,
  "native",
  "roslyn-worker",
  "bin",
  "Debug",
  "net10.0",
  "Causoryn.RoslynWorker.dll",
);

const dotnetAvailable =
  spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!dotnetAvailable) {
  console.error("[csharp-graph-facts] dotnet SDK not found; the suite is skipped (not run)");
} else {
  const build = buildRoslynWorkerBinary();
  if (build.status !== 0 || !existsSync(WORKER_DLL)) {
    throw new Error(
      `worker build failed (exit=${String(build.status)}); graph-facts tests are not run against a stale binary` +
        (build.stdout ? ` [stdout]: ${build.stdout.slice(-400)}` : ""),
    );
  }
}

interface SourceFile {
  readonly path: string;
  readonly content: string;
}

const STUBS: SourceFile = {
  path: "Stubs/TestFrameworks.cs",
  content: [
    "namespace Xunit",
    "{",
    "    public class FactAttribute : System.Attribute { }",
    "    public class TheoryAttribute : FactAttribute { }",
    "    public class InlineDataAttribute : System.Attribute { public InlineDataAttribute(params object[] data) { } }",
    "    public static class Assert { public static void Equal(int expected, int actual) { } }",
    "}",
    "namespace NUnit.Framework",
    "{",
    "    public class TestFixtureAttribute : System.Attribute { }",
    "    public class TestAttribute : System.Attribute { }",
    "    public class TestCaseAttribute : System.Attribute { public TestCaseAttribute(params object[] data) { } }",
    "    public class TestCaseSourceAttribute : System.Attribute { public TestCaseSourceAttribute(string name) { } }",
    "}",
    "namespace Microsoft.VisualStudio.TestTools.UnitTesting",
    "{",
    "    public class TestClassAttribute : System.Attribute { }",
    "    public class TestMethodAttribute : System.Attribute { }",
    "    public class DataTestMethodAttribute : TestMethodAttribute { }",
    "}",
    "",
  ].join("\n"),
};

const PRODUCTION: readonly SourceFile[] = [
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
    path: "src/Pricing.cs",
    content: [
      "using Acme.Core;",
      "",
      "namespace Acme.Billing;",
      "",
      "public class Pricing",
      "{",
      "    private readonly Calculator _calculator = new Calculator();",
      "",
      "    public int Total(int a, int b) => _calculator.Add(a, b) + _calculator.Twice(a);",
      "",
      "    public string Label() => System.Console.Title;",
      "}",
      "",
    ].join("\n"),
  },
  {
    // `using` of a namespace whose types are never referenced: no IMPORTS edge.
    path: "src/UsingOnly.cs",
    content: [
      "using Acme.Core;",
      "",
      "namespace Acme.Misc;",
      "",
      "public class Plain",
      "{",
      "    public int Value => 1;",
      "}",
      "",
    ].join("\n"),
  },
  {
    // A type declared in two files (partial): referencing it imports both files.
    path: "src/Order.Part1.cs",
    content: "namespace Acme.Core;\n\npublic partial class Order\n{\n    public int Id => 1;\n}\n",
  },
  {
    path: "src/Order.Part2.cs",
    content: "namespace Acme.Core;\n\npublic partial class Order\n{\n    public int Total => 2;\n}\n",
  },
  {
    path: "src/OrderReader.cs",
    content: [
      "namespace Acme.Billing;",
      "",
      "public class OrderReader",
      "{",
      "    public int Read(Acme.Core.Order order) => order.Id;",
      "}",
      "",
    ].join("\n"),
  },
];

const TEST_FILES: readonly SourceFile[] = [
  {
    path: "tests/CalculatorXunitTests.cs",
    content: [
      "using Acme.Core;",
      "using Xunit;",
      "",
      "namespace Acme.Tests;",
      "",
      "public class SkippableFactAttribute : FactAttribute { }",
      "",
      "public class CalculatorXunitTests",
      "{",
      "    [Fact]",
      "    public void AddsNumbers()",
      "    {",
      "        var calculator = MakeCalculator();",
      "        Assert.Equal(3, calculator.Add(1, 2));",
      "    }",
      "",
      "    [Theory]",
      "    [InlineData(1, 2)]",
      "    public void TwiceIsDouble(int a, int b)",
      "    {",
      "        Assert.Equal(a * 2, new Calculator().Twice(a));",
      "    }",
      "",
      "    [SkippableFact]",
      "    public void DerivedAttribute()",
      "    {",
      "        Assert.Equal(1, new Calculator().Add(0, 1));",
      "    }",
      "",
      "    [Fact]",
      "    public void CallsAnotherTest()",
      "    {",
      "        AddsNumbers();",
      "    }",
      "",
      "    private static Calculator MakeCalculator() => new Calculator();",
      "",
      "    public int NotATest() => new Calculator().Add(1, 1);",
      "}",
      "",
    ].join("\n"),
  },
  {
    path: "tests/CalculatorNUnitTests.cs",
    content: [
      "using Acme.Core;",
      "using NUnit.Framework;",
      "",
      "namespace Acme.Tests;",
      "",
      "[TestFixture]",
      "public class CalculatorNUnitTests",
      "{",
      "    [Test]",
      "    public void Adds() { new Calculator().Add(1, 2); }",
      "",
      "    [TestCase(1, 2)]",
      "    public void AddsCase(int a, int b) { new Calculator().Add(a, b); }",
      "",
      "    [TestCaseSource(\"Cases\")]",
      "    public void AddsSource(int a) { new Calculator().Twice(a); }",
      "}",
      "",
    ].join("\n"),
  },
  {
    path: "tests/CalculatorMsTests.cs",
    content: [
      "using Acme.Core;",
      "using Microsoft.VisualStudio.TestTools.UnitTesting;",
      "",
      "namespace Acme.Tests;",
      "",
      "[TestClass]",
      "public class CalculatorMsTests",
      "{",
      "    [TestMethod]",
      "    public void Adds() { new Calculator().Add(1, 2); }",
      "",
      "    [DataTestMethod]",
      "    public void AddsData() { new Calculator().Twice(2); }",
      "}",
      "",
    ].join("\n"),
  },
];

/** A `Fact` that is not a test attribute (declared in the project itself, outside the known namespaces). */
const LOOKALIKE: SourceFile = {
  path: "src/Lookalike.cs",
  content: [
    "using System;",
    "",
    "namespace Acme.Other;",
    "",
    "public class FactAttribute : Attribute { }",
    "",
    "public class NotTests",
    "{",
    "    [Fact]",
    "    public void LooksLikeATest() { }",
    "",
    "    [Obsolete]",
    "    public void Old() { }",
    "}",
    "",
  ].join("\n"),
};

const HIERARCHY: SourceFile = {
  path: "src/Hierarchy.cs",
  content: [
    "namespace Acme.Types;",
    "",
    "public interface IShape { }",
    "public class Shape { }",
    "public class Circle : Shape, IShape, System.IDisposable, Missing.Contract",
    "{",
    "    public void Dispose() { }",
    "}",
    "public interface IRound : IShape { }",
    "",
  ].join("\n"),
};

function workspace(...groups: Array<readonly SourceFile[] | SourceFile>): SourceFile[] {
  return groups.flatMap((group) => (Array.isArray(group) ? [...group] : [group as SourceFile]));
}

async function analyze(files: SourceFile[], label: string): Promise<RoslynAdapterResult> {
  const result = await analyzeCSharpWorkspace({
    workspaceId: `graph-facts-${label}`,
    files,
    options: { requestTimeoutMs: 60_000 },
  });
  expect(result.workerAvailable).toBe(true);
  return result;
}

function edgesOf(result: RoslynAdapterResult, kind: string): SnapshotEdgeInput[] {
  return result.edges.filter((edge) => edge.kind === kind);
}

function pair(edge: SnapshotEdgeInput): string {
  return `${edge.from.kind}:${edge.from.qualifiedName} -> ${edge.to.kind}:${edge.to.qualifiedName}`;
}

describe.skipIf(!dotnetAvailable)("csharp graph facts: Test / TESTS / IMPORTS / hierarchy", () => {
  let bound: RoslynAdapterResult;
  let boundAgain: RoslynAdapterResult;
  let unbound: RoslynAdapterResult;
  let noTests: RoslynAdapterResult;
  let hierarchy: RoslynAdapterResult;

  beforeAll(async () => {
    const boundFiles = workspace(STUBS, PRODUCTION, TEST_FILES, LOOKALIKE);
    bound = await analyze(boundFiles, "bound");
    boundAgain = await analyze(boundFiles, "bound");
    // Same workspace without the stub file: the attributes cannot be bound.
    unbound = await analyze(workspace(PRODUCTION, TEST_FILES), "unbound");
    noTests = await analyze(workspace(PRODUCTION), "no-tests");
    hierarchy = await analyze(workspace(HIERARCHY), "hierarchy");
  }, 240_000);

  describe("Test nodes", () => {
    it("emits a Test node for every attribute-recognised test method (xUnit, NUnit, MSTest)", () => {
      const tests = bound.nodes
        .filter((node) => node.kind === "Test")
        .map((node) => `${node.relativePath ?? ""}::${node.qualifiedName}`)
        .sort();
      expect(tests).toEqual([
        "tests/CalculatorMsTests.cs::Acme.Tests.CalculatorMsTests.Adds",
        "tests/CalculatorMsTests.cs::Acme.Tests.CalculatorMsTests.AddsData",
        "tests/CalculatorNUnitTests.cs::Acme.Tests.CalculatorNUnitTests.Adds",
        "tests/CalculatorNUnitTests.cs::Acme.Tests.CalculatorNUnitTests.AddsCase",
        "tests/CalculatorNUnitTests.cs::Acme.Tests.CalculatorNUnitTests.AddsSource",
        "tests/CalculatorXunitTests.cs::Acme.Tests.CalculatorXunitTests.AddsNumbers",
        "tests/CalculatorXunitTests.cs::Acme.Tests.CalculatorXunitTests.CallsAnotherTest",
        "tests/CalculatorXunitTests.cs::Acme.Tests.CalculatorXunitTests.DerivedAttribute",
        "tests/CalculatorXunitTests.cs::Acme.Tests.CalculatorXunitTests.TwiceIsDouble",
      ]);
    });

    it("labels each Test node with its framework and a language/path like other declarations", () => {
      const frameworks = new Map(
        bound.nodes
          .filter((node) => node.kind === "Test")
          .map((node) => [node.qualifiedName, node.attributes?.["framework"]] as const),
      );
      expect(frameworks.get("Acme.Tests.CalculatorXunitTests.AddsNumbers")).toBe("xunit");
      expect(frameworks.get("Acme.Tests.CalculatorNUnitTests.AddsCase")).toBe("nunit");
      expect(frameworks.get("Acme.Tests.CalculatorMsTests.AddsData")).toBe("mstest");
      for (const node of bound.nodes.filter((entry) => entry.kind === "Test")) {
        expect(node.language).toBe("csharp");
        expect(node.location?.startLine).toBeGreaterThan(0);
      }
    });

    it("connects the declaring class to each Test node with a verified CONTAINS edge and span evidence", () => {
      const contains = edgesOf(bound, "CONTAINS").filter((edge) => edge.to.kind === "Test");
      expect(contains.length).toBe(9);
      for (const edge of contains) {
        expect(edge.from.kind).toBe("Class");
        expect(edge.to.qualifiedName.startsWith(`${edge.from.qualifiedName}.`)).toBe(true);
        expect(edge.from.relativePath).toBe(edge.to.relativePath);
        expect(edge.resolution).toBe("verified");
        expect((edge.evidence?.length ?? 0)).toBeGreaterThan(0);
        expect(edge.evidence?.[0]?.span?.relativePath).toBe(edge.to.relativePath);
      }
      expect(contains.map(pair)).toContain(
        "Class:Acme.Tests.CalculatorXunitTests -> Test:Acme.Tests.CalculatorXunitTests.AddsNumbers",
      );
    });

    it("replaces the Method node: a test method is one node, with no Method twin of the same name and path", () => {
      for (const test of bound.nodes.filter((node) => node.kind === "Test")) {
        const twins = bound.nodes.filter(
          (node) =>
            node.qualifiedName === test.qualifiedName && node.relativePath === test.relativePath,
        );
        expect(twins.map((node) => node.kind)).toEqual(["Test"]);
      }
      const keys = bound.nodes.map((node) => `${node.relativePath ?? ""}::${node.qualifiedName}`);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it("does not tag helpers, plain methods, look-alike attributes or non-test attributes", () => {
      const names = bound.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName);
      expect(names).not.toContain("Acme.Tests.CalculatorXunitTests.MakeCalculator");
      expect(names).not.toContain("Acme.Tests.CalculatorXunitTests.NotATest");
      expect(names).not.toContain("Acme.Other.NotTests.LooksLikeATest");
      expect(names).not.toContain("Acme.Other.NotTests.Old");
      // The helper is still an ordinary Method node.
      expect(
        bound.nodes.some(
          (node) =>
            node.kind === "Method" && node.qualifiedName === "Acme.Tests.CalculatorXunitTests.MakeCalculator",
        ),
      ).toBe(true);
    });

    it("emits no Test node and no TESTS edge when the workspace has no tests", () => {
      expect(noTests.nodes.some((node) => node.kind === "Test")).toBe(false);
      expect(edgesOf(noTests, "TESTS")).toEqual([]);
    });
  });

  describe("TESTS edges", () => {
    it("links a test to the in-workspace symbols it invokes or constructs (verified)", () => {
      const tests = edgesOf(bound, "TESTS").map(pair);
      expect(tests).toContain(
        "Test:Acme.Tests.CalculatorXunitTests.AddsNumbers -> Method:Acme.Core.Calculator.Add",
      );
      expect(tests).toContain(
        "Test:Acme.Tests.CalculatorXunitTests.TwiceIsDouble -> Method:Acme.Core.Calculator.Twice",
      );
      expect(tests).toContain(
        "Test:Acme.Tests.CalculatorXunitTests.TwiceIsDouble -> Class:Acme.Core.Calculator",
      );
      expect(tests).toContain("Test:Acme.Tests.CalculatorNUnitTests.AddsSource -> Method:Acme.Core.Calculator.Twice");
      expect(tests).toContain("Test:Acme.Tests.CalculatorMsTests.Adds -> Method:Acme.Core.Calculator.Add");
      for (const edge of edgesOf(bound, "TESTS")) {
        expect(edge.from.kind).toBe("Test");
        expect(edge.resolution).toBe("verified");
        expect((edge.evidence?.length ?? 0)).toBeGreaterThan(0);
        expect(edge.evidence?.[0]?.span?.relativePath).toBe(edge.from.relativePath);
      }
    });

    it("follows helper calls in the test file like the TypeScript adapter, but never targets tests or externals", () => {
      const tests = edgesOf(bound, "TESTS");
      expect(tests.map(pair)).toContain(
        "Test:Acme.Tests.CalculatorXunitTests.AddsNumbers -> Method:Acme.Tests.CalculatorXunitTests.MakeCalculator",
      );
      for (const edge of tests) {
        expect(edge.to.kind).not.toBe("Test");
        expect(edge.to.kind).not.toBe("UnknownExternal");
        expect(edge.to.relativePath).toBeDefined();
      }
      // A test calling another test method gets a CALLS edge but no TESTS edge.
      expect(tests.map(pair)).not.toContain(
        "Test:Acme.Tests.CalculatorXunitTests.CallsAnotherTest -> Method:Acme.Tests.CalculatorXunitTests.AddsNumbers",
      );
      // Assert.Equal is declared in the workspace stub: that is an in-workspace target.
      expect(tests.map(pair)).toContain(
        "Test:Acme.Tests.CalculatorXunitTests.AddsNumbers -> Method:Xunit.Assert.Equal",
      );
    });

    it("makes the Test node the only caller of its body: one CALLS edge per call site, one evidence entry", () => {
      const calls = edgesOf(bound, "CALLS");
      expect(calls.map(pair)).toContain(
        "Test:Acme.Tests.CalculatorXunitTests.AddsNumbers -> Method:Acme.Core.Calculator.Add",
      );
      // A test calling another test: Test -> Test, still one CALLS edge.
      expect(calls.map(pair)).toContain(
        "Test:Acme.Tests.CalculatorXunitTests.CallsAnotherTest -> Test:Acme.Tests.CalculatorXunitTests.AddsNumbers",
      );
      const testNames = new Set(bound.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName));
      for (const edge of calls) {
        // No CALLS edge starts at a Method node that carries a test's name (there is no such node).
        if (edge.from.kind === "Method") expect(testNames.has(edge.from.qualifiedName)).toBe(false);
      }
      const addsNumbers = calls.filter(
        (edge) =>
          edge.from.qualifiedName === "Acme.Tests.CalculatorXunitTests.AddsNumbers" &&
          edge.to.qualifiedName === "Acme.Core.Calculator.Add",
      );
      expect(addsNumbers).toHaveLength(1);
      expect(addsNumbers[0]?.evidence).toHaveLength(1);
    });

    it("labels tests heuristic when the attribute types cannot be bound (packages not restored)", () => {
      const tests = unbound.nodes.filter((node) => node.kind === "Test");
      expect(tests.map((node) => node.qualifiedName).sort()).toEqual(
        bound.nodes
          .filter((node) => node.kind === "Test" && node.qualifiedName !== "Acme.Tests.CalculatorXunitTests.DerivedAttribute")
          .map((node) => node.qualifiedName)
          .sort(),
      );
      const contains = edgesOf(unbound, "CONTAINS").filter((edge) => edge.to.kind === "Test");
      expect(contains.length).toBe(tests.length);
      for (const edge of contains) {
        expect(edge.resolution).toBe("heuristic");
        expect(edge.ambiguity?.candidates.length).toBeGreaterThan(0);
        expect(edge.ambiguity?.reason).toContain("could not be bound");
      }
      const testsEdges = edgesOf(unbound, "TESTS");
      expect(testsEdges.length).toBeGreaterThan(0);
      for (const edge of testsEdges) {
        expect(edge.resolution).toBe("heuristic");
        expect(edge.ambiguity?.candidates.length).toBeGreaterThan(0);
      }
      expect(
        unbound.nodes.find((node) => node.kind === "Test" && node.qualifiedName === "Acme.Tests.CalculatorMsTests.Adds")?.attributes?.[
          "framework"
        ],
      ).toBe("mstest");
      // An ambiguous simple name (Theory: xUnit or NUnit) is labelled "unknown".
      expect(
        unbound.nodes.find((node) => node.kind === "Test" && node.qualifiedName === "Acme.Tests.CalculatorXunitTests.TwiceIsDouble")
          ?.attributes?.["framework"],
      ).toBe("unknown");
    });
  });

  describe("IMPORTS edges", () => {
    it("reports importEdges: true", () => {
      expect(bound.capabilities.importEdges).toBe(true);
    });

    it("imports the file that declares a referenced type (verified, evidence at the first reference)", () => {
      const imports = edgesOf(bound, "IMPORTS");
      const edge = imports.find(
        (candidate) => candidate.from.qualifiedName === "src/Pricing.cs" && candidate.to.qualifiedName === "src/Calculator.cs",
      );
      expect(edge).toBeDefined();
      expect(edge?.from.kind).toBe("File");
      expect(edge?.to.kind).toBe("File");
      expect(edge?.to.relativePath).toBe("src/Calculator.cs");
      expect(edge?.resolution).toBe("verified");
      expect((edge?.evidence?.length ?? 0)).toBe(1);
      expect(edge?.evidence?.[0]?.kind).toBe("semantic-symbol");
      expect(edge?.evidence?.[0]?.span?.relativePath).toBe("src/Pricing.cs");
      // First reference in document order: the `Calculator` field type on line 7.
      expect(edge?.evidence?.[0]?.span?.startLine).toBe(7);
    });

    it("creates no edge for a using directive whose namespace types are never referenced", () => {
      expect(
        edgesOf(bound, "IMPORTS").filter((edge) => edge.from.qualifiedName === "src/UsingOnly.cs"),
      ).toEqual([]);
    });

    it("imports every declaring file of a partial type, deduplicated, and never the file itself", () => {
      const fromReader = edgesOf(bound, "IMPORTS")
        .filter((edge) => edge.from.qualifiedName === "src/OrderReader.cs")
        .map((edge) => edge.to.qualifiedName);
      expect(fromReader).toEqual(["src/Order.Part1.cs", "src/Order.Part2.cs"]);
      for (const edge of edgesOf(bound, "IMPORTS")) {
        expect(edge.from.qualifiedName).not.toBe(edge.to.qualifiedName);
      }
      const keys = edgesOf(bound, "IMPORTS").map(pair);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it("creates no IMPORTS edge to types outside the workspace (BCL, packages)", () => {
      for (const edge of edgesOf(bound, "IMPORTS")) {
        expect(edge.to.kind).toBe("File");
        expect(edge.to.relativePath).toBeDefined();
      }
      expect(
        edgesOf(bound, "IMPORTS").some((edge) => edge.to.qualifiedName.startsWith("System")),
      ).toBe(false);
    });

    it("imports the stub file from test files that reference its attribute types", () => {
      const toStubs = edgesOf(bound, "IMPORTS")
        .filter((edge) => edge.to.qualifiedName === "Stubs/TestFrameworks.cs")
        .map((edge) => edge.from.qualifiedName)
        .sort();
      expect(toStubs).toEqual([
        "tests/CalculatorMsTests.cs",
        "tests/CalculatorNUnitTests.cs",
        "tests/CalculatorXunitTests.cs",
      ]);
    });
  });

  describe("INHERITS / IMPLEMENTS follow the TypeScript adapter conventions", () => {
    it("emits owner -> target edges, verified in-workspace and for external types, unresolved otherwise", () => {
      const inherits = edgesOf(hierarchy, "INHERITS").map(pair);
      const implement = edgesOf(hierarchy, "IMPLEMENTS").map(pair);
      expect(inherits).toContain("Class:Acme.Types.Circle -> Class:Acme.Types.Shape");
      expect(inherits).toContain("Interface:Acme.Types.IRound -> Interface:Acme.Types.IShape");
      expect(implement).toContain("Class:Acme.Types.Circle -> Interface:Acme.Types.IShape");
      expect(implement).toContain("Class:Acme.Types.Circle -> UnknownExternal:System.IDisposable");

      const byTarget = new Map(
        [...edgesOf(hierarchy, "INHERITS"), ...edgesOf(hierarchy, "IMPLEMENTS")].map(
          (edge) => [edge.to.qualifiedName, edge] as const,
        ),
      );
      expect(byTarget.get("Acme.Types.Shape")?.resolution).toBe("verified");
      expect(byTarget.get("System.IDisposable")?.resolution).toBe("verified");
      const unresolved = byTarget.get("Missing.Contract");
      expect(unresolved?.resolution).toBe("unresolved");
      expect(unresolved?.to.kind).toBe("UnknownExternal");
      for (const edge of byTarget.values()) {
        expect((edge.evidence?.length ?? 0)).toBeGreaterThan(0);
      }
    });
  });

  describe("partial methods and overloads", () => {
    const SVC: SourceFile = {
      path: "src/Svc.cs",
      content: "namespace T;\n\npublic class Svc\n{\n    public void Run() { }\n}\n",
    };

    it("treats a partial test method as one Test node whichever part carries the attribute", async () => {
      const partials: SourceFile[] = [
        {
          path: "tests/Q.Part1.cs",
          content: [
            "namespace T;",
            "",
            "public partial class Q",
            "{",
            "    [Xunit.Fact] public partial void OnDefinition();",
            "    public partial void OnImplementation();",
            "    [Xunit.Fact] public partial void CrossFile();",
            "}",
            "",
          ].join("\n"),
        },
        {
          path: "tests/Q.Part2.cs",
          content: [
            "namespace T;",
            "",
            "public partial class Q",
            "{",
            "    public partial void OnDefinition() { new Svc().Run(); }",
            "    [Xunit.Fact] public partial void OnImplementation() { new Svc().Run(); }",
            "    public partial void CrossFile() { new Svc().Run(); }",
            "}",
            "",
          ].join("\n"),
        },
      ];
      const result = await analyze(workspace(STUBS, SVC, partials), "partial-tests");
      for (const name of ["OnDefinition", "OnImplementation", "CrossFile"]) {
        const nodes = result.nodes.filter((node) => node.qualifiedName === `T.Q.${name}`);
        expect(nodes.map((node) => `${node.kind}@${node.relativePath ?? ""}`)).toEqual([`Test@tests/Q.Part2.cs`]);
        expect(edgesOf(result, "CALLS").map(pair)).toContain(`Test:T.Q.${name} -> Method:T.Svc.Run`);
        expect(edgesOf(result, "TESTS").map(pair)).toContain(`Test:T.Q.${name} -> Method:T.Svc.Run`);
        expect(edgesOf(result, "CONTAINS").map(pair)).toContain(`Class:T.Q -> Test:T.Q.${name}`);
      }
    }, 120_000);

    it("decides that a TESTS target is itself a test by symbol, not by name (an overload of a test name stays a target)", async () => {
      const overloads: SourceFile = {
        path: "tests/Overloads.cs",
        content: [
          "namespace T;",
          "",
          "public class Ov",
          "{",
          "    [Xunit.Fact] public void Check() { new Svc().Run(); }",
          "    public void Check(int x) { new Svc().Run(); }",
          "    [Xunit.Fact] public void Other() { Check(1); Check(); }",
          "}",
          "",
        ].join("\n"),
      };
      const result = await analyze(workspace(STUBS, SVC, overloads), "overload-tests");
      const tests = edgesOf(result, "TESTS").map(pair);
      // The helper overload Check(int) is a Method node and keeps its TESTS edge ...
      expect(tests).toContain("Test:T.Ov.Other -> Method:T.Ov.Check");
      // ... while the call of the test method Check() gets none (CALLS only).
      expect(tests).not.toContain("Test:T.Ov.Other -> Test:T.Ov.Check");
      expect(edgesOf(result, "CALLS").map(pair)).toContain("Test:T.Ov.Other -> Test:T.Ov.Check");
    }, 120_000);
  });

  describe("bounded work (IMPORTS)", () => {
    const importsNoteOf = (result: RoslynAdapterResult, path: string) =>
      result.diagnostics.filter((entry) => entry.relativePath === path && entry.message.includes("IMPORTS"));

    it("skips only the over-deep statement of a member, reports it as partial with path and line, and keeps the signature's edge", async () => {
      const lines = [
        "public class DeepChain",
        "{",
        "    public DeepChain Next() => this;",
        "",
        `    public void Deep(Acme.Core.Calculator signatureOnly) { this${".Next()".repeat(700)}; }`,
        "}",
        "",
      ];
      const deep = { path: "src/DeepChain.cs", content: lines.join("\n") };
      const result = await analyze(workspace(PRODUCTION, deep), "deep-member");
      const notes = importsNoteOf(result, "src/DeepChain.cs");
      expect(notes).toHaveLength(1);
      expect(notes[0]?.code).toBe("ADAPTER_INTERNAL");
      expect(notes[0]?.line).toBe(5);
      expect(result.state).toBe("partial");
      expect(result.warnings.some((warning) => warning.includes("IMPORTS depth limit exceeded: src/DeepChain.cs"))).toBe(true);
      // `Calculator` appears only in the signature of the member whose body was skipped.
      expect(
        edgesOf(result, "IMPORTS").some(
          (edge) => edge.from.qualifiedName === "src/DeepChain.cs" && edge.to.qualifiedName === "src/Calculator.cs",
        ),
      ).toBe(true);
    }, 120_000);

    it("resolves a region of about 900 levels (below the shared 1000-level bound) without a diagnostic", async () => {
      const content = [
        "public class MidChain",
        "{",
        "    public MidChain Next() => this;",
        "    public MidChain Take(object value) => this;",
        `    public void Mid() { this${".Next()".repeat(440)}.Take(new Acme.Core.Calculator()); }`,
        "}",
        "",
      ].join("\n");
      const result = await analyze(workspace(PRODUCTION, { path: "src/MidChain.cs", content }), "mid-member");
      expect(importsNoteOf(result, "src/MidChain.cs")).toEqual([]);
      expect(
        edgesOf(result, "IMPORTS").some(
          (edge) => edge.from.qualifiedName === "src/MidChain.cs" && edge.to.qualifiedName === "src/Calculator.cs",
        ),
      ).toBe(true);
    }, 120_000);

    it("stops resolving after the per-file name limit, keeps what it found and reports partial", async () => {
      const names = Array.from({ length: 110_000 }, () => "a").join(", ");
      const content = [
        "public class Wide",
        "{",
        "    public int Count()",
        "    {",
        "        int a = 1;",
        `        int[] table = { ${names} };`,
        "        Acme.Core.Calculator late = null;",
        "        return table.Length;",
        "    }",
        "}",
        "",
      ].join("\n");
      const result = await analyze(workspace(PRODUCTION, { path: "src/Wide.cs", content }), "name-limit");
      const notes = importsNoteOf(result, "src/Wide.cs");
      expect(notes).toHaveLength(1);
      expect(notes[0]?.code).toBe("ADAPTER_INTERNAL");
      expect(notes[0]?.message).toContain("scan limit");
      expect(result.state).toBe("partial");
      expect(result.warnings.some((warning) => warning.includes("IMPORTS scan limit reached: src/Wide.cs"))).toBe(true);
    }, 180_000);

    it("stays bounded for deep syntax outside members (using alias, base list) and flags those files", async () => {
      const nested = (open: string, close: string) => `${open.repeat(4000)}int${close.repeat(4000)}`;
      const files: SourceFile[] = [
        {
          path: "src/EvilUsing.cs",
          content: `using Evil = ${nested("System.Collections.Generic.List<", ">")};\n\npublic class EvilUsing { }\n`,
        },
        {
          path: "src/EvilBase.cs",
          content: `public class B<T> { }\n\npublic class EvilBase : ${nested("B<", ">")} { }\n`,
        },
      ];
      const started = Date.now();
      const result = await analyze(workspace(PRODUCTION, files), "outside-members");
      expect(Date.now() - started).toBeLessThan(40_000);
      for (const path of ["src/EvilUsing.cs", "src/EvilBase.cs"]) {
        expect(importsNoteOf(result, path).length).toBeGreaterThan(0);
      }
      expect(result.state).toBe("partial");
      // Ordinary files next to them are analysed as usual.
      expect(
        edgesOf(result, "IMPORTS").some(
          (edge) => edge.from.qualifiedName === "src/Pricing.cs" && edge.to.qualifiedName === "src/Calculator.cs",
        ),
      ).toBe(true);
    }, 120_000);
  });

  describe("snapshot and determinism", () => {
    it("two runs over the same input are byte-identical", () => {
      expect(JSON.stringify(boundAgain)).toBe(JSON.stringify(bound));
    });

    it("the result feeds createSnapshot (no dangling edge, verified edges keep evidence)", () => {
      for (const result of [bound, unbound]) {
        const snapshot = createSnapshot({
          workspaceId: "graph-facts-snapshot",
          revision: { id: "rev-graph-facts", sequence: 0 },
          configHash: "graph-facts-config",
          analyzerFingerprint: `roslyn-worker@${result.analyzerVersion}`,
          state: result.state === "partial" ? "partial" : "ready",
          createdAt: "2026-12-05T00:00:00.000Z",
          nodes: result.nodes,
          edges: result.edges,
          evidence: result.evidence,
        });
        const kinds = new Set(snapshot.edges.map((edge) => edge.kind));
        expect(kinds.has("TESTS")).toBe(true);
        expect(kinds.has("IMPORTS")).toBe(true);
        for (const edge of snapshot.edges.filter((entry) => entry.resolution === "verified")) {
          expect(edge.evidenceIds.length).toBeGreaterThan(0);
        }
      }
    });
  });
});
