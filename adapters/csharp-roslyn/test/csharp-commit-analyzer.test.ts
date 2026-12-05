/**
 * analyzeCSharpWorkspace with `buildInputs` (a commit analysis, WP5 gate 8):
 * the request sent to the Roslyn worker carries the project model of the
 * commit's build files, and only restore outputs that match the commit supply
 * reference directories. The worker process is a recording stand-in, so these
 * tests need no dotnet; the live-worker variant is in tests/.
 */
import { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BUILD_INPUT_NOTE_PREFIX } from "@causoryn/domain";
import { afterEach, describe, expect, it } from "vitest";

import { analyzeCSharpWorkspace } from "../src/index.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function write(root: string, files: Record<string, string>): void {
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, ...relative.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
}

function project(body: string): string {
  return `<Project Sdk="Microsoft.NET.Sdk">\n${body}\n</Project>\n`;
}

interface Captured {
  request: Record<string, unknown> | undefined;
}

/** A worker stand-in that records the request line written to its stdin and answers with a protocol error. */
function recordingSpawn(captured: Captured): () => ChildProcess {
  return () => {
    const child = new EventEmitter() as unknown as ChildProcess;
    const record = child as unknown as Record<string, unknown>;
    const stdout = new EventEmitter();
    let written = "";
    record["stdout"] = stdout;
    record["stderr"] = new EventEmitter();
    record["stdin"] = Object.assign(new EventEmitter(), {
      write: (chunk: string | Buffer) => {
        written += chunk.toString();
        return true;
      },
      end: () => {
        captured.request = JSON.parse(written.trim()) as Record<string, unknown>;
        stdout.emit(
          "data",
          Buffer.from(`${JSON.stringify({ id: "x", protocolVersion: "1", status: "error", error: { code: "TEST", message: "stub" } })}\n`),
        );
      },
    });
    record["killed"] = false;
    record["exitCode"] = null;
    record["signalCode"] = null;
    record["kill"] = () => true;
    return child;
  };
}

const FILES = [
  { path: "app/A.cs", content: "namespace App { class A { } }" },
  { path: "lib/L.cs", content: "namespace Lib { class L { } }" },
];

const COMMIT_BUILD_INPUTS = [
  {
    relativePath: "app/app.csproj",
    content: project(
      '<PropertyGroup><TargetFramework>net10.0</TargetFramework><AssemblyName>Commit.App</AssemblyName></PropertyGroup>\n<ItemGroup><ProjectReference Include="..\\lib\\lib.csproj" /><PackageReference Include="Pkg" Version="2.0.0" /></ItemGroup>',
    ),
  },
  {
    relativePath: "lib/lib.csproj",
    content: project("<PropertyGroup><TargetFramework>net10.0</TargetFramework><AssemblyName>Commit.Lib</AssemblyName></PropertyGroup>"),
  },
];

function workingTreeWithOtherProjects(): string {
  const root = tempDir("causoryn-commit-analyzer-");
  write(root, {
    "app/app.csproj": project("<PropertyGroup><AssemblyName>Disk.App</AssemblyName></PropertyGroup>"),
    "lib/lib.csproj": project("<PropertyGroup><AssemblyName>Disk.Lib</AssemblyName></PropertyGroup>"),
  });
  return root;
}

async function analyze(input: {
  rootDir?: string;
  buildInputs?: readonly { relativePath: string; content: string }[];
}): Promise<{ request: Record<string, unknown> | undefined; warnings: readonly string[] }> {
  const captured: Captured = { request: undefined };
  const result = await analyzeCSharpWorkspace({
    workspaceId: "commit-analyzer",
    files: FILES,
    ...(input.rootDir === undefined ? {} : { rootDir: input.rootDir }),
    ...(input.buildInputs === undefined ? {} : { buildInputs: input.buildInputs }),
    options: { workerDllPath: join(tmpdir(), "causoryn-no-worker.dll"), spawnProcess: recordingSpawn(captured) },
  });
  return { request: captured.request, warnings: result.warnings };
}

function projectsOf(request: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
  return (request?.["projects"] as Array<Record<string, unknown>> | undefined) ?? [];
}

function restoreOutput(rootDir: string, cache: string, dir: string, pkg: { id: string; version: string } | undefined, projectReferences: string[]): string {
  const dependencies = pkg === undefined ? {} : { [pkg.id]: { target: "Package", version: `[${pkg.version}, )` } };
  const targets = pkg === undefined ? {} : { [`${pkg.id}/${pkg.version}`]: { type: "package", compile: { [`lib/net10.0/${pkg.id}.dll`]: {} } } };
  const libraries = pkg === undefined ? {} : { [`${pkg.id}/${pkg.version}`]: { type: "package", path: `${pkg.id.toLowerCase()}/${pkg.version}` } };
  return JSON.stringify({
    version: 3,
    targets: { "net10.0": targets },
    libraries,
    packageFolders: { [`${cache}/`]: {} },
    project: {
      restore: {
        projectPath: join(rootDir, dir, `${dir}.csproj`),
        frameworks: {
          "net10.0": { projectReferences: Object.fromEntries(projectReferences.map((ref) => [join(rootDir, ref), {}])) },
        },
      },
      frameworks: { "net10.0": { dependencies } },
    },
  });
}

