import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { BUILD_INPUT_NOTE_PREFIX, sha256Hex, utf8Encode } from "@causoryn/domain";
import type {
  AnalyzeCSharpWorkspacePortInput,
  AnalyzeGoWorkspacePortInput,
  CSharpAdapterPortResult,
  IndexingAdaptersPort,
  TypeScriptAdapterPortInput,
} from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, describe, expect, it } from "vitest";

import {
  IndexService,
  IndexingError,
  runInventoryAnalysisTask,
  selectCSharpBuildInputPaths,
  type InventoryAnalysisTask,
  type InventoryEntry,
} from "../src/index.js";
import { TEST_INDEXING_ADAPTERS } from "./helpers/default-adapters.js";

/**
 * Build inputs of a commit analysis (WP5, gate 8): the build files read from
 * a git commit reach the C# adapter (`buildInputs`) and the TypeScript adapter
 * (`packageFiles`) instead of those adapters reading the working tree. They
 * are opt-in: without them neither port receives the field.
 */

const FIXED_NOW = "2026-12-05T00:00:00.000Z";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "causoryn-build-inputs-")));
  roots.push(root);
  return root;
}

function entryOf(relativePath: string, content: string): InventoryEntry {
  return {
    relativePath,
    sizeBytes: Buffer.byteLength(content, "utf8"),
    contentHash: sha256Hex(utf8Encode(content)),
    content,
  };
}

const ENTRIES = [
  entryOf("src/a.ts", "export const a = 1;\n"),
  entryOf("app/A.cs", "namespace App { class A { } }\n"),
  entryOf("README.md", "# readme\n"),
];

const BUILD_INPUTS = [
  { relativePath: "app/app.csproj", content: "<Project />" },
  { relativePath: "Directory.Build.props", content: "<Project />" },
  { relativePath: "package.json", content: '{"name":"root"}' },
  { relativePath: "packages/lib/package.json", content: '{"name":"lib"}' },
  { relativePath: "node_modules/dep/package.json", content: '{"name":"dep"}' },
  { relativePath: "notes.txt", content: "not a build input" },
];

interface Spy {
  readonly adapters: IndexingAdaptersPort;
  readonly csharp: AnalyzeCSharpWorkspacePortInput[];
  readonly typescript: TypeScriptAdapterPortInput[];
  readonly go: AnalyzeGoWorkspacePortInput[];
}

/** The real adapters, recording what the indexer hands to the C#, TypeScript and Go ports. */
function spyAdapters(csharpWarnings: readonly string[] = []): Spy {
  const csharp: AnalyzeCSharpWorkspacePortInput[] = [];
  const typescript: TypeScriptAdapterPortInput[] = [];
  const go: AnalyzeGoWorkspacePortInput[] = [];
  const adapters: IndexingAdaptersPort = {
    ...TEST_INDEXING_ADAPTERS,
    typescript: {
      ...TEST_INDEXING_ADAPTERS.typescript,
      analyzeProgram: (input) => {
        typescript.push(input);
        return TEST_INDEXING_ADAPTERS.typescript.analyzeProgram(input);
      },
    },
    csharp: {
      ...TEST_INDEXING_ADAPTERS.csharp,
      analyzeWorkspace: async (input): Promise<CSharpAdapterPortResult> => {
        csharp.push(input);
        const result = await TEST_INDEXING_ADAPTERS.csharp.analyzeWorkspace(input);
        return { ...result, warnings: [...result.warnings, ...csharpWarnings] };
      },
    },
    go: {
      ...TEST_INDEXING_ADAPTERS.go,
      analyzeWorkspace: (input) => {
        go.push(input);
        return TEST_INDEXING_ADAPTERS.go.analyzeWorkspace(input);
      },
    },
  };
  return { adapters, csharp, typescript, go };
}

