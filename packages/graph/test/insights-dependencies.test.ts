import { describe, expect, it } from "vitest";

import { GraphRepositoryError } from "@causoryn/domain/ports";

import {
  analyzeDependencyUsage,
  type DependencyFinding,
} from "../src/insights-dependencies.js";
import { parseManifests } from "../src/insights-manifest-parse.js";
import { parseToml } from "../src/insights-toml.js";
import { Fixture, type FixtureNode } from "./insights-graph-fixtures.js";

function find(
  findings: readonly DependencyFinding[],
  kind: DependencyFinding["kind"],
  name: string,
): DependencyFinding | undefined {
  return findings.find((finding) => finding.kind === kind && finding.name === name);
}

function importFrom(
  fx: Fixture,
  file: FixtureNode,
  specifier: string,
  resolution: "verified" | "heuristic" | "unresolved" = "verified",
): void {
  fx.edge("IMPORTS", file, fx.external(specifier), { resolution, line: 1 });
}

describe("analyzeDependencyUsage - npm", () => {
  function npmFixture(): Fixture {
    const fx = new Fixture();
    const app = fx.file("packages/app/src/a.ts", "typescript");
    const core = fx.file("packages/core/src/index.ts", "typescript");
    const coreFn = fx.node("Function", "coreFn", "packages/core/src/index.ts", { language: "typescript" });
    fx.contains(core, coreFn);
    importFrom(fx, app, "lodash/fp");
    importFrom(fx, app, "@scope/pkg/sub");
    importFrom(fx, app, "node:fs", "heuristic");
    importFrom(fx, app, "path", "heuristic");
    importFrom(fx, app, "missing-pkg");
    importFrom(fx, app, "aliasy/thing", "unresolved");
    importFrom(fx, app, "hoisted-lib");
    fx.edge("IMPORTS", app, core);
    return fx;
  }

  const manifests = [
    {
      relativePath: "package.json",
      content: JSON.stringify({ name: "root", private: true, dependencies: { "hoisted-lib": "1" } }),
    },
    {
      relativePath: "packages/app/package.json",
      content: JSON.stringify({
        name: "@w/app",
        dependencies: { lodash: "1", "@scope/pkg": "1", unusedlib: "1", "@w/core": "workspace:*" },
        devDependencies: {
          vitest: "1",
          "@types/lodash": "1",
          "@types/node": "1",
          "@types/unused-thing": "1",
        },
        peerDependencies: { react: "18" },
        scripts: { test: "vitest run" },
      }),
    },
    {
      relativePath: "packages/core/package.json",
      content: JSON.stringify({ name: "@w/core", main: "src/index.ts" }),
    },
  ];

  it("reports unused and undeclared packages with scoped names, subpaths, builtins and @types handled", () => {
    const result = analyzeDependencyUsage(npmFixture().build(), { manifests });
    const f = result.findings;
    expect(find(f, "unused-declared", "unusedlib")?.confidence).toBe("medium");
    expect(find(f, "undeclared-import", "missing-pkg")?.confidence).toBe("high");
    expect(find(f, "undeclared-import", "aliasy")?.confidence).toBe("low");
    // used: scoped, subpath, workspace (cross-package IMPORTS), node builtins, @types of used packages
    for (const used of ["lodash", "@scope/pkg", "@w/core", "@types/lodash", "@types/node", "vitest"]) {
      expect(find(f, "unused-declared", used)).toBeUndefined();
    }
    expect(f.some((finding) => finding.name === "node:fs" || finding.name === "path" || finding.name === "fs")).toBe(false);
    expect(find(f, "unknown", "@types/unused-thing")?.confidence).toBe("low");
    expect(find(f, "unknown", "react")?.reasons.join(" ")).toMatch(/peer/i);
  });

  it("marks a package declared only in an ancestor manifest as medium with the ancestor named", () => {
    const result = analyzeDependencyUsage(npmFixture().build(), { manifests });
    const hoisted = find(result.findings, "undeclared-import", "hoisted-lib");
    expect(hoisted?.confidence).toBe("medium");
    expect(hoisted?.manifestPath).toBe("packages/app/package.json");
    expect(hoisted?.reasons.join(" ")).toContain("package.json");
    expect(hoisted?.importers).toContain("packages/app/src/a.ts");
    expect(hoisted?.evidenceIds.length).toBeGreaterThan(0);
  });

  it("treats a package referenced by an npm script as used", () => {
    const fx = new Fixture();
    importFrom(fx, fx.file("src/a.ts", "typescript"), "node:path", "heuristic");
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        {
          relativePath: "package.json",
          content: JSON.stringify({
            name: "p",
            devDependencies: { vitest: "1", eslint: "1" },
            scripts: { test: "vitest run", lint: "eslint ." },
          }),
        },
      ],
    });
    expect(result.findings.filter((finding) => finding.kind === "unused-declared")).toHaveLength(0);
  });

  it("does not judge a manifest with no governed source files", () => {
    const fx = new Fixture();
    importFrom(fx, fx.file("sub/a.ts", "typescript"), "lodash");
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        { relativePath: "package.json", content: JSON.stringify({ name: "root", devDependencies: { eslint: "1" } }) },
        { relativePath: "sub/package.json", content: JSON.stringify({ name: "sub", dependencies: { lodash: "1" } }) },
      ],
    });
    expect(find(result.findings, "unused-declared", "eslint")).toBeUndefined();
    expect(result.rationales.join(" ")).toMatch(/no source files/i);
  });
});

