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

function csproj(body: string): string {
  return `<Project Sdk="Microsoft.NET.Sdk">\n${body}\n</Project>`;
}

function resolveFiles(files: Record<string, string>, sources: readonly string[]) {
  const result = resolveCSharpProjectsFrom(
    createMemoryProjectFileSource(Object.entries(files).map(([relativePath, content]) => ({ relativePath, content }))),
    sources,
  );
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

  it("a Remove with a literal spec and an unevaluable condition marks only the files its spec matches", () => {
    const { project, warnings } = resolve(
      "<ItemGroup><Compile Remove=\"Legacy/**\" Condition=\"Exists('x.txt')\" /></ItemGroup>",
      ["App/A.cs", "App/Legacy/Old.cs"],
    );
    expect(project?.compileItemsUncertain).toBeUndefined();
    expect(project?.compileUncertainSources).toEqual(["App/Legacy/Old.cs"]);
    expect(project?.excludedSources).toBeUndefined();
    expect(warnings.join("\n")).toContain("a Compile Remove in App/App.csproj is conditional");
  });

  it("an MSBuild expression makes the compile set uncertain", () => {
    const { project } = resolve('<ItemGroup><Compile Remove="$(LegacyDir)/**" /></ItemGroup>', ["App/A.cs"]);
    expect(project?.compileItemsUncertain).toBe(true);
  });

  it("a Compile Include inside Choose and an unevaluable EnableDefaultCompileItems make it uncertain", () => {
    expect(
      resolve("<Choose><When Condition=\"'$(X)' == '1'\"><ItemGroup><Compile Include=\"Extra/**\" /></ItemGroup></When></Choose>", ["App/A.cs"]).project
        ?.compileItemsUncertain,
    ).toBe(true);
    expect(
      resolve("<PropertyGroup><EnableDefaultCompileItems>$(Flag)</EnableDefaultCompileItems></PropertyGroup>", ["App/A.cs"]).project
        ?.compileItemsUncertain,
    ).toBe(true);
  });

  it("a literal Compile Remove inside Choose marks only the files its spec matches", () => {
    const { project } = resolve(
      "<Choose><When Condition=\"'$(X)' == '1'\"><ItemGroup><Compile Remove=\"Legacy/**\" /></ItemGroup></When><Otherwise><ItemGroup><Compile Remove=\"A.cs\" /></ItemGroup></Otherwise></Choose>",
      ["App/A.cs", "App/B.cs", "App/Legacy/Old.cs"],
    );
    expect(project?.compileItemsUncertain).toBeUndefined();
    expect(project?.compileUncertainSources).toEqual(["App/A.cs", "App/Legacy/Old.cs"]);
    expect(project?.excludedSources).toBeUndefined();
  });

  it("an unconditional literal project property is expanded in a Compile spec; a conditional one is not", () => {
    const sources = ["App/A.cs", "App/Legacy/Old.cs"];
    const literal = resolve(
      '<PropertyGroup><LegacyDir>Legacy/</LegacyDir></PropertyGroup><ItemGroup><Compile Remove="$(LegacyDir)**" /></ItemGroup>',
      sources,
    );
    expect(literal.project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
    expect(literal.project?.compileItemsUncertain).toBeUndefined();
    const later = resolve(
      '<ItemGroup><Compile Remove="$(LegacyDir)**" /></ItemGroup><PropertyGroup><LegacyDir>Legacy/</LegacyDir></PropertyGroup>',
      sources,
    );
    expect(later.project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
    const conditional = resolve(
      '<PropertyGroup Condition="\'$(X)\' == \'1\'"><LegacyDir>Legacy/</LegacyDir></PropertyGroup><ItemGroup><Compile Remove="$(LegacyDir)**" /></ItemGroup>',
      sources,
    );
    expect(conditional.project?.compileItemsUncertain).toBe(true);
    const fromProps = resolve('<ItemGroup><Compile Remove="$(LegacyDir)**" /></ItemGroup>', sources, "<PropertyGroup><LegacyDir>Legacy/</LegacyDir></PropertyGroup>");
    expect(fromProps.project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
  });

  it("a Compile Remove whose condition reads the Configuration marks only the files its spec matches", () => {
    for (const condition of ["'$(Configuration)' == 'Release'", "'$(Configuration)' == 'Debug'", "'$(Configuration)' != 'Debug'"]) {
      const { project, warnings } = resolve(
        `<ItemGroup Condition="${condition}"><Compile Remove="Legacy/**" /></ItemGroup>`,
        ["App/A.cs", "App/Legacy/Old.cs"],
      );
      expect(project?.compileUncertainSources, condition).toEqual(["App/Legacy/Old.cs"]);
      expect(project?.excludedSources, condition).toBeUndefined();
      expect(project?.compileItemsUncertain, condition).toBeUndefined();
      expect(warnings.join("\n")).toContain("depends on the build configuration");
    }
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

  it("an Include that cannot be evaluated is a warning and no cap", () => {
    for (const include of [
      '<Compile Include="$(MSBuildThisFileDirectory)Shared.cs" />',
      "<Compile Include=\"Extra/**\" Condition=\"'$(Foo)' == '1'\" />",
      '<Compile Include="Extra/**" Exclude="$(Skip)" />',
    ]) {
      const { project, warnings } = resolve(`<ItemGroup>${include}<Compile Remove="Legacy/**" /></ItemGroup>`, ["App/A.cs", "App/Legacy/Old.cs"]);
      expect(project?.compileItemsUncertain).toBeUndefined();
      expect(project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
      expect(warnings.join("\n")).toContain("a Compile Include in App/App.csproj");
    }
  });

  it("the nearest Directory.Build.targets is applied after the project body", () => {
    const { project } = resolveFiles(
      { "App/App.csproj": csproj("<PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup><ItemGroup><Compile Include=\"**/*.cs\" /></ItemGroup>"), "Directory.Build.targets": "<Project><ItemGroup><Compile Remove=\"Legacy/**\" /></ItemGroup></Project>" },
      ["App/A.cs", "App/Legacy/Old.cs"],
    );
    expect(project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
  });

  it("only the nearest Directory.Build.targets counts, and a property set there reaches the default glob", () => {
    const nearest = resolveFiles(
      { "App/App.csproj": csproj(""), "Directory.Build.targets": "<Project><ItemGroup><Compile Remove=\"Legacy/**\" /></ItemGroup></Project>", "App/Directory.Build.targets": "<Project />" },
      ["App/A.cs", "App/Legacy/Old.cs"],
    );
    expect(nearest.project?.excludedSources).toBeUndefined();
    const property = resolveFiles(
      { "App/App.csproj": csproj("<ItemGroup><Compile Include=\"A.cs\" /></ItemGroup>"), "App/Directory.Build.targets": "<Project><PropertyGroup><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup></Project>" },
      ["App/A.cs", "App/B.cs"],
    );
    expect(property.project?.excludedSources).toEqual(["App/B.cs"]);
  });

  it("an <Import> with Compile items is applied at its position; one without changes nothing", () => {
    const remove = "<Project><ItemGroup><Compile Remove=\"Legacy/**\" /></ItemGroup></Project>";
    const sources = ["App/A.cs", "App/Legacy/Old.cs", "App/Legacy/Keep.cs"];
    const before = resolveFiles(
      { "App/App.csproj": csproj('<Import Project="build/r.props" /><ItemGroup><Compile Include="Legacy/Keep.cs" /></ItemGroup>'), "App/build/r.props": remove },
      sources,
    );
    expect(before.project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
    const after = resolveFiles(
      { "App/App.csproj": csproj('<ItemGroup><Compile Include="Legacy/Keep.cs" /></ItemGroup><Import Project="$(MSBuildThisFileDirectory)build/r.props" />'), "App/build/r.props": remove },
      sources,
    );
    expect(after.project?.excludedSources).toEqual(["App/Legacy/Keep.cs", "App/Legacy/Old.cs"]);
    const plain = resolveFiles(
      { "App/App.csproj": csproj('<Import Project="build/c.props" />'), "App/build/c.props": "<Project><PropertyGroup><LangVersion>latest</LangVersion></PropertyGroup></Project>" },
      sources,
    );
    expect(plain.project?.excludedSources).toBeUndefined();
    expect(plain.project?.compileItemsUncertain).toBeUndefined();
  });

  it("an <Import> under Exists is decided by the file; under an unknown condition with Compile items it is uncertain", () => {
    const remove = "<Project><ItemGroup><Compile Remove=\"Legacy/**\" /></ItemGroup></Project>";
    const exists = resolveFiles(
      { "App/App.csproj": csproj("<Import Project=\"build/r.props\" Condition=\"Exists('build/r.props')\" /><Import Project=\"build/none.props\" Condition=\"Exists('build/none.props')\" />"), "App/build/r.props": remove },
      ["App/A.cs", "App/Legacy/Old.cs"],
    );
    expect(exists.project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
    const unknown = resolveFiles(
      { "App/App.csproj": csproj("<Import Project=\"build/r.props\" Condition=\"'$(Use)' == '1'\" />"), "App/build/r.props": remove },
      ["App/A.cs", "App/Legacy/Old.cs"],
    );
    expect(unknown.project?.compileItemsUncertain).toBe(true);
  });

  it("an <Import> under a condition on any property but the Configuration is unknown, so its Compile items make the project uncertain", () => {
    const remove = "<Project><ItemGroup><Compile Remove=\"Legacy/**\" /></ItemGroup></Project>";
    const sources = ["App/A.cs", "App/Legacy/Old.cs"];
    for (const condition of ["'$(TargetFramework)' == 'net10.0'", "'$(AssemblyName)' == 'App'", "'$(ImplicitUsings)' != 'disable'"]) {
      const { project } = resolveFiles(
        {
          "App/App.csproj": csproj(
            `<PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><Import Project="build/r.props" Condition="${condition}" />`,
          ),
          "App/build/r.props": remove,
        },
        sources,
      );
      expect(project?.compileItemsUncertain, condition).toBe(true);
      expect(project?.excludedSources, condition).toBeUndefined();
    }
    const configuration = resolveFiles(
      { "App/App.csproj": csproj("<Import Project=\"build/r.props\" Condition=\"'$(Configuration)' == 'Debug'\" />"), "App/build/r.props": remove },
      sources,
    );
    expect(configuration.project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
  });

  it("a literal Compile Remove of an <Import> under an unknown condition marks the files its spec matches, besides the project-wide cap", () => {
    const sources = ["App/A.cs", "App/Legacy/Old.cs", "App/Other/New.cs"];
    const imported = (body: string) => `<Project>${body}</Project>`;
    const cases: Array<[string, string, string[]]> = [
      ["a plain ItemGroup", imported('<ItemGroup><Compile Remove="Legacy/**" /></ItemGroup>'), ["App/Legacy/Old.cs"]],
      [
        "a Choose block",
        imported('<Choose><When Condition="\'$(X)\' == \'1\'"><ItemGroup><Compile Remove="Legacy/**" /></ItemGroup></When></Choose>'),
        ["App/Legacy/Old.cs"],
      ],
      ["a spec that matches nothing", imported('<ItemGroup><Compile Remove="Nothing/**" /></ItemGroup>'), []],
    ];
    for (const [name, content, expected] of cases) {
      const { project } = resolveFiles(
        { "App/App.csproj": csproj("<Import Project=\"build/r.props\" Condition=\"'$(TargetFramework)' != 'net48'\" />"), "App/build/r.props": content },
        sources,
      );
      expect(project?.compileItemsUncertain, name).toBe(true);
      expect(project?.compileUncertainSources ?? [], name).toEqual(expected);
      expect(project?.excludedSources, name).toBeUndefined();
    }
  });

  it("a property that a Choose block or a followed Import sets is not expanded in a Compile spec; an unrelated property does not stop the expansion", () => {
    const sources = ["App/A.cs", "App/Legacy/Old.cs"];
    const group = "<PropertyGroup><ExcludedSources>Unused/</ExcludedSources></PropertyGroup>";
    const remove = '<ItemGroup><Compile Remove="$(ExcludedSources)**" /></ItemGroup>';
    const choose = (name: string) =>
      `<Choose><When Condition="'$(X)' == '1'" /><Otherwise><PropertyGroup><${name}>Legacy/</${name}></PropertyGroup></Otherwise></Choose>`;
    const viaChoose = resolve(`${group}${choose("ExcludedSources")}${remove}`, sources);
    expect(viaChoose.project?.compileItemsUncertain).toBe(true);
    expect(viaChoose.project?.excludedSources).toBeUndefined();
    const viaImport = resolveFiles(
      {
        "App/App.csproj": csproj(`${group}<Import Project="build/layout.props" />${remove}`),
        "App/build/layout.props": "<Project><PropertyGroup><ExcludedSources>Legacy/</ExcludedSources></PropertyGroup></Project>",
      },
      sources,
    );
    expect(viaImport.project?.compileItemsUncertain).toBe(true);
    const viaNested = resolveFiles(
      {
        "App/App.csproj": csproj(`${group}<Import Project="build/outer.props" />${remove}`),
        "App/build/outer.props": '<Project><Import Project="inner.props" /></Project>',
        "App/build/inner.props": "<Project><PropertyGroup><ExcludedSources>Legacy/</ExcludedSources></PropertyGroup></Project>",
      },
      sources,
    );
    expect(viaNested.project?.compileItemsUncertain).toBe(true);
    const unrelated = resolveFiles(
      {
        "App/App.csproj": csproj(`<PropertyGroup><ExcludedSources>Legacy/</ExcludedSources></PropertyGroup>${choose("Other")}<Import Project="build/other.props" />${remove}`),
        "App/build/other.props": "<Project><PropertyGroup><Third>y</Third></PropertyGroup></Project>",
      },
      sources,
    );
    expect(unrelated.project?.compileItemsUncertain).toBeUndefined();
    expect(unrelated.project?.excludedSources).toEqual(["App/Legacy/Old.cs"]);
  });

  it("A-02 ReDoS: adversarial repeated ** and * globs finish deterministically in < 50 ms", () => {
    const deepPath = `App/${"a/".repeat(30)}y.cs`;
    const deepFile = `App/${"a".repeat(60)}c.cs`;
    const starStarGlob = `${"**/".repeat(30)}x.cs`;
    const repeatedStarGlob = `${"a*".repeat(30)}b.cs`;
    const interleavedGlob = `${"**/a/".repeat(25)}x.cs`;

    const started = performance.now();
    const res1 = resolve(`<ItemGroup><Compile Remove="${starStarGlob}" /></ItemGroup>`, [deepPath, "App/A.cs"]);
    const res2 = resolve(`<ItemGroup><Compile Remove="${repeatedStarGlob}" /></ItemGroup>`, [deepFile, "App/A.cs"]);
    const res3 = resolve(`<ItemGroup><Compile Remove="${interleavedGlob}" /></ItemGroup>`, [deepPath, "App/A.cs"]);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(50);
    expect(res1.project?.excludedSources).toBeUndefined();
    expect(res2.project?.excludedSources).toBeUndefined();
    expect(res3.project?.excludedSources).toBeUndefined();

    // Positive match still works for collapsed repeated ** and * patterns.
    const matched = resolve(
      `<ItemGroup><Compile Remove="${"**/".repeat(10)}Target.cs;${"a*".repeat(5)}Match.cs" /></ItemGroup>`,
      ["App/x/y/Target.cs", "App/aaaaaMatch.cs", "App/Keep.cs"],
    );
    expect(matched.project?.excludedSources).toEqual(["App/aaaaaMatch.cs", "App/x/y/Target.cs"]);

    // Oversized glob spec (> MAX_GLOB_SPEC_CHARS) degrades safely to uncertain in O(1) time.
    const hugeGlob = `${"a*".repeat(2500)}b.cs`;
    const hugeStart = performance.now();
    const hugeRes = resolve(`<ItemGroup><Compile Remove="${hugeGlob}" /></ItemGroup>`, [deepFile]);
    expect(performance.now() - hugeStart).toBeLessThan(50);
    expect(hugeRes.project?.compileItemsUncertain).toBe(true);
  });
});