function makeService(
  root: string,
  adapters: IndexingAdaptersPort,
  options: { buildInputs?: typeof BUILD_INPUTS; inventory?: boolean; entries?: readonly InventoryEntry[] } = {},
): IndexService {
  const entries = options.entries ?? ENTRIES;
  return new IndexService({
    workspaceId: "build-inputs",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters,
    clock: () => FIXED_NOW,
    limits: { maxFiles: 50 },
    ...(options.inventory === false ? {} : { inventorySource: () => Promise.resolve(entries) }),
    ...(options.buildInputs === undefined ? {} : { buildInputs: options.buildInputs }),
  });
}

describe("IndexServiceOptions.buildInputs", { timeout: 60_000 }, () => {
  it("hands the C# build files to the C# port and the package manifests to the TypeScript port", async () => {
    const root = makeRoot();
    const spy = spyAdapters();
    await makeService(root, spy.adapters, { buildInputs: BUILD_INPUTS }).runIndexAsync(root);

    expect(spy.csharp).toHaveLength(1);
    // Sorted by path (ordinal), whatever order the commit reader supplied.
    expect(spy.csharp[0]?.buildInputs?.map((file) => file.relativePath)).toEqual([
      "Directory.Build.props",
      "app/app.csproj",
    ]);
    expect(spy.typescript).toHaveLength(1);
    expect(spy.typescript[0]?.packageFiles?.map((file) => file.relativePath)).toEqual([
      "package.json",
      "packages/lib/package.json",
    ]);
    // node_modules manifests and unrelated files never reach an adapter.
    expect(JSON.stringify([spy.csharp, spy.typescript])).not.toContain("node_modules");
    expect(JSON.stringify([spy.csharp, spy.typescript])).not.toContain("notes.txt");
  });

  it("passes empty lists (not undefined) when the commit has no build files, so the working tree is not consulted", async () => {
    const root = makeRoot();
    const spy = spyAdapters();
    await makeService(root, spy.adapters, { buildInputs: [] }).runIndexAsync(root);
    expect(spy.csharp[0]?.buildInputs).toEqual([]);
    expect(spy.typescript[0]?.packageFiles).toEqual([]);
  });

  it("leaves both ports untouched without build inputs (normal indexing reads the working tree)", async () => {
    const root = makeRoot();
    const spy = spyAdapters();
    await makeService(root, spy.adapters).runIndexAsync(root);
    expect(spy.csharp[0]).not.toHaveProperty("buildInputs");
    expect(spy.typescript[0]).not.toHaveProperty("packageFiles");
  });

  it("hands the Go port the commit's own go.mod files (the inventory), never the working tree's", async () => {
    const root = makeRoot();
    // The working tree has another module: it must not reach the Go port.
    writeFileSync(path.join(root, "go.mod"), "module example.com/working-tree\n\ngo 1.21\n", "utf8");
    const entries = [
      entryOf("go.mod", "module example.com/commit-root\n\ngo 1.21\n"),
      entryOf("svc/go.mod", "module example.com/commit-svc\n\ngo 1.21\n"),
      entryOf("main.go", "package main\n\nfunc main() {}\n"),
      entryOf("svc/svc.go", "package svc\n\nfunc Run() {}\n"),
    ];
    const spy = spyAdapters();
    await makeService(root, spy.adapters, { buildInputs: [], entries }).runIndexAsync(root);

    expect(spy.go).toHaveLength(1);
    const byPath = (a: { relativePath: string }, b: { relativePath: string }): number =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
    expect([...(spy.go[0]?.moduleFiles ?? [])].sort(byPath)).toEqual([
      { relativePath: "go.mod", content: "module example.com/commit-root\n\ngo 1.21\n" },
      { relativePath: "svc/go.mod", content: "module example.com/commit-svc\n\ngo 1.21\n" },
    ]);
    expect(JSON.stringify(spy.go[0]?.moduleFiles)).not.toContain("working-tree");
  });

  it("refuses build inputs without an injected inventory (a disk walk would mix both sources)", () => {
    const root = makeRoot();
    expect(() => makeService(root, spyAdapters().adapters, { buildInputs: BUILD_INPUTS, inventory: false })).toThrow(
      IndexingError,
    );
  });
});

