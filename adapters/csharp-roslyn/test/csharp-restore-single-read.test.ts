/**
 * A commit analysis reads each `obj/project.assets.json` exactly once: the
 * content that is compared with the commit is the content the reference
 * directories are extracted from. A second read would leave a window in which
 * the file can change (a `dotnet restore` running during the analysis) between
 * the check and the use.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => ({ assets: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const target = String(args[0]);
      if (target.endsWith("project.assets.json")) opened.assets.push(target);
      return actual.openSync(...args);
    }) as typeof actual.openSync,
  };
});

import { createMemoryProjectFileSource, discoverCommitNugetReferenceDirs } from "../src/index.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  opened.assets.length = 0;
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function writeProject(ws: string, cache: string, name: string, id: string): string {
  const dlls = join(cache, id.toLowerCase(), "1.0.0", "lib", "net10.0");
  mkdirSync(dlls, { recursive: true });
  writeFileSync(join(dlls, `${id}.dll`), "stub", "utf8");
  const projectDir = join(ws, name);
  mkdirSync(join(projectDir, "obj"), { recursive: true });
  writeFileSync(
    join(projectDir, "obj", "project.assets.json"),
    JSON.stringify({
      version: 3,
      targets: { "net10.0": { [`${id}/1.0.0`]: { type: "package", compile: { [`lib/net10.0/${id}.dll`]: {} } } } },
      libraries: { [`${id}/1.0.0`]: { type: "package", path: `${id.toLowerCase()}/1.0.0` } },
      packageFolders: { [`${cache}/`]: {} },
      project: {
        version: "1.0.0",
        restore: { projectPath: join(projectDir, `${name}.csproj`), frameworks: { "net10.0": { projectReferences: {} } } },
        frameworks: { "net10.0": { dependencies: { [id]: { target: "Package", version: "[1.0.0, )" } } } },
      },
    }),
    "utf8",
  );
  return `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>\n  <ItemGroup><PackageReference Include="${id}" Version="1.0.0" /></ItemGroup>\n</Project>\n`;
}

describe("discoverCommitNugetReferenceDirs: one read per assets file", () => {
  it("opens every assets file once, whether it matches the commit or not", () => {
    const base = tempDir("causoryn-single-read-");
    const ws = join(base, "ws");
    const cache = join(base, "cache");
    mkdirSync(ws, { recursive: true });
    mkdirSync(cache, { recursive: true });
    const matching = writeProject(ws, cache, "app", "Alpha");
    const differing = writeProject(ws, cache, "lib", "Beta");
    const source = createMemoryProjectFileSource([
      { relativePath: "app/app.csproj", content: matching },
      // The commit declares another version than the one restored: this file is rejected.
      { relativePath: "lib/lib.csproj", content: differing.replace('Version="1.0.0"', 'Version="2.0.0"') },
    ]);

    const result = discoverCommitNugetReferenceDirs(ws, source, { env: { NUGET_PACKAGES: cache }, homeDir: tempDir("causoryn-empty-home-") });

    expect(result.referenceDirs).toHaveLength(1);
    expect(result.warnings.some((warning) => warning.includes("lib/obj/project.assets.json was not used"))).toBe(true);
    expect(opened.assets.map((path) => path.replace(/\\/g, "/").split("/").slice(-3).join("/")).sort()).toEqual([
      "app/obj/project.assets.json",
      "lib/obj/project.assets.json",
    ]);
  });
});
