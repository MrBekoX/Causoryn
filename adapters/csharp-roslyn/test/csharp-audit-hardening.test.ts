/**
 * Focused unit & live-worker tests for post-0.6.0 C# audit findings:
 * - A-09: Release-conditional `<Import>` and oversized/unreadable `Exists('...')` handling
 * - R-04: Adaptive Roslyn request timeout scaling + `CAUSORYN_ROSLYN_TIMEOUT_MS` override
 * - R-08 / R-17: `RouteGroupBuilder` + `Asp.Versioning`-style fluent chains, `framework: "aspnet-core"`,
 *   real 1-based `Endpoint` source spans, and test-method / test-class / test-project route exclusion
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_ADAPTIVE_REQUEST_TIMEOUT_MS,
  MAX_ENV_REQUEST_TIMEOUT_MS,
  MAX_PROJECT_FILE_BYTES,
  MIN_ENV_REQUEST_TIMEOUT_MS,
  analyzeCSharpWorkspace,
  createMemoryProjectFileSource,
  resolveCSharpProjects,
  resolveCSharpProjectsFrom,
  resolveRequestTimeoutMs,
} from "../src/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RELEASE_WORKER_DLL = join(
  REPO_ROOT,
  "native",
  "roslyn-worker",
  "bin",
  "Release",
  "net10.0",
  "Causoryn.RoslynWorker.dll",
);
const DEBUG_WORKER_DLL = join(
  REPO_ROOT,
  "native",
  "roslyn-worker",
  "bin",
  "Debug",
  "net10.0",
  "Causoryn.RoslynWorker.dll",
);
const WORKER_DLL = existsSync(RELEASE_WORKER_DLL) ? RELEASE_WORKER_DLL : DEBUG_WORKER_DLL;

const tempRoots: string[] = [];
afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function createTempWorkspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(os.tmpdir(), "causoryn-cs-audit-"));
  tempRoots.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, ...relativePath.split("/"));
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  return root;
}

/* ------------------------------------------------------------------ */
/* A-09: Conditional <Import> (Release) and Exists(...) on oversized   */
/* ------------------------------------------------------------------ */