describe("selectCSharpBuildInputPaths", () => {
  it("keeps the project files and Directory.Build.props that sit in an ancestor directory of an analyzed C# source", () => {
    const paths = [
      "Directory.Build.props",
      "app/app.csproj",
      "app/Directory.Build.props",
      "app/sub/inner.csproj",
      "tools/tool.csproj",
      "vendor/lib/lib.csproj",
      "vendor/Directory.Build.props",
      "app/package.json",
    ];
    const selected = selectCSharpBuildInputPaths(paths, ["app/src/A.cs", "app/src/deep/B.cs"]);
    // app/sub/ has no analyzed source below it, tools/ and vendor/ neither.
    expect(selected).toEqual(["Directory.Build.props", "app/Directory.Build.props", "app/app.csproj"]);
  });

  it("is order-independent, de-duplicates and keeps nothing without C# sources but the root props", () => {
    const paths = ["b/b.csproj", "a/a.csproj", "a/a.csproj", "Directory.Build.props"];
    expect(selectCSharpBuildInputPaths(paths, ["a/X.cs", "b/Y.cs"])).toEqual(
      selectCSharpBuildInputPaths([...paths].reverse(), ["b/Y.cs", "a/X.cs"]),
    );
    expect(selectCSharpBuildInputPaths(paths, [])).toEqual(["Directory.Build.props"]);
  });

  it("matches the extension case-insensitively like the C# analyzer's project lookup", () => {
    expect(selectCSharpBuildInputPaths(["app/App.CSPROJ", "app/.csproj"], ["app/A.cs"])).toEqual(["app/App.CSPROJ"]);
  });
});

describe("runInventoryAnalysisTask with build inputs", { timeout: 60_000 }, () => {
  function taskOf(root: string, extra: Partial<InventoryAnalysisTask> = {}): InventoryAnalysisTask {
    return {
      workspaceId: "build-inputs-task",
      rootPath: root,
      policyConfig: WorkspaceAccessPolicy.create({ allowRoots: [root] }).config,
      limits: { maxFiles: 50 },
      entries: ENTRIES,
      fixedClockIso: FIXED_NOW,
      ...extra,
    };
  }

  it("forwards the build inputs to the adapters", async () => {
    const root = makeRoot();
    const spy = spyAdapters();
    await runInventoryAnalysisTask(taskOf(root, { buildInputs: BUILD_INPUTS }), spy.adapters);
    expect(spy.csharp[0]?.buildInputs).toHaveLength(2);
    expect(spy.typescript[0]?.packageFiles).toHaveLength(2);
  });

  it("returns only the build input notes among the run warnings, sorted and bounded", async () => {
    const root = makeRoot();
    const long = `${BUILD_INPUT_NOTE_PREFIX}${"x".repeat(900)}`;
    const notes = Array.from({ length: 30 }, (_value, index) => `${BUILD_INPUT_NOTE_PREFIX}note ${String(index).padStart(2, "0")}`);
    const spy = spyAdapters(["unrelated warning", long, ...[...notes].reverse()]);
    const result = await runInventoryAnalysisTask(taskOf(root, { buildInputs: BUILD_INPUTS }), spy.adapters);

    expect(result.buildInputNotes).toHaveLength(20);
    expect([...result.buildInputNotes]).toEqual([...result.buildInputNotes].sort());
    expect(result.buildInputNotes.every((note) => note.startsWith(BUILD_INPUT_NOTE_PREFIX))).toBe(true);
    expect(result.buildInputNotes.every((note) => note.length <= 400)).toBe(true);
    expect(result.buildInputNotes).not.toContain("unrelated warning");
    expect(result.warningCount).toBeGreaterThanOrEqual(32);
  });

  it("returns no notes when the analysis ran without build inputs", async () => {
    const root = makeRoot();
    const spy = spyAdapters([`${BUILD_INPUT_NOTE_PREFIX}should not be reported`]);
    const result = await runInventoryAnalysisTask(taskOf(root), spy.adapters);
    expect(result.buildInputNotes).toEqual([]);
  });
});
