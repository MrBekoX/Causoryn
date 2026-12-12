/**
 * Spec-grounded edge-case audit tests for C# / .NET (Roslyn):
 * virtual, abstract, and interface method dispatch (CHA), delegate / method-group
 * invocations, `#if` preprocessor gating on hierarchy & calls, partial classes &
 * methods, global usings / Directory.Build.props / ProjectReference, extension
 * methods, and top-level vs method-local functions.
 *
 * Matrix cases covered: CS-01, CS-04 (+ extra spec edge cases CS-06..CS-08).
 */
import { describe, expect, it } from "vitest";
import { DOTNET_AVAILABLE, indexCsWorkspace } from "./fixtures/edge-case-audit/cs/harness.js";

const BASIC_CSPROJ = [
  '<Project Sdk="Microsoft.NET.Sdk">',
  "  <PropertyGroup>",
  "    <TargetFramework>net10.0</TargetFramework>",
  "    <ImplicitUsings>enable</ImplicitUsings>",
  "  </PropertyGroup>",
  "</Project>",
  "",
].join("\n");

describe.skipIf(!DOTNET_AVAILABLE)(
  "C# (Roslyn) Edge-Case Audit — Dispatch, Delegates, #if, Partials & Project Model",
  { timeout: 120_000 },
  () => {
    // Spec: C# Language Specification ECMA-334 §15.6.4 (Virtual/Override methods)
    //   https://learn.microsoft.com/en-us/dotnet/csharp/language-reference/language-specification/classes
    //   Dean, Grove & Chambers CHA (ECOOP 1995); Livshits et al. Soundiness (CACM 2015).
    it("GAP: CS-01a — virtual method call (this.Before()) overridden by subclass must be heuristic with override candidates, not verified", async () => {
      const ws = await indexCsWorkspace(
        {
          "App/App.csproj": BASIC_CSPROJ,
          "App/Processor.cs": [
            "namespace Acme.Dispatch;",
            "public class BaseProcessor",
            "{",
            "    public void Run() { this.Before(); }",
            "    public virtual void Before() { }",
            "}",
            "public class CustomProcessor : BaseProcessor",
            "{",
            "    public override void Before() { }",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-01a" },
      );

      const call = ws.findEdge(
        "CALLS",
        "Acme.Dispatch.BaseProcessor.Run",
        "Acme.Dispatch.BaseProcessor.Before",
      );
      expect(call).toBeDefined();
      expect(
        call?.resolution,
        "Virtual call this.Before() overridden by CustomProcessor.Before must be heuristic, NEVER verified",
      ).toBe("heuristic");
      expect(call?.ambiguity?.candidates).toEqual(
        expect.arrayContaining([
          "Acme.Dispatch.BaseProcessor.Before",
          "Acme.Dispatch.CustomProcessor.Before",
        ]),
      );
    });

    // Spec: ECMA-334 §19.4 (Interfaces) & §15.6.7 (Abstract methods)
    //   https://learn.microsoft.com/en-us/dotnet/csharp/language-reference/language-specification/interfaces
    it("GAP: CS-01b — interface and abstract method calls must be heuristic with concrete implementer candidates, not verified", async () => {
      const ws = await indexCsWorkspace(
        {
          "App/App.csproj": BASIC_CSPROJ,
          "App/Repos.cs": [
            "namespace Acme.Dispatch;",
            "public interface IOrderRepo { void Save(string id); }",
            "public class SqlOrderRepo : IOrderRepo { public void Save(string id) { } }",
            "public abstract class BaseHandler { public abstract void Execute(); }",
            "public class FastHandler : BaseHandler { public override void Execute() { } }",
            "public class Service",
            "{",
            '    public void Run(IOrderRepo repo, BaseHandler handler) { repo.Save("1"); handler.Execute(); }',
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-01b" },
      );

      const ifaceCall = ws.findEdge(
        "CALLS",
        "Acme.Dispatch.Service.Run",
        "Acme.Dispatch.IOrderRepo.Save",
      );
      expect(ifaceCall).toBeDefined();
      expect(
        ifaceCall?.resolution,
        "Interface call repo.Save() dispatches dynamically to implementers; must be heuristic, NEVER verified",
      ).toBe("heuristic");
      expect(ifaceCall?.ambiguity?.candidates).toEqual(
        expect.arrayContaining(["Acme.Dispatch.SqlOrderRepo.Save"]),
      );

      const abstractCall = ws.findEdge(
        "CALLS",
        "Acme.Dispatch.Service.Run",
        "Acme.Dispatch.BaseHandler.Execute",
      );
      expect(abstractCall).toBeDefined();
      expect(
        abstractCall?.resolution,
        "Abstract method call handler.Execute() has no body on BaseHandler; must be heuristic, NEVER verified",
      ).toBe("heuristic");
      expect(abstractCall?.ambiguity?.candidates).toEqual(
        expect.arrayContaining(["Acme.Dispatch.FastHandler.Execute"]),
      );
    });

    // Spec: ECMA-334 §15.6.4 & §12.8.15 (`base.M()` performs non-virtual dispatch; non-virtual / sealed methods are statically bound)
    it("CS-01c — regression: non-virtual method, sealed override, and base.Before() stay verified", async () => {
      const ws = await indexCsWorkspace(
        {
          "App/App.csproj": BASIC_CSPROJ,
          "App/Sealed.cs": [
            "namespace Acme.Dispatch;",
            "public class BaseJob",
            "{",
            "    public void StaticHelper() { }",
            "    public virtual void Step() { }",
            "}",
            "public sealed class FinalJob : BaseJob",
            "{",
            "    public sealed override void Step() { base.Step(); StaticHelper(); }",
            "}",
            "public static class Runner",
            "{",
            "    public static void Go(FinalJob job) { job.Step(); }",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-01c" },
      );

      expect(
        ws.findEdge("CALLS", "Acme.Dispatch.FinalJob.Step", "Acme.Dispatch.BaseJob.Step")
          ?.resolution,
      ).toBe("verified");
      expect(
        ws.findEdge("CALLS", "Acme.Dispatch.FinalJob.Step", "Acme.Dispatch.BaseJob.StaticHelper")
          ?.resolution,
      ).toBe("verified");
      expect(
        ws.findEdge("CALLS", "Acme.Dispatch.Runner.Go", "Acme.Dispatch.FinalJob.Step")?.resolution,
      ).toBe("verified");
    });

    // Spec: ECMA-334 §21 (Delegates); Reif et al. Judge (ISSTA 2019, https://doi.org/10.1145/3293882.3330555)
    it("GAP: CS-04 — delegate / method-group invocation (Action step = Execute; step();) must not emit sole verified UnknownExternal hiding workspace callee", async () => {
      const ws = await indexCsWorkspace(
        {
          "App/App.csproj": BASIC_CSPROJ,
          "App/Pipeline.cs": [
            "namespace Acme.Delegates;",
            "public class Pipeline",
            "{",
            "    public void Run() { Action step = Execute; step(); }",
            "    private void Execute() { }",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-04" },
      );

      const invokeEdge = ws.findEdge(
        "CALLS",
        "Acme.Delegates.Pipeline.Run",
        "System.Action.Invoke",
      );
      const executeEdge = ws.findEdge(
        "CALLS",
        "Acme.Delegates.Pipeline.Run",
        "Acme.Delegates.Pipeline.Execute",
      );
      const honestDelegateHandling =
        executeEdge !== undefined ||
        (invokeEdge !== undefined && invokeEdge.resolution !== "verified");
      expect(
        honestDelegateHandling,
        "Delegate call `Action step = Execute; step();` must either link Pipeline.Run -> Pipeline.Execute or mark System.Action.Invoke heuristic (not sole verified UnknownExternal hiding workspace target)",
      ).toBe(true);
    });

    // Spec: ECMA-334 §6.5 Pre-processing directives
    //   https://learn.microsoft.com/en-us/dotnet/csharp/language-reference/language-specification/lexical-structure
    //   Causoryn contract (docs/en/language-analyzers.md:126):
    //   "CALLS, TESTS, the CONTAINS of a test, INHERITS and IMPLEMENTS whose syntax stands in an #if region are heuristic"
    it("GAP: CS-06 — INHERITS and IMPLEMENTS inside #if conditional-compilation region must be heuristic, not verified", async () => {
      const ws = await indexCsWorkspace(
        {
          "App/App.csproj": BASIC_CSPROJ,
          "App/ConditionalHierarchy.cs": [
            "namespace Acme.Cond;",
            "public class BaseService { public void Work() { } }",
            "public interface IAudit { }",
            "#if DEBUG",
            "public class DebugService : BaseService, IAudit",
            "{",
            "    public void Run() { Work(); }",
            "}",
            "#endif",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-06" },
      );

      // Control: CALLS inside #if DEBUG is properly heuristic
      expect(
        ws.findEdge("CALLS", "Acme.Cond.DebugService.Run", "Acme.Cond.BaseService.Work")
          ?.resolution,
      ).toBe("heuristic");

      // Spec & docs/en/language-analyzers.md:126: INHERITS & IMPLEMENTS inside #if MUST also be heuristic
      const inheritsEdge = ws.findEdge(
        "INHERITS",
        "Acme.Cond.DebugService",
        "Acme.Cond.BaseService",
      );
      const implementsEdge = ws.findEdge(
        "IMPLEMENTS",
        "Acme.Cond.DebugService",
        "Acme.Cond.IAudit",
      );
      expect(
        inheritsEdge?.resolution,
        "INHERITS edge inside #if DEBUG region must be heuristic (with ambiguity), NEVER verified",
      ).toBe("heuristic");
      expect(
        implementsEdge?.resolution,
        "IMPLEMENTS edge inside #if DEBUG region must be heuristic (with ambiguity), NEVER verified",
      ).toBe("heuristic");
    });

    // Spec: ECMA-334 §15.2.7 (Partial types), §15.6.9 (Partial methods), §12.8.9.3 (Extension methods),
    //   MSBuild Directory.Build.props & ProjectReference evaluation.
    it("CS-07 — regression: partial classes/methods, Directory.Build.props global usings, ProjectReference, and workspace extension methods", async () => {
      const ws = await indexCsWorkspace(
        {
          "Directory.Build.props": [
            "<Project>",
            "  <PropertyGroup>",
            "    <ImplicitUsings>enable</ImplicitUsings>",
            "  </PropertyGroup>",
            "  <ItemGroup>",
            '    <Using Include="Acme.Shared" />',
            "  </ItemGroup>",
            "</Project>",
            "",
          ].join("\n"),
          "Shared/Shared.csproj": [
            '<Project Sdk="Microsoft.NET.Sdk">',
            "  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>",
            "</Project>",
            "",
          ].join("\n"),
          "Shared/Order.Part1.cs": [
            "namespace Acme.Shared;",
            "public partial class Order",
            "{",
            "    public string Id { get; } = \"1\";",
            "    partial void OnSave();",
            "    partial void OnUnimplementedAudit();",
            "    public void Save() { OnSave(); OnUnimplementedAudit(); }",
            "}",
            "",
          ].join("\n"),
          "Shared/Order.Part2.cs": [
            "namespace Acme.Shared;",
            "public partial class Order",
            "{",
            "    partial void OnSave() { Record(); }",
            "    private void Record() { }",
            "}",
            "",
          ].join("\n"),
          "Shared/OrderExtensions.cs": [
            "namespace Acme.Shared;",
            "public static class OrderExtensions",
            "{",
            "    public static bool IsValid(this Order o) => o.Id.Length > 0;",
            "    public static T Echo<T>(this Order o, T value) => value;",
            "}",
            "",
          ].join("\n"),
          "App/App.csproj": [
            '<Project Sdk="Microsoft.NET.Sdk">',
            "  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>",
            "  <ItemGroup>",
            '    <ProjectReference Include="../Shared/Shared.csproj" />',
            "  </ItemGroup>",
            "</Project>",
            "",
          ].join("\n"),
          "App/Consumer.cs": [
            "namespace Acme.App;",
            "public static class Consumer",
            "{",
            "    public static int Process(Order order)",
            "    {",
            "        order.Save();",
            "        var ok = order.IsValid();",
            "        return ok ? order.Echo<int>(1) : 0;",
            "    }",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-07" },
      );

      expect(ws.diagnostics).toEqual([]);
      // Partial class import resolves to BOTH declaring files
      expect(ws.findEdge("IMPORTS", "App/Consumer.cs", "Shared/Order.Part1.cs")?.resolution).toBe(
        "verified",
      );
      expect(ws.findEdge("IMPORTS", "App/Consumer.cs", "Shared/Order.Part2.cs")?.resolution).toBe(
        "verified",
      );
      // Implemented partial method -> verified; unimplemented classic partial method -> heuristic
      expect(
        ws.findEdge("CALLS", "Acme.Shared.Order.Save", "Acme.Shared.Order.OnSave")?.resolution,
      ).toBe("verified");
      expect(
        ws.findEdge("CALLS", "Acme.Shared.Order.Save", "Acme.Shared.Order.OnUnimplementedAudit")
          ?.resolution,
      ).toBe("heuristic");
      // Cross-project non-generic and generic workspace extension methods -> verified
      expect(
        ws.findEdge("CALLS", "Acme.App.Consumer.Process", "Acme.Shared.OrderExtensions.IsValid")
          ?.resolution,
      ).toBe("verified");
      expect(
        ws.findEdge("CALLS", "Acme.App.Consumer.Process", "Acme.Shared.OrderExtensions.Echo")
          ?.resolution,
      ).toBe("verified");
    });

    // Spec: C# Local Functions (top-level vs method-local) — PROTOCOL.md:749 (`function-local-declarations` non-goal)
    it("CS-08 — top-level local functions become Function nodes; method-local declarations stay in unsupportedConstructs without dangling edges", async () => {
      const ws = await indexCsWorkspace(
        {
          "App/App.csproj": BASIC_CSPROJ,
          "App/Program.cs": [
            "static int Compute(int x) => x > 0 ? x * 2 : 0;",
            "Console.WriteLine(Compute(3));",
            "",
          ].join("\n"),
          "App/Host.cs": [
            "namespace Acme.Locals;",
            "public class Host",
            "{",
            "    public int Outer(int n)",
            "    {",
            "        int LocalHelper(int v) => Leaf(v);",
            "        return LocalHelper(n);",
            "    }",
            "    private int Leaf(int v) => v + 1;",
            "}",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-08" },
      );

      expect(ws.unsupportedConstructs).toContain("function-local-declarations");
      const topLevelFn = ws.findNode("Function", "Program.Compute");
      expect(topLevelFn).toBeDefined();
      expect(topLevelFn?.attributes?.["cyclomatic"]).toBe(2);
      // Calls inside method-local function still link to Leaf from Outer (never silently lost)
      expect(
        ws.findEdge("CALLS", "Acme.Locals.Host.Outer", "Acme.Locals.Host.Leaf")?.resolution,
      ).toBe("verified");
    });

    // Spec: MSBuild Evaluation Order — conditional `<Import Condition="'$(Configuration)' == 'Release'" />`
    //   https://learn.microsoft.com/en-us/visualstudio/msbuild/build-process-overview
    //   Consistent with msbuild-eval.ts:472 & audit finding A-09 (project-model.ts:96-115):
    //   a `<Compile Remove>` inside a Release-conditional `<Import>` removes the file in Release builds,
    //   so its CALLS/tests must be marked uncertain (`heuristic`), NOT `verified`.
    it("GAP: CS-11 — MSBuild Release-conditional <Import> containing <Compile Remove> marks affected file uncertain (heuristic), not verified", async () => {
      const ws = await indexCsWorkspace(
        {
          "App/App.csproj": [
            '<Project Sdk="Microsoft.NET.Sdk">',
            "  <PropertyGroup>",
            "    <TargetFramework>net10.0</TargetFramework>",
            "    <ImplicitUsings>enable</ImplicitUsings>",
            "  </PropertyGroup>",
            '  <Import Project="release.targets" Condition="\'$(Configuration)\' == \'Release\'" />',
            "</Project>",
            "",
          ].join("\n"),
          "App/release.targets": [
            "<Project>",
            "  <ItemGroup>",
            '    <Compile Remove="DebugOnly.cs" />',
            "  </ItemGroup>",
            "</Project>",
            "",
          ].join("\n"),
          "App/Core.cs": [
            "namespace Acme.Build;",
            "public static class Core { public static void Ping() { } }",
            "",
          ].join("\n"),
          "App/DebugOnly.cs": [
            "namespace Acme.Build;",
            "public static class DebugOnly { public static void Run() { Core.Ping(); } }",
            "",
          ].join("\n"),
        },
        { workspaceId: "audit-cs-11" },
      );

      const call = ws.findEdge("CALLS", "Acme.Build.DebugOnly.Run", "Acme.Build.Core.Ping");
      expect(call).toBeDefined();
      expect(
        call?.resolution,
        "DebugOnly.cs is removed in Release builds via <Import Condition=\"'$(Configuration)' == 'Release'\">; its CALLS must be heuristic, NEVER verified",
      ).toBe("heuristic");
    });
  },
);
