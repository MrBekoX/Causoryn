import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { analyzeTypeScriptProgram } from "../../../adapters/typescript/src/index.js";
import { findDeadCode } from "../src/insights-dead-code.js";
import { analyzeDependencyUsage } from "../src/insights-dependencies.js";
import { isValidIdentifier } from "../src/insights-language-rules.js";
import { parseManifests } from "../src/insights-manifest-parse.js";
import { previewRename, previewSafeDelete } from "../src/insights-refactor-preview.js";
import { Fixture } from "./insights-graph-fixtures.js";

/**
 * Fix round 2 (N1-N8): regressions found by the independent verifier in the round-1 code.
 * Time bounds are loose on purpose: the unfixed code needs 10-300 s, the fixed code milliseconds.
 */

const MIB = 1_048_576;
const BUDGET_MS = 3000;

function timed<T>(run: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}

const pkg = (relativePath: string, body: object): { relativePath: string; content: string } => ({
  relativePath,
  content: JSON.stringify(body),
});

describe("N1 - memo hits and duplicate entries do not amplify wildcard work", () => {
  it("resolves ten manifests of 5000 identical ../* exports quickly", () => {
    const fx = new Fixture();
    for (let i = 0; i < 2100; i += 1) fx.file(`src/f${String(i)}.ts`, "typescript");
    const manifests = Array.from({ length: 10 }, (_, m) => {
      const exportsMap: Record<string, string> = {};
      for (let i = 0; i < 5000; i += 1) exportsMap[`./k${String(i)}`] = "../*";
      return pkg(`d${String(m)}/package.json`, { name: `p${String(m)}`, exports: exportsMap });
    });
    const snapshot = fx.build();
    const { value, ms } = timed(() => findDeadCode(snapshot, { manifests }));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.entryPoints.totals.public).toBeGreaterThan(0);
  }, 60_000);

  it("resolves twenty manifests of 5000 identical ./src/*.ts exports quickly", () => {
    const fx = new Fixture();
    for (let m = 0; m < 20; m += 1) for (let i = 0; i < 2100; i += 1) fx.file(`p${String(m)}/src/f${String(i)}.ts`, "typescript");
    const manifests = Array.from({ length: 20 }, (_, m) => {
      const exportsMap: Record<string, string> = {};
      for (let i = 0; i < 5000; i += 1) exportsMap[`./k${String(i)}`] = "./src/*.ts";
      return pkg(`p${String(m)}/package.json`, { name: `p${String(m)}`, exports: exportsMap });
    });
    const snapshot = fx.build();
    const { ms } = timed(() => findDeadCode(snapshot, { manifests }));
    expect(ms).toBeLessThan(BUDGET_MS);
  }, 60_000);

  it("charges memoized copies to the work budget and reports it", () => {
    const fx = new Fixture();
    // 1500 matches per manifest stays under the per-entry cap; the global budget must still stop it.
    for (let m = 0; m < 80; m += 1) for (let i = 0; i < 1500; i += 1) fx.file(`p${String(m)}/src/f${String(i)}.ts`, "typescript");
    const manifests = Array.from({ length: 80 }, (_, m) =>
      pkg(`p${String(m)}/package.json`, { name: `p${String(m)}`, exports: { ".": "./src/*.ts" } }),
    );
    const snapshot = fx.build();
    const { value, ms } = timed(() => findDeadCode(snapshot, { manifests }));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(value.truncatedBy).toContain("wildcardBudget");
  }, 60_000);
});

describe("N5 - a wildcard budget hit is visible at result level", () => {
  it("adds a rationale and a truncatedBy value, not only candidate reasons", () => {
    const fx = new Fixture();
    for (let i = 0; i < 3000; i += 1) fx.file(`src/f${String(i)}.ts`, "typescript");
    const caller = fx.file("src/caller.ts", "typescript");
    fx.edge("CALLS", fx.node("Function", "c", "src/caller.ts", { language: "typescript" }), fx.node("Function", "x", "src/f2.ts", { language: "typescript" }));
    fx.contains(caller, fx.node("Function", "c2", "src/caller.ts", { language: "typescript" }));
    const result = findDeadCode(fx.build(), { manifests: [pkg("package.json", { name: "p", exports: { "./*": "./src/*.ts" } })] });
    expect(result.truncatedBy).toContain("wildcardBudget");
    expect(result.truncated).toBe(true);
    expect(result.rationales.some((text) => /wildcard/i.test(text) && /budget/i.test(text))).toBe(true);
  });

  it("stays quiet when wildcards resolve within budget", () => {
    const fx = new Fixture();
    for (let i = 0; i < 50; i += 1) fx.file(`src/f${String(i)}.ts`, "typescript");
    const result = findDeadCode(fx.build(), { manifests: [pkg("package.json", { name: "p", exports: { "./*": "./src/*.ts" } })] });
    expect(result.truncatedBy).not.toContain("wildcardBudget");
  });
});

