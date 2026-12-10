/**
 * Roslyn worker: facts that hold only under a run-time condition or in some builds.
 * - a route registered under a run-time condition (if/else, ?:, switch, catch, &&, ||, ??, ?.) gets no Endpoint;
 * - a call the compiler removes (a partial method nobody implements) or omits (`[Conditional]`) is heuristic;
 * - a call or base type in a file the project may not compile is heuristic.
 * The expectations are what ASP.NET Core 10 registers in Production and what the C# compiler emits (IL) in Debug and Release.
 * The worker is driven over stdin/stdout like the other roslyn-worker tests.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildRoslynWorkerBinary } from "./roslyn-worker-build.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DLL = join(REPO_ROOT, "native", "roslyn-worker", "bin", "Debug", "net10.0", "Causoryn.RoslynWorker.dll");

interface NodeRef {
  kind: string;
  qualifiedName: string;
}
interface WorkerEdge {
  kind: string;
  from: NodeRef;
  to: NodeRef;
  resolution: string;
}
interface WorkerResponse {
  edges?: WorkerEdge[];
  warnings?: string[];
  nodes?: Array<{ kind: string; qualifiedName: string }>;
}

const dotnetAvailable = spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (dotnetAvailable) {
  const build = buildRoslynWorkerBinary();
  if (build.status !== 0 || !existsSync(WORKER_DLL)) {
    throw new Error(`worker build failed (exit=${String(build.status)}); tests are not run against a stale binary`);
  }
}

function analyze(files: Array<{ path: string; content: string }>, project?: Record<string, unknown>): WorkerResponse | undefined {
  const request = {
    id: "r",
    type: "analyze",
    protocolVersion: "1",
    files,
    projects: [{ path: "App/App.csproj", globalUsings: [], projectReferences: [], ...project }],
  };
  const result = spawnSync("dotnet", ["exec", WORKER_DLL], { input: `${JSON.stringify(request)}\n`, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: false });
  const line = result.stdout.split("\n").find((l) => l.trim().length > 0);
  return line === undefined ? undefined : (JSON.parse(line) as WorkerResponse);
}

const endpoints = (response: WorkerResponse | undefined): string[] =>
  (response?.nodes ?? []).filter((n) => n.kind === "Endpoint").map((n) => n.qualifiedName).sort();

const calls = (response: WorkerResponse | undefined, from: string): string[] =>
  (response?.edges ?? [])
    .filter((e) => e.kind === "CALLS" && e.from.qualifiedName === from)
    .map((e) => `${e.to.qualifiedName} ${e.resolution}`)
    .sort();

const webProgram = (body: string, extra = ""): string =>
  [
    "using Microsoft.AspNetCore.Builder;",
    "using Microsoft.AspNetCore.Hosting;",
    "using Microsoft.AspNetCore.Routing;",
    "using Microsoft.Extensions.DependencyInjection;",
    "using Microsoft.Extensions.Hosting;",
    "var builder = WebApplication.CreateBuilder(args);",
    "builder.Services.AddControllers();",
    "var app = builder.Build();",
    body,
    "app.Run();",
    extra,
  ].join("\n");

describe.skipIf(!dotnetAvailable)("roslyn-worker: a route registered under a run-time condition gets no Endpoint", () => {
  it("an if or else branch, ?:, switch, catch, &&, || and ?? keep out the registration; the control stays", () => {
    const response = analyze(
      [
        {
          path: "App/Program.cs",
          content: webProgram(
            [
              'app.MapGet("/control", () => "c");',
              'if (app.Environment.IsDevelopment()) { app.MapGet("/if-dev", () => "x"); }',
              'if (!app.Environment.IsDevelopment()) { app.MapGet("/if-not-dev", () => "x"); } else { app.MapGet("/else-dev", () => "x"); }',
              'if (app.Configuration["Features:X"] == "on") { app.MapGet("/flag", () => "x"); }',
              'var t = app.Environment.IsDevelopment() ? app.MapGet("/tern-a", () => "x") : app.MapGet("/tern-b", () => "x");',
              'switch (app.Environment.EnvironmentName) { case "Development": app.MapGet("/sw-a", () => "x"); break; default: app.MapGet("/sw-b", () => "x"); break; }',
              'try { app.MapGet("/try", () => "x"); } catch (System.InvalidOperationException) { app.MapGet("/catch", () => "x"); }',
              'var both = app.Environment.IsDevelopment() && app.MapGet("/and", () => "x") is not null;',
              'var either = app.Environment.IsDevelopment() || app.MapGet("/or", () => "x") is not null;',
              'Microsoft.AspNetCore.Builder.RouteHandlerBuilder? none = null; var co = none ?? app.MapGet("/coalesce", () => "x");',
            ].join("\n"),
          ),
        },
      ],
    );
    expect(endpoints(response)).toEqual(["GET /control", "GET /try"]);
    expect((response?.warnings ?? []).join("\n")).toContain("runs only under a run-time condition");
  });

  it("a constant condition keeps the branch it selects and drops the other; a group under an if is not proven", () => {
    const response = analyze([
      {
        path: "App/Program.cs",
        content: webProgram(
          [
            'if (true) { app.MapGet("/const-true", () => "x"); } else { app.MapGet("/const-true-else", () => "x"); }',
            'if (false) { app.MapGet("/const-false", () => "x"); }',
            'if (app.Environment.IsDevelopment()) { var g = app.MapGroup("/g"); g.MapGet("/a", () => "x"); }',
            'var grp = app.MapGroup("/grp"); grp.MapGet("/always", () => "x"); if (app.Environment.IsDevelopment()) { grp.MapGet("/dev", () => "x"); }',
            'app.UseRouting(); if (app.Environment.IsDevelopment()) { app.UseEndpoints(e => e.MapGet("/ue", () => "x")); }',
          ].join("\n"),
        ),
      },
    ]);
    expect(endpoints(response)).toEqual(["GET /const-true", "GET /grp/always"]);
  });

  it("MapControllers under an if gives no controller endpoint; unconditional keeps it", () => {
    const controller = [
      "using Microsoft.AspNetCore.Mvc;",
      '[ApiController][Route("api/[controller]")]',
      "public class PingController : ControllerBase { [HttpGet] public string Get() => \"pong\"; }",
    ].join("\n");
    const gated = analyze([
      { path: "App/Program.cs", content: webProgram("if (app.Environment.IsDevelopment()) { app.MapControllers(); }") },
      { path: "App/Ping.cs", content: controller },
    ]);
    expect(endpoints(gated)).toEqual([]);
    const control = analyze([
      { path: "App/Program.cs", content: webProgram("if (app.Environment.IsDevelopment()) { app.UseDeveloperExceptionPage(); }\napp.MapControllers();") },
      { path: "App/Ping.cs", content: controller },
    ]);
    expect(endpoints(control)).toEqual(["GET /api/Ping"]);
  });

  it("a method whose every call runs under a condition is not proven; one called unconditionally keeps its route; a guard inside the method gates", () => {
    const extra = [
      "public static class Ext",
      "{",
      '    public static void MapDevTools(this WebApplication app) { app.MapGet("/dev-tools", () => "x"); }',
      '    public static void MapShared(this WebApplication app) { app.MapGet("/shared", () => "x"); }',
      '    public static void MapGuarded(this WebApplication app) { if (app.Environment.IsDevelopment()) { app.MapGet("/guarded", () => "x"); } app.MapGet("/unguarded", () => "x"); }',
      "}",
    ].join("\n");
    const response = analyze([
      {
        path: "App/Program.cs",
        content: webProgram(
          ["if (app.Environment.IsDevelopment()) { app.MapDevTools(); app.MapShared(); }", "app.MapShared();", "app.MapGuarded();"].join("\n"),
          extra,
        ),
      },
    ]);
    expect(endpoints(response)).toEqual(["GET /shared", "GET /unguarded"]);
  });
});

describe.skipIf(!dotnetAvailable)("roslyn-worker: a call that hands a route group to a registering method under a condition", () => {
  const items = [
    "public static class Ext",
    "{",
    '    public static IEndpointRouteBuilder MapItems(this IEndpointRouteBuilder e) { e.MapGet("/items", () => "i"); return e; }',
    '    public static void MapMounts(this IEndpointRouteBuilder e) { e.MapControllers(); }',
    "}",
  ].join("\n");
  const extras = [
    "public static class Extras",
    "{",
    '    public static void AddExtras(WebApplication a) { a.MapGroup("/x").MapItems(); }',
    '    public static void Outer(WebApplication a) { Inner(a); }',
    '    static void Inner(WebApplication a) { a.MapGroup("/y").MapItems(); }',
    "}",
  ].join("\n");
  const controller = [
    "using Microsoft.AspNetCore.Mvc;",
    '[ApiController][Route("api/[controller]")]',
    "public class PingController : ControllerBase { [HttpGet] public string Get() => \"pong\"; }",
  ].join("\n");

  it("an unconditional call keeps its route; the call under an if, a ?: arm, a switch section, a catch or an && is not proven", () => {
    const body = [
      'app.MapGroup("/a").MapItems();',
      'app.MapGroup("/b").MapItems();',
      'if (app.Configuration.GetValue<bool>("F")) { app.MapGroup("/flag").MapItems(); }',
      'if (app.Environment.IsDevelopment()) app.MapGroup("/dev").MapItems();',
      'var arm = app.Configuration["X"] == "1" ? app.MapGroup("/arm").MapItems() : null;',
      'switch (app.Environment.EnvironmentName) { case "Staging": app.MapGroup("/stg").MapItems(); break; }',
      'try { app.MapGroup("/try").MapItems(); } catch (System.Exception) { app.MapGroup("/catch").MapItems(); }',
      '_ = app.Environment.IsDevelopment() && app.MapGroup("/and").MapItems() is not null;',
    ].join("\n");
    const response = analyze([{ path: "App/Program.cs", content: webProgram(body, items) }]);
    expect(endpoints(response)).toEqual(["GET /a/items", "GET /b/items", "GET /try/items"]);
  });

  it("a call in a method (or local function) whose every call is conditional is not proven; one reached unconditionally is", () => {
    const body = [
      'app.MapGroup("/p").MapItems();',
      'if (app.Configuration.GetValue<bool>("E")) { Extras.AddExtras(app); }',
      'if (app.Environment.IsDevelopment()) { Extras.Outer(app); }',
      'static void Local(WebApplication a) { a.MapGroup("/l").MapItems(); }',
      'if (app.Configuration.GetValue<bool>("L")) { Local(app); }',
      'static void Both(WebApplication a) { a.MapGroup("/m").MapItems(); }',
      "Both(app);",
      'if (app.Configuration.GetValue<bool>("M")) { Both(app); }',
    ].join("\n");
    const response = analyze([{ path: "App/Program.cs", content: webProgram(body, `${items}\n${extras}`) }]);
    expect(endpoints(response)).toEqual(["GET /m/items", "GET /p/items"]);
  });

  it("a nested hand-over keeps the condition of the outer call; a constant condition keeps the branch it selects", () => {
    const extra = [
      items,
      "public static class Nest { public static void MapAll(this IEndpointRouteBuilder b) { b.MapGroup(\"/inner\").MapItems(); } }",
      "public static class Flags { public const bool On = true; public const bool Off = false; }",
    ].join("\n");
    const body = [
      'app.MapGroup("/o1").MapAll();',
      'if (app.Environment.IsDevelopment()) { app.MapGroup("/o2").MapAll(); }',
      'if (Flags.On) { app.MapGroup("/on").MapItems(); }',
      'if (Flags.Off) { app.MapGroup("/off").MapItems(); }',
    ].join("\n");
    const response = analyze([{ path: "App/Program.cs", content: webProgram(body, extra) }]);
    expect(endpoints(response)).toEqual(["GET /o1/inner/items", "GET /on/items"]);
  });

  it("a call site under #if or in a file the project may not compile is not proven", () => {
    const hash = analyze([
      { path: "App/Program.cs", content: webProgram('app.MapGroup("/a").MapItems();\n#if DEBUG\napp.MapGroup("/dbg").MapItems();\n#endif', items) },
    ]);
    expect(endpoints(hash)).toEqual(["GET /a/items"]);
    const uncertain = analyze(
      [
        { path: "App/Program.cs", content: webProgram('app.MapGroup("/a").MapItems();\nOptional.Mount(app);', items) },
        { path: "App/Optional.cs", content: 'public static class Optional { public static void Mount(WebApplication a) { a.MapGroup("/opt").MapItems(); } }' },
      ],
      { compileUncertainSources: ["App/Optional.cs"] },
    );
    expect(endpoints(uncertain)).toEqual(["GET /a/items"]);
  });

  it("a controller mount handed over under a condition gives no endpoint; an unconditional mount keeps it", () => {
    const run = (body: string) =>
      endpoints(
        analyze([
          { path: "App/Program.cs", content: webProgram(body, items) },
          { path: "App/Ping.cs", content: controller },
        ]),
      );
    expect(run('app.MapMounts();\nif (app.Environment.IsDevelopment()) { app.MapGroup("/dev").MapMounts(); }')).toEqual(["GET /api/Ping"]);
    expect(run('app.MapMounts();\napp.MapGroup("/v1").MapMounts();')).toEqual(["GET /api/Ping", "GET /v1/api/Ping"]);
    expect(run('app.MapGroup("/v2").MapMounts();\nif (app.Environment.IsDevelopment()) { app.MapMounts(); }')).toEqual(["GET /v2/api/Ping"]);
  });
});

describe.skipIf(!dotnetAvailable)("roslyn-worker: calls the compiler removes or omits are heuristic", () => {
  const symbols = { preprocessorSymbols: ["DEBUG", "FEATURE", "TRACE"] };
  const hooks = [
    "using System.Diagnostics;",
    "namespace P;",
    "public static class Log",
    "{",
    '    [Conditional("DEBUG")] public static void DebugOnly(string m) { }',
    '    [Conditional("TRACE")] public static void TraceOnly(string m) { }',
    '    [Conditional("DEBUG"), Conditional("TRACE")] public static void Either(string m) { }',
    '    [Conditional("FEATURE")] public static void Feature(string m) { }',
    '    [Conditional("NEVER")] public static void Never(string m) { }',
    '    public static string Make() => "m";',
    "}",
  ].join("\n");

  it("a call to a [Conditional] method with no symbol defined in every build, and the calls in its arguments, are heuristic", () => {
    const response = analyze(
      [
        { path: "App/Log.cs", content: hooks },
        {
          path: "App/Use.cs",
          content: [
            "using System.Diagnostics;",
            "namespace P;",
            "public class Use",
            "{",
            '    public void A() { Debug.Assert(Log.Make() != null); }',
            '    public void B() { Trace.WriteLine("t"); }',
            '    public void C() { Log.DebugOnly(Log.Make()); }',
            '    public void D() { Log.TraceOnly("t"); }',
            '    public void E() { Log.Either("e"); }',
            '    public void F() { Log.Feature("f"); }',
            '    public void G() { Log.Never("n"); }',
            "}",
          ].join("\n"),
        },
      ],
      symbols,
    );
    expect(calls(response, "P.Use.A")).toEqual(["P.Log.Make heuristic", "System.Diagnostics.Debug.Assert heuristic"]);
    expect(calls(response, "P.Use.B")).toEqual(["System.Diagnostics.Trace.WriteLine verified"]);
    expect(calls(response, "P.Use.C")).toEqual(["P.Log.DebugOnly heuristic", "P.Log.Make heuristic"]);
    expect(calls(response, "P.Use.D")).toEqual(["P.Log.TraceOnly verified"]);
    expect(calls(response, "P.Use.E")).toEqual(["P.Log.Either verified"]);
    expect(calls(response, "P.Use.F")).toEqual(["P.Log.Feature verified"]);
    expect(calls(response, "P.Use.G")).toEqual(["P.Log.Never heuristic"]);
  });

  it("a symbol the file defines with #define is defined in every build", () => {
    const response = analyze(
      [
        { path: "App/Log.cs", content: '#define VERBOSE\nusing System.Diagnostics;\nnamespace P;\npublic static class Log { [Conditional("VERBOSE")] public static void V(string m) { } }\npublic class Use { public void A() { Log.V("v"); } }' },
      ],
      symbols,
    );
    expect(calls(response, "P.Use.A")).toEqual(["P.Log.V verified"]);
  });

  it("a #define inside an #if region defines its symbol in some builds only; an active top-level one in every build", () => {
    const response = analyze(
      [
        {
          path: "App/Log.cs",
          content: [
            "#define TOP",
            "#if RELEASE",
            "#define INREGION",
            "#endif",
            "using System.Diagnostics;",
            "namespace P;",
            "public static class Log",
            "{",
            '    [Conditional("TOP")] public static void T(string m) { }',
            '    [Conditional("INREGION")] public static void R(string m) { }',
            "}",
            'public class Use { public void A() { Log.T("t"); } public void B() { Log.R("r"); } public void C() { Log.T("t"); Log.R("r"); } }',
          ].join("\n"),
        },
      ],
      symbols,
    );
    expect(calls(response, "P.Use.A")).toEqual(["P.Log.T verified"]);
    expect(calls(response, "P.Use.B")).toEqual(["P.Log.R heuristic"]);
    expect(calls(response, "P.Use.C")).toEqual(["P.Log.R heuristic", "P.Log.T verified"]);
  });

  it("a partial method with no access modifier that a source generator implements keeps verified calls; another attribute keeps the cap", () => {
    const response = analyze(
      [
        {
          path: "App/Gen.cs",
          content: [
            "using System;",
            "using System.Runtime.InteropServices.JavaScript;",
            "using Microsoft.Extensions.Logging;",
            "namespace P;",
            "[AttributeUsage(AttributeTargets.Method)] public sealed class HookAttribute : Attribute { }",
            "public partial class Worker",
            "{",
            '    [LoggerMessage(Level = LogLevel.Information, Message = "start {Id}")] partial void LogStart(int id);',
            '    [JSImport("globalThis.console.log")] static partial void ConsoleLog(string message);',
            "    [Hook] partial void OnTick(int n);",
            '    [Obsolete("x")] partial void OnLegacy(int n);',
            "    partial void OnPlain(int n);",
            "    static int PickA(int i) => i;",
            "    static int PickB(int i) => i;",
            "    public void Run(int id) { LogStart(PickA(id)); ConsoleLog(\"x\"); OnTick(PickB(id)); OnLegacy(id); OnPlain(id); }",
            "}",
          ].join("\n"),
        },
      ],
      symbols,
    );
    expect(calls(response, "P.Worker.Run")).toEqual([
      "P.Worker.ConsoleLog verified",
      "P.Worker.LogStart verified",
      "P.Worker.OnLegacy heuristic",
      "P.Worker.OnPlain heuristic",
      "P.Worker.OnTick heuristic",
      "P.Worker.PickA verified",
      "P.Worker.PickB heuristic",
    ]);
  });

  it("a call to a partial method nobody implements is heuristic, with its arguments; an implemented one and a source-generator style partial are verified", () => {
    const response = analyze(
      [
        {
          path: "App/Ctx.cs",
          content: [
            "namespace P;",
            "public partial class Ctx",
            "{",
            '    static string Make() => "m";',
            "    partial void Hook(string s);",
            "    partial void Impl(string s);",
            "    private static partial System.Text.RegularExpressions.Regex Lower();",
            "    public void A() { Hook(Make()); }",
            '    public void B() { Impl("x"); }',
            "    public void C() { Lower(); }",
            "}",
          ].join("\n"),
        },
        { path: "App/Ctx2.cs", content: "namespace P;\npublic partial class Ctx { partial void Impl(string s) { } }" },
      ],
      symbols,
    );
    expect(calls(response, "P.Ctx.A")).toEqual(["P.Ctx.Hook heuristic", "P.Ctx.Make heuristic"]);
    expect(calls(response, "P.Ctx.B")).toEqual(["P.Ctx.Impl verified"]);
    expect(calls(response, "P.Ctx.C")).toEqual(["P.Ctx.Lower verified"]);
  });
});

describe.skipIf(!dotnetAvailable)("roslyn-worker: a file the project may not compile", () => {
  it("its calls and base types are heuristic; the other files keep verified facts", () => {
    const response = analyze(
      [
        { path: "App/Core.cs", content: "namespace P;\npublic class Base { }\npublic class Helper { public static int Do() => 1; }\npublic class Kept : Base { public int Run() => Helper.Do(); }" },
        { path: "App/Extras/Extra.cs", content: "namespace P.Extras;\npublic class Extra : Base { public int Run() { var h = new Helper(); return Helper.Do(); } }" },
      ],
      { compileUncertainSources: ["App/Extras/Extra.cs"] },
    );
    expect(calls(response, "P.Kept.Run")).toEqual(["P.Helper.Do verified"]);
    expect(calls(response, "P.Extras.Extra.Run")).toEqual(["P.Helper heuristic", "P.Helper.Do heuristic"]);
    const inherits = (response?.edges ?? []).filter((e) => e.kind === "INHERITS").map((e) => `${e.from.qualifiedName} -> ${e.to.qualifiedName} ${e.resolution}`).sort();
    expect(inherits).toEqual(["P.Extras.Extra -> P.Base heuristic", "P.Kept -> P.Base verified"]);
  });
});