describe("analyzeDependencyUsage - other ecosystems", () => {
  it("nuget: matches PackageReference ids to using namespaces and keeps unknowns low", () => {
    const fx = new Fixture();
    const file = fx.file("src/App/Service.cs", "csharp");
    fx.contains(file, fx.node("Class", "App.Service", "src/App/Service.cs", { language: "csharp" }));
    for (const ns of ["Newtonsoft.Json.Linq", "System.Linq", "Serilog", "Microsoft.EntityFrameworkCore", "Dapper.Contrib", "App.Services"]) {
      importFrom(fx, file, ns);
    }
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        {
          relativePath: "src/App/App.csproj",
          content: [
            '<Project Sdk="Microsoft.NET.Sdk">',
            '  <ItemGroup>',
            '    <PackageReference Include="Newtonsoft.Json" Version="13.0.1" />',
            '    <PackageReference Include="Serilog" Version="3" />',
            '    <PackageReference Include="Microsoft.EntityFrameworkCore.SqlServer" Version="8" />',
            '    <PackageReference Include="Unused.Pkg" Version="1" />',
            "  </ItemGroup>",
            "</Project>",
          ].join("\n"),
        },
      ],
    });
    const f = result.findings;
    expect(find(f, "unused-declared", "Unused.Pkg")?.confidence).toBe("low");
    for (const used of ["Newtonsoft.Json", "Serilog", "Microsoft.EntityFrameworkCore.SqlServer"]) {
      expect(find(f, "unused-declared", used)).toBeUndefined();
    }
    expect(find(f, "unknown", "Dapper.Contrib")?.confidence).toBe("low");
    expect(f.some((finding) => finding.name.startsWith("System") || finding.name.startsWith("App"))).toBe(false);
  });

  it("pypi: maps import names to distributions and reports unmapped names as unknown", () => {
    const fx = new Fixture();
    const file = fx.file("svc/main.py", "python");
    fx.file("mypkg/util.py", "python");
    for (const mod of ["requests", "yaml", "PIL.Image", "os.path", "cv2", "numpy", "mypkg.util"]) {
      importFrom(fx, file, mod);
    }
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        {
          relativePath: "pyproject.toml",
          content: [
            "[project]",
            'name = "svc"',
            "dependencies = [",
            '  "requests>=2",',
            '  "PyYAML",   # yaml',
            '  "Pillow",',
            '  "unused-lib>=1",',
            "]",
            "[project.optional-dependencies]",
            'dev = ["pytest"]',
          ].join("\n"),
        },
      ],
    });
    const f = result.findings;
    // Fix round 1 (C3): a distribution without a documented import name is never "unused".
    expect(find(f, "unused-declared", "unused-lib")).toBeUndefined();
    expect(find(f, "unknown", "unused-lib")?.confidence).toBe("low");
    expect(find(f, "unknown", "pytest")?.confidence).toBe("low");
    for (const used of ["requests", "PyYAML", "Pillow"]) {
      expect(find(f, "unused-declared", used)).toBeUndefined();
    }
    expect(find(f, "undeclared-import", "cv2")?.confidence).toBe("medium");
    expect(find(f, "unknown", "numpy")?.confidence).toBe("low");
    expect(f.some((finding) => finding.name === "os" || finding.name === "mypkg")).toBe(false);
  });

  it("pypi: requirements.txt is read, comments and options skipped", () => {
    const parsed = parseManifests([
      { relativePath: "requirements-dev.txt", content: "# c\n-r base.txt\npytest==8  # test\nblack[jupyter]>=24\n" },
    ]);
    const names = parsed.manifests[0]?.dependencies.map((dep) => dep.name);
    expect(names).toEqual(["pytest", "black"]);
    expect(parsed.manifests[0]?.dependencies[0]?.section).toBe("devDependencies");
  });

  it("go: matches module path prefixes at segment boundaries and skips stdlib, own module and indirect", () => {
    const fx = new Fixture();
    const file = fx.file("cmd/main.go", "go");
    fx.contains(file, fx.node("Function", "run", "cmd/main.go", { language: "go" }));
    for (const spec of [
      "github.com/gin-gonic/gin",
      "github.com/gin-gonic/gin/binding",
      "github.com/gin-gonic/gin2",
      "fmt",
      "net/http",
      "example.com/app/internal/x",
      "github.com/missing/dep/sub",
    ]) {
      importFrom(fx, file, spec);
    }
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        {
          relativePath: "go.mod",
          content: [
            "module example.com/app",
            "go 1.22",
            "require (",
            "\tgithub.com/gin-gonic/gin v1.9.0",
            "\tgithub.com/unused/mod v1.0.0",
            "\tgolang.org/x/text v0.1.0 // indirect",
            ")",
            "require github.com/single/line v1.0.0",
          ].join("\n"),
        },
      ],
    });
    const f = result.findings;
    expect(find(f, "unused-declared", "github.com/unused/mod")?.confidence).toBe("medium");
    expect(find(f, "unused-declared", "github.com/single/line")).toBeDefined();
    expect(find(f, "unused-declared", "github.com/gin-gonic/gin")).toBeUndefined();
    expect(find(f, "unused-declared", "golang.org/x/text")).toBeUndefined();
    expect(find(f, "undeclared-import", "github.com/missing/dep/sub")?.confidence).toBe("medium");
    expect(find(f, "undeclared-import", "github.com/gin-gonic/gin2")).toBeDefined();
    // The module's own host (exact, or followed by a path boundary) and the standard library are never reported.
    const isOwnHost = (name: string): boolean => name === "example.com" || name.startsWith("example.com/");
    expect(f.some((finding) => finding.name === "fmt" || isOwnHost(finding.name))).toBe(false);
  });

  it("cargo: normalizes hyphens, reads dependency tables and skips std/crate paths", () => {
    const fx = new Fixture();
    const file = fx.file("src/main.rs", "rust");
    fx.contains(file, fx.node("Function", "main", "src/main.rs", { language: "rust" }));
    for (const spec of ["serde::Serialize", "serde_json", "std::fs", "crate::util", "regex::Regex", "missing_crate::x"]) {
      importFrom(fx, file, spec);
    }
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        {
          relativePath: "Cargo.toml",
          content: [
            "[package]",
            'name = "app"',
            "[dependencies]",
            'serde = "1"',
            'serde-json = { version = "1" }',
            'unused-crate = "1"',
            "[dependencies.regex]",
            'version = "1"',
            "[dev-dependencies]",
            'criterion = "0.5"',
            "[target.'cfg(unix)'.dependencies]",
            'libc = "0.2"',
          ].join("\n"),
        },
      ],
    });
    const f = result.findings;
    expect(find(f, "unused-declared", "unused-crate")?.confidence).toBe("medium");
    expect(find(f, "unused-declared", "criterion")?.confidence).toBe("low");
    expect(find(f, "unused-declared", "libc")).toBeDefined();
    for (const used of ["serde", "serde-json", "regex"]) {
      expect(find(f, "unused-declared", used)).toBeUndefined();
    }
    expect(find(f, "undeclared-import", "missing_crate")?.confidence).toBe("medium");
    expect(f.some((finding) => finding.name === "std" || finding.name === "crate")).toBe(false);
  });

  it("does not evaluate an ecosystem whose language has no IMPORTS edges", () => {
    const fx = new Fixture();
    const file = fx.file("src/App/Service.cs", "csharp");
    fx.contains(file, fx.node("Class", "App.Service", "src/App/Service.cs", { language: "csharp" }));
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        {
          relativePath: "src/App/App.csproj",
          content: '<Project><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="1" /></ItemGroup></Project>',
        },
      ],
    });
    expect(result.findings).toHaveLength(0);
    const row = result.ecosystems.find((entry) => entry.ecosystem === "nuget");
    expect(row?.evaluated).toBe(false);
    expect(row?.note).toMatch(/no IMPORTS edges/i);
  });
});