describe("analyzeCSharpWorkspace with commit build inputs", () => {
  it("sends the commit's project model, not the working tree's", async () => {
    const rootDir = workingTreeWithOtherProjects();
    const { request } = await analyze({ rootDir, buildInputs: COMMIT_BUILD_INPUTS });
    const projects = projectsOf(request);
    expect(projects.map((p) => p["path"])).toEqual(["app/app.csproj", "lib/lib.csproj"]);
    expect(projects.map((p) => p["assemblyName"])).toEqual(["Commit.App", "Commit.Lib"]);
    expect(projects[0]?.["projectReferences"]).toEqual(["lib/lib.csproj"]);
  });

  it("still reads the working tree when no build inputs are given (normal indexing is unchanged)", async () => {
    const rootDir = workingTreeWithOtherProjects();
    const { request } = await analyze({ rootDir });
    expect(projectsOf(request).map((p) => p["assemblyName"])).toEqual(["Disk.App", "Disk.Lib"]);
  });

  it("builds the commit's project model without any working tree", async () => {
    const { request } = await analyze({ buildInputs: COMMIT_BUILD_INPUTS });
    expect(projectsOf(request).map((p) => p["assemblyName"])).toEqual(["Commit.App", "Commit.Lib"]);
    expect(request?.["referenceDirs"]).toBeUndefined();
  });

  it("uses the working tree's restore outputs when they match the commit's declarations", async () => {
    const base = tempDir("causoryn-commit-analyzer-match-");
    const rootDir = join(base, "ws");
    const cache = join(base, "cache");
    mkdirSync(rootDir, { recursive: true });
    const dll = join(cache, "pkg", "2.0.0", "lib", "net10.0");
    mkdirSync(dll, { recursive: true });
    writeFileSync(join(dll, "Pkg.dll"), "stub", "utf8");
    const previous = process.env["NUGET_PACKAGES"];
    process.env["NUGET_PACKAGES"] = cache;
    try {
      write(rootDir, {
        "app/obj/project.assets.json": restoreOutput(rootDir, cache, "app", { id: "Pkg", version: "2.0.0" }, ["lib/lib.csproj"]),
        "lib/obj/project.assets.json": restoreOutput(rootDir, cache, "lib", undefined, []),
      });
      const { request, warnings } = await analyze({ rootDir, buildInputs: COMMIT_BUILD_INPUTS });
      expect(request?.["referenceDirs"]).toEqual([dll]);
      expect(warnings.filter((line) => line.startsWith(BUILD_INPUT_NOTE_PREFIX))).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env["NUGET_PACKAGES"];
      else process.env["NUGET_PACKAGES"] = previous;
    }
  });

  it("uses a working-tree restore output only when it matches the commit, and says so otherwise", async () => {
    const base = tempDir("causoryn-commit-analyzer-restore-");
    const rootDir = join(base, "ws");
    const cache = join(base, "cache");
    mkdirSync(rootDir, { recursive: true });
    const dll = join(cache, "pkg", "1.0.0", "lib", "net10.0");
    mkdirSync(dll, { recursive: true });
    writeFileSync(join(dll, "Pkg.dll"), "stub", "utf8");
    const previous = process.env["NUGET_PACKAGES"];
    process.env["NUGET_PACKAGES"] = cache;
    try {
      // The working tree was restored for Pkg 1.0.0; the commit declares Pkg 2.0.0.
      write(rootDir, {
        "app/obj/project.assets.json": JSON.stringify({
          version: 3,
          targets: { "net10.0": { "Pkg/1.0.0": { type: "package", compile: { "lib/net10.0/Pkg.dll": {} } } } },
          libraries: { "Pkg/1.0.0": { type: "package", path: "pkg/1.0.0" } },
          packageFolders: { [`${cache}/`]: {} },
          project: {
            restore: {
              projectPath: join(rootDir, "app", "app.csproj"),
              frameworks: { "net10.0": { projectReferences: { [join(rootDir, "lib", "lib.csproj")]: {} } } },
            },
            frameworks: { "net10.0": { dependencies: { Pkg: { target: "Package", version: "[1.0.0, )" } } } },
          },
        }),
      });
      const { request, warnings } = await analyze({ rootDir, buildInputs: COMMIT_BUILD_INPUTS });
      expect(request?.["referenceDirs"]).toBeUndefined();
      const notes = warnings.filter((line) => line.startsWith(BUILD_INPUT_NOTE_PREFIX));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("app/obj/project.assets.json");
      expect(notes[0]).toContain("Pkg");
    } finally {
      if (previous === undefined) delete process.env["NUGET_PACKAGES"];
      else process.env["NUGET_PACKAGES"] = previous;
    }
  });
});
