/**
 * NuGet restore output of the working tree versus the commit being analyzed
 * (WP5, gate 8).
 *
 * `obj/project.assets.json` and the restored packages are not in git. For a
 * commit analysis the working tree's restore output is used only per assets
 * file and only when it provably belongs to the commit: same project, the
 * same direct package ids and versions, the same project references, and the
 * same for every project in the reference closure. Otherwise the file is not
 * used and a `build inputs:` note says why (honest degradation, never silent).
 *
 * The "commit" is an in-memory project file source; the "working tree" is a
 * temporary directory with restore outputs and a fake NuGet package cache.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BUILD_INPUT_NOTE_PREFIX } from "@causoryn/domain";
import { afterEach, describe, expect, it } from "vitest";

import {
  createMemoryProjectFileSource,
  discoverCommitNugetReferenceDirs,
  fingerprintRestoreOutputs,
  type ProjectFileSource,
} from "../src/index.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

interface Fixture {
  readonly ws: string;
  readonly cache: string;
  readonly trust: { env: Record<string, string>; homeDir: string };
}

function fixture(): Fixture {
  const base = tempDir("causoryn-commit-restore-");
  const ws = join(base, "ws");
  const cache = join(base, "cache");
  mkdirSync(ws, { recursive: true });
  mkdirSync(cache, { recursive: true });
  return { ws, cache, trust: { env: { NUGET_PACKAGES: cache }, homeDir: tempDir("causoryn-empty-home-") } };
}

/** A NuGet-layout package `<cache>/<id>/<version>/lib/net10.0/<id>.dll`; returns the DLL directory. */
function makePackage(cache: string, id: string, version: string): string {
  const dir = join(cache, id.toLowerCase(), version, "lib", "net10.0");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.dll`), "stub", "utf8");
  return dir;
}

interface RestoreOptions {
  /** Direct PackageReferences: id -> version written as `[version, )` like NuGet does. */
  readonly packages?: Readonly<Record<string, string>>;
  /** Workspace-relative paths of the referenced .csproj files. */
  readonly projectReferences?: readonly string[];
  /** Entries NuGet marks as implicit (autoReferenced) and must be ignored. */
  readonly autoReferenced?: Readonly<Record<string, string>>;
  readonly projectFile?: string;
  /** Target frameworks the restore was made for (framework keys; default `net10.0`). */
  readonly frameworks?: readonly string[];
  /** `restore.originalTargetFrameworks` (the frameworks as the project file wrote them); absent when not given. */
  readonly originalTargetFrameworks?: readonly string[];
  /** `targetAlias` per framework key (NuGet writes it when the alias differs from the key). */
  readonly targetAliases?: Readonly<Record<string, string>>;
}

/** Writes `<dir>/obj/project.assets.json` the way `dotnet restore` shapes it. */
function writeRestore(fx: Fixture, dir: string, options: RestoreOptions = {}): void {
  const projectFile = options.projectFile ?? `${dir.split("/").pop() ?? "App"}.csproj`;
  const projectDir = join(fx.ws, ...dir.split("/"));
  const targets: Record<string, unknown> = {};
  const libraries: Record<string, unknown> = {};
  const dependencies: Record<string, unknown> = {};
  for (const [id, version] of Object.entries(options.packages ?? {})) {
    makePackage(fx.cache, id, version);
    targets[`${id}/${version}`] = { type: "package", compile: { [`lib/net10.0/${id}.dll`]: {} } };
    libraries[`${id}/${version}`] = { type: "package", path: `${id.toLowerCase()}/${version}` };
    dependencies[id] = { target: "Package", version: `[${version}, )` };
  }
  for (const [id, version] of Object.entries(options.autoReferenced ?? {})) {
    dependencies[id] = { target: "Package", version: `[${version}, )`, autoReferenced: true };
  }
  const projectReferences: Record<string, unknown> = {};
  for (const reference of options.projectReferences ?? []) {
    const absolute = join(fx.ws, ...reference.split("/"));
    projectReferences[absolute] = { projectPath: absolute };
  }
  const frameworkKeys = options.frameworks ?? ["net10.0"];
  const aliasOf = (key: string): Record<string, string> =>
    options.targetAliases?.[key] === undefined ? {} : { targetAlias: options.targetAliases[key] };
  mkdirSync(join(projectDir, "obj"), { recursive: true });
  writeFileSync(
    join(projectDir, "obj", "project.assets.json"),
    JSON.stringify({
      version: 3,
      targets: { "net10.0": targets },
      libraries,
      packageFolders: { [`${fx.cache}/`]: {} },
      project: {
        version: "1.0.0",
        restore: {
          projectPath: join(projectDir, projectFile),
          ...(options.originalTargetFrameworks === undefined
            ? {}
            : { originalTargetFrameworks: options.originalTargetFrameworks }),
          frameworks: Object.fromEntries(frameworkKeys.map((key) => [key, { ...aliasOf(key), projectReferences }])),
        },
        frameworks: Object.fromEntries(frameworkKeys.map((key) => [key, { ...aliasOf(key), dependencies }])),
      },
    }),
    "utf8",
  );
}

function csproj(items: string, extra = ""): string {
  return `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>\n  <ItemGroup>${items}</ItemGroup>${extra}\n</Project>\n`;
}

function pkg(id: string, version: string): string {
  return `<PackageReference Include="${id}" Version="${version}" />`;
}

function commit(files: Record<string, string>): ProjectFileSource {
  return createMemoryProjectFileSource(
    Object.entries(files).map(([relativePath, content]) => ({ relativePath, content })),
  );
}

function notesOf(result: { readonly warnings: readonly string[] }): string[] {
  return result.warnings.filter((warning) => warning.startsWith(BUILD_INPUT_NOTE_PREFIX));
}

describe("commit analysis: the working tree's restore output must match the commit", () => {
  it("uses the restore output when direct packages and versions equal the commit's declarations", () => {
    const fx = fixture();
    const dll = makePackage(fx.cache, "Newtonsoft.Json", "13.0.3");
    writeRestore(fx, "app", { packages: { "Newtonsoft.Json": "13.0.3" } });
    const source = commit({ "app/app.csproj": csproj(pkg("Newtonsoft.Json", "13.0.3")) });

    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([realpathSync(dll)]);
    expect(notesOf(result)).toEqual([]);
  });

  it("compares versions the way NuGet normalizes them (1.0 == 1.0.0, prerelease case-insensitive)", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { Short: "1.0.0", Pre: "2.0.0-beta.1" } });
    const source = commit({
      "app/app.csproj": csproj(pkg("short", "1.0") + pkg("PRE", "2.0.0-BETA.1+build5")),
    });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toHaveLength(2);
    expect(notesOf(result)).toEqual([]);
  });

  it("does not use a restore output whose package version differs from the commit's", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { "Newtonsoft.Json": "13.0.3" } });
    const source = commit({ "app/app.csproj": csproj(pkg("Newtonsoft.Json", "12.0.1")) });

    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([]);
    const notes = notesOf(result);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("app/obj/project.assets.json");
    expect(notes[0]).toContain("Newtonsoft.Json");
    expect(notes[0]).toContain("12.0.1");
    expect(notes[0]).toContain("13.0.3");
  });

  it("does not use a restore output that restored a package the commit does not declare", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0", Extra: "1.0.0" } });
    const source = commit({ "app/app.csproj": csproj(pkg("A", "1.0.0")) });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([]);
    expect(notesOf(result)[0]).toContain("Extra");
  });

  it("does not use a restore output that lacks a package the commit declares", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" } });
    const source = commit({ "app/app.csproj": csproj(pkg("A", "1.0.0") + pkg("Added", "2.0.0")) });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([]);
    expect(notesOf(result)[0]).toContain("Added");
  });

  it("counts PackageReference items of the nearest Directory.Build.props", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0", FromProps: "3.1.0" } });
    const source = commit({
      "app/app.csproj": csproj(pkg("A", "1.0.0")),
      "Directory.Build.props": `<Project><ItemGroup>${pkg("FromProps", "3.1.0")}</ItemGroup></Project>`,
    });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toHaveLength(2);
    expect(notesOf(result)).toEqual([]);
  });

  it("ignores implicit (autoReferenced) restore entries", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" }, autoReferenced: { "Microsoft.NET.ILLink.Tasks": "10.0.0" } });
    const source = commit({ "app/app.csproj": csproj(pkg("A", "1.0.0")) });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toHaveLength(1);
    expect(notesOf(result)).toEqual([]);
  });

  it.each([
    ["central package management (no literal Version)", `<PackageReference Include="A" />`, "Version"],
    ["a conditional PackageReference", `<PackageReference Include="A" Version="1.0.0" Condition="'$(X)'=='y'" />`, "conditional"],
    ["an MSBuild expression as version", `<PackageReference Include="A" Version="$(AVersion)" />`, "expression"],
    ["a floating version", `<PackageReference Include="A" Version="1.*" />`, "Version"],
    ["a version range", `<PackageReference Include="A" Version="[1.0.0,2.0.0)" />`, "Version"],
    ["a VersionOverride", `<PackageReference Include="A" Version="1.0.0" VersionOverride="2.0.0" />`, "VersionOverride"],
    ["an Update item", `<PackageReference Update="A" Version="1.0.0" />`, "Update"],
  ])("cannot verify %s: the restore output is not used and a note says so", (_name, items, expected) => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" } });
    const source = commit({ "app/app.csproj": csproj(items) });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([]);
    expect(notesOf(result)).toHaveLength(1);
    expect(notesOf(result)[0]).toContain(expected);
  });

  it("cannot verify a project with a plain <Import>", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" } });
    const source = commit({
      "app/app.csproj": csproj(pkg("A", "1.0.0"), '\n  <Import Project="shared.props" />'),
    });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([]);
    expect(notesOf(result)[0]).toContain("Import");
  });

  it("does not use a restore output when the commit has no project in that directory", () => {
    const fx = fixture();
    writeRestore(fx, "gone", { packages: { A: "1.0.0" }, projectFile: "gone.csproj" });
    const source = commit({ "app/app.csproj": csproj(pkg("A", "1.0.0")) });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([]);
    expect(notesOf(result)[0]).toContain("gone/obj/project.assets.json");
  });

  it("does not use a restore output that belongs to another project file name", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" }, projectFile: "Other.csproj" });
    const source = commit({ "app/app.csproj": csproj(pkg("A", "1.0.0")) });
    expect(discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust).referenceDirs).toEqual([]);
  });

  describe("project reference closure", () => {
    const COMMIT = {
      "app/app.csproj": csproj(
        pkg("A", "1.0.0"),
        '\n  <ItemGroup><ProjectReference Include="..\\lib\\lib.csproj" /></ItemGroup>',
      ),
      "lib/lib.csproj": csproj(pkg("L", "2.0.0")),
    };

    it("uses both restore outputs when every project of the closure matches", () => {
      const fx = fixture();
      writeRestore(fx, "app", { packages: { A: "1.0.0" }, projectReferences: ["lib/lib.csproj"] });
      writeRestore(fx, "lib", { packages: { L: "2.0.0" } });
      const result = discoverCommitNugetReferenceDirs(fx.ws, commit(COMMIT), fx.trust);
      expect(result.referenceDirs).toHaveLength(2);
      expect(notesOf(result)).toEqual([]);
    });

    it("does not use the referencing project's output when a referenced project's output is stale", () => {
      const fx = fixture();
      writeRestore(fx, "app", { packages: { A: "1.0.0" }, projectReferences: ["lib/lib.csproj"] });
      writeRestore(fx, "lib", { packages: { L: "1.0.0" } });
      const result = discoverCommitNugetReferenceDirs(fx.ws, commit(COMMIT), fx.trust);
      expect(result.referenceDirs).toEqual([]);
      expect(notesOf(result)).toHaveLength(2);
    });

    it("does not use the referencing project's output when the referenced project has none", () => {
      const fx = fixture();
      writeRestore(fx, "app", { packages: { A: "1.0.0" }, projectReferences: ["lib/lib.csproj"] });
      const result = discoverCommitNugetReferenceDirs(fx.ws, commit(COMMIT), fx.trust);
      expect(result.referenceDirs).toEqual([]);
      expect(notesOf(result)[0]).toContain("lib/lib.csproj");
    });

    it("does not use an output whose restored project references differ from the commit's", () => {
      const fx = fixture();
      writeRestore(fx, "app", { packages: { A: "1.0.0" } });
      writeRestore(fx, "lib", { packages: { L: "2.0.0" } });
      const result = discoverCommitNugetReferenceDirs(fx.ws, commit(COMMIT), fx.trust);
      expect(result.referenceDirs).toHaveLength(1);
      expect(notesOf(result)).toHaveLength(1);
      expect(notesOf(result)[0]).toContain("app/obj/project.assets.json");
    });

    it("tolerates a reference cycle without hanging", () => {
      const fx = fixture();
      const cyclic = {
        "a/a.csproj": csproj(pkg("A", "1.0.0"), '\n  <ItemGroup><ProjectReference Include="../b/b.csproj" /></ItemGroup>'),
        "b/b.csproj": csproj(pkg("B", "1.0.0"), '\n  <ItemGroup><ProjectReference Include="../a/a.csproj" /></ItemGroup>'),
      };
      writeRestore(fx, "a", { packages: { A: "1.0.0" }, projectReferences: ["b/b.csproj"] });
      writeRestore(fx, "b", { packages: { B: "1.0.0" }, projectReferences: ["a/a.csproj"] });
      const result = discoverCommitNugetReferenceDirs(fx.ws, commit(cyclic), fx.trust);
      expect(result.referenceDirs).toHaveLength(2);
    });
  });

  describe("hostile or odd restore outputs", () => {
    it("handles malformed JSON, wrong types and prototype keys without throwing", () => {
      const fx = fixture();
      const source = commit({ "a/a.csproj": csproj(""), "b/b.csproj": csproj(""), "c/c.csproj": csproj("") });
      for (const [dir, body] of [
        ["a", "{ not json"],
        ["b", JSON.stringify({ project: "string", targets: [] })],
        ["c", '{"__proto__":{"x":1},"project":{"frameworks":{"__proto__":{"dependencies":{"A":{}}}},"restore":{"projectPath":42}}}'],
      ] as const) {
        mkdirSync(join(fx.ws, dir, "obj"), { recursive: true });
        writeFileSync(join(fx.ws, dir, "obj", "project.assets.json"), body, "utf8");
      }
      const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
      expect(result.referenceDirs).toEqual([]);
      expect(notesOf(result)).toHaveLength(3);
      expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
    });

    it("rejects a dependency map with tens of thousands of entries with a bounded note", () => {
      const fx = fixture();
      const dependencies: Record<string, unknown> = {};
      for (let index = 0; index < 50_000; index += 1) {
        dependencies[`Pkg${String(index)}`] = { target: "Package", version: "[1.0.0, )" };
      }
      mkdirSync(join(fx.ws, "app", "obj"), { recursive: true });
      writeFileSync(
        join(fx.ws, "app", "obj", "project.assets.json"),
        JSON.stringify({
          project: {
            restore: { projectPath: join(fx.ws, "app", "app.csproj") },
            frameworks: { "net10.0": { dependencies } },
          },
        }),
        "utf8",
      );
      const result = discoverCommitNugetReferenceDirs(fx.ws, commit({ "app/app.csproj": csproj("") }), fx.trust);
      expect(result.referenceDirs).toEqual([]);
      const notes = notesOf(result);
      expect(notes).toHaveLength(1);
      expect(notes[0]?.length ?? 0).toBeLessThan(600);
    });

    it("never puts a path outside the workspace into a note", () => {
      const fx = fixture();
      writeRestore(fx, "app", { packages: { A: "1.0.0" } });
      const source = commit({ "app/app.csproj": csproj(pkg("A", "9.9.9")) });
      const text = notesOf(discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust)).join("\n");
      expect(text).not.toContain(dirname(fx.ws));
      expect(text).not.toContain(fx.cache);
    });
  });

  it("reports at most 8 notes and counts the rest", () => {
    const fx = fixture();
    const files: Record<string, string> = {};
    for (let index = 0; index < 11; index += 1) {
      const name = `p${String(index).padStart(2, "0")}`;
      files[`${name}/${name}.csproj`] = csproj(pkg("A", "2.0.0"));
      writeRestore(fx, name, { packages: { A: "1.0.0" } });
    }
    const notes = notesOf(discoverCommitNugetReferenceDirs(fx.ws, commit(files), fx.trust));
    expect(notes).toHaveLength(9);
    expect(notes[8]).toContain("3 more");
  });

  it("is silent and empty when there is no restore output", () => {
    const fx = fixture();
    const result = discoverCommitNugetReferenceDirs(fx.ws, commit({ "app/app.csproj": csproj(pkg("A", "1.0.0")) }), fx.trust);
    expect(result).toEqual({ referenceDirs: [], warnings: [] });
  });

  it("is deterministic across runs", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0", B: "1.0.0" } });
    writeRestore(fx, "lib", { packages: { C: "1.0.0" } });
    const source = commit({
      "app/app.csproj": csproj(pkg("A", "1.0.0")),
      "lib/lib.csproj": csproj(pkg("C", "1.0.0")),
    });
    const first = JSON.stringify(discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust));
    const second = JSON.stringify(discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust));
    expect(second).toBe(first);
  });
});

function project(properties: string, items: string): string {
  return `<Project Sdk="Microsoft.NET.Sdk">\n  ${properties}\n  <ItemGroup>${items}</ItemGroup>\n</Project>\n`;
}

describe("commit analysis: the restore output must be for the commit's target frameworks", () => {
  it("does not use a restore output made for another target framework with the same packages", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" }, frameworks: ["net8.0"], originalTargetFrameworks: ["net8.0"] });
    const source = commit({
      "app/app.csproj": project("<PropertyGroup><TargetFramework>net6.0</TargetFramework></PropertyGroup>", pkg("A", "1.0.0")),
    });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([]);
    expect(notesOf(result)).toHaveLength(1);
    expect(notesOf(result)[0]).toContain("app/obj/project.assets.json was not used");
    expect(notesOf(result)[0]).toContain("target frameworks");
    expect(notesOf(result)[0]).toContain("net8.0");
    expect(notesOf(result)[0]).toContain("net6.0");
  });

  it("uses a restore output for the same target framework (case-insensitive, key or alias)", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" }, frameworks: ["net8.0-windows7.0"], targetAliases: { "net8.0-windows7.0": "net8.0-windows" }, originalTargetFrameworks: ["net8.0-windows"] });
    writeRestore(fx, "lib", { packages: { B: "1.0.0" }, frameworks: ["NET10.0"] });
    const source = commit({
      "app/app.csproj": project("<PropertyGroup><TargetFramework>NET8.0-Windows</TargetFramework></PropertyGroup>", pkg("A", "1.0.0")),
      "lib/lib.csproj": project("<PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>", pkg("B", "1.0.0")),
    });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toHaveLength(2);
    expect(notesOf(result)).toEqual([]);
  });

  it("compares multi-targeting as a set: every restored framework must be declared and the other way round", () => {
    const fx = fixture();
    writeRestore(fx, "both", { packages: { A: "1.0.0" }, frameworks: ["net8.0", "net10.0"], originalTargetFrameworks: ["net8.0", "net10.0"] });
    writeRestore(fx, "one", { packages: { B: "1.0.0" }, frameworks: ["net8.0"], originalTargetFrameworks: ["net8.0"] });
    const source = commit({
      "both/both.csproj": project("<PropertyGroup><TargetFrameworks>net10.0;net8.0</TargetFrameworks></PropertyGroup>", pkg("A", "1.0.0")),
      "one/one.csproj": project("<PropertyGroup><TargetFrameworks>net8.0;net10.0</TargetFrameworks></PropertyGroup>", pkg("B", "1.0.0")),
    });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toHaveLength(1);
    expect(notesOf(result)).toHaveLength(1);
    expect(notesOf(result)[0]).toContain("one/obj/project.assets.json was not used");
  });

  it("takes the target framework from Directory.Build.props and lets the project override it", () => {
    const fx = fixture();
    writeRestore(fx, "inherits", { packages: { A: "1.0.0" }, frameworks: ["net8.0"], originalTargetFrameworks: ["net8.0"] });
    writeRestore(fx, "overrides", { packages: { B: "1.0.0" }, frameworks: ["net6.0"], originalTargetFrameworks: ["net6.0"] });
    const source = commit({
      "Directory.Build.props": "<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>",
      "inherits/inherits.csproj": project("", pkg("A", "1.0.0")),
      "overrides/overrides.csproj": project("<PropertyGroup><TargetFramework>net6.0</TargetFramework></PropertyGroup>", pkg("B", "1.0.0")),
    });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toHaveLength(2);
    expect(notesOf(result)).toEqual([]);
  });

  it.each([
    ["an MSBuild expression", "<PropertyGroup><TargetFramework>$(Tfm)</TargetFramework></PropertyGroup>", "expression"],
    ["a conditional property", "<PropertyGroup Condition=\"'$(X)'=='y'\"><TargetFramework>net10.0</TargetFramework></PropertyGroup>", "conditional"],
    ["no literal target framework at all", "<PropertyGroup><AssemblyName>X</AssemblyName></PropertyGroup>", "target framework"],
  ])("cannot verify the target framework when it is %s: the restore output is not used and a note says so", (_name, properties, expected) => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" } });
    const source = commit({ "app/app.csproj": project(properties, pkg("A", "1.0.0")) });
    const result = discoverCommitNugetReferenceDirs(fx.ws, source, fx.trust);
    expect(result.referenceDirs).toEqual([]);
    expect(notesOf(result)).toHaveLength(1);
    expect(notesOf(result)[0]).toContain(expected);
  });
});

describe("fingerprintRestoreOutputs", () => {
  it("is 'none' without any restore output", () => {
    expect(fingerprintRestoreOutputs(fixture().ws)).toBe("none");
  });

  it("is stable for unchanged files and changes with content size and modification time", () => {
    const fx = fixture();
    writeRestore(fx, "app", { packages: { A: "1.0.0" } });
    const before = fingerprintRestoreOutputs(fx.ws);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintRestoreOutputs(fx.ws)).toBe(before);

    const assets = join(fx.ws, "app", "obj", "project.assets.json");
    utimesSync(assets, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const touched = fingerprintRestoreOutputs(fx.ws);
    expect(touched).not.toBe(before);

    writeRestore(fx, "app", { packages: { A: "1.0.0", B: "1.0.0" } });
    expect(fingerprintRestoreOutputs(fx.ws)).not.toBe(touched);
  });

  it("is 'none' for an unusable root", () => {
    expect(fingerprintRestoreOutputs("relative/path")).toBe("none");
  });
});
