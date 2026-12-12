import { describe, expect, it } from "vitest";

import { GraphRepositoryError } from "@causoryn/domain/ports";

import { findDeadCode, type DeadCodeCandidate } from "../src/insights-dead-code.js";
import { Fixture } from "./insights-graph-fixtures.js";

const PKG = JSON.stringify({ name: "app", main: "src/index.ts", bin: { app: "src/cli.ts" } });
const MANIFESTS = [{ relativePath: "package.json", content: PKG }];

/** A small TypeScript workspace: index (entry) -> used.ts, plus orphan.ts nobody imports. */
function tsWorkspace(): { fx: Fixture; byName: Record<string, ReturnType<Fixture["node"]>> } {
  const fx = new Fixture();
  const index = fx.file("src/index.ts", "typescript");
  const used = fx.file("src/used.ts", "typescript");
  const orphan = fx.file("src/orphan.ts", "typescript");
  const cli = fx.file("src/cli.ts", "typescript");
  const run = fx.node("Function", "run", "src/index.ts", { language: "typescript" });
  const usedFn = fx.node("Function", "usedFn", "src/used.ts", { language: "typescript" });
  const deadFn = fx.node("Function", "deadFn", "src/orphan.ts", { language: "typescript" });
  const cliMain = fx.node("Function", "cliRun", "src/cli.ts", { language: "typescript" });
  fx.contains(index, run);
  fx.contains(used, usedFn);
  fx.contains(orphan, deadFn);
  fx.contains(cli, cliMain);
  fx.edge("IMPORTS", index, used);
  fx.edge("CALLS", run, usedFn);
  // The real TypeScript adapter emits no REFERENCES edges, which caps TS confidence at medium
  // (see insights-hardening-semantics.test.ts). This fixture models an adapter that does emit them.
  fx.edge("REFERENCES", run, usedFn);
  return { fx, byName: { index, used, orphan, cli, run, usedFn, deadFn, cliMain } };
}

function names(list: readonly DeadCodeCandidate[]): string[] {
  return list.map((entry) => entry.qualifiedName);
}

