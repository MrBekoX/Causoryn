import { describe, expect, it } from "vitest";

import { findDeadCode, type DeadCodeCandidate } from "../src/insights-dead-code.js";
import { Fixture, permuted } from "./insights-graph-fixtures.js";

const CS_EXE_MANIFEST = [
  {
    relativePath: "src/backend/Presentation/API/BlogApp.Api.csproj",
    content: '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>',
  },
];

const NEXT_MONOREPO_MANIFEST = [
  {
    relativePath: "src/frontend/blogapp-web/package.json",
    content: JSON.stringify({ name: "blogapp-web", private: true }),
  },
];

function candidateByName(list: readonly DeadCodeCandidate[], name: string): DeadCodeCandidate | undefined {
  return list.find((entry) => entry.qualifiedName === name);
}

describe("findDeadCode — R-10 C# static/container classes and reference-blind DTO records", () => {
  it("does not report a static or container class as dead when its member/extension method is called externally", () => {
    const fx = new Fixture();
    const programFile = fx.file("src/backend/Presentation/API/Program.cs", "csharp");
    const regFile = fx.file("src/backend/Presentation/API/Extensions/RegisterEndpoints.cs", "csharp");
    const agentFile = fx.file("src/backend/Presentation/API/Endpoints/AgentEndpoints.cs", "csharp");
    const deadFile = fx.file("src/backend/Presentation/API/Endpoints/DeadStatic.cs", "csharp");

    const mainMethod = fx.node("Method", "Program.Main", "src/backend/Presentation/API/Program.cs", { language: "csharp" });
    const regClass = fx.node("Class", "BlogApp.RegisterEndpoints", "src/backend/Presentation/API/Extensions/RegisterEndpoints.cs", { language: "csharp" });
    const regAll = fx.node("Method", "BlogApp.RegisterEndpoints.RegisterAllEndpoints", "src/backend/Presentation/API/Extensions/RegisterEndpoints.cs", { language: "csharp" });

    const agentClass = fx.node("Class", "BlogApp.AgentEndpoints", "src/backend/Presentation/API/Endpoints/AgentEndpoints.cs", { language: "csharp" });
    const regAgent = fx.node("Method", "BlogApp.AgentEndpoints.RegisterAgentEndpoints", "src/backend/Presentation/API/Endpoints/AgentEndpoints.cs", { language: "csharp" });

    const deadClass = fx.node("Class", "BlogApp.DeadStatic", "src/backend/Presentation/API/Endpoints/DeadStatic.cs", { language: "csharp" });
    const deadA = fx.node("Method", "BlogApp.DeadStatic.HelperA", "src/backend/Presentation/API/Endpoints/DeadStatic.cs", { language: "csharp" });
    const deadB = fx.node("Method", "BlogApp.DeadStatic.HelperB", "src/backend/Presentation/API/Endpoints/DeadStatic.cs", { language: "csharp" });

    fx.contains(programFile, mainMethod);
    fx.contains(regFile, regClass);
    fx.contains(regClass, regAll);
    fx.contains(agentFile, agentClass);
    fx.contains(agentClass, regAgent);
    fx.contains(deadFile, deadClass);
    fx.contains(deadClass, deadA);
    fx.contains(deadClass, deadB);

    // Production calls into static extension methods (no direct edge targeting the Class nodes).
    fx.edge("CALLS", mainMethod, regAll);
    fx.edge("CALLS", regAll, regAgent);
    // Model a graph WITH REFERENCES edges too, so static classes are proven used rather than merely capped.
    fx.edge("REFERENCES", mainMethod, regAll);
    // Internal call inside DeadStatic MUST NOT rescue DeadStatic from being dead code.
    fx.edge("CALLS", deadA, deadB);

    const snapshot = fx.build();
    const result = findDeadCode(snapshot, { manifests: CS_EXE_MANIFEST });

    expect(candidateByName(result.candidates, "BlogApp.AgentEndpoints")).toBeUndefined();
    expect(candidateByName(result.testOnly, "BlogApp.AgentEndpoints")).toBeUndefined();
    expect(candidateByName(result.candidates, "BlogApp.RegisterEndpoints")).toBeUndefined();
    expect(candidateByName(result.candidates, "BlogApp.DeadStatic")).toBeDefined();
    expect(candidateByName(result.candidates, "BlogApp.DeadStatic")?.confidence).toBe("high");

    // Deterministic regardless of node/edge array order.
    const baseline = JSON.stringify(result);
    expect(JSON.stringify(findDeadCode(permuted(snapshot), { manifests: CS_EXE_MANIFEST }))).toBe(baseline);
  });

  it("propagates usage transitively through nested container classes and keeps test-only member calls in testOnly", () => {
    const fx = new Fixture();
    const callerFile = fx.file("src/backend/Presentation/API/Runner.cs", "csharp");
    const nestedFile = fx.file("src/backend/Presentation/API/Security/Admission.cs", "csharp");
    const testOnlyFile = fx.file("src/backend/Presentation/API/Endpoints/TestCalledEndpoints.cs", "csharp");
    const testFile = fx.file("src/backend/Presentation/Api.Tests/EndpointTests.cs", "csharp");

    const run = fx.node("Method", "Runner.Run", "src/backend/Presentation/API/Runner.cs", { language: "csharp" });
    const outer = fx.node("Class", "BlogApp.Admission", "src/backend/Presentation/API/Security/Admission.cs", { language: "csharp" });
    const inner = fx.node("Class", "BlogApp.Admission.Connections", "src/backend/Presentation/API/Security/Admission.cs", { language: "csharp" });
    const counts = fx.node("Method", "BlogApp.Admission.Connections.Counts", "src/backend/Presentation/API/Security/Admission.cs", { language: "csharp" });

    const testOnlyClass = fx.node("Class", "BlogApp.TestCalledEndpoints", "src/backend/Presentation/API/Endpoints/TestCalledEndpoints.cs", { language: "csharp" });
    const testOnlyMethod = fx.node("Method", "BlogApp.TestCalledEndpoints.Register", "src/backend/Presentation/API/Endpoints/TestCalledEndpoints.cs", { language: "csharp" });
    const testMethod = fx.node("Test", "EndpointTests.RegistersRoutes", "src/backend/Presentation/Api.Tests/EndpointTests.cs", { language: "csharp" });

    fx.contains(callerFile, run);
    fx.contains(nestedFile, outer);
    fx.contains(outer, inner);
    fx.contains(inner, counts);
    fx.contains(testOnlyFile, testOnlyClass);
    fx.contains(testOnlyClass, testOnlyMethod);
    fx.contains(testFile, testMethod);

    fx.edge("CALLS", run, counts);
    fx.edge("REFERENCES", run, counts);
    fx.edge("CALLS", testMethod, testOnlyMethod);

    const result = findDeadCode(fx.build(), { manifests: CS_EXE_MANIFEST });
    expect(candidateByName(result.candidates, "BlogApp.Admission")).toBeUndefined();
    expect(candidateByName(result.candidates, "BlogApp.Admission.Connections")).toBeUndefined();
    expect(candidateByName(result.candidates, "BlogApp.TestCalledEndpoints")).toBeUndefined();
    const testOnlyEntry = candidateByName(result.testOnly, "BlogApp.TestCalledEndpoints");
    expect(testOnlyEntry).toBeDefined();
    expect(testOnlyEntry?.testUsageCount).toBeGreaterThan(0);
  });

  it("caps C# DTO/record classes below high confidence when the graph holds no REFERENCES edges", () => {
    const fx = new Fixture();
    const programFile = fx.file("src/backend/Presentation/API/Program.cs", "csharp");
    const endpointsFile = fx.file("src/backend/Presentation/API/Endpoints/AgentEndpoints.cs", "csharp");

    const endpointsClass = fx.node("Class", "BlogApp.AgentEndpoints", "src/backend/Presentation/API/Endpoints/AgentEndpoints.cs", { language: "csharp" });
    const registerMethod = fx.node("Method", "BlogApp.AgentEndpoints.RegisterAgentEndpoints", "src/backend/Presentation/API/Endpoints/AgentEndpoints.cs", { language: "csharp" });
    const dtoRecord = fx.node("Class", "BlogApp.AgentMessageRequestBody", "src/backend/Presentation/API/Endpoints/AgentEndpoints.cs", { language: "csharp" });
    const diService = fx.node("Class", "BlogApp.AgentGuestSessionService", "src/backend/Presentation/API/Services/AgentGuestSessionService.cs", { language: "csharp" });
    const diFile = fx.file("src/backend/Presentation/API/Services/AgentGuestSessionService.cs", "csharp");

    fx.contains(endpointsFile, endpointsClass);
    fx.contains(endpointsClass, registerMethod);
    fx.contains(endpointsFile, dtoRecord);
    fx.contains(diFile, diService);

    // Real Roslyn L2 shape: CALLS and IMPORTS exist, but ZERO REFERENCES edges.
    fx.edge("IMPORTS", programFile, endpointsFile);
    fx.edge("CALLS", registerMethod, fx.external("Microsoft.AspNetCore.Builder.MapPost"));

    const result = findDeadCode(fx.build(), { manifests: CS_EXE_MANIFEST });
    expect(result.candidates.some((entry) => entry.confidence === "high")).toBe(false);

    const dto = candidateByName(result.candidates, "BlogApp.AgentMessageRequestBody");
    expect(dto?.confidence).toBe("medium");
    expect(dto?.reasons.join(" ")).toMatch(/REFERENCES|type|parameter|record|DTO/i);

    const di = candidateByName(result.candidates, "BlogApp.AgentGuestSessionService");
    expect(di?.confidence).toBe("medium");

    const csCoverage = result.coverage.find((row) => row.language === "csharp");
    expect(csCoverage?.maxConfidence).toBe("medium");
    expect(csCoverage?.note).toMatch(/REFERENCES|type|parameter/i);
  });
});

