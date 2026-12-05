import { describe, expect, it } from "vitest";

import { findDeadCode } from "../src/insights-dead-code.js";
import { dependencyKeys, classifyImport } from "../src/insights-dependency-names.js";
import { analyzeDependencyUsage } from "../src/insights-dependencies.js";
import { parseManifests } from "../src/insights-manifest-parse.js";
import { Fixture } from "./insights-graph-fixtures.js";

/**
 * Fix round 1 (SEC-1, SEC-2, SEC-3, SEC-5, SEC-6, SEC-7, SEC-8): hostile manifests must be
 * parsed in (near) linear time with bounded output. Time bounds are deliberately loose (the
 * unfixed code needs minutes), so they stay stable on a loaded machine.
 */

const MIB = 1_048_576;
const BUDGET_MS = 4000;

function timed<T>(run: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}

describe("hostile manifest parsing is linear (SEC-1)", () => {
  it("parses a 1 MiB csproj of unterminated <PackageReference tags quickly", () => {
    const content = "<PackageReference ".repeat(Math.floor(MIB / 18));
    const { value, ms } = timed(() => parseManifests([{ relativePath: "a/App.csproj", content }]));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.manifests[0]?.dependencies).toHaveLength(0);
  });

  it("parses a 1 MiB csproj of repeated <Project tags quickly", () => {
    const content = "<Project ".repeat(Math.floor(MIB / 9));
    const { ms } = timed(() => parseManifests([{ relativePath: "a/App.csproj", content }]));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("parses a PackageReference tag followed by a 1 MiB letter run quickly", () => {
    const content = `<PackageReference ${"a".repeat(MIB - 20)}`;
    const { ms } = timed(() => parseManifests([{ relativePath: "a/App.csproj", content }]));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("parses a 1 MiB csproj made of one > far away from many tag starts quickly", () => {
    const content = `${"<PackageReference ".repeat(Math.floor(MIB / 20))}>`;
    const { value, ms } = timed(() => parseManifests([{ relativePath: "a/App.csproj", content }]));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.manifests[0]?.dependencies).toHaveLength(0);
  });

  it("still reads ordinary PackageReference tags, Include/Update and quoting styles", () => {
    const content = [
      '<Project Sdk="Microsoft.NET.Sdk.Web">',
      '  <PackageReference Include="Serilog" Version="3.0.0" />',
      "  <PackageReference Update='Newtonsoft.Json' Version='13.0.0'></PackageReference>",
      '  <PackageReferenceFoo Include="NotThis" />',
      '  <PackageReference Include="$(Dynamic)" />',
      "  <OutputType> Exe </OutputType>",
      "</Project>",
    ].join("\n");
    const manifest = parseManifests([{ relativePath: "a/App.csproj", content }]).manifests[0];
    expect(manifest?.dependencies.map((dep) => dep.name)).toEqual(["Serilog", "Newtonsoft.Json"]);
    expect(manifest?.outputType).toBe("exe");
  });

  it("parses a requirements.txt line with a 1 MiB whitespace run quickly", () => {
    const content = `a${" ".repeat(MIB - 8)}b\nrequests # a comment\n`;
    const { value, ms } = timed(() => parseManifests([{ relativePath: "requirements.txt", content }]));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.manifests[0]?.dependencies.map((dep) => dep.name)).toContain("requests");
  });

  it("keeps requirements comment handling: inline comments need leading whitespace", () => {
    const content = "# top\nflask==2.0  # inline\nurllib3#frag\n-r other.txt\n";
    const names = parseManifests([{ relativePath: "requirements.txt", content }]).manifests[0]?.dependencies.map((dep) => dep.name);
    expect(names).toEqual(["flask", "urllib3"]);
  });
});

describe("dependency name expansion is bounded (SEC-2)", () => {
  it("expands a 2000-segment NuGet id into a bounded key list in linear time", () => {
    const name = Array.from({ length: 2000 }, () => "a").join(".");
    const { value, ms } = timed(() => dependencyKeys("nuget", name));
    expect(ms).toBeLessThan(500);
    expect(value.length).toBeLessThanOrEqual(32);
  });

  it("skips over-long manifest dependency names with one warning instead of expanding them", () => {
    const longName = Array.from({ length: 20000 }, () => "a").join(".");
    const content = `<Project><ItemGroup><PackageReference Include="${longName}" Version="1" /><PackageReference Include="Real.Pkg" /></ItemGroup></Project>`;
    const fx = new Fixture();
    fx.edge("IMPORTS", fx.file("src/a.cs", "csharp"), fx.external("Real.Pkg.Core"));
    const { value, ms } = timed(() =>
      analyzeDependencyUsage(fx.build(), { manifests: [{ relativePath: "App.csproj", content }] }),
    );
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.rationales.join(" ")).toMatch(/too long|ignored/i);
    expect(value.findings.some((finding) => finding.name.length > 300)).toBe(false);
  });

  it("classifies an absurdly long import specifier as skipped rather than expanding it", () => {
    const specifier = Array.from({ length: 50000 }, () => "a").join(".");
    const { value, ms } = timed(() =>
      classifyImport("nuget", specifier, { pythonFirstParty: new Set(), csharpRoots: new Set(), goModules: [], rustFirstParty: new Set() }),
    );
    expect(ms).toBeLessThan(500);
    expect(value.kind).toBe("skip");
  });
});

