import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { analyzeGoWorkspace } from "@causoryn/adapter-go";
import { analyzeTreeSitterWorkspace } from "../adapters/jvm-php/src/analyzer.js";
import { createMemoryProjectFileSource } from "../adapters/csharp-roslyn/src/project-file-source.js";
import { resolveCSharpProjectsFrom } from "../adapters/csharp-roslyn/src/project-model.js";
import { createProjectJsonReader } from "../adapters/typescript/src/test-collection.js";
import { isCSharpBuildInputPath } from "../packages/indexing/src/build-inputs.js";
import {
  EnvelopeSchema,
  createCausorynContext,
  createCausorynMcpServer,
  createCausorynServerFactory,
  createServerRuntime,
} from "@causoryn/mcp-server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";

import { analyzeJava } from "./fixtures/java/harness.js";
import { STOCK_LOADER, analyzePhp } from "./fixtures/php/harness.js";
import {
  REPO_ROOT,
  createTempWorkspace,
} from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * Focused regression tests for Audit Findings — Analyzers, History Isolation & Runtime:
 * A-05 (NOT-RUN on host), A-06(1..3), A-07, A-08, A-09, A-11, A-12, A-14, S-02.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
}

describe("Audit Findings — Analyzer Soundness & History Isolation (A-05..A-14, S-02)", () => {
  // Finding A-05 [HIGH]: native/rust-worker/src/analyzer/calls.rs:540-549
  // Host caveat: cargo rebuild blocked by Windows Schannel TLS + missing offline serde 1.0.230;
  // native/rust-worker/target/debug/causoryn-rust-worker.exe is stale from 2026-11-24.
  it.todo(
    "GAP: [A-05] Rust CallVisitor::visit_arm drops arm.guard CALLS/TESTS/cyclomatic (NOT RUN: cargo rebuild blocked by Schannel TLS & missing offline serde 1.0.230)",
  );

  // Finding A-06(1) [MEDIUM]: adapters/python/src/analyzer.ts:489-492 + packages/indexing/src/adapter-dispatch.ts:125-144
  it("GAP: [A-06(1)] History commit analysis must NOT leak uncommitted live-disk pytest.ini and must honour committed config", async () => {
    const ws = createTempWorkspace("causoryn-audit-a06-py-", {
      "check_math.py": "def add(a, b): return a + b\ndef check_add(): assert add(1, 2) == 3\n",
      "spec_math.py": "def sub(a, b): return a - b\ndef spec_sub(): assert sub(3, 1) == 2\n",
      "src.py": "def ok(): return 1\n",
    });
    cleanups.push(ws.cleanup);

    git(ws.root, "init", "-b", "main");
    git(ws.root, "config", "user.email", "audit@example.invalid");
    git(ws.root, "config", "user.name", "Audit");
    git(ws.root, "config", "commit.gpgsign", "false");
    git(ws.root, "add", "-A");
    git(ws.root, "commit", "-m", "v1 clean");
    git(ws.root, "tag", "v1");

    // v2 commits a pytest.ini that classifies only spec_* functions as pytest Tests.
    writeFileSync(
      path.join(ws.root, "pytest.ini"),
      "[pytest]\npython_files = spec_*.py\npython_functions = spec_*\n",
      "utf8",
    );
    git(ws.root, "add", "-A");
    git(ws.root, "commit", "-m", "v2 committed pytest.ini");
    git(ws.root, "tag", "v2");

    // Mutate pytest.ini in the uncommitted working tree to classify only check_* as Tests.
    // Historical commit analysis for v1 (no pytest.ini) and v2 (committed spec_* pytest.ini)
    // must NEVER read this uncommitted live-disk pytest.ini.
    writeFileSync(
      path.join(ws.root, "pytest.ini"),
      "[pytest]\npython_files = check_*.py\npython_functions = check_*\n",
      "utf8",
    );

    const ctx = createCausorynContext(
      { workspaceId: "a06-py-wt", allowRoots: [ws.root], autoIndex: false },
      { logger: () => {} },
    );
    const server = createCausorynMcpServer(ctx, { toolProfile: "history" });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "a06-py-wt", version: "0.0.0" });
    await server.connect(sT);
    await client.connect(cT);
    try {
      // Async live index runs the Python sidecar against the working tree (uncommitted check_* pytest.ini).
      await ctx.indexService.runIndexAsync(ws.root);

      type DiffData = {
        diff: {
          added: Array<{ node: { kind: string; qualifiedName: string } }>;
          removed: Array<{ node: { kind: string; qualifiedName: string } }>;
        };
      };

      const cmpWorkingTree = (await client.callTool(
        { name: "causoryn_compare_architecture", arguments: { baseRef: "v1", targetRef: "working-tree" } },
        { timeout: 120_000 },
      )) as CallToolResult;
      const wtData = EnvelopeSchema.parse(cmpWorkingTree.structuredContent).data as DiffData;

      // In v1 (no pytest.ini), check_add is a Function; in working-tree (uncommitted pytest.ini), check_add is a Test.
      expect(
        wtData.diff.added.some((entry) => entry.node.kind === "Test" && entry.node.qualifiedName.includes("check_add")),
        "v1 commit analysis leaked live working-tree pytest.ini (check_add already treated as Test in v1)",
      ).toBe(true);
      expect(
        wtData.diff.removed.some(
          (entry) => entry.node.kind === "Function" && entry.node.qualifiedName.includes("check_add"),
        ),
        "v1 commit analysis must classify check_add as Function before working-tree pytest.ini",
      ).toBe(true);
      expect(
        wtData.diff.added.some((entry) => entry.node.kind === "Test" && entry.node.qualifiedName.includes("spec_sub")),
        "working-tree uncommitted check_* pytest.ini must not classify spec_sub as Test",
      ).toBe(false);

      // In v2 (committed spec_* pytest.ini), spec_sub MUST be classified as Test (committed config honoured),
      // while check_add MUST remain Function (uncommitted working-tree check_* pytest.ini must not leak into v2).
      const cmpCommitted = (await client.callTool(
        { name: "causoryn_compare_architecture", arguments: { baseRef: "v1", targetRef: "v2" } },
        { timeout: 120_000 },
      )) as CallToolResult;
      const v2Data = EnvelopeSchema.parse(cmpCommitted.structuredContent).data as DiffData;

      expect(
        v2Data.diff.added.some((entry) => entry.node.kind === "Test" && entry.node.qualifiedName.includes("spec_sub")),
        "v2 historical commit analysis must honour committed pytest.ini (spec_sub -> Test)",
      ).toBe(true);
      expect(
        v2Data.diff.removed.some(
          (entry) => entry.node.kind === "Function" && entry.node.qualifiedName.includes("spec_sub"),
        ),
        "v1 must classify spec_sub as Function while v2 reclassifies it as Test",
      ).toBe(true);
      expect(
        v2Data.diff.added.some((entry) => entry.node.kind === "Test" && entry.node.qualifiedName.includes("check_add")),
        "v2 historical commit analysis leaked uncommitted working-tree pytest.ini (check_add must stay Function)",
      ).toBe(false);
    } finally {
      await client.close();
      await server.close();
      ctx.close();
    }
  }, 120_000);

  // Finding A-06(2) [MEDIUM]: adapters/typescript/src/test-collection.ts:543-558
  it("GAP: [A-06(2)] TS createProjectJsonReader with in-memory packageFiles must NOT read live-disk jest.config.json", () => {
    const ws = createTempWorkspace("causoryn-audit-a06-ts-", {
      "jest.config.json": JSON.stringify({ testMatch: ["**/leaked_*.ts"] }),
    });
    cleanups.push(ws.cleanup);

    const reader = createProjectJsonReader(
      [{ relativePath: "package.json", content: JSON.stringify({ name: "commit-snapshot" }) }],
      ws.root,
    );
    expect(
      reader("jest.config.json"),
      "createProjectJsonReader leaked live-disk jest.config.json when in-memory packageFiles were supplied",
    ).toBeUndefined();
  });

  // Finding A-06(3) [MEDIUM]: packages/indexing/src/build-inputs.ts:25-29
  it("GAP: [A-06(3)] isCSharpBuildInputPath must include Directory.Build.targets for historical commit analysis", () => {
    expect(isCSharpBuildInputPath("Directory.Build.props")).toBe(true);
    expect(isCSharpBuildInputPath("Directory.Build.targets")).toBe(true);
  });

  // Finding A-07 [MEDIUM]: adapters/jvm-php/src/worker/common/routes.ts:37-53, 121-146
  it("GAP: [A-07] Laravel ROUTES_TO must NOT emit verified for private controller method, open external base, trait adaptation, or duplicate controllers", async () => {
    const res = await analyzePhp([
      STOCK_LOADER,
      {
        path: "app/Http/Controllers/OrderController.php",
        content: [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class OrderController {",
          "  private function secretAction() {}",
          "}",
          "",
        ].join("\n"),
      },
      {
        path: "app/Http/Controllers/OpenController.php",
        content: [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class BaseController { public function index() {} }",
          "class OpenController extends \\Vendor\\UnknownBase {",
          "}",
          "",
        ].join("\n"),
      },
      {
        path: "app/Http/Controllers/TraitController.php",
        content: [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "trait T1 { public function handle() {} }",
          "trait T2 { public function handle() {} }",
          "class TraitController {",
          "  use T1, T2 { T1::handle insteadof T2; T2::handle as aliased; }",
          "}",
          "",
        ].join("\n"),
      },
      {
        path: "routes/web.php",
        content: [
          "<?php",
          "use Illuminate\\Support\\Facades\\Route;",
          "use App\\Http\\Controllers\\OrderController;",
          "use App\\Http\\Controllers\\TraitController;",
          "Route::get('/secret', [OrderController::class, 'secretAction']);",
          "Route::get('/trait', [TraitController::class, 'handle']);",
          "",
        ].join("\n"),
      },
    ]);
    const verifiedRoutes = res.edges.filter((e) => e.kind === "ROUTES_TO" && e.resolution === "verified");
    expect(
      verifiedRoutes.map((e) => `${e.from.qualifiedName} -> ${e.to.qualifiedName}`),
      "Private controller method or trait-adapted handler must NOT emit verified ROUTES_TO",
    ).toEqual([]);
  });

  // Finding A-08 [MEDIUM]: native/python-worker/causoryn_pyworker/routes.py:126-130, 162
  it("GAP: [A-08] Python worker must downgrade Starlette @app.route to heuristic (removed in Starlette 1.0)", () => {
    const workerScript = path.join(REPO_ROOT, "native", "python-worker", "worker.py");
    const req = {
      id: "a08-starlette",
      type: "analyze",
      protocolVersion: "1",
      files: [
        {
          path: "app.py",
          content: [
            "from starlette.applications import Starlette",
            "app = Starlette()",
            '@app.route("/items")',
            "async def list_items(request):",
            "    return None",
            "",
          ].join("\n"),
        },
      ],
    };
    const run = spawnSync("python", ["-I", "-B", "-X", "utf8", workerScript], {
      input: `${JSON.stringify(req)}\n`,
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
    });
    expect(run.status, run.stderr).toBe(0);
    const resp = JSON.parse(run.stdout.split("\n")[0] ?? "{}") as {
      edges: Array<{ kind: string; resolution: string; from: { qualifiedName: string }; to: { qualifiedName: string } }>;
    };
    const routeEdge = resp.edges.find((e) => e.kind === "ROUTES_TO" && e.to.qualifiedName.includes("list_items"));
    expect(routeEdge, "expected a ROUTES_TO edge for Starlette @app.route").toBeDefined();
    expect(routeEdge?.resolution, "Starlette @app.route was removed in 1.0 and must not be verified").toBe("heuristic");
  });

  // Finding A-09 [MEDIUM]: adapters/csharp-roslyn/src/project-model.ts:96-115
  it("GAP: [A-09] C# MSBuild Release-conditional <Import> and oversized Exists(...) must report conditional/uncertain instead of silent skip", () => {
    const bigProps = `<Project><!-- ${"x".repeat(300_000)} --></Project>`;
    const source = createMemoryProjectFileSource([
      {
        relativePath: "App.csproj",
        content: [
          '<Project Sdk="Microsoft.NET.Sdk">',
          "  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>",
          `  <Import Project="release.targets" Condition="'$(Configuration)' == 'Release'" />`,
          `  <Import Project="extra.targets" Condition="Exists('big.props')" />`,
          "</Project>",
        ].join("\n"),
      },
      {
        relativePath: "release.targets",
        content: '<Project><ItemGroup><Compile Remove="OnlyDebug.cs" /></ItemGroup></Project>',
      },
      {
        relativePath: "extra.targets",
        content: '<Project><ItemGroup><Compile Remove="MaybeRemoved.cs" /></ItemGroup></Project>',
      },
      { relativePath: "big.props", content: bigProps },
    ]);
    const res = resolveCSharpProjectsFrom(source, ["Program.cs", "OnlyDebug.cs", "MaybeRemoved.cs"]);
    const proj = res.projects[0];
    expect(proj).toBeDefined();
    // Both Release-conditional Import and >256KiB Exists('big.props') must flag uncertainty rather than silently skipping!
    const flagged =
      proj?.compileItemsUncertain === true ||
      (proj?.compileUncertainSources?.includes("OnlyDebug.cs") ?? false) ||
      (proj?.compileUncertainSources?.includes("MaybeRemoved.cs") ?? false);
    expect(flagged, `Silent skip of Release Import / oversized Exists: ${JSON.stringify(proj)}`).toBe(true);
  });

  // Finding A-11 [MEDIUM]: adapters/jvm-php/src/worker/common/spring-mappings.ts:86-99, 149-159
  it("GAP: [A-11] Spring composed annotation @ApiGet imported via wildcard under incomplete:true or duplicated must downgrade to heuristic", async () => {
    const res = await analyzeJava(
      [
        {
          path: "a/ApiGet.java",
          content: [
            "package a;",
            "import org.springframework.web.bind.annotation.RequestMapping;",
            "import org.springframework.web.bind.annotation.RequestMethod;",
            "@RequestMapping(method = RequestMethod.GET)",
            "public @interface ApiGet { String[] value() default {}; }",
            "",
          ].join("\n"),
        },
        {
          path: "b/ApiGet.java",
          content: [
            "package b;",
            "import org.springframework.web.bind.annotation.RequestMapping;",
            "import org.springframework.web.bind.annotation.RequestMethod;",
            "@RequestMapping(method = RequestMethod.POST)",
            "public @interface ApiGet { String[] value() default {}; }",
            "",
          ].join("\n"),
        },
        {
          path: "web/OrdersController.java",
          content: [
            "package web;",
            "import a.*;",
            "import b.*;",
            "import org.springframework.web.bind.annotation.RestController;",
            "@RestController",
            "public class OrdersController {",
            '  @ApiGet("/orders")',
            "  public void list() {}",
            "}",
            "",
          ].join("\n"),
        },
      ],
      { incomplete: true },
    );
    const route = res.edges.find((e) => e.kind === "ROUTES_TO" && e.to.qualifiedName.endsWith("OrdersController.list"));
    expect(route, "expected composed Spring route edge").toBeDefined();
    expect(route?.resolution, "Ambiguous/wildcard composed Spring annotation must not stay verified").toBe("heuristic");
  });

  // Finding A-12 [LOW]: adapters/jvm-php/src/analyzer.ts:222-230
  it("GAP: [A-12] JVM/PHP adapter must emit FILES_NOT_SENT and not falsely report workerAvailable=false when all files are withheld", async () => {
    const oversized = `class Huge {\n// ${"a".repeat(2_000_100)}\n}\n`;
    const res = await analyzeTreeSitterWorkspace("java", {
      workspaceId: "a12-withheld",
      files: [{ path: "Huge.java", content: oversized }],
    });
    expect(
      res.diagnostics.some((d) => d.code === "FILES_NOT_SENT"),
      `Expected FILES_NOT_SENT diagnostic, got: ${JSON.stringify(res.diagnostics)}`,
    ).toBe(true);
    expect(res.workerAvailable, "All-files-withheld must not misreport workerAvailable: false").toBe(true);
  });

  // Finding A-14 [LOW]: native/go-worker/internal/analyze/testmain.go:175-177, 189-209
  it("GAP: [A-14] Go TestMain calling `go m.Run()` or `if false && m.Run() == 0` must NOT classify tests as unconditionally verified", async () => {
    const res = await analyzeGoWorkspace({
      workspaceId: "a14-go-testmain",
      files: [
        {
          path: "main_test.go",
          content: [
            "package demo",
            'import "testing"',
            "func TestMain(m *testing.M) {",
            "  if false && m.Run() == 0 {}",
            "}",
            "func helper() {}",
            "func TestAlpha(t *testing.T) {",
            "  helper()",
            "}",
            "",
          ].join("\n"),
        },
      ],
    });
    expect(res.workerAvailable).toBe(true);
    const testEdge = res.edges.find((e) => e.kind === "TESTS");
    const testContains = res.edges.find(
      (e) => e.kind === "CONTAINS" && e.to.kind === "Test" && e.to.qualifiedName.includes("TestAlpha"),
    );
    // Because `false && m.Run() == 0` never executes m.Run(), TestMain exits without running tests;
    // neither CONTAINS(File->Test) nor TESTS may stay unconditionally verified!
    expect(
      testContains?.resolution === "heuristic" || testEdge?.resolution === "heuristic" || testEdge === undefined,
      `Go TestMain short-circuit false && m.Run() still left TestAlpha verified: contains=${String(testContains?.resolution)}, tests=${String(testEdge?.resolution)}`,
    ).toBe(true);
  }, 60_000);

  // Finding S-02 [INTENTIONAL / Category B] (board #36, #94):
  // - packages/mcp-server/src/runtime/server-runtime.ts:170-173,195-197 documents that modern-era
  //   instances have no initialize handshake, so deferred indexing starts eagerly when the instance is built.
  // - packages/mcp-server/test/sdk-v2/stdio-lifecycle.test.ts:185-201,219-229 explicitly asserts
  //   INDEX_STARTED before any tool call on modern-era server/discover and tools/list probes.
  it("DOCUMENTED: [S-02] Modern-era server factory intentionally triggers startDeferredIndex eagerly on build", () => {
    let startCalls = 0;
    const ctx = createCausorynContext({ workspaceId: "s02", allowRoots: [], autoIndex: false }, { logger: () => {} });
    cleanups.push(() => ctx.close());
    const spyCtx = {
      ...ctx,
      startDeferredIndex: () => {
        startCalls += 1;
      },
    };
    const runtime = createServerRuntime(spyCtx, { startDeferredIndexOnConnect: true });
    const factory = createCausorynServerFactory(runtime);
    // Modern-era connections have no handshake, so building a modern server instance eagerly starts deferred indexing.
    const probeInstance = factory({ era: "modern" });
    expect(probeInstance).toBeDefined();
    expect(
      startCalls,
      "Modern-era server factory is documented to invoke startDeferredIndex() eagerly when built",
    ).toBe(1);
  });
});
