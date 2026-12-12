/**
 * Real-pipeline test harness for C# (Roslyn) edge-case audit suites.
 *
 * Writes a mock .NET project into an isolated OS temp directory, runs Causoryn's
 * full `IndexService.runIndexAsync` pipeline against the built Release Roslyn
 * worker DLL (no NuGet network access), asserts graph integrity, and cleans up
 * the temp directory. Also compiles tiny zero-dependency test-framework stub
 * assemblies (xUnit, NUnit, MSTest 3, MSTest 4 incl. DiscoverInternalsAttribute)
 * offline using `-p:NuGetAudit=false` so Roslyn binds real framework assembly
 * names cleanly.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { analyzeCSharpWorkspace } from "@causoryn/adapter-csharp-roslyn";
import type {
  EdgeKind,
  GraphEdge,
  GraphNode,
  NodeKind,
} from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import {
  IndexService,
  type IndexDiagnostic,
  type IndexRunResult,
} from "@causoryn/indexing";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { TEST_INDEXING_ADAPTERS } from "../../../../packages/indexing/test/helpers/default-adapters.js";

export type MockFiles = Readonly<Record<string, string>>;

export type TestFrameworkStubKind = "xunit" | "nunit" | "mstest3" | "mstest4";

export interface IndexedCsWorkspace {
  readonly run: IndexRunResult;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly byId: ReadonlyMap<string, GraphNode>;
  readonly warnings: readonly string[];
  readonly diagnostics: readonly IndexDiagnostic[];
  readonly unsupportedConstructs: readonly string[];
  findNode(kind: NodeKind, qualifiedName: string): GraphNode | undefined;
  findNodes(kind: NodeKind): readonly GraphNode[];
  findEdge(
    kind: EdgeKind,
    fromQualifiedName: string,
    toQualifiedName: string,
  ): GraphEdge | undefined;
  findEdges(kind: EdgeKind, fromQualifiedName?: string): readonly GraphEdge[];
  targetOf(edge: GraphEdge): GraphNode | undefined;
  sourceOf(edge: GraphEdge): GraphNode | undefined;
}

const FIXED_NOW = "2026-12-11T00:00:00.000Z";
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
);

export const ROSLYN_RELEASE_DLL = path.join(
  REPO_ROOT,
  "native",
  "roslyn-worker",
  "bin",
  "Release",
  "net10.0",
  "Causoryn.RoslynWorker.dll",
);

export const DOTNET_AVAILABLE =
  spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0 &&
  existsSync(ROSLYN_RELEASE_DLL);

interface StubSpec {
  readonly assembly: string;
  readonly namespace: string;
  readonly attributes: readonly string[];
  readonly derived: Readonly<Record<string, string>>;
}

const MSTEST_ATTRS = [
  "TestClass",
  "TestMethod",
  "DataRow",
  "DiscoverInternals",
  "TestInitialize",
  "TestCleanup",
  "Ignore",
] as const;

const STUB_SPECS: Readonly<Record<TestFrameworkStubKind, StubSpec>> = {
  xunit: {
    assembly: "xunit.core",
    namespace: "Xunit",
    attributes: ["Fact", "InlineData", "MemberData", "ClassData"],
    derived: { Theory: "Fact" },
  },
  nunit: {
    assembly: "nunit.framework",
    namespace: "NUnit.Framework",
    attributes: ["Test", "TestCase", "TestCaseSource", "Theory", "TestFixture", "Ignore"],
    derived: {},
  },
  mstest3: {
    assembly: "Microsoft.VisualStudio.TestPlatform.TestFramework",
    namespace: "Microsoft.VisualStudio.TestTools.UnitTesting",
    attributes: MSTEST_ATTRS,
    derived: { DataTestMethod: "TestMethod" },
  },
  mstest4: {
    assembly: "MSTest.TestFramework",
    namespace: "Microsoft.VisualStudio.TestTools.UnitTesting",
    attributes: MSTEST_ATTRS,
    derived: { DataTestMethod: "TestMethod" },
  },
};

function renderStubSource(spec: StubSpec): string {
  const attrClass = (name: string, base: string): string =>
    `  [System.AttributeUsage(System.AttributeTargets.All, AllowMultiple = true, Inherited = true)]\n` +
    `  public class ${name}Attribute : ${base}\n  {\n` +
    `    public ${name}Attribute() { }\n` +
    `    public ${name}Attribute(params object[] args) { }\n` +
    `    public string? Skip { get; set; }\n` +
    `  }\n`;
  const lines = [`namespace ${spec.namespace}\n{`];
  for (const attr of spec.attributes) lines.push(attrClass(attr, "System.Attribute"));
  for (const [attr, base] of Object.entries(spec.derived)) {
    lines.push(attrClass(attr, `${base}Attribute`));
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

function findDotnetRoot(): string | undefined {
  const candidates = [
    process.env["DOTNET_ROOT"],
    process.platform === "win32" ? "C:\\Program Files\\dotnet" : "/usr/share/dotnet",
    "/usr/lib/dotnet",
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.length > 0 && existsSync(path.join(candidate, "sdk"))) {
      return candidate;
    }
  }
  return undefined;
}

function findNewestChildDir(parent: string): string | undefined {
  if (!existsSync(parent)) return undefined;
  const dirs = readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  return dirs[0] === undefined ? undefined : path.join(parent, dirs[0]);
}

function resolveOfflineCscPaths(): { readonly cscDll: string; readonly runtimeRef: string } | null {
  const dotnetRoot = findDotnetRoot();
  if (dotnetRoot === undefined) return null;
  const sdkDir = findNewestChildDir(path.join(dotnetRoot, "sdk"));
  const packVerDir = findNewestChildDir(path.join(dotnetRoot, "packs", "Microsoft.NETCore.App.Ref"));
  const tfmDir = packVerDir === undefined ? undefined : findNewestChildDir(path.join(packVerDir, "ref"));
  if (sdkDir === undefined || tfmDir === undefined) return null;
  const cscDll = path.join(sdkDir, "Roslyn", "bincore", "csc.dll");
  const runtimeRef = path.join(tfmDir, "System.Runtime.dll");
  return existsSync(cscDll) && existsSync(runtimeRef) ? { cscDll, runtimeRef } : null;
}

export class StubAssemblyPool {
  private readonly root: string;
  private readonly compiled = new Map<TestFrameworkStubKind, string>();

  constructor() {
    this.root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-cs-stubs-"));
  }

  getReferenceDir(kind: TestFrameworkStubKind): string {
    const existing = this.compiled.get(kind);
    if (existing !== undefined) return existing;
    const spec = STUB_SPECS[kind];
    const dir = path.join(this.root, spec.assembly);
    const outDir = path.join(dir, "out");
    mkdirSync(outDir, { recursive: true });
    const stubCs = path.join(dir, "Stub.cs");
    writeFileSync(stubCs, renderStubSource(spec), "utf8");
    const outDll = path.join(outDir, `${spec.assembly}.dll`);

    const csc = resolveOfflineCscPaths();
    if (csc !== null) {
      const compile = spawnSync(
        "dotnet",
        [
          "exec",
          csc.cscDll,
          "-nologo",
          "-target:library",
          "-nullable:enable",
          `-r:${csc.runtimeRef}`,
          `-out:${outDll}`,
          stubCs,
        ],
        {
          encoding: "utf8",
          shell: false,
          timeout: 60_000,
          env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" },
        },
      );
      if (compile.status !== 0 || !existsSync(outDll)) {
        throw new Error(
          `Failed to compile offline stub ${spec.assembly} via csc.dll (exit=${String(compile.status)}): ${(compile.stdout || compile.stderr).slice(-500)}`,
        );
      }
      this.compiled.set(kind, outDir);
      return outDir;
    }

    const nugetCfg = path.join(dir, "NuGet.Config");
    writeFileSync(
      nugetCfg,
      '<?xml version="1.0" encoding="utf-8"?><configuration><packageSources><clear /></packageSources></configuration>\n',
      "utf8",
    );
    writeFileSync(
      path.join(dir, `${spec.assembly}.csproj`),
      [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        "    <TargetFramework>net10.0</TargetFramework>",
        "    <Nullable>enable</Nullable>",
        `    <AssemblyName>${spec.assembly}</AssemblyName>`,
        "  </PropertyGroup>",
        "</Project>",
        "",
      ].join("\n"),
      "utf8",
    );
    const build = spawnSync(
      "dotnet",
      [
        "build",
        dir,
        "-c",
        "Release",
        "-o",
        outDir,
        "-nologo",
        "-v:q",
        "-m:1",
        "-p:NuGetAudit=false",
        `-p:RestoreConfigFile=${nugetCfg}`,
      ],
      {
        encoding: "utf8",
        shell: false,
        timeout: 180_000,
        env: {
          ...process.env,
          APPDATA: dir,
          DOTNET_CLI_TELEMETRY_OPTOUT: "1",
          DOTNET_NOLOGO: "1",
        },
      },
    );
    if (build.status !== 0 || !existsSync(outDll)) {
      throw new Error(
        `Failed to compile offline stub ${spec.assembly} (exit=${String(build.status)}): ${(build.stdout || build.stderr).slice(-500)}`,
      );
    }
    this.compiled.set(kind, outDir);
    return outDir;
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

function writeMockFiles(root: string, files: MockFiles): void {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.resolve(root, relativePath);
    if (!fullPath.startsWith(root + path.sep)) {
      throw new Error(`mock file escapes temp root: ${relativePath}`);
    }
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
}

function assertGraphIntegrity(run: IndexRunResult): void {
  const nodeIds = new Set(run.snapshot.nodes.map((node) => node.id));
  for (const edge of run.snapshot.edges) {
    expect(nodeIds.has(edge.from), `dangling edge.from on ${edge.kind}`).toBe(true);
    expect(nodeIds.has(edge.to), `dangling edge.to on ${edge.kind}`).toBe(true);
    if (edge.resolution === "verified") {
      expect(
        edge.evidenceIds.length,
        `verified ${edge.kind} edge missing evidence`,
      ).toBeGreaterThanOrEqual(1);
    }
  }
}

export async function indexCsWorkspace(
  files: MockFiles,
  options?: {
    readonly workspaceId?: string;
    readonly referenceDirs?: readonly string[];
  },
): Promise<IndexedCsWorkspace> {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-cs-"));
  let unsupportedConstructs: readonly string[] = [];
  try {
    writeMockFiles(root, files);
    const repository = new InMemoryGraphRepository();
    const service = new IndexService({
      workspaceId: options?.workspaceId ?? "audit-cs",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository,
      adapters: TEST_INDEXING_ADAPTERS,
      clock: () => FIXED_NOW,
      limits: { maxFiles: 10_000 },
      csharp: {
        workerDllPath: ROSLYN_RELEASE_DLL,
        requestTimeoutMs: 60_000,
        async analyzeCSharp(input) {
          const result = await analyzeCSharpWorkspace({
            ...input,
            ...(options?.referenceDirs !== undefined
              ? { referenceDirs: options.referenceDirs }
              : {}),
            options: {
              ...input.options,
              workerDllPath: ROSLYN_RELEASE_DLL,
            },
          });
          unsupportedConstructs = result.unsupportedConstructs;
          return result;
        },
      },
    });
    const run = await service.runIndexAsync(root);
    assertGraphIntegrity(run);

    const nodes = run.snapshot.nodes;
    const edges = run.snapshot.edges;
    const byId = new Map<string, GraphNode>(nodes.map((node) => [node.id, node]));

    return {
      run,
      nodes,
      edges,
      byId,
      warnings: run.warnings,
      diagnostics: run.diagnostics,
      unsupportedConstructs,
      findNode(kind, qualifiedName) {
        return nodes.find(
          (node) => node.kind === kind && node.qualifiedName === qualifiedName,
        );
      },
      findNodes(kind) {
        return nodes.filter((node) => node.kind === kind);
      },
      findEdge(kind, fromQualifiedName, toQualifiedName) {
        return edges.find(
          (edge) =>
            edge.kind === kind &&
            byId.get(edge.from)?.qualifiedName === fromQualifiedName &&
            byId.get(edge.to)?.qualifiedName === toQualifiedName,
        );
      },
      findEdges(kind, fromQualifiedName) {
        return edges.filter(
          (edge) =>
            edge.kind === kind &&
            (fromQualifiedName === undefined ||
              byId.get(edge.from)?.qualifiedName === fromQualifiedName),
        );
      },
      targetOf(edge) {
        return byId.get(edge.to);
      },
      sourceOf(edge) {
        return byId.get(edge.from);
      },
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