describe("A-09: MSBuild <Import> Release condition & Exists() oversized/unreadable files", () => {
  const csproj = (body: string): string => `<Project Sdk="Microsoft.NET.Sdk">\n${body}\n</Project>`;

  it("Release-conditional <Import> containing <Compile Remove> is marked conditional/uncertain, not silently skipped", () => {
    const source = createMemoryProjectFileSource([
      {
        relativePath: "App/App.csproj",
        content: csproj('<Import Project="release.targets" Condition="\'$(Configuration)\' == \'Release\'" />'),
      },
      {
        relativePath: "App/release.targets",
        content: '<Project><ItemGroup><Compile Remove="DebugOnly.cs" /></ItemGroup></Project>',
      },
    ]);
    const result = resolveCSharpProjectsFrom(source, ["App/Core.cs", "App/DebugOnly.cs"]);
    const project = result.projects[0];
    expect(project?.compileItemsUncertain).toBe(true);
    expect(project?.compileUncertainSources).toEqual(["App/DebugOnly.cs"]);
    expect(project?.excludedSources).toBeUndefined();
  });

  it("Exists('big.props') on an oversized (>MAX_PROJECT_FILE_BYTES) file marks the import conditional instead of missing", () => {
    const oversized = `<Project><!-- ${"x".repeat(MAX_PROJECT_FILE_BYTES + 64)} --></Project>`;
    const source = createMemoryProjectFileSource([
      {
        relativePath: "App/App.csproj",
        content: csproj(
          '<Import Project="extra.targets" Condition="Exists(\'big.props\')" />',
        ),
      },
      { relativePath: "App/big.props", content: oversized },
      {
        relativePath: "App/extra.targets",
        content: '<Project><ItemGroup><Compile Remove="Maybe.cs" /></ItemGroup></Project>',
      },
    ]);
    const result = resolveCSharpProjectsFrom(source, ["App/Core.cs", "App/Maybe.cs"]);
    const project = result.projects[0];
    expect(project?.compileItemsUncertain).toBe(true);
    expect(project?.compileUncertainSources).toEqual(["App/Maybe.cs"]);
    expect(project?.excludedSources).toBeUndefined();
  });

  it("Exists('big.props') on disk when the target itself is oversized marks compileItemsUncertain instead of silently skipping", () => {
    const oversized = `<Project><!-- ${"x".repeat(MAX_PROJECT_FILE_BYTES + 64)} --></Project>`;
    const root = createTempWorkspace({
      "App/App.csproj": csproj('<Import Project="big.props" Condition="Exists(\'big.props\')" />'),
      "App/big.props": oversized,
      "App/Core.cs": "namespace App; public class Core {}",
    });
    const result = resolveCSharpProjects(root, ["App/Core.cs"]);
    expect(result.projects[0]?.compileItemsUncertain).toBe(true);
    expect(result.warnings.some((w) => w.includes("big.props"))).toBe(true);
  });

  it("Exists('missing.props') on a genuinely missing file still skips cleanly without uncertainty", () => {
    const root = createTempWorkspace({
      "App/App.csproj": csproj('<Import Project="missing.props" Condition="Exists(\'missing.props\')" />'),
      "App/Core.cs": "namespace App; public class Core {}",
    });
    const result = resolveCSharpProjects(root, ["App/Core.cs"]);
    expect(result.projects[0]?.compileItemsUncertain).toBeUndefined();
    expect(result.projects[0]?.excludedSources).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* R-04: Adaptive Roslyn timeout scaling & CAUSORYN_ROSLYN_TIMEOUT_MS  */
/* ------------------------------------------------------------------ */

describe("R-04: Roslyn request timeout scaling and CAUSORYN_ROSLYN_TIMEOUT_MS", () => {
  it("scales adaptively from 30s floor up to 180s cap based on file and project counts", () => {
    expect(resolveRequestTimeoutMs(0, 0, undefined, undefined)).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    const small = resolveRequestTimeoutMs(10, 1, undefined, undefined);
    const medium = resolveRequestTimeoutMs(495, 6, undefined, undefined);
    const huge = resolveRequestTimeoutMs(5000, 50, undefined, undefined);
    expect(small).toBeGreaterThan(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(medium).toBeGreaterThan(small);
    expect(medium).toBeGreaterThanOrEqual(100_000);
    expect(medium).toBeLessThanOrEqual(MAX_ADAPTIVE_REQUEST_TIMEOUT_MS);
    expect(huge).toBe(MAX_ADAPTIVE_REQUEST_TIMEOUT_MS);
  });

  it("honors CAUSORYN_ROSLYN_TIMEOUT_MS with floor/cap clamping and ignores invalid values", () => {
    expect(resolveRequestTimeoutMs(10, 1, undefined, "90000")).toBe(90_000);
    expect(resolveRequestTimeoutMs(10, 1, undefined, "  120000  ")).toBe(120_000);
    expect(resolveRequestTimeoutMs(10, 1, undefined, "100")).toBe(MIN_ENV_REQUEST_TIMEOUT_MS);
    expect(resolveRequestTimeoutMs(10, 1, undefined, "999999999")).toBe(MAX_ENV_REQUEST_TIMEOUT_MS);
    for (const invalid of ["", "abc", "0", "-5000", "30000.5", "30_000"]) {
      expect(resolveRequestTimeoutMs(10, 1, undefined, invalid), invalid).toBe(
        resolveRequestTimeoutMs(10, 1, undefined, undefined),
      );
    }
  });

  it("always lets explicit options.requestTimeoutMs override env and adaptive scaling", () => {
    expect(resolveRequestTimeoutMs(500, 10, 400, "90000")).toBe(400);
    expect(resolveRequestTimeoutMs(500, 10, 15_000, undefined)).toBe(15_000);
  });
});

/* ------------------------------------------------------------------ */
/* R-08 / R-17: RouteGroupBuilder chains, framework, spans, test skip  */
/* ------------------------------------------------------------------ */

const dotnetAvailable =
  spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0 &&
  existsSync(WORKER_DLL);

describe.skipIf(!dotnetAvailable)("R-08 / R-17: ASP.NET Core RouteGroupBuilder chains, framework attr, Endpoint spans & test exclusion", () => {
  it("tracks versioned RouteGroupBuilder extension chains, sets framework='aspnet-core' and real spans, and excludes test routes", async () => {
    const programCs = [
      "using Asp.Versioning.Builder;",
      "using Blog.Api.Endpoints;",
      "var builder = WebApplication.CreateBuilder(args);",
      "builder.Services.AddControllers();",
      "var app = builder.Build();",
      "app.MapControllers();",
      'var versionedGroup = app.MapGroup("").WithApiVersionSet(new object());',
      "versionedGroup.MapPostsEndpoints().MapTagsEndpoints();",
      'app.MapGet("/health-live", () => "ok");',
      "app.Run();",
      "",
    ].join("\n");

    const versioningStubCs = [
      "namespace Asp.Versioning.Builder;",
      "using Microsoft.AspNetCore.Builder;",
      "public static class EndpointConventionBuilderExtensions",
      "{",
      "    public static TBuilder WithApiVersionSet<TBuilder>(this TBuilder builder, object versionSet) where TBuilder : IEndpointConventionBuilder => builder;",
      "    public static TBuilder HasApiVersion<TBuilder>(this TBuilder builder, double version) where TBuilder : IEndpointConventionBuilder => builder;",
      "}",
      "",
    ].join("\n");

    const postsEndpointsCs = [
      "using Asp.Versioning.Builder;",
      "using Microsoft.AspNetCore.Builder;",
      "using Microsoft.AspNetCore.Routing;",
      "namespace Blog.Api.Endpoints;",
      "public static class PostsEndpoints",
      "{",
      "    public static RouteGroupBuilder MapPostsEndpoints(this RouteGroupBuilder versionedGroup)",
      "    {",
      '        var group = versionedGroup.MapGroup("/api/v{version:apiVersion}/posts")',
      '            .WithTags("Posts")',
      "            .HasApiVersion(1.0);",
      '        group.MapGet("/", GetAll);', // line 12
      '        group.MapPost("/{id:guid}", Update);', // line 13
      "        return versionedGroup;",
      "    }",
      "    public static RouteGroupBuilder MapTagsEndpoints(this RouteGroupBuilder versionedGroup)",
      "    {",
      '        var group = versionedGroup.MapGroup("/api/v{version:apiVersion}/tags");',
      '        group.MapGet("/all", ListTags);', // line 19
      "        return versionedGroup;",
      "    }",
      '    public static string GetAll() => "all";',
      '    public static string Update(string id) => id;',
      '    public static string ListTags() => "tags";',
      "}",
      "",
    ].join("\n");

    const controllerCs = [
      "using Microsoft.AspNetCore.Mvc;",
      "namespace Blog.Api.Controllers;",
      '[ApiController][Route("api/[controller]")]',
      "public class ArticlesController : ControllerBase",
      "{",
      '    [HttpGet("{slug}")]', // line 6
      "    public IActionResult BySlug(string slug) => Ok(slug);",
      "}",
      "",
    ].join("\n");

    const testHostCs = [
      "using Microsoft.AspNetCore.Builder;",
      "using Xunit;",
      "namespace Blog.Api.Tests;",
      "public class FakeTelemetryFixture",
      "{",
      "    public static WebApplication BuildFakeServer()",
      "    {",
      "        var app = WebApplication.CreateBuilder().Build();",
      '        app.MapPost("/v1/traces", () => "ok");',
      "        return app;",
      "    }",
      "}",
      "public class AuthMiddlewareTests",
      "{",
      "    [Fact]",
      "    public void RejectsMissingToken()",
      "    {",
      "        var app = WebApplication.CreateBuilder().Build();",
      '        app.MapGet("/protected", () => "secret");',
      "    }",
      "}",
      "",
    ].join("\n");

    const xunitStubCs = [
      "namespace Xunit;",
      "[System.AttributeUsage(System.AttributeTargets.Method)]",
      "public sealed class FactAttribute : System.Attribute {}",
      "",
    ].join("\n");

    const webCsproj = [
      '<Project Sdk="Microsoft.NET.Sdk.Web">',
      "  <PropertyGroup>",
      "    <TargetFramework>net10.0</TargetFramework>",
      "    <ImplicitUsings>enable</ImplicitUsings>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n");

    const testCsproj = [
      '<Project Sdk="Microsoft.NET.Sdk.Web">',
      "  <PropertyGroup>",
      "    <TargetFramework>net10.0</TargetFramework>",
      "    <ImplicitUsings>enable</ImplicitUsings>",
      "  </PropertyGroup>",
      "  <ItemGroup>",
      '    <PackageReference Include="xunit" Version="2.9.3" />',
      '    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.13.0" />',
      "  </ItemGroup>",
      "</Project>",
      "",
    ].join("\n");

    const wsFiles: Record<string, string> = {
      "Api/Api.csproj": webCsproj,
      "Api/Program.cs": programCs,
      "Api/VersioningStub.cs": versioningStubCs,
      "Api/PostsEndpoints.cs": postsEndpointsCs,
      "Api/ArticlesController.cs": controllerCs,
      "Api.Tests/Api.Tests.csproj": testCsproj,
      "Api.Tests/XunitStub.cs": xunitStubCs,
      "Api.Tests/TestHosts.cs": testHostCs,
    };
    const root = createTempWorkspace(wsFiles);
    const csFiles = Object.entries(wsFiles)
      .filter(([p]) => p.endsWith(".cs"))
      .map(([path, content]) => ({ path, content }));

    const result = await analyzeCSharpWorkspace({
      workspaceId: "cs-audit-r08-r17",
      rootDir: root,
      files: csFiles,
      options: { workerDllPath: WORKER_DLL, requestTimeoutMs: 120_000 },
    });

    expect(result.workerAvailable).toBe(true);
    const endpoints = result.nodes.filter((n) => n.kind === "Endpoint");
    const byName = new Map(endpoints.map((n) => [n.qualifiedName, n]));

    // R-08: chained RouteGroupBuilder + Asp.Versioning fluent calls emit all expected production routes
    expect(byName.has("GET /api/v{version:apiVersion}/posts/")).toBe(true);
    expect(byName.has("POST /api/v{version:apiVersion}/posts/{id:guid}")).toBe(true);
    expect(byName.has("GET /api/v{version:apiVersion}/tags/all")).toBe(true);
    expect(byName.has("GET /health-live")).toBe(true);
    expect(byName.has("GET /api/Articles/{slug}")).toBe(true);

    // R-08: test-project and test-method registrations MUST NOT emit production Endpoint nodes
    expect(byName.has("POST /v1/traces")).toBe(false);
    expect(byName.has("GET /protected")).toBe(false);

    // R-08: every ASP.NET Core Endpoint carries framework="aspnet-core"
    for (const ep of endpoints) {
      expect(ep.attributes?.["framework"], ep.qualifiedName).toBe("aspnet-core");
    }

    // R-17: real 1-based line spans preserved on location (not 1:1)
    expect(byName.get("GET /api/v{version:apiVersion}/posts/")?.location?.startLine).toBe(12);
    expect(byName.get("POST /api/v{version:apiVersion}/posts/{id:guid}")?.location?.startLine).toBe(13);
    expect(byName.get("GET /api/v{version:apiVersion}/tags/all")?.location?.startLine).toBe(19);
    expect(byName.get("GET /health-live")?.location?.startLine).toBe(9);
    expect(byName.get("GET /api/Articles/{slug}")?.location?.startLine).toBe(6);
  }, 120_000);

  it("memoizes branching RouteGroupBuilder helper DAGs in bounded time and propagates unverified branch uncertainty", async () => {
    const helperLines = [
      "using Microsoft.AspNetCore.Builder;",
      "using Microsoft.AspNetCore.Routing;",
      "namespace DagApp;",
      "public static class ChainHelpers",
      "{",
    ];
    for (let i = 0; i < 14; i += 1) {
      helperLines.push(
        `    public static RouteGroupBuilder H${String(i)}(RouteGroupBuilder g, bool c) { if (c) return H${String(i + 1)}(g, false); return H${String(i + 1)}(g, true); }`,
      );
    }
    helperLines.push('    public static RouteGroupBuilder H14(RouteGroupBuilder g, bool c) => g.MapGroup("/v");');
    helperLines.push(
      "    public static RouteGroupBuilder MixedVerify(RouteGroupBuilder g, bool c) { if (c) return g.MapGroup(\"/m\"); return g.MapGroup(\"/m\").WithMysteryCustom(); }",
    );
    helperLines.push("}");

    const programCs = [
      "using DagApp;",
      "using Microsoft.AspNetCore.Builder;",
      "var app = WebApplication.CreateBuilder(args).Build();",
      'var root = app.MapGroup("");',
      'ChainHelpers.H0(root, true).MapGet("/x", () => "ok");',
      'ChainHelpers.MixedVerify(root, true).MapGet("/y", () => "ok");',
      "app.Run();",
      "",
    ].join("\n");

    const csproj = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>';
    const wsFiles: Record<string, string> = {
      "DagApp/DagApp.csproj": csproj,
      "DagApp/ChainHelpers.cs": helperLines.join("\n"),
      "DagApp/Program.cs": programCs,
    };
    const root = createTempWorkspace(wsFiles);
    const csFiles = Object.entries(wsFiles)
      .filter(([p]) => p.endsWith(".cs"))
      .map(([p, content]) => ({ path: p, content }));

    const start = performance.now();
    const result = await analyzeCSharpWorkspace({
      workspaceId: "cs-audit-r08-dag",
      rootDir: root,
      files: csFiles,
      options: { workerDllPath: WORKER_DLL, requestTimeoutMs: 30_000 },
    });
    const elapsedMs = performance.now() - start;

    expect(result.workerAvailable).toBe(true);
    expect(elapsedMs, `15-level branching helper DAG took ${elapsedMs.toFixed(0)} ms`).toBeLessThan(15_000);
    expect(result.nodes.some((n) => n.kind === "Endpoint" && n.qualifiedName === "GET /v/x")).toBe(true);
    // MixedVerify has one verified branch and one unresolved fluent branch; the combined route MUST NOT be verified.
    const mixedEndpoint = result.nodes.find((n) => n.kind === "Endpoint" && n.qualifiedName === "GET /m/y");
    const mixedEdges = result.edges.filter((e) => e.kind === "ROUTES_TO" && e.from.qualifiedName === "GET /m/y");
    expect(mixedEdges.some((e) => e.resolution === "verified")).toBe(false);
    expect(mixedEndpoint === undefined || mixedEdges.every((e) => e.resolution !== "verified")).toBe(true);
  }, 60_000);

  it("does not wipe out production routes in an explicit <IsTestProject>false</IsTestProject> web project containing an unbound [Test] attribute", async () => {
    const webCsproj = [
      '<Project Sdk="Microsoft.NET.Sdk.Web">',
      "  <PropertyGroup>",
      "    <TargetFramework>net10.0</TargetFramework>",
      "    <ImplicitUsings>enable</ImplicitUsings>",
      "    <IsTestProject>false</IsTestProject>",
      "  </PropertyGroup>",
      "</Project>",
      "",
    ].join("\n");
    const programCs = [
      "using Microsoft.AspNetCore.Builder;",
      "var app = WebApplication.CreateBuilder(args).Build();",
      'app.MapGet("/prod", () => "ok");',
      "app.Run();",
      "",
    ].join("\n");
    const smokeCs = [
      "namespace Web;",
      "public class Smoke",
      "{",
      "    [Test]",
      "    public void Check() {}",
      "}",
      "",
    ].join("\n");

    const wsFiles: Record<string, string> = {
      "Web/Web.csproj": webCsproj,
      "Web/Program.cs": programCs,
      "Web/Smoke.cs": smokeCs,
    };
    const root = createTempWorkspace(wsFiles);
    const csFiles = Object.entries(wsFiles)
      .filter(([p]) => p.endsWith(".cs"))
      .map(([p, content]) => ({ path: p, content }));

    const result = await analyzeCSharpWorkspace({
      workspaceId: "cs-audit-r08-nontest",
      rootDir: root,
      files: csFiles,
      options: { workerDllPath: WORKER_DLL, requestTimeoutMs: 60_000 },
    });

    expect(result.workerAvailable).toBe(true);
    const endpoints = result.nodes.filter((n) => n.kind === "Endpoint").map((n) => n.qualifiedName);
    expect(endpoints).toContain("GET /prod");
  }, 60_000);
});