describe("findDeadCode — R-15 Next.js App Router conventional files & exports in monorepos", () => {
  it("excludes Next.js App Router files and conventional exports in monorepo subpackages and increments framework-registered", () => {
    const fx = new Fixture();
    const base = "src/frontend/blogapp-web";
    const app = `${base}/src/app`;

    const filesAndExports: ReadonlyArray<{
      readonly path: string;
      readonly symbols: ReadonlyArray<readonly [string, string]>;
    }> = [
      { path: `${app}/(public)/about/page.tsx`, symbols: [["Function", "AboutPage"]] },
      { path: `${app}/(public)/posts/[slug]/page.tsx`, symbols: [["Function", "PostPage"], ["Function", "generateMetadata"], ["Function", "generateStaticParams"], ["Function", "generateViewport"]] },
      { path: `${app}/(public)/layout.tsx`, symbols: [["Function", "PublicLayout"]] },
      { path: `${app}/(public)/loading.tsx`, symbols: [["Function", "HomeLoading"]] },
      { path: `${app}/(public)/not-found.tsx`, symbols: [["Function", "PostNotFound"]] },
      { path: `${app}/(public)/error.tsx`, symbols: [["Function", "RouteError"]] },
      { path: `${app}/global-error.tsx`, symbols: [["Function", "GlobalError"]] },
      { path: `${app}/template.jsx`, symbols: [["Function", "RootTemplate"]] },
      { path: `${app}/@modal/default.tsx`, symbols: [["Function", "DefaultModal"]] },
      {
        path: `${app}/mermaid-renderer/route.ts`,
        symbols: [
          ["Function", "GET"],
          ["Function", "POST"],
          ["Function", "PUT"],
          ["Function", "PATCH"],
          ["Function", "DELETE"],
          ["Function", "HEAD"],
          ["Function", "OPTIONS"],
        ],
      },
      { path: `${app}/opengraph-image.tsx`, symbols: [["Function", "OpenGraphImage"], ["Function", "generateImageMetadata"]] },
      { path: `${base}/src/middleware.ts`, symbols: [["Function", "middleware"]] },
      { path: `${base}/src/instrumentation.ts`, symbols: [["Function", "register"], ["Function", "onRequestError"]] },
      { path: `${base}/next.config.ts`, symbols: [["Method", "rewrites"], ["Method", "headers"], ["Method", "redirects"]] },
      { path: "apps/docs/app/page.mjs", symbols: [["Function", "DocsHome"]] },
      { path: "apps/docs/next.config.cjs", symbols: [["Method", "rewrites"]] },
    ];

    for (const spec of filesAndExports) {
      const lang = spec.path.endsWith(".ts") || spec.path.endsWith(".tsx") ? "typescript" : "javascript";
      const fileNode = fx.file(spec.path, lang);
      for (const [kind, name] of spec.symbols) {
        fx.contains(fileNode, fx.node(kind as "Function" | "Method", name, spec.path, { language: lang }));
      }
    }

    // Add one real call edge per language so TS and JS are evaluated, plus real dead helpers.
    const liveFile = fx.file(`${base}/src/lib/live.ts`, "typescript");
    const liveCaller = fx.node("Function", "liveCaller", `${base}/src/lib/live.ts`, { language: "typescript" });
    const liveTarget = fx.node("Function", "liveTarget", `${base}/src/lib/live.ts`, { language: "typescript" });
    fx.contains(liveFile, liveCaller);
    fx.contains(liveFile, liveTarget);
    fx.edge("CALLS", liveCaller, liveTarget);

    const jsLiveFile = fx.file("apps/docs/lib/live.mjs", "javascript");
    const jsCaller = fx.node("Function", "jsCaller", "apps/docs/lib/live.mjs", { language: "javascript" });
    const jsTarget = fx.node("Function", "jsTarget", "apps/docs/lib/live.mjs", { language: "javascript" });
    fx.contains(jsLiveFile, jsCaller);
    fx.contains(jsLiveFile, jsTarget);
    fx.edge("CALLS", jsCaller, jsTarget);

    // Genuinely dead helper inside route.ts, inside page.tsx, and outside app/ must STILL be caught.
    const routeFile = fx.file(`${app}/api/items/route.ts`, "typescript");
    fx.contains(routeFile, fx.node("Function", "GET", `${app}/api/items/route.ts`, { language: "typescript" }));
    fx.contains(routeFile, fx.node("Function", "deadRouteHelper", `${app}/api/items/route.ts`, { language: "typescript" }));

    const nonNextDefault = fx.file(`${base}/src/lib/default.ts`, "typescript");
    fx.contains(nonNextDefault, fx.node("Function", "deadNonNextHelper", `${base}/src/lib/default.ts`, { language: "typescript" }));

    // Python file under `app/` must NEVER be treated as Next.js.
    const pyFile = fx.file("src/services/ai-agent-service/app/page.py", "python");
    const pyLive = fx.node("Function", "py_live", "src/services/ai-agent-service/app/page.py", { language: "python" });
    const pyCaller = fx.node("Function", "py_caller", "src/services/ai-agent-service/app/page.py", { language: "python" });
    const pyDead = fx.node("Function", "AboutPage", "src/services/ai-agent-service/app/page.py", { language: "python" });
    fx.contains(pyFile, pyLive);
    fx.contains(pyFile, pyCaller);
    fx.contains(pyFile, pyDead);
    fx.edge("CALLS", pyCaller, pyLive);

    const result = findDeadCode(fx.build(), { manifests: NEXT_MONOREPO_MANIFEST });
    const reportedNames = new Set(result.candidates.map((c) => `${c.relativePath ?? ""}:${c.qualifiedName}`));

    for (const spec of filesAndExports) {
      expect(reportedNames.has(`${spec.path}:${spec.path}`), `file ${spec.path}`).toBe(false);
      for (const [, name] of spec.symbols) {
        expect(reportedNames.has(`${spec.path}:${name}`), `symbol ${spec.path}:${name}`).toBe(false);
      }
    }
    expect(reportedNames.has(`${app}/api/items/route.ts:GET`)).toBe(false);
    expect(result.summary.excluded["framework-registered"]).toBeGreaterThanOrEqual(25);

    // Non-framework dead helpers must still be reported.
    expect(reportedNames.has(`${app}/api/items/route.ts:deadRouteHelper`)).toBe(true);
    expect(reportedNames.has(`${base}/src/lib/default.ts:deadNonNextHelper`)).toBe(true);
    expect(reportedNames.has("src/services/ai-agent-service/app/page.py:AboutPage")).toBe(true);
  });
});
