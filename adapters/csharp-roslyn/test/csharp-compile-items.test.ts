/**
 * Which sources a project compiles (`compile-items.ts`): the `excludedSources` and `compileItemsUncertain` the adapter
 * sends per project. The expected sets are what `dotnet build` compiles for the same project files (the default
 * `**\/*.cs` glob minus `bin/`, `obj/` and hidden directories, `Compile Remove`, `EnableDefaultCompileItems`).
 * Pure unit tests over an in-memory file source: no dotnet process, no file system.
 */
import { describe, expect, it } from "vitest";
import { createMemoryProjectFileSource, resolveCSharpProjectsFrom } from "../src/index.js";

function resolve(project: string, sources: readonly string[], props?: string) {
  const files = [{ relativePath: "App/App.csproj", content: `<Project Sdk="Microsoft.NET.Sdk">\n${project}\n</Project>` }];
  if (props !== undefined) files.push({ relativePath: "Directory.Build.props", content: `<Project>\n${props}\n</Project>` });
  const result = resolveCSharpProjectsFrom(createMemoryProjectFileSource(files), sources);
  return { project: result.projects[0], warnings: result.warnings };
}

const SOURCES = ["App/A.cs", "App/Legacy/Old.cs", "App/Legacy/Deep/Older.cs", "App/obj/Debug/Gen.cs", "App/bin/Tmp.cs", "App/.hidden/H.cs"];

describe("compile items of a project", () => {
  it("the default glob leaves out bin, obj and hidden directories", () => {
    const { project } = resolve("<PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>", SOURCES);
    expect(project?.excludedSources).toEqual(["App/.hidden/H.cs", "App/bin/Tmp.cs", "App/obj/Debug/Gen.cs"]);
    expect(project?.compileItemsUncertain).toBeUndefined();
  });

  it("Compile Remove with a glob removes the files below it", () => {
    const { project, warnings } = resolve(
      '<ItemGroup><Compile Remove="Legacy/**" /></ItemGroup>',
      ["App/A.cs", "App/Legacy/Old.cs", "App/Legacy/Deep/Older.cs"],
    );
    expect(project?.excludedSources).toEqual(["App/Legacy/Deep/Older.cs", "App/Legacy/Old.cs"]);
    expect(warnings).toEqual([]);
  });

  it("a backslash path, a single-file Remove and an Exclude list are read", () => {
    const { project } = resolve(
      '<ItemGroup><Compile Remove="Legacy\\Old.cs;Other.cs" /></ItemGroup>',
      ["App/A.cs", "App/Legacy/Old.cs", "App/Legacy/Deep/Older.cs"],
    );
    expect(project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
  });

  it("EnableDefaultCompileItems=false compiles only the Include items", () => {
    const { project } = resolve(
      '<PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup><ItemGroup><Compile Include="A.cs" /><Compile Include="Legacy/**/*.cs" Exclude="Legacy/Deep/**" /></ItemGroup>',
      ["App/A.cs", "App/B.cs", "App/Legacy/Old.cs", "App/Legacy/Deep/Older.cs"],
    );
    expect(project?.excludedSources).toEqual(["App/B.cs", "App/Legacy/Deep/Older.cs"]);
  });

  it("an Include after a Remove brings the file back (item order)", () => {
    const { project } = resolve(
      '<ItemGroup><Compile Remove="Legacy/**" /><Compile Include="Legacy/Old.cs" /></ItemGroup>',
      ["App/A.cs", "App/Legacy/Old.cs", "App/Legacy/Deep/Older.cs"],
    );
    expect(project?.excludedSources).toEqual(["App/Legacy/Deep/Older.cs"]);
  });

  it("DefaultItemExcludes extends the SDK excludes", () => {
    const { project } = resolve(
      "<PropertyGroup><DefaultItemExcludes>$(DefaultItemExcludes);Legacy/**</DefaultItemExcludes></PropertyGroup>",
      ["App/A.cs", "App/Legacy/Old.cs"],
    );
    expect(project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
  });

  it("a Compile Remove in Directory.Build.props runs before the SDK glob and removes nothing", () => {
    const { project } = resolve("", ["App/A.cs", "App/Legacy/Old.cs"], '<ItemGroup><Compile Remove="App/Legacy/**" /></ItemGroup>');
    expect(project?.excludedSources).toBeUndefined();
  });

  it("a condition on a modeled property is evaluated", () => {
    const { project, warnings } = resolve(
      "<PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><Compile Remove=\"Legacy/**\" Condition=\"'$(TargetFramework)' == 'net48'\" /></ItemGroup>",
      ["App/A.cs", "App/Legacy/Old.cs"],
    );
    expect(project?.excludedSources).toBeUndefined();
    expect(project?.compileItemsUncertain).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("an unevaluable condition makes the compile set uncertain and warns", () => {
    const { project, warnings } = resolve(
      "<ItemGroup><Compile Remove=\"Legacy/**\" Condition=\"Exists('x.txt')\" /></ItemGroup>",
      ["App/A.cs", "App/Legacy/Old.cs"],
    );
    expect(project?.compileItemsUncertain).toBe(true);
    expect(warnings.join("\n")).toContain("a Compile item in App/App.csproj is conditional");
  });

  it("an MSBuild expression makes the compile set uncertain", () => {
    const { project } = resolve('<ItemGroup><Compile Remove="$(LegacyDir)/**" /></ItemGroup>', ["App/A.cs"]);
    expect(project?.compileItemsUncertain).toBe(true);
  });

  it("a Compile item inside Choose and an unevaluable EnableDefaultCompileItems make it uncertain", () => {
    expect(
      resolve("<Choose><When Condition=\"'$(X)' == '1'\"><ItemGroup><Compile Remove=\"A.cs\" /></ItemGroup></When></Choose>", ["App/A.cs"]).project
        ?.compileItemsUncertain,
    ).toBe(true);
    expect(
      resolve("<PropertyGroup><EnableDefaultCompileItems>$(Flag)</EnableDefaultCompileItems></PropertyGroup>", ["App/A.cs"]).project
        ?.compileItemsUncertain,
    ).toBe(true);
  });

  it("a pattern that matches only when the case is ignored is uncertain, not applied", () => {
    const { project } = resolve('<ItemGroup><Compile Remove="legacy/**" /></ItemGroup>', ["App/A.cs", "App/Legacy/Old.cs"]);
    expect(project?.excludedSources).toBeUndefined();
    expect(project?.compileItemsUncertain).toBe(true);
  });

  it("an Include outside the project directory is ignored", () => {
    const { project } = resolve('<ItemGroup><Compile Include="..\\Shared\\*.cs" /></ItemGroup>', ["App/A.cs"]);
    expect(project?.excludedSources).toBeUndefined();
    expect(project?.compileItemsUncertain).toBeUndefined();
  });
});