describe("manifest output is bounded (SEC-6, SEC-7)", () => {
  it("caps TOML warnings and does not echo raw manifest text", () => {
    const content = `${"SECRETGARBAGE line without equals\n".repeat(20000)}`;
    const set = parseManifests([{ relativePath: "pyproject.toml", content }]);
    expect(set.warnings.length).toBeLessThanOrEqual(25);
    expect(set.warnings.join("\n")).not.toContain("SECRETGARBAGE");
    expect(set.warnings.join("\n")).toMatch(/more warning/i);
  });

  it("caps declared dependencies per manifest and says so", () => {
    const dependencies: Record<string, string> = {};
    for (let i = 0; i < 20000; i += 1) dependencies[`dep-${String(i)}`] = "1";
    const set = parseManifests([{ relativePath: "package.json", content: JSON.stringify({ name: "p", dependencies }) }]);
    expect(set.manifests[0]?.dependencies.length).toBeLessThanOrEqual(5000);
    expect(set.warnings.join(" ")).toMatch(/dependencies/i);
  });

  it("keeps findings bounded and the summary exact when many manifests declare many unused packages", () => {
    const fx = new Fixture();
    const react = fx.external("react");
    const manifests: Array<{ relativePath: string; content: string }> = [];
    for (let m = 0; m < 5; m += 1) {
      const dependencies: Record<string, string> = {};
      for (let i = 0; i < 6000; i += 1) dependencies[`pkg-${String(m)}-${String(i)}`] = "1";
      manifests.push({ relativePath: `p${String(m)}/package.json`, content: JSON.stringify({ name: `p${String(m)}`, dependencies }) });
      fx.edge("IMPORTS", fx.file(`p${String(m)}/src/a.ts`, "typescript"), react);
    }
    const { value, ms } = timed(() => analyzeDependencyUsage(fx.build(), { manifests, maxFindings: 10 }));
    expect(ms).toBeLessThan(10_000);
    expect(value.findings).toHaveLength(10);
    expect(value.truncated).toBe(true);
    // 5 manifests x (5000 capped unused + 1 undeclared react)
    expect(value.summary.totalFindings).toBe(5 * 5001);
    expect(value.summary.unusedDeclared).toBe(25000);
  });

  it("caps the rationale list with a count and truncatedBy", () => {
    const fx = new Fixture();
    fx.edge("IMPORTS", fx.file("src/a.ts", "typescript"), fx.external("react"));
    const manifests = Array.from({ length: 150 }, (_, index) => ({
      relativePath: `junk/${String(index)}/pyproject.toml`,
      content: "garbage one\ngarbage two\ngarbage three\n",
    }));
    manifests.push({ relativePath: "package.json", content: JSON.stringify({ name: "p" }) });
    const result = analyzeDependencyUsage(fx.build(), { manifests });
    expect(result.rationales.length).toBeLessThanOrEqual(200);
    expect(result.rationaleCount).toBeGreaterThan(200);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toContain("maxListedItems");
  });
});