describe("N2 - TS/JS files are clamped like symbols (real adapter output)", () => {
  const SOURCES = [
    {
      relativePath: "src/index.ts",
      content: 'export async function run() { return import("./lazy"); }\n',
    },
    { relativePath: "src/lazy.ts", content: "export function lazyFn(): number { return 1; }\n" },
    { relativePath: "src/orphan.ts", content: "export function orphanFn(): number { return 1; }\n" },
    // A static import elsewhere: the graph has IMPORTS edges for TypeScript, so files are judged.
    { relativePath: "src/types.ts", content: "export interface Shape { id: string }\n" },
    { relativePath: "src/useTypes.ts", content: 'import type { Shape } from "./types";\nexport function show(s: Shape): string { return s.id; }\n' },
  ];
  let tempRoot = "";
  let snapshot: SnapshotGraph;

  beforeAll(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "causoryn-insights-r2-"));
    const result = analyzeTypeScriptProgram({
      workspaceId: "ws_insights_r2",
      rootDir: tempRoot,
      configFiles: [
        { relativePath: "tsconfig.json", content: JSON.stringify({ compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler" } }) },
      ],
      sources: SOURCES,
    });
    snapshot = createSnapshot({
      workspaceId: "ws_insights_r2",
      revision: { id: "rev-1", sequence: 1 },
      configHash: "cfg",
      analyzerFingerprint: "ts-adapter",
      state: "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
      nodes: result.nodes,
      edges: result.edges,
    });
  });

  afterAll(() => {
    if (tempRoot.length > 0) rmSync(tempRoot, { recursive: true, force: true });
  });

  const manifests = [pkg("package.json", { name: "app", main: "src/index.ts" })];

  it("does not call a literally dynamic-imported or an unimported file high-confidence dead", () => {
    const result = findDeadCode(snapshot, { manifests });
    // `import("./lazy")` with a literal specifier is an IMPORTS edge (the TypeScript adapter reads it like a static
    // import), so the file is reachable: it is never a high-confidence candidate, and not being a candidate is fine.
    const imports = snapshot.edges.filter((edge) => edge.kind === "IMPORTS");
    const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
    expect(
      imports.some((edge) => nodeById.get(edge.from)?.qualifiedName === "src/index.ts" && nodeById.get(edge.to)?.qualifiedName === "src/lazy.ts"),
    ).toBe(true);
    const lazy = result.candidates.find((candidate) => candidate.qualifiedName === "src/lazy.ts");
    expect(lazy?.confidence).not.toBe("high");
    const orphan = result.candidates.find((candidate) => candidate.qualifiedName === "src/orphan.ts");
    expect(orphan?.confidence).not.toBe("high");
  });

  it("never reports a candidate above its language coverage row maxConfidence", () => {
    const result = findDeadCode(snapshot, { manifests });
    const rank = { low: 0, medium: 1, high: 2 } as const;
    for (const candidate of result.candidates) {
      const row = result.coverage.find((coverage) => coverage.language === candidate.language);
      expect(rank[candidate.confidence], candidate.qualifiedName).toBeLessThanOrEqual(rank[row?.maxConfidence ?? "low"]);
    }
  });
});

describe("N3 - Cargo first-party names are scoped per manifest group", () => {
  it("does not treat another crate's module file as first-party", () => {
    const fx = new Fixture();
    fx.file("crates/a/src/regex.rs", "rust");
    const lib = fx.file("crates/b/src/lib.rs", "rust");
    fx.edge("IMPORTS", lib, fx.external("regex::Regex"));
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        { relativePath: "crates/b/Cargo.toml", content: '[package]\nname = "b"\n[dependencies]\nregex = "1"\n' },
        { relativePath: "crates/a/Cargo.toml", content: '[package]\nname = "a"\n' },
      ],
    });
    expect(result.findings.find((finding) => finding.name === "regex")).toBeUndefined();
  });

  it("never skips an import that the same crate declares as a dependency, even next to a same-named module", () => {
    const fx = new Fixture();
    const lib = fx.file("crates/b/src/lib.rs", "rust");
    fx.file("crates/b/src/regex.rs", "rust");
    fx.edge("IMPORTS", lib, fx.external("regex::Regex"));
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [{ relativePath: "crates/b/Cargo.toml", content: '[package]\nname = "b"\n[dependencies]\nregex = "1"\n' }],
    });
    expect(result.findings.find((finding) => finding.name === "regex")).toBeUndefined();
  });

  it("still skips the crate's own module and name inside the same crate", () => {
    const fx = new Fixture();
    const lib = fx.file("crates/b/src/lib.rs", "rust");
    fx.file("crates/b/src/utils.rs", "rust");
    fx.edge("IMPORTS", lib, fx.external("utils::helper"));
    fx.edge("IMPORTS", lib, fx.external("b::api"));
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [{ relativePath: "crates/b/Cargo.toml", content: '[package]\nname = "b"\n' }],
    });
    expect(result.findings.filter((finding) => finding.kind === "undeclared-import")).toEqual([]);
  });
});