describe("manifest readers", () => {
  it("reads TOML subset: dotted keys, inline tables, arrays of tables and multi-line arrays", () => {
    const { table, warnings } = parseToml(
      [
        '[a]',
        'x = 1',
        'y.z = "s" # comment',
        'list = [',
        '  "a", # first',
        '  "b",',
        ']',
        'inline = { k = "v", n = [1, 2] }',
        '[[bin]]',
        'name = "one"',
        '[[bin]]',
        'name = "two"',
      ].join("\n"),
    );
    expect(warnings).toEqual([]);
    expect(JSON.stringify(table)).toBe(
      JSON.stringify({
        a: { x: 1, y: { z: "s" }, list: ["a", "b"], inline: { k: "v", n: [1, 2] } },
        bin: [{ name: "one" }, { name: "two" }],
      }),
    );
  });

  it("degrades to warnings on malformed input instead of throwing", () => {
    expect(() => parseToml("[broken\nkey = \n= 3\n")).not.toThrow();
    const parsed = parseManifests([
      { relativePath: "package.json", content: "{not json" },
      { relativePath: "notes.md", content: "x" },
    ]);
    expect(parsed.warnings.join(" ")).toMatch(/not valid JSON/);
    expect(parsed.warnings.join(" ")).toMatch(/unsupported manifest ignored: notes\.md/);
  });
});

