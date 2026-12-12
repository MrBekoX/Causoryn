/**
 * Spec-grounded edge-case audit tests for C# / .NET (Roslyn):
 * xUnit / NUnit / MSTest 3 & 4 discovery (incl. [assembly: DiscoverInternals]
 * and invalid Task<T>/ValueTask<T> return types), ASP.NET Core MVC Controllers
 * & Minimal APIs, documented non-goals (CS-05), and cyclomatic complexity (XL-01).
 *
 * Matrix cases covered: CS-02, CS-03, CS-05, XL-01 (CS) (+ extra CS-09, CS-10).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DOTNET_AVAILABLE,
  StubAssemblyPool,
  indexCsWorkspace,
} from "./fixtures/edge-case-audit/cs/harness.js";

const BASIC_CSPROJ = [
  '<Project Sdk="Microsoft.NET.Sdk">',
  "  <PropertyGroup>",
  "    <TargetFramework>net10.0</TargetFramework>",
  "    <ImplicitUsings>enable</ImplicitUsings>",
  "  </PropertyGroup>",
  "</Project>",
  "",
].join("\n");

const WEB_CSPROJ = [
  '<Project Sdk="Microsoft.NET.Sdk.Web">',
  "  <PropertyGroup>",
  "    <TargetFramework>net10.0</TargetFramework>",
  "    <ImplicitUsings>enable</ImplicitUsings>",
  "  </PropertyGroup>",
  "</Project>",
  "",
].join("\n");

describe.skipIf(!DOTNET_AVAILABLE)(
  "C# (Roslyn) Edge-Case Audit — Test Discovery, ASP.NET Core Routes & Non-Goals",
  { timeout: 180_000 },
  () => {
    let stubs: StubAssemblyPool | undefined;

    beforeAll(() => {
      stubs = new StubAssemblyPool();
    }, 180_000);

    afterAll(() => {
      stubs?.dispose();
    });

    // Spec: Microsoft Learn MSTEST0002 & DiscoverInternalsAttribute
    //   https://learn.microsoft.com/en-us/dotnet/core/testing/mstest-analyzers/mstest0002
    //   https://learn.microsoft.com/en-us/dotnet/api/microsoft.visualstudio.testtools.unittesting.discoverinternalsattribute
    //   `[assembly: DiscoverInternals]` instructs MSTest to discover internal [TestClass]
    //   types and internal [TestMethod] methods (without aborting MSTest 4 discovery).
    it("GAP: CS-02 — MSTest 4 [assembly: DiscoverInternals] discovers internal [TestClass]/[TestMethod] without wiping out all assembly tests", async () => {
      const mstest4Dir = stubs!.getReferenceDir("mstest4");
      const ws = await indexCsWorkspace(
        {
          "Tests/Tests.csproj": BASIC_CSPROJ,
          "Tests/Calc.cs": [
            "namespace Acme.Math;",
            "public static class Calc { public static int Add(int a, int b) => a + b; }",
            "",
          ].join("\n"),
          "Tests/OrderTests.cs": [
            "using Microsoft.VisualStudio.TestTools.UnitTesting;",
            "using Acme.Math;",
            "[assembly: DiscoverInternals]",
            "namespace Acme.Tests;",
            "[TestClass]",
            "internal class InternalOrderTests",
            "{",
            "    [TestMethod]",
            "    internal void ComputesTotal() { _ = Calc.Add(1, 2); }",
            "}",
            "[TestClass]",
            "public class PublicOrderTests",
            "{",
            "    [TestMethod]",
            "    public void Smoke() { _ = Calc.Add(2, 3); }",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-02", referenceDirs: [mstest4Dir] },
      );

      expect(
        ws.findNode("Test", "Acme.Tests.PublicOrderTests.Smoke"),
        "MSTest 4 assembly with [assembly: DiscoverInternals] must NOT wipe out PublicOrderTests.Smoke",
      ).toBeDefined();
      expect(
        ws.findNode("Test", "Acme.Tests.InternalOrderTests.ComputesTotal"),
        "MSTest 4 assembly with [assembly: DiscoverInternals] must discover internal test class/method",
      ).toBeDefined();
      expect(
        ws.findEdge("TESTS", "Acme.Tests.InternalOrderTests.ComputesTotal", "Acme.Math.Calc.Add")
          ?.resolution,
      ).toBe("verified");
    });

    // Spec: Microsoft Learn MSTEST0003 — valid MSTest return types are strictly `void`,
    //   non-generic `Task`, and non-generic `ValueTask` (generic `Task<T>` / `ValueTask<T>` are invalid).
    //   https://learn.microsoft.com/en-us/dotnet/core/testing/mstest-analyzers/mstest0003
    it("GAP: CS-03 — MSTest invalid generic Task<T>/ValueTask<T> return type must stay Method, never verified Test", async () => {
      const mstest4Dir = stubs!.getReferenceDir("mstest4");
      const ws = await indexCsWorkspace(
        {
          "Tests/Tests.csproj": BASIC_CSPROJ,
          "Tests/ReturnTypeTests.cs": [
            "using System.Threading.Tasks;",
            "using Microsoft.VisualStudio.TestTools.UnitTesting;",
            "namespace Acme.Tests;",
            "[TestClass]",
            "public class ReturnTypeTests",
            "{",
            "    [TestMethod]",
            "    public async Task<int> ReturnsTaskOfInt() => await Task.FromResult(42);",
            "    [TestMethod]",
            "    public ValueTask<string> ReturnsValueTaskOfString() => ValueTask.FromResult(\"ok\");",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-03", referenceDirs: [mstest4Dir] },
      );

      expect(
        ws.findNode("Test", "Acme.Tests.ReturnTypeTests.ReturnsTaskOfInt"),
        "MSTEST0003: generic Task<int> is an invalid MSTest return type and must NOT be emitted as a Test node",
      ).toBeUndefined();
      expect(
        ws.findNode("Test", "Acme.Tests.ReturnTypeTests.ReturnsValueTaskOfString"),
        "MSTEST0003: generic ValueTask<string> is an invalid MSTest return type and must NOT be emitted as a Test node",
      ).toBeUndefined();
      expect(ws.findNode("Method", "Acme.Tests.ReturnTypeTests.ReturnsTaskOfInt")).toBeDefined();
    });

    // Spec: xUnit v2/v3, NUnit 4/5, MSTest 3/4 discovery rules (regression)
    it("CS-09 — regression: xUnit abstract-base inheritance, NUnit internal fixture, and MSTest 4 strict abort without DiscoverInternals", async () => {
      const xunitDir = stubs!.getReferenceDir("xunit");
      const nunitDir = stubs!.getReferenceDir("nunit");
      const mstest4Dir = stubs!.getReferenceDir("mstest4");

      const wsXunit = await indexCsWorkspace(
        {
          "Tests/Tests.csproj": BASIC_CSPROJ,
          "Tests/Sut.cs": "namespace Acme; public static class Sut { public static int Go() => 1; }\n",
          "Tests/XunitSuite.cs": [
            "using Xunit; using Acme;",
            "namespace Acme.Tests;",
            "public abstract class BaseSpec { [Fact] public void SharedCheck() { _ = Sut.Go(); } }",
            "public class ConcreteSpec : BaseSpec { [Theory][InlineData(1)] public void Runs(int _) { _ = Sut.Go(); } }",
            "internal class HiddenSpec { [Fact] public void Ignored() { _ = Sut.Go(); } }",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-09-xu", referenceDirs: [xunitDir] },
      );

      expect(wsXunit.findNode("Method", "Acme.Tests.BaseSpec.SharedCheck")).toBeDefined();
      expect(wsXunit.findNode("Test", "Acme.Tests.BaseSpec.SharedCheck")).toBeUndefined();
      expect(wsXunit.findNode("Test", "Acme.Tests.ConcreteSpec.SharedCheck")).toBeDefined();
      expect(
        wsXunit.findEdge("TESTS", "Acme.Tests.ConcreteSpec.SharedCheck", "Acme.Sut.Go")?.resolution,
      ).toBe("verified");
      expect(wsXunit.findNode("Test", "Acme.Tests.ConcreteSpec.Runs")).toBeDefined();
      expect(wsXunit.findNode("Test", "Acme.Tests.HiddenSpec.Ignored")).toBeUndefined();

      const wsNunit = await indexCsWorkspace(
        {
          "Tests/Tests.csproj": BASIC_CSPROJ,
          "Tests/NunitSuite.cs": [
            "using NUnit.Framework;",
            "namespace Acme.Tests;",
            "[TestFixture] internal class InternalNunitSuite { [Test] public void Works() { } }",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-09-nu", referenceDirs: [nunitDir] },
      );
      expect(wsNunit.findNode("Test", "Acme.Tests.InternalNunitSuite.Works")).toBeDefined();

      // MSTest 4 WITHOUT [assembly: DiscoverInternals]: internal [TestClass] aborts discovery (spec-correct!)
      const wsMs4Strict = await indexCsWorkspace(
        {
          "Tests/Tests.csproj": BASIC_CSPROJ,
          "Tests/Ms4Strict.cs": [
            "using Microsoft.VisualStudio.TestTools.UnitTesting;",
            "namespace Acme.Tests;",
            "[TestClass] internal class BadInternalClass { [TestMethod] public void A() { } }",
            "[TestClass] public class ValidClass { [TestMethod] public void B() { } }",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-09-ms4", referenceDirs: [mstest4Dir] },
      );
      expect(wsMs4Strict.findNodes("Test")).toEqual([]);
      expect(wsMs4Strict.warnings.some((w) => /mstest/i.test(w))).toBe(true);
    });

    // Spec: ASP.NET Core 9/10 MVC Controllers & Minimal APIs
    //   https://learn.microsoft.com/en-us/aspnet/core/mvc/controllers/routing
    //   https://learn.microsoft.com/en-us/aspnet/core/fundamentals/minimal-apis/route-handlers
    it("CS-10 — regression: ASP.NET Core controllers ([controller]/[action]/Async suffix/override/NonAction) and Minimal API MapGroup/MapMethods/conditional", async () => {
      const ws = await indexCsWorkspace(
        {
          "Web/Web.csproj": WEB_CSPROJ,
          "Web/Program.cs": [
            "var builder = WebApplication.CreateBuilder(args);",
            "builder.Services.AddControllers();",
            "var app = builder.Build();",
            "app.MapControllers();",
            'var v1 = app.MapGroup("/api/v1");',
            'v1.MapGet("/orders/{id}", Acme.Web.Handlers.GetOrder);',
            'v1.MapMethods("/ping", new[] { "GET", "HEAD" }, Acme.Web.Handlers.Ping);',
            'v1.MapGet("/inline", () => "ok");',
            'if (app.Environment.IsDevelopment()) { v1.MapGet("/dev-only", Acme.Web.Handlers.Ping); }',
            "app.Run();",
            "",
          ].join("\n"),
          "Web/Handlers.cs": [
            "namespace Acme.Web;",
            "public static class Handlers",
            "{",
            '    public static string GetOrder(string id) => id;',
            '    public static string Ping() => "pong";',
            "}",
            "",
          ].join("\n"),
          "Web/ItemsController.cs": [
            "using Microsoft.AspNetCore.Mvc;",
            "namespace Acme.Web;",
            '[ApiController][Route("api/[controller]")]',
            "public class ItemsController : ControllerBase",
            "{",
            '    [HttpGet("[action]")] public IActionResult ListAsync() => Ok();',
            '    [HttpPost("/v2/items")] public IActionResult Create() => Ok();',
            "    [NonAction] public IActionResult Helper() => Ok();",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-10" },
      );

      // Controller: SuppressAsyncSuffixInActionNames trims Async -> GET /api/Items/List
      expect(
        ws.findEdge("ROUTES_TO", "GET /api/Items/List", "Acme.Web.ItemsController.ListAsync")
          ?.resolution,
      ).toBe("verified");
      // Leading `/` overrides controller prefix
      expect(
        ws.findEdge("ROUTES_TO", "POST /v2/items", "Acme.Web.ItemsController.Create")?.resolution,
      ).toBe("verified");
      // [NonAction] is excluded
      expect(ws.findEdges("ROUTES_TO").some((e) => ws.targetOf(e)?.qualifiedName.endsWith(".Helper"))).toBe(
        false,
      );
      // Minimal API MapGroup + MapGet + MapMethods
      expect(
        ws.findEdge("ROUTES_TO", "GET /api/v1/orders/{id}", "Acme.Web.Handlers.GetOrder")
          ?.resolution,
      ).toBe("verified");
      expect(
        ws.findEdge("ROUTES_TO", "GET /api/v1/ping", "Acme.Web.Handlers.Ping")?.resolution,
      ).toBe("verified");
      expect(
        ws.findEdge("ROUTES_TO", "HEAD /api/v1/ping", "Acme.Web.Handlers.Ping")?.resolution,
      ).toBe("verified");
      // Inline lambda keeps Endpoint, no ROUTES_TO edge
      expect(ws.findNode("Endpoint", "GET /api/v1/inline")).toBeDefined();
      expect(ws.findEdges("ROUTES_TO", "GET /api/v1/inline")).toEqual([]);
      // Runtime conditional registration emits no Endpoint
      expect(ws.findNode("Endpoint", "GET /api/v1/dev-only")).toBeUndefined();
    });

    // Spec: Documented intentional non-goals (CS-05)
    //   docs/en/language-analyzers.md:43, 206, 218; native/roslyn-worker/PROTOCOL.md:191, 748-754
    it("NON-GOAL: CS-05 — unmodeled SDK (MSTest.Sdk), multi-TFM <TargetFrameworks>, source-generators, and ctor/field initializers degrade honestly", async () => {
      const ws = await indexCsWorkspace(
        {
          "Unmodeled/Unmodeled.csproj": [
            '<Project Sdk="MSTest.Sdk">',
            "  <PropertyGroup>",
            "    <TargetFrameworks>net8.0;net10.0</TargetFrameworks>",
            "    <ImplicitUsings>enable</ImplicitUsings>",
            "  </PropertyGroup>",
            "</Project>",
            "",
          ].join("\n"),
          "Unmodeled/Sample.cs": [
            "namespace Acme.NonGoals;",
            "public partial class Worker",
            "{",
            "    private readonly int _seed = Init();",
            "    private static int Init() => 1;",
            "    partial void GeneratedHook();",
            "    public int Run()",
            "    {",
            "        GeneratedHook();",
            "#if NET10_0",
            "        return _seed + 10;",
            "#elif NET8_0",
            "        return _seed + 8;",
            "#else",
            "        return _seed;",
            "#endif",
            "    }",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-05" },
      );

      expect(ws.unsupportedConstructs).toEqual(
        expect.arrayContaining([
          "source-generators",
          "constructor-initializer-chains",
          "field-initializer-calls",
        ]),
      );
      // Explicit warning for unmodeled MSTest.Sdk
      expect(ws.warnings.some((w) => /MSTest\.Sdk/i.test(w) && /not modeled/i.test(w))).toBe(true);
      // Unimplemented partial method call is capped to heuristic (never falsely verified)
      expect(
        ws.findEdge("CALLS", "Acme.NonGoals.Worker.Run", "Acme.NonGoals.Worker.GeneratedHook")
          ?.resolution,
      ).toBe("heuristic");
    });

    // Spec: McCabe (IEEE TSE 1976) & Causoryn C# cyclomatic complexity profile (XL-01)
    //   docs/en/language-analyzers.md §7; WorkerAnalyzer.Complexity.cs:134-159
    it("NON-GOAL: XL-01-CS — C# cyclomatic complexity counts branches/guards, excludes ?./??/discard, omits abstract/interface methods", async () => {
      const ws = await indexCsWorkspace(
        {
          "App/App.csproj": BASIC_CSPROJ,
          "App/Complexity.cs": [
            "namespace Acme.Cx;",
            "public interface IRule { int Check(string? s); }",
            "public class Rule : IRule",
            "{",
            "    public int Check(string? s)",
            "    {",
            "        var len = s?.Length ?? 0;",
            "        if (len > 0 && len < 10)",
            "        {",
            "            return len switch { 1 => 10, int n when n > 5 => n, _ => 0 };",
            "        }",
            "        return 0;",
            "    }",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-xl01" },
      );

      // Interface method has no body -> no cyclomatic attribute
      expect(ws.findNode("Method", "Acme.Cx.IRule.Check")?.attributes?.["cyclomatic"]).toBeUndefined();
      // Rule.Check: 1 base + if (+1) + && (+1) + arm `1` (+1) + arm `int n when` (+1) + `when` (+1) = 6 (excludes ?., ??, `_`)
      expect(ws.findNode("Method", "Acme.Cx.Rule.Check")?.attributes?.["cyclomatic"]).toBe(6);
    });
  },
);