describe("N4 - unlocated references count toward truncation", () => {
  function unlocatedFixture(): Fixture {
    const fx = new Fixture();
    const file = fx.file("lib.ts", "typescript");
    const target = fx.node("Function", "target", "lib.ts", { language: "typescript" });
    fx.contains(file, target);
    for (let i = 0; i < 30; i += 1) {
      const callerFile = fx.file(`c${String(i)}.ts`, "typescript");
      const caller = fx.node("Function", `c${String(i)}`, `c${String(i)}.ts`, { language: "typescript" });
      fx.contains(callerFile, caller);
      fx.edge("CALLS", caller, target, { span: false });
    }
    return fx;
  }

  it("flags a rename preview whose unlocated list was cut", () => {
    const result = previewRename(unlocatedFixture().build(), { symbol: "target", newName: "renamed", maxSites: 5 });
    expect(result.summary.unlocated).toBe(30);
    expect(result.unlocated).toHaveLength(5);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toContain("maxSites");
  });

  it("flags a safe-delete preview whose unlocated list was cut", () => {
    const result = previewSafeDelete(unlocatedFixture().build(), { symbol: "target", maxSites: 5 });
    expect(result.summary.unlocated).toBe(30);
    expect(result.unlocated).toHaveLength(5);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toContain("maxSites");
  });
});

describe("N6 - csproj attribute values and comments", () => {
  it("keeps a package whose attribute value contains a >", () => {
    const content = '<Project><ItemGroup><PackageReference Include="a>b" Version="1.0" /><PackageReference Include="Next" /></ItemGroup></Project>';
    const names = parseManifests([{ relativePath: "x/App.csproj", content }]).manifests[0]?.dependencies.map((dep) => dep.name);
    expect(names).toEqual(["a>b", "Next"]);
  });

  it("ignores a commented-out PackageReference and keeps real ones around it", () => {
    const content = [
      '<Project><ItemGroup><PackageReference Include="Before" />',
      '<!-- <PackageReference Include="Commented" /> -->',
      '<PackageReference Include="After" /></ItemGroup></Project>',
    ].join("\n");
    const names = parseManifests([{ relativePath: "x/App.csproj", content }]).manifests[0]?.dependencies.map((dep) => dep.name);
    expect(names).toEqual(["Before", "After"]);
  });

  it("stays linear on 1 MiB of comment openers, unterminated comments and quoted > floods", () => {
    const inputs = [
      "<!--".repeat(Math.floor(MIB / 4)),
      "<!-- <PackageReference ".repeat(Math.floor(MIB / 23)),
      '<PackageReference Include="'.repeat(Math.floor(MIB / 27)),
      `<PackageReference a=">${"\"".repeat(100)}`.repeat(Math.floor(MIB / 120)),
      "<!-- -->".repeat(Math.floor(MIB / 8)),
    ];
    for (const content of inputs) {
      const { ms } = timed(() => parseManifests([{ relativePath: "a/App.csproj", content }]));
      expect(ms).toBeLessThan(BUDGET_MS);
    }
  });
});

describe("N7 - directory resolution is iterative", () => {
  const deepPath = `${"a/".repeat(15_000)}x.ts`;

  it("analyzeDependencyUsage handles a 15000-segment path without a stack overflow", () => {
    const fx = new Fixture();
    const file = fx.file(deepPath, "typescript");
    fx.edge("IMPORTS", file, fx.external("react"));
    const result = analyzeDependencyUsage(fx.build(), { manifests: [pkg("package.json", { name: "p" })] });
    expect(result.findings.map((finding) => finding.name)).toContain("react");
  });

  it("findDeadCode handles a 15000-segment path without a stack overflow", () => {
    const fx = new Fixture();
    const file = fx.file(deepPath, "typescript");
    const symbol = fx.node("Function", "foo", deepPath, { language: "typescript" });
    fx.contains(file, symbol);
    const otherFile = fx.file("src/other.ts", "typescript");
    const caller = fx.node("Function", "caller", "src/other.ts", { language: "typescript" });
    const callee = fx.node("Function", "callee", "src/other.ts", { language: "typescript" });
    fx.contains(otherFile, caller);
    fx.contains(otherFile, callee);
    fx.edge("CALLS", caller, callee);
    const result = findDeadCode(fx.build(), { manifests: [pkg("package.json", { name: "p", main: "src/other.ts" })] });
    expect(result.candidates.some((candidate) => candidate.qualifiedName === "foo")).toBe(true);
  });
});

describe("N8 - the Rust blank identifier is not a rename target", () => {
  it("rejects _ for Rust but still accepts _x", () => {
    expect(isValidIdentifier("rust", "_")).toBe(false);
    expect(isValidIdentifier("rust", "_x")).toBe(true);
  });

  it("previewRename reports invalid-name for _ in Rust", () => {
    const fx = new Fixture();
    const file = fx.file("src/lib.rs", "rust");
    const fn = fx.node("Function", "helper", "src/lib.rs", { language: "rust" });
    fx.contains(file, fn);
    expect(previewRename(fx.build(), { symbol: "helper", newName: "_" }).status).toBe("invalid-name");
  });
});
