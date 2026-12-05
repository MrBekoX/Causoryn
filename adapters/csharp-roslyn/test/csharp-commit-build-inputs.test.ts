/**
 * Commit-faithful build inputs of the C# adapter (WP5, gate 8).
 *
 * History tools analyze a git commit from its objects. The `.csproj` and
 * `Directory.Build.props` files of that commit are handed to the adapter in
 * memory (`ProjectFileSource`), so the working tree's copies - which can be
 * different or absent - never influence the project model. Unit tests here
 * run without dotnet and without a git repository: the "commit" is a list of
 * in-memory files and the "working tree" is a temporary directory that holds
 * deliberately different content.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createMemoryProjectFileSource,
  resolveCSharpProjects,
  resolveCSharpProjectsFrom,
} from "../src/index.js";

const tempRoots: string[] = [];
afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function diskWorkspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(os.tmpdir(), "causoryn-commit-inputs-"));
  tempRoots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, ...relative.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return root;
}

function project(body: string, sdk = "Microsoft.NET.Sdk"): string {
  return `<Project Sdk="${sdk}">\n${body}\n</Project>\n`;
}

function memory(files: Record<string, string>): ReturnType<typeof createMemoryProjectFileSource> {
  return createMemoryProjectFileSource(
    Object.entries(files).map(([relativePath, content]) => ({ relativePath, content })),
  );
}

describe("resolveCSharpProjectsFrom: in-memory (commit) project files", () => {
  const COMMIT = {
    "app/App.csproj": project(
      '  <PropertyGroup><AssemblyName>Commit.App</AssemblyName><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>\n  <ItemGroup><ProjectReference Include="..\\lib\\Lib.csproj" /></ItemGroup>',
    ),
    "lib/Lib.csproj": project("  <PropertyGroup><AssemblyName>Commit.Lib</AssemblyName></PropertyGroup>"),
  };

  it("models the commit's projects even when the working tree holds other project files", () => {
    const root = diskWorkspace({
      "app/App.csproj": project(
        "  <PropertyGroup><AssemblyName>Disk.App</AssemblyName></PropertyGroup>",
      ),
      "app/A.cs": "class A {}",
      "lib/Lib.csproj": project("  <PropertyGroup><AssemblyName>Disk.Lib</AssemblyName></PropertyGroup>"),
      "lib/L.cs": "class L {}",
    });
    const sources = ["app/A.cs", "lib/L.cs"];

    const fromCommit = resolveCSharpProjectsFrom(memory(COMMIT), sources);
    const fromDisk = resolveCSharpProjects(root, sources);

    const app = fromCommit.projects.find((p) => p.path === "app/App.csproj");
    expect(app?.assemblyName).toBe("Commit.App");
    expect(app?.projectReferences).toEqual(["lib/Lib.csproj"]);
    expect(app?.globalUsings.length).toBeGreaterThan(0);
    expect(fromCommit.projects.find((p) => p.path === "lib/Lib.csproj")?.assemblyName).toBe("Commit.Lib");
    // The disk model is what the working tree says: no ProjectReference, other names.
    const diskApp = fromDisk.projects.find((p) => p.path === "app/App.csproj");
    expect(diskApp?.assemblyName).toBe("Disk.App");
    expect(diskApp?.projectReferences).toEqual([]);
  });

  it("does not read the working tree at all: a commit without project files has no project model", () => {
    const root = diskWorkspace({
      "app/App.csproj": project("  <PropertyGroup><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>"),
      "app/A.cs": "class A {}",
    });
    expect(resolveCSharpProjects(root, ["app/A.cs"]).projects).toHaveLength(1);
    expect(resolveCSharpProjectsFrom(memory({}), ["app/A.cs"])).toEqual({ projects: [], warnings: [] });
  });

  it("uses the nearest Directory.Build.props of the commit (inclusive of the workspace root)", () => {
    const result = resolveCSharpProjectsFrom(
      memory({
        "Directory.Build.props": '<Project><PropertyGroup><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>',
        "src/inner/Directory.Build.props": '<Project><PropertyGroup><ImplicitUsings>disable</ImplicitUsings></PropertyGroup></Project>',
        "src/inner/Inner.csproj": project(""),
        "src/Outer.csproj": project(""),
      }),
      ["src/inner/I.cs", "src/O.cs"],
    );
    const inner = result.projects.find((p) => p.path === "src/inner/Inner.csproj");
    const outer = result.projects.find((p) => p.path === "src/Outer.csproj");
    expect(inner?.globalUsings).toEqual([]);
    expect(outer?.globalUsings.map((u) => u.name)).toContain("System");
  });

  it("warns and skips a project file above the size limit", () => {
    const big = project(`  <!-- ${"x".repeat(1024 * 1024 + 1)} -->`);
    const result = resolveCSharpProjectsFrom(memory({ "app/App.csproj": big }), ["app/A.cs"]);
    expect(result.projects).toEqual([{ path: "app/App.csproj", globalUsings: [], projectReferences: [] }]);
    expect(result.warnings.some((w) => w.includes("app/App.csproj") && w.includes("could not be read safely"))).toBe(
      true,
    );
  });

  it("ignores files whose path is not a normalized workspace-relative POSIX path", () => {
    const evil = memory({
      "../outside/Evil.csproj": project(""),
      "/abs/Evil.csproj": project(""),
      "app\\Back.csproj": project(""),
      "app/./Dot.csproj": project(""),
      "app//Double.csproj": project(""),
      "app/Good.csproj": project(""),
    });
    expect(evil.listProjectFiles("app")).toEqual(["Good.csproj"]);
    expect(evil.listProjectFiles("..")).toEqual([]);
    expect(evil.readText("../outside/Evil.csproj", 1024)).toBeNull();
    expect(evil.readText("/abs/Evil.csproj", 1024)).toBeNull();
    const result = resolveCSharpProjectsFrom(evil, ["app/A.cs"]);
    expect(result.projects.map((p) => p.path)).toEqual(["app/Good.csproj"]);
  });

  it("reports several project files of one directory like the disk model", () => {
    const result = resolveCSharpProjectsFrom(
      memory({ "app/B.csproj": project(""), "app/A.csproj": project("") }),
      ["app/x.cs"],
    );
    expect(result.projects.map((p) => p.path)).toEqual(["app/A.csproj"]);
    expect(result.warnings.some((w) => w.includes("contains 2 project files"))).toBe(true);
  });

  it("is deterministic: the same files in another order give the same model", () => {
    const entries = Object.entries(COMMIT).map(([relativePath, content]) => ({ relativePath, content }));
    const a = resolveCSharpProjectsFrom(createMemoryProjectFileSource(entries), ["app/A.cs", "lib/L.cs"]);
    const b = resolveCSharpProjectsFrom(createMemoryProjectFileSource([...entries].reverse()), [
      "lib/L.cs",
      "app/A.cs",
    ]);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