describe("analyzeDependencyUsage - contract", () => {
  function simple(reverse: boolean): ReturnType<Fixture["build"]> {
    const fx = new Fixture();
    const file = fx.file("src/a.ts", "typescript");
    importFrom(fx, file, "alpha");
    importFrom(fx, file, "beta");
    importFrom(fx, file, "gamma");
    return fx.build(reverse);
  }
  const manifests = [
    { relativePath: "package.json", content: JSON.stringify({ name: "p", dependencies: { delta: "1", epsilon: "1" } }) },
  ];

  it("is deterministic across permuted snapshots", () => {
    const first = analyzeDependencyUsage(simple(false), { manifests });
    const second = analyzeDependencyUsage(simple(true), { manifests });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("truncates to maxFindings and reports flags and limits", () => {
    const result = analyzeDependencyUsage(simple(false), { manifests, maxFindings: 2 });
    expect(result.findings).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toContain("maxFindings");
    expect(result.limits.maxFindings).toBe(2);
    expect(result.summary.totalFindings).toBe(5);
  });

  it("validates options strictly", () => {
    const snapshot = simple(false);
    expect(() => analyzeDependencyUsage(snapshot, { manifests, maxFindings: 100000 })).toThrow(GraphRepositoryError);
    expect(() => analyzeDependencyUsage(snapshot, { manifests, extra: 1 } as never)).toThrow(GraphRepositoryError);
    expect(() => analyzeDependencyUsage(snapshot, {} as never)).toThrow(GraphRepositoryError);
  });
});