describe("findDeadCode", () => {
  it("reports a zero-usage symbol and file as high-confidence candidates when entries are known", () => {
    const { fx } = tsWorkspace();
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    expect(names(result.candidates)).toContain("deadFn");
    expect(names(result.candidates)).toContain("src/orphan.ts");
    expect(names(result.candidates)).not.toContain("usedFn");
    expect(names(result.candidates)).not.toContain("src/used.ts");
    const dead = result.candidates.find((entry) => entry.qualifiedName === "deadFn");
    expect(dead?.confidence).toBe("high");
    expect(dead?.relativePath).toBe("src/orphan.ts");
    expect(dead?.evidenceIds.length).toBeGreaterThan(0);
  });

  it("does not report package entries (main, bin) or their symbols", () => {
    const { fx } = tsWorkspace();
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    expect(names(result.candidates)).not.toContain("src/index.ts");
    expect(names(result.candidates)).not.toContain("src/cli.ts");
    expect(names(result.candidates)).not.toContain("cliRun");
    expect(result.summary.excluded["package-entry"]).toBeGreaterThan(0);
  });

  it("caps confidence at medium and says why when package entry points are unknown", () => {
    const { fx } = tsWorkspace();
    const result = findDeadCode(fx.build());
    const dead = result.candidates.find((entry) => entry.qualifiedName === "deadFn");
    expect(dead?.confidence).toBe("medium");
    expect(dead?.reasons.join(" ")).toMatch(/entry points are unknown/i);
  });

  it("caps symbols in files reachable from a library entry at medium (possible re-export)", () => {
    const fx = new Fixture();
    const index = fx.file("src/index.ts", "typescript");
    const helper = fx.file("src/helper.ts", "typescript");
    const fn = fx.node("Function", "maybeApi", "src/helper.ts", { language: "typescript" });
    const other = fx.node("Function", "other", "src/index.ts", { language: "typescript" });
    fx.contains(helper, fn);
    fx.contains(index, other);
    fx.edge("IMPORTS", index, helper);
    fx.edge("CALLS", other, other);
    fx.edge("CALLS", other, fx.external("console.log"));
    const result = findDeadCode(fx.build(), {
      manifests: [{ relativePath: "package.json", content: JSON.stringify({ name: "app", main: "src/index.ts" }) }],
    });
    const entry = result.candidates.find((candidate) => candidate.qualifiedName === "maybeApi");
    expect(entry?.confidence).toBe("medium");
    expect(entry?.reasons.join(" ")).toMatch(/re-export/i);
  });

  it.each([
    "CALLS",
    "REFERENCES",
    "INHERITS",
    "IMPLEMENTS",
    "ROUTES_TO",
    "INJECTS",
    "HANDLES",
  ] as const)("any %s edge counts as usage", (kind) => {
    const { fx, byName } = tsWorkspace();
    fx.edge(kind, byName["run"]!, byName["deadFn"]!);
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    expect(names(result.candidates)).not.toContain("deadFn");
    expect(names(result.testOnly)).not.toContain("deadFn");
  });

  it("ignores self-loops (recursion) as usage", () => {
    const { fx, byName } = tsWorkspace();
    fx.edge("CALLS", byName["deadFn"]!, byName["deadFn"]!);
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    expect(names(result.candidates)).toContain("deadFn");
  });

  it("lists test-only usage separately and never as a candidate", () => {
    const { fx, byName } = tsWorkspace();
    const testFile = fx.file("tests/orphan.test.ts", "typescript");
    const testNode = fx.node("Test", "orphan works", "tests/orphan.test.ts", {
      language: "typescript",
    });
    fx.contains(testFile, testNode);
    fx.edge("CALLS", testNode, byName["deadFn"]!);
    fx.edge("IMPORTS", testFile, byName["orphan"]!);
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    expect(names(result.candidates)).not.toContain("deadFn");
    expect(names(result.testOnly)).toContain("deadFn");
    expect(names(result.testOnly)).toContain("src/orphan.ts");
    expect(names(result.candidates)).not.toContain("orphan works");
    expect(names(result.testOnly)).not.toContain("tests/orphan.test.ts");
  });

  it("excludes test nodes, test files, main-like names, dunders and framework-registered handlers", () => {
    const { fx } = tsWorkspace();
    const lib = fx.file("src/lib.ts", "typescript");
    const names1 = ["main", "Main", "__main__", "__str__", "init"];
    for (const name of names1) {
      const node = fx.node("Function", name, "src/lib.ts", { language: "typescript" });
      fx.contains(lib, node);
    }
    const handler = fx.node("Function", "listOrders", "src/lib.ts", { language: "typescript" });
    const endpoint = fx.node("Endpoint", "GET /orders", "src/lib.ts", { language: "typescript" });
    fx.edge("ROUTES_TO", endpoint, handler);
    const registrar = fx.node("Function", "registerOrders", "src/lib.ts", {
      language: "typescript",
    });
    fx.edge("ROUTES_TO", registrar, handler);
    const helperInTest = fx.node("Function", "makeFixture", "tests/helpers.ts", {
      language: "typescript",
    });
    fx.contains(fx.file("tests/helpers.ts", "typescript"), helperInTest);
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    const reported = names(result.candidates);
    for (const name of [...names1, "listOrders", "registerOrders", "makeFixture"]) {
      expect(reported).not.toContain(name);
    }
    expect(result.summary.excluded["entry-name"]).toBeGreaterThanOrEqual(names1.length);
    expect(result.summary.excluded["framework-registered"]).toBeGreaterThan(0);
    expect(result.summary.excluded["test-code"]).toBeGreaterThan(0);
  });

  it("treats a node named in another edge's ambiguity candidates as reached dynamically", () => {
    const { fx, byName } = tsWorkspace();
    const ghost = fx.external("registry[key]");
    fx.edge("CALLS", byName["run"]!, ghost, {
      resolution: "heuristic",
      ambiguityCandidates: ["deadFn"],
    });
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    expect(names(result.candidates)).not.toContain("deadFn");
    expect(result.summary.excluded["dynamic-reference"]).toBeGreaterThan(0);
  });

  it("downgrades a name matching an unresolved call to low confidence", () => {
    const { fx, byName } = tsWorkspace();
    const klass = fx.node("Class", "Svc", "src/orphan.ts", { language: "typescript" });
    const method = fx.node("Method", "Svc.handleEvent", "src/orphan.ts", {
      language: "typescript",
    });
    fx.contains(byName["orphan"]!, klass);
    fx.contains(byName["orphan"]!, method);
    fx.edge("CALLS", byName["run"]!, fx.external("bus.handleEvent"), { resolution: "unresolved" });
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    const entry = result.candidates.find((candidate) => candidate.qualifiedName === "Svc.handleEvent");
    expect(entry?.confidence).toBe("low");
    expect(entry?.reasons.join(" ")).toMatch(/dynamic dispatch/i);
  });

  it("downgrades a method of a type with a base type or interface to low", () => {
    const { fx, byName } = tsWorkspace();
    const base = fx.node("Interface", "IHandler", "src/orphan.ts", { language: "typescript" });
    const impl = fx.node("Class", "Impl", "src/orphan.ts", { language: "typescript" });
    const method = fx.node("Method", "Impl.handle", "src/orphan.ts", { language: "typescript" });
    fx.contains(byName["orphan"]!, base);
    fx.contains(byName["orphan"]!, impl);
    fx.contains(impl, method);
    fx.edge("IMPLEMENTS", impl, base);
    const result = findDeadCode(fx.build(), { manifests: MANIFESTS });
    const entry = result.candidates.find((candidate) => candidate.qualifiedName === "Impl.handle");
    expect(entry?.confidence).toBe("low");
    expect(entry?.reasons.join(" ")).toMatch(/override|interface/i);
  });

  it("applies per-language confidence caps with reasons (python medium, go and rust low)", () => {
    const fx = new Fixture();
    for (const [language, path, name] of [
      ["python", "pkg/a.py", "py_dead"],
      ["go", "pkg/a.go", "goDead"],
      ["rust", "src/a.rs", "rs_dead"],
    ] as const) {
      const file = fx.file(path, language);
      const live = fx.node("Function", `${name}_live`, path, { language });
      const dead = fx.node("Function", name, path, { language });
      fx.contains(file, live);
      fx.contains(file, dead);
      // a call from caller to live proves the language has usage edges
      const caller = fx.node("Function", `${name}_caller`, path, { language });
      fx.contains(file, caller);
      fx.edge("CALLS", caller, live);
    }
    const result = findDeadCode(fx.build());
    const level = (name: string): string | undefined =>
      result.candidates.find((entry) => entry.qualifiedName === name)?.confidence;
    expect(level("py_dead")).toBe("medium");
    expect(level("goDead")).toBe("low");
    expect(level("rs_dead")).toBe("low");
    const go = result.candidates.find((entry) => entry.qualifiedName === "goDead");
    expect(go?.reasons.join(" ")).toMatch(/semantic/i);
  });

  it("caps file candidates at low for a language without IMPORTS edges and says so", () => {
    const fx = new Fixture();
    const file = fx.file("svc/a.py", "python");
    const other = fx.file("svc/b.py", "python");
    const fnA = fx.node("Function", "a_fn", "svc/a.py", { language: "python" });
    const fnB = fx.node("Function", "b_fn", "svc/b.py", { language: "python" });
    fx.contains(file, fnA);
    fx.contains(other, fnB);
    fx.edge("CALLS", fnA, fx.external("print"));
    const result = findDeadCode(fx.build());
    const entry = result.candidates.find((candidate) => candidate.qualifiedName === "svc/b.py");
    expect(entry?.confidence).toBe("low");
    expect(entry?.reasons.join(" ")).toMatch(/no IMPORTS edges/i);
    const row = result.coverage.find((coverage) => coverage.language === "python");
    expect(row?.hasImportEdges).toBe(false);
  });

  it("does not evaluate a language that has no usage edges at all", () => {
    const fx = new Fixture();
    const file = fx.file("src/lib.rs", "rust");
    fx.contains(file, fx.node("Function", "lonely", "src/lib.rs", { language: "rust" }));
    const result = findDeadCode(fx.build());
    expect(result.candidates).toHaveLength(0);
    const row = result.coverage.find((coverage) => coverage.language === "rust");
    expect(row?.evaluated).toBe(false);
    expect(row?.note).toMatch(/no usage edges/i);
  });

  it("caps C# at low unless the project is a known executable", () => {
    const fx = new Fixture();
    const file = fx.file("src/App/Service.cs", "csharp");
    const live = fx.node("Class", "App.Live", "src/App/Service.cs", { language: "csharp" });
    const dead = fx.node("Class", "App.Unused", "src/App/Service.cs", { language: "csharp" });
    fx.contains(file, live);
    fx.contains(file, dead);
    fx.edge("CALLS", live, fx.external("System.Console.WriteLine"));
    // The real Roslyn adapter emits no REFERENCES edges, which caps C# confidence at medium
    // (see insights-dead-code-r10-r15.test.ts). This fixture models a graph that does emit them.
    fx.edge("REFERENCES", live, fx.external("System.Console"));
    const library = findDeadCode(fx.build(), {
      manifests: [
        {
          relativePath: "src/App/App.csproj",
          content: '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Library</OutputType></PropertyGroup></Project>',
        },
      ],
    });
    expect(library.candidates.find((entry) => entry.qualifiedName === "App.Unused")?.confidence).toBe("low");
    const exe = findDeadCode(fx.build(), {
      manifests: [
        {
          relativePath: "src/App/App.csproj",
          content: '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>',
        },
      ],
    });
    expect(exe.candidates.find((entry) => entry.qualifiedName === "App.Unused")?.confidence).toBe("high");
  });

  it("matches package.json exports patterns and script file references as entries", () => {
    const fx = new Fixture();
    const feature = fx.file("src/features/a.ts", "typescript");
    fx.file("scripts/build.mjs", "javascript");
    const stray = fx.file("src/stray.ts", "typescript");
    const fa = fx.node("Function", "featureA", "src/features/a.ts", { language: "typescript" });
    fx.contains(feature, fa);
    fx.contains(stray, fx.node("Function", "strayFn", "src/stray.ts", { language: "typescript" }));
    fx.edge("CALLS", fa, fx.external("x.y"));
    const result = findDeadCode(fx.build(), {
      manifests: [
        {
          relativePath: "package.json",
          content: JSON.stringify({
            name: "p",
            exports: { "./features/*": "./src/features/*.ts" },
            scripts: { build: "node scripts/build.mjs --flag" },
          }),
        },
      ],
    });
    const reported = names(result.candidates);
    expect(reported).not.toContain("src/features/a.ts");
    expect(reported).not.toContain("scripts/build.mjs");
    expect(reported).toContain("src/stray.ts");
    expect(result.entryPoints.public).toContain("src/features/a.ts");
    expect(result.entryPoints.scripts).toContain("scripts/build.mjs");
  });

  it("reports package entries that match no file in the graph", () => {
    const { fx } = tsWorkspace();
    const result = findDeadCode(fx.build(), {
      manifests: [
        { relativePath: "package.json", content: JSON.stringify({ name: "p", main: "dist/missing.js" }) },
      ],
    });
    expect(result.entryPoints.unmatched.map((entry) => entry.entry)).toContain("dist/missing.js");
    const dead = result.candidates.find((entry) => entry.qualifiedName === "deadFn");
    expect(dead?.confidence).not.toBe("high");
  });

  it("maps dist output entries back to src (heuristic) and marks the match", () => {
    const { fx } = tsWorkspace();
    const result = findDeadCode(fx.build(), {
      manifests: [
        { relativePath: "package.json", content: JSON.stringify({ name: "p", main: "dist/index.js" }) },
      ],
    });
    expect(result.entryPoints.public).toContain("src/index.ts");
  });

  it("filters by minConfidence and kinds", () => {
    const { fx } = tsWorkspace();
    const snapshot = fx.build();
    const strict = findDeadCode(snapshot, { manifests: MANIFESTS, minConfidence: "high" });
    expect(strict.candidates.every((entry) => entry.confidence === "high")).toBe(true);
    const symbolsOnly = findDeadCode(snapshot, { manifests: MANIFESTS, includeFiles: false });
    expect(symbolsOnly.candidates.every((entry) => entry.kind !== "File")).toBe(true);
    const filesOnly = findDeadCode(snapshot, { manifests: MANIFESTS, includeSymbols: false });
    expect(filesOnly.candidates.every((entry) => entry.kind === "File")).toBe(true);
  });

  it("is deterministic regardless of node and edge order", () => {
    const first = findDeadCode(tsWorkspace().fx.build(false), { manifests: MANIFESTS });
    const second = findDeadCode(tsWorkspace().fx.build(true), { manifests: MANIFESTS });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("truncates to maxResults with flags and applies the hard ceiling", () => {
    const fx = new Fixture();
    const file = fx.file("src/many.ts", "typescript");
    const anchor = fx.node("Function", "anchor", "src/many.ts", { language: "typescript" });
    fx.contains(file, anchor);
    fx.edge("CALLS", anchor, fx.external("x.y"));
    for (let i = 0; i < 12; i += 1) {
      fx.contains(
        file,
        fx.node("Function", `dead${String(i).padStart(2, "0")}`, "src/many.ts", {
          language: "typescript",
        }),
      );
    }
    const result = findDeadCode(fx.build(), { maxResults: 5, includeFiles: false });
    expect(result.candidates).toHaveLength(5);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toContain("maxResults");
    expect(result.limits.maxResults).toBe(5);
    expect(result.summary.candidateCount).toBeGreaterThan(5);
    expect(() => findDeadCode(fx.build(), { maxResults: 100000 })).toThrow(GraphRepositoryError);
  });

  it("rejects unknown options and non-ready snapshots", () => {
    const { fx } = tsWorkspace();
    expect(() => findDeadCode(fx.build(), { bogus: true } as never)).toThrow(GraphRepositoryError);
    const building = { ...fx.build(), meta: { ...fx.build().meta, state: "building" as const } };
    expect(() => findDeadCode(building)).toThrow(/ready or partial/);
  });
});