describe("analyzeDependencyUsage stays fast with large declared sets (SEC-8, SEC-9)", () => {
  it("resolves ancestor-declared imports without rescanning the ancestor's dependencies", () => {
    const fx = new Fixture();
    const app = fx.file("pkg/src/a.ts", "typescript");
    for (let i = 0; i < 3000; i += 1) fx.edge("IMPORTS", app, fx.external(`undeclared-${String(i)}`));
    const rootDeps: Record<string, string> = {};
    for (let i = 0; i < 5000; i += 1) rootDeps[`root-dep-${String(i)}`] = "1";
    const { value, ms } = timed(() =>
      analyzeDependencyUsage(fx.build(), {
        manifests: [
          { relativePath: "package.json", content: JSON.stringify({ name: "root", dependencies: rootDeps }) },
          { relativePath: "pkg/package.json", content: JSON.stringify({ name: "pkg" }) },
        ],
        maxFindings: 5,
      }),
    );
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.summary.undeclaredImports).toBe(3000);
  });

  it("governs files of 200 sibling manifests to their nearest manifest directory", () => {
    const fx = new Fixture();
    const manifests: Array<{ relativePath: string; content: string }> = [
      { relativePath: "package.json", content: JSON.stringify({ name: "root", dependencies: { shared: "1" } }) },
    ];
    for (let i = 0; i < 199; i += 1) {
      const dir = `packages/p${String(i)}`;
      manifests.push({ relativePath: `${dir}/package.json`, content: JSON.stringify({ name: `p${String(i)}`, dependencies: { [`only-${String(i)}`]: "1" } }) });
      const file = fx.file(`${dir}/src/a.ts`, "typescript");
      fx.edge("IMPORTS", file, fx.external(`only-${String(i)}`));
    }
    const rootFile = fx.file("src/root.ts", "typescript");
    fx.edge("IMPORTS", rootFile, fx.external("shared"));
    const result = analyzeDependencyUsage(fx.build(), { manifests });
    expect(result.summary.unusedDeclared).toBe(0);
    expect(result.summary.undeclaredImports).toBe(0);
  });
});

describe("entry matching is bounded (SEC-3, SEC-5)", () => {
  it("resolves thousands of wildcard exports against many files quickly", () => {
    const fx = new Fixture();
    for (let i = 0; i < 6000; i += 1) fx.file(`src/dir${String(i % 300)}/f${String(i)}.ts`, "typescript");
    const exportsMap: Record<string, string> = {};
    for (let i = 0; i < 3000; i += 1) exportsMap[`./e${String(i)}/*`] = `./src/dir${String(i % 300)}/*.js`;
    const { value, ms } = timed(() =>
      findDeadCode(fx.build(), {
        manifests: [{ relativePath: "package.json", content: JSON.stringify({ name: "p", exports: exportsMap }) }],
      }),
    );
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.entryPoints.public.length).toBeLessThanOrEqual(200);
    expect(value.entryPoints.totals.public).toBeGreaterThan(200);
    expect(value.truncatedBy).toContain("maxListedItems");
  });

  it("treats a bare * export as a bounded match, not an unbounded path dump", () => {
    const fx = new Fixture();
    for (let i = 0; i < 5000; i += 1) fx.file(`src/f${String(i)}.ts`, "typescript");
    const result = findDeadCode(fx.build(), {
      manifests: [{ relativePath: "package.json", content: JSON.stringify({ name: "p", exports: { "./*": "./*.ts" } }) }],
    });
    expect(result.entryPoints.public.length).toBeLessThanOrEqual(200);
  });

  it("dedupes and caps unmatched entries across many manifests without quadratic work", () => {
    const fx = new Fixture();
    fx.file("src/a.ts", "typescript");
    const manifests = Array.from({ length: 20 }, (_, m) => {
      const bin: Record<string, string> = {};
      for (let i = 0; i < 4000; i += 1) bin[`b${String(i)}`] = `./missing/m${String(m)}/f${String(i)}.js`;
      return { relativePath: `pkg${String(m)}/package.json`, content: JSON.stringify({ name: `p${String(m)}`, bin }) };
    });
    const { value, ms } = timed(() => findDeadCode(fx.build(), { manifests }));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.entryPoints.unmatched.length).toBeLessThanOrEqual(200);
    expect(value.entryPoints.totals.unmatched).toBe(80000);
    expect(value.truncatedBy).toContain("maxListedItems");
  });

  it("orders unmatched entries with a total, separator-safe comparator", () => {
    const fx = new Fixture();
    fx.file("src/a.ts", "typescript");
    const manifests = [
      { relativePath: "a/p/package.json", content: JSON.stringify({ name: "x", bin: { one: "./x.js" } }) },
      { relativePath: "a/package.json", content: JSON.stringify({ name: "y", bin: { one: "./px.js" } }) },
    ];
    const first = findDeadCode(fx.build(), { manifests }).entryPoints.unmatched;
    const second = findDeadCode(fx.build(), { manifests: [...manifests].reverse() }).entryPoints.unmatched;
    expect(second).toEqual(first);
  });
});
