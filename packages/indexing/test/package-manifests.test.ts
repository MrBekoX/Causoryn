import { describe, expect, it } from "vitest";

import { detectPackageManifests } from "../src/package-manifests.js";

function entry(relativePath: string, content = "") {
  return {
    relativePath,
    sizeBytes: content.length,
    contentHash: `hash:${relativePath}`,
    content,
  };
}

describe("detectPackageManifests", () => {
  it("recognises every manifest family by path and reports the manifest directory", () => {
    const manifests = detectPackageManifests([
      entry("Cargo.toml"),
      entry("apps/web/package.json"),
      entry("go/go.mod"),
      entry("py/pyproject.toml"),
      entry("py2/setup.cfg"),
      entry("py3/setup.py"),
      entry("src/App/App.csproj"),
    ]);
    expect(manifests.map((m) => [m.relativePath, m.directory, m.ecosystem])).toEqual([
      ["Cargo.toml", ".", "cargo"],
      ["apps/web/package.json", "apps/web", "npm"],
      ["go/go.mod", "go", "go"],
      ["py/pyproject.toml", "py", "python"],
      ["py2/setup.cfg", "py2", "python"],
      ["py3/setup.py", "py3", "python"],
      ["src/App/App.csproj", "src/App", "dotnet"],
    ]);
    expect(manifests[0]?.contentHash).toBe("hash:Cargo.toml");
  });

  it("ignores files that only look like manifests and anything below node_modules", () => {
    const manifests = detectPackageManifests([
      entry("node_modules/left-pad/package.json"),
      entry("a/node_modules/b/package.json"),
      entry("package.json.bak"),
      entry("mypackage.json"),
      entry("tsconfig.json"),
      entry("README.md"),
      entry("src/main.csproj.user"),
    ]);
    expect(manifests).toEqual([]);
  });

  it("accepts the csproj extension in any case and names the package after the project file", () => {
    const manifests = detectPackageManifests([entry("svc/Orders.Api.CSPROJ")]);
    expect(manifests).toHaveLength(1);
    expect(manifests[0]?.ecosystem).toBe("dotnet");
    expect(manifests[0]?.name).toBe("Orders.Api");
  });

  it("reads package names from content the inventory already holds", () => {
    const manifests = detectPackageManifests([
      entry("a/package.json", '{"name":"@scope/pkg","version":"1.0.0"}'),
      entry("b/go.mod", "// header\nmodule example.com/app\n\ngo 1.22\n"),
      entry(
        "c/Cargo.toml",
        '[dependencies]\nname = "not-this"\n\n[package]\nname = "crate-c"\nversion = "0.1.0"\n',
      ),
      entry("d/pyproject.toml", '[build-system]\nrequires = ["x"]\n\n[project]\nname = "pkg-d"\n'),
      entry("e/pyproject.toml", '[tool.poetry]\nname = "poetry-e"\n'),
      entry("f/setup.cfg", "[metadata]\nname = my_pkg_f\nversion = 1\n"),
      entry("g/setup.py", 'from setuptools import setup\nsetup(name="ignored-by-design")\n'),
    ]);
    const names = Object.fromEntries(manifests.map((m) => [m.directory, m.name]));
    expect(names).toEqual({
      a: "@scope/pkg",
      b: "example.com/app",
      c: "crate-c",
      d: "pkg-d",
      e: "poetry-e",
      f: "my_pkg_f",
      g: undefined,
    });
  });

  it("drops names that are unparseable, not strings, oversized or carry control characters", () => {
    const manifests = detectPackageManifests([
      entry("bad/package.json", "{ not json"),
      entry("num/package.json", '{"name":42}'),
      entry("long/package.json", JSON.stringify({ name: "x".repeat(300) })),
      entry("ctl/package.json", JSON.stringify({ name: "a\u0007b" })),
      entry("arr/package.json", "[1,2,3]"),
    ]);
    expect(manifests.map((m) => m.name)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("drops names that could reorder, hide or split text when a consumer later renders them", () => {
    const unsafe = [
      "a\u0085b", // NEL (C1 control)
      "a\u009fb", // C1 control
      "a b", // line separator
      "a b", // paragraph separator
      "trusted‮gnp.exe", // right-to-left override
      "a‪b‬", // embedding and pop
      "a⁦b⁩", // isolates
      "a‎b", // left-to-right mark
      "a؜b", // Arabic letter mark
      "a​b", // zero-width space
      "a‍b", // zero-width joiner
      "a⁠b", // word joiner
      "a﻿b", // zero-width no-break space / BOM
    ];
    const manifests = detectPackageManifests(
      unsafe.map((name, index) => entry(`u${String(index)}/package.json`, JSON.stringify({ name }))),
    );
    expect(manifests).toHaveLength(unsafe.length);
    expect(manifests.map((m) => m.name)).toEqual(unsafe.map(() => undefined));
    // A .csproj is named after its file: the same rule applies to the stem.
    expect(detectPackageManifests([entry("svc/Pay‮exe.csproj")])[0]?.name).toBeUndefined();
    // Ordinary non-ASCII names are not control characters and stay.
    const kept = detectPackageManifests([entry("ok/package.json", JSON.stringify({ name: "@kullanıcı/paket-çğ" }))]);
    expect(kept[0]?.name).toBe("@kullanıcı/paket-çğ");
  });

  it("stays linear for thousands of manifests", () => {
    const entries = Array.from({ length: 30_000 }, (_, index) => entry(`app/p${String(index)}.csproj`));
    const started = Date.now();
    const manifests = detectPackageManifests(entries);
    expect(manifests).toHaveLength(30_000);
    // About 0.07 s here; a quadratic grouping needs seconds, a loaded machine stays far below this.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("is deterministic: the result is sorted by manifest path whatever the input order", () => {
    const input = [entry("z/package.json"), entry("a/package.json"), entry("package.json")];
    const forward = detectPackageManifests(input);
    const reversed = detectPackageManifests([...input].reverse());
    expect(forward).toEqual(reversed);
    expect(forward.map((m) => m.relativePath)).toEqual(["a/package.json", "package.json", "z/package.json"]);
  });
});
