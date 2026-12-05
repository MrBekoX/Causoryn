import { describe, expect, it } from "vitest";

import * as graphIndex from "../src/index.js";
import type {
  DeadCodeLanguageCoverage,
  DependencyFinding,
  RefactorTarget,
  RefactorTargetStatus,
  RenameConflict,
  RenameFileGroup,
  SafeDeleteImpactSummary,
  UnlocatedReference,
  UnmatchedEntry,
} from "../src/index.js";
import { findDeadCode } from "../src/insights-dead-code.js";
import { analyzeDependencyUsage } from "../src/insights-dependencies.js";
import { isValidIdentifier } from "../src/insights-language-rules.js";
import { isTestPath, ownerPrefix } from "../src/insights-graph-shared.js";
import { previewRename, previewSafeDelete } from "../src/insights-refactor-preview.js";
import { Fixture, permuted } from "./insights-graph-fixtures.js";

/** Fix round 1: correctness findings C1-C8, SEC-4/10/11, CC-3/4/7 and raw-array determinism (C4). */

const MAIN_MANIFEST = [{ relativePath: "package.json", content: JSON.stringify({ name: "app", main: "src/index.ts" }) }];
const BIN_MANIFEST = [{ relativePath: "package.json", content: JSON.stringify({ name: "cli", bin: { cli: "src/cli.ts" } }) }];

/** index imports util; util declares an interface nobody calls. `withReferences` models an adapter that emits REFERENCES. */
function tsApp(withReferences: boolean): Fixture {
  const fx = new Fixture();
  const index = fx.file("src/index.ts", "typescript");
  const util = fx.file("src/util.ts", "typescript");
  const lonely = fx.file("src/lonely.ts", "typescript");
  const run = fx.node("Function", "run", "src/index.ts", { language: "typescript" });
  const helper = fx.node("Function", "helper", "src/util.ts", { language: "typescript" });
  const options = fx.node("Interface", "Options", "src/util.ts", { language: "typescript" });
  const neverUsed = fx.node("Function", "neverUsed", "src/lonely.ts", { language: "typescript" });
  fx.contains(index, run);
  fx.contains(util, helper);
  fx.contains(util, options);
  fx.contains(lonely, neverUsed);
  fx.edge("IMPORTS", index, util);
  fx.edge("CALLS", run, helper);
  if (withReferences) fx.edge("REFERENCES", run, helper);
  return fx;
}

function candidate(result: ReturnType<typeof findDeadCode>, name: string) {
  return result.candidates.find((entry) => entry.qualifiedName === name);
}

describe("findDeadCode - TypeScript reference blindness (C1)", () => {
  it("caps TS/JS at medium when the graph holds no REFERENCES edges, and says so in the reason and coverage", () => {
    const result = findDeadCode(tsApp(false).build(), { manifests: MAIN_MANIFEST });
    const entry = candidate(result, "neverUsed");
    expect(entry?.confidence).toBe("medium");
    expect(entry?.reasons.join(" ")).toMatch(/type, JSX and value references are not represented as graph edges/i);
    const row = result.coverage.find((coverage) => coverage.language === "typescript");
    expect(row?.maxConfidence).toBe("medium");
    expect(row?.note).toMatch(/type, JSX and value references/i);
  });

  it("keeps high for an unimported file once the graph does hold REFERENCES edges", () => {
    const result = findDeadCode(tsApp(true).build(), { manifests: MAIN_MANIFEST });
    expect(candidate(result, "neverUsed")?.confidence).toBe("high");
    const row = result.coverage.find((coverage) => coverage.language === "typescript");
    expect(row?.maxConfidence).toBe("high");
  });

  it("caps a symbol at medium when its declaring file is imported by another file", () => {
    const result = findDeadCode(tsApp(true).build(), { manifests: MAIN_MANIFEST });
    const entry = candidate(result, "Options");
    expect(entry?.confidence).toBe("medium");
    expect(entry?.reasons.join(" ")).toMatch(/incoming IMPORTS/i);
  });

  it("follows bin entries for the re-export / named-import cap, not only main/exports", () => {
    const fx = new Fixture();
    const cli = fx.file("src/cli.ts", "typescript");
    const helperFile = fx.file("src/helper.ts", "typescript");
    const main = fx.node("Function", "cliMain", "src/cli.ts", { language: "typescript" });
    const used = fx.node("Function", "usedHelper", "src/helper.ts", { language: "typescript" });
    const viaType = fx.node("Interface", "Options", "src/helper.ts", { language: "typescript" });
    fx.contains(cli, main);
    fx.contains(helperFile, used);
    fx.contains(helperFile, viaType);
    fx.edge("IMPORTS", cli, helperFile);
    fx.edge("CALLS", main, used);
    fx.edge("REFERENCES", main, used);
    const result = findDeadCode(fx.build(), { manifests: BIN_MANIFEST });
    const entry = candidate(result, "Options");
    expect(entry?.confidence).toBe("medium");
    expect(entry?.reasons.join(" ")).toMatch(/package entry/i);
  });

  it("follows npm script targets for the closure as well", () => {
    const fx = new Fixture();
    const script = fx.file("scripts/build.mjs", "javascript");
    const helperFile = fx.file("scripts/helper.mjs", "javascript");
    const fn = fx.node("Function", "run", "scripts/helper.mjs", { language: "javascript" });
    const used = fx.node("Function", "other", "scripts/helper.mjs", { language: "javascript" });
    const caller = fx.node("Function", "go", "scripts/build.mjs", { language: "javascript" });
    fx.contains(helperFile, fn);
    fx.contains(helperFile, used);
    fx.contains(script, caller);
    fx.edge("IMPORTS", script, helperFile);
    fx.edge("CALLS", caller, used);
    fx.edge("REFERENCES", caller, used);
    const manifests = [{ relativePath: "package.json", content: JSON.stringify({ name: "p", scripts: { build: "node scripts/build.mjs" } }) }];
    const entry = candidate(findDeadCode(fx.build(), { manifests }), "run");
    expect(entry?.confidence).toBe("medium");
  });
});

describe("path and name helpers (C6, SEC-11, CC-4, C7)", () => {
  it("does not mistake ordinary production files for tests", () => {
    for (const path of ["src/Latest.cs", "src/Contest.cs", "src/Greatest.cs", "src/Attest.cs", "src/spec/openapi.ts", "src/e2e/runner.ts"]) {
      expect(isTestPath(path), path).toBe(false);
    }
    for (const path of ["src/FooTests.cs", "src/FooTest.cs", "tests/a.ts", "src/a.test.ts", "src/a.spec.tsx", "pkg/test_a.py", "Foo.Tests/Bar.cs", "src/Tests.cs"]) {
      expect(isTestPath(path), path).toBe(true);
    }
  });

  it("derives the owner prefix with literal separators only", () => {
    expect(ownerPrefix("fooBar")).toBeUndefined();
    expect(ownerPrefix("Owner.member")).toBe("Owner");
    expect(ownerPrefix("ns::Type::member")).toBe("ns::Type");
    expect(ownerPrefix("a:b")).toBeUndefined();
    expect(ownerPrefix(".x")).toBeUndefined();
  });

  it("validates identifiers per language and rejects reserved words", () => {
    expect(isValidIdentifier("typescript", "class")).toBe(false);
    expect(isValidIdentifier("typescript", "$store")).toBe(true);
    expect(isValidIdentifier("typescript", "x$$y")).toBe(true);
    expect(isValidIdentifier("python", "lambda")).toBe(false);
    expect(isValidIdentifier("python", "$x")).toBe(false);
    expect(isValidIdentifier("go", "func")).toBe(false);
    expect(isValidIdentifier("rust", "match")).toBe(false);
    expect(isValidIdentifier("csharp", "namespace")).toBe(false);
    expect(isValidIdentifier("csharp", "Name")).toBe(true);
    expect(isValidIdentifier(undefined, "fine_name")).toBe(true);
    expect(isValidIdentifier("typescript", "1abc")).toBe(false);
  });
});

describe("analyzeDependencyUsage - ecosystem corrections", () => {
  it("never throws on prototype member names used as Python import names (SEC-4)", () => {
    const fx = new Fixture();
    const file = fx.file("pkg/a.py", "python");
    const names = Object.getOwnPropertyNames(Object.prototype);
    for (const name of names) fx.edge("IMPORTS", file, fx.external(name));
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [{ relativePath: "pyproject.toml", content: '[project]\nname="x"\ndependencies=["requests"]\n' }],
    });
    const unknownNames = result.findings.filter((finding) => finding.kind === "unknown" && finding.ecosystem === "pypi").map((finding) => finding.name);
    for (const name of names) expect(unknownNames, name).toContain(name);
  });

  it("reports an unmapped PyPI distribution as unknown/low, not as a medium unused dependency (C3)", () => {
    const fx = new Fixture();
    const file = fx.file("app/a.py", "python");
    for (const name of ["psycopg2", "multipart", "google"]) fx.edge("IMPORTS", file, fx.external(name));
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [
        {
          relativePath: "pyproject.toml",
          content: '[project]\nname="x"\ndependencies=["psycopg2-binary","python-multipart","protobuf","PyYAML"]\n',
        },
      ],
    });
    const byName = (name: string): DependencyFinding | undefined => result.findings.find((finding) => finding.name === name && finding.manifestPath === "pyproject.toml" && finding.ecosystem === "pypi" && finding.section !== undefined);
    for (const name of ["psycopg2-binary", "python-multipart", "protobuf"]) {
      expect(byName(name)?.kind, name).toBe("unknown");
      expect(byName(name)?.confidence, name).toBe("low");
      expect(byName(name)?.reasons.join(" "), name).toMatch(/import name may differ/i);
    }
    // PyYAML has a documented import name (yaml): its absence is real evidence.
    expect(byName("PyYAML")?.kind).toBe("unused-declared");
    expect(byName("PyYAML")?.confidence).toBe("medium");
  });

  it("counts a bare Node built-in name as use of a declared npm package of that name (C8)", () => {
    const fx = new Fixture();
    const file = fx.file("src/a.ts", "typescript");
    fx.edge("IMPORTS", file, fx.external("events"), { resolution: "heuristic" });
    fx.edge("IMPORTS", file, fx.external("fs"), { resolution: "heuristic" });
    fx.edge("IMPORTS", file, fx.external("node:path"), { resolution: "heuristic" });
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [{ relativePath: "package.json", content: JSON.stringify({ name: "p", dependencies: { events: "1", path: "1" } }) }],
    });
    expect(result.findings.find((finding) => finding.name === "events")).toBeUndefined();
    // `node:path` stays a built-in: the npm `path` polyfill is genuinely unused.
    expect(result.findings.find((finding) => finding.kind === "unused-declared" && finding.name === "path")).toBeDefined();
    expect(result.findings.some((finding) => finding.kind === "undeclared-import" && finding.name === "fs")).toBe(false);
  });

  it("does not report the crate's own name or first-party modules as undeclared Cargo imports (C5)", () => {
    const fx = new Fixture();
    const test = fx.file("tests/it.rs", "rust");
    const main = fx.file("src/main.rs", "rust");
    fx.file("src/utils.rs", "rust");
    fx.edge("IMPORTS", test, fx.external("my_crate::run"));
    fx.edge("IMPORTS", main, fx.external("utils::helper"));
    fx.edge("IMPORTS", main, fx.external("serde::Serialize"));
    fx.edge("IMPORTS", main, fx.external("tokio::main"));
    const result = analyzeDependencyUsage(fx.build(), {
      manifests: [{ relativePath: "Cargo.toml", content: '[package]\nname = "my-crate"\n[dependencies]\nserde = "1"\n' }],
    });
    const undeclared = result.findings.filter((finding) => finding.kind === "undeclared-import").map((finding) => finding.name);
    expect(undeclared).toEqual(["tokio"]);
    expect(result.findings.find((finding) => finding.name === "serde")).toBeUndefined();
  });
});

describe("determinism over raw array order (C4)", () => {
  it("returns byte-identical dependency findings when 120 files import the same package", () => {
    const fx = new Fixture();
    const react = fx.external("react");
    for (let i = 0; i < 120; i += 1) fx.edge("IMPORTS", fx.file(`src/f${String(i).padStart(3, "0")}.ts`, "typescript"), react);
    const snapshot = fx.build();
    const manifests = [{ relativePath: "package.json", content: JSON.stringify({ name: "p" }) }];
    const baseline = JSON.stringify(analyzeDependencyUsage(snapshot, { manifests }));
    expect(JSON.stringify(analyzeDependencyUsage(permuted(snapshot), { manifests }))).toBe(baseline);
    expect(JSON.stringify(analyzeDependencyUsage(permuted(snapshot, "rotate"), { manifests }))).toBe(baseline);
    const finding = analyzeDependencyUsage(snapshot, { manifests }).findings[0];
    expect(finding?.importers[0]).toBe("src/f000.ts");
    expect(finding?.reasons.join(" ")).toContain("120 file(s)");
  });

  it("excludes every node sharing an ambiguity candidate name, not just the first eight", () => {
    const fx = new Fixture();
    const caller = fx.file("src/caller.ts", "typescript");
    const run = fx.node("Function", "run", "src/caller.ts", { language: "typescript" });
    fx.contains(caller, run);
    fx.edge("CALLS", run, fx.external("registry[key]"), { resolution: "heuristic", ambiguityCandidates: ["dup"] });
    for (let i = 0; i < 12; i += 1) {
      const path = `src/d${String(i).padStart(2, "0")}.ts`;
      fx.contains(fx.file(path, "typescript"), fx.node("Function", "dup", path, { language: "typescript" }));
    }
    const snapshot = fx.build();
    const result = findDeadCode(snapshot, { manifests: MAIN_MANIFEST, includeFiles: false });
    expect(result.candidates.filter((entry) => entry.qualifiedName === "dup")).toHaveLength(0);
    expect(result.summary.excluded["dynamic-reference"]).toBe(12);
    const baseline = JSON.stringify(result);
    expect(JSON.stringify(findDeadCode(permuted(snapshot), { manifests: MAIN_MANIFEST, includeFiles: false }))).toBe(baseline);
    expect(JSON.stringify(findDeadCode(permuted(snapshot, "rotate"), { manifests: MAIN_MANIFEST, includeFiles: false }))).toBe(baseline);
  });

  it("returns byte-identical rename and safe-delete previews for permuted raw arrays", () => {
    const fx = new Fixture();
    const lib = fx.file("src/lib.ts", "typescript");
    const target = fx.node("Function", "target", "src/lib.ts", { language: "typescript" });
    fx.contains(lib, target);
    for (let i = 0; i < 30; i += 1) {
      const path = `src/c${String(i).padStart(2, "0")}.ts`;
      const file = fx.file(path, "typescript");
      const caller = fx.node("Function", `caller${String(i)}`, path, { language: "typescript" });
      fx.contains(file, caller);
      fx.edge("CALLS", caller, fx.external(`obj${String(i)}.target`), { resolution: "unresolved", line: i + 1 });
      if (i % 3 === 0) fx.edge("CALLS", caller, target, { line: i + 1 });
      fx.edge("IMPORTS", file, lib);
    }
    const snapshot = fx.build();
    const rename = JSON.stringify(previewRename(snapshot, { symbol: "target", newName: "renamed", maxSites: 12 }));
    expect(JSON.stringify(previewRename(permuted(snapshot), { symbol: "target", newName: "renamed", maxSites: 12 }))).toBe(rename);
    expect(JSON.stringify(previewRename(permuted(snapshot, "rotate"), { symbol: "target", newName: "renamed", maxSites: 12 }))).toBe(rename);
    const del = JSON.stringify(previewSafeDelete(snapshot, { symbol: "target", maxSites: 12 }));
    expect(JSON.stringify(previewSafeDelete(permuted(snapshot), { symbol: "target", maxSites: 12 }))).toBe(del);
  });
});

describe("previewRename - names, conflicts, scaffolding (SEC-10, C7, CC-7)", () => {
  function renameFixture(): Fixture {
    const fx = new Fixture();
    const file = fx.file("src/a.ts", "typescript");
    for (const name of ["oldName", "x$$y", "bar"]) fx.contains(file, fx.node("Function", name, "src/a.ts", { language: "typescript" }));
    return fx;
  }

  it("builds the new qualified name literally when the name contains $ replacement tokens", () => {
    const snapshot = renameFixture().build();
    const conflict = previewRename(snapshot, { symbol: "oldName", newName: "x$$y" });
    expect(conflict.newQualifiedName).toBe("x$$y");
    expect(conflict.conflicts.map((entry) => entry.qualifiedName)).toEqual(["x$$y"]);
    // `$&`, `$'` and `$\`` are not identifier characters (rejected earlier); `$1` and `$$` are legal.
    for (const name of ["a$1b", "$$props", "a$$"]) {
      expect(previewRename(snapshot, { symbol: "oldName", newName: name }).newQualifiedName).toBe(name);
    }
  });

  it("returns a distinct conflicting status that still carries the sites", () => {
    const result = previewRename(renameFixture().build(), { symbol: "oldName", newName: "bar" });
    expect(result.status).toBe("conflicting");
    expect(result.conflicts).toHaveLength(1);
    expect(result.summary.conflicts).toBe(1);
    expect(result.files.length).toBeGreaterThan(0);
  });

  it("rejects reserved words and language-foreign characters as invalid-name", () => {
    const snapshot = renameFixture().build();
    expect(previewRename(snapshot, { symbol: "oldName", newName: "class" }).status).toBe("invalid-name");
    const fx = new Fixture();
    fx.contains(fx.file("pkg/a.py", "python"), fx.node("Function", "old_fn", "pkg/a.py", { language: "python" }));
    const py = fx.build();
    expect(previewRename(py, { symbol: "old_fn", newName: "lambda" }).status).toBe("invalid-name");
    expect(previewRename(py, { symbol: "old_fn", newName: "$x" }).status).toBe("invalid-name");
    expect(previewRename(py, { symbol: "old_fn", newName: "fine_name" }).status).toBe("ok");
  });

  it("reports a clash with a same-named top-level symbol in a file that imports the declaring file", () => {
    const fx = new Fixture();
    const lib = fx.file("src/lib.ts", "typescript");
    const consumer = fx.file("src/consumer.ts", "typescript");
    fx.contains(lib, fx.node("Function", "oldName", "src/lib.ts", { language: "typescript" }));
    fx.contains(consumer, fx.node("Function", "fresh", "src/consumer.ts", { language: "typescript" }));
    fx.edge("IMPORTS", consumer, lib);
    const result = previewRename(fx.build(), { symbol: "oldName", newName: "fresh" });
    expect(result.status).toBe("conflicting");
    expect(result.conflicts.map((entry) => entry.relativePath)).toEqual(["src/consumer.ts"]);
  });

  it("returns independent summary objects per failure result", () => {
    const snapshot = renameFixture().build();
    const first = previewRename(snapshot, { symbol: "nope", newName: "z" });
    const second = previewRename(snapshot, { symbol: "nope", newName: "z" });
    expect(first.summary).not.toBe(second.summary);
    expect(first.summary.byConfidence).not.toBe(second.summary.byConfidence);
    expect(first.candidates).not.toBe(second.candidates);
  });
});

describe("previewSafeDelete - blind spots (C2, SEC-11)", () => {
  it("is unsure, not safe, when the declaring file is imported by another file", () => {
    const result = previewSafeDelete(tsApp(false).build(), { symbol: "Options" });
    expect(result.verdict).toBe("unsure");
    expect(result.reasons.join(" ")).toMatch(/imports? the declaring file|file-level import/i);
    expect(result.summary.possible).toBeGreaterThan(0);
  });

  it("stays safe for a symbol whose declaring file nobody imports", () => {
    const result = previewSafeDelete(tsApp(false).build(), { symbol: "neverUsed" });
    expect(result.verdict).toBe("safe");
  });

  it("treats Python as a weak-evidence language (unsure)", () => {
    const fx = new Fixture();
    fx.contains(fx.file("pkg/a.py", "python"), fx.node("Function", "py_fn", "pkg/a.py", { language: "python" }));
    const result = previewSafeDelete(fx.build(), { symbol: "py_fn" });
    expect(result.verdict).toBe("unsure");
  });

  it("counts a call from Latest.cs as a blocking production usage", () => {
    const fx = new Fixture();
    const util = fx.file("src/Util.cs", "csharp");
    const latest = fx.file("src/Latest.cs", "csharp");
    const helper = fx.node("Method", "Util.Helper", "src/Util.cs", { language: "csharp" });
    const run = fx.node("Method", "Latest.Run", "src/Latest.cs", { language: "csharp" });
    fx.contains(util, helper);
    fx.contains(latest, run);
    fx.edge("CALLS", run, helper);
    const result = previewSafeDelete(fx.build(), { symbol: "Util.Helper" });
    expect(result.verdict).toBe("blocked");
    expect(result.summary.blocking).toBe(1);
    expect(result.summary.testOnly).toBe(0);
  });
});

describe("public surface (CC-3)", () => {
  it("exports the option schemas and every type a result mentions", () => {
    expect(graphIndex.DeadCodeOptionsSchema).toBeDefined();
    expect(graphIndex.DependencyOptionsSchema).toBeDefined();
    expect(graphIndex.RenameOptionsSchema).toBeDefined();
    expect(graphIndex.SafeDeleteOptionsSchema).toBeDefined();
    // Type-level: these imports fail `tsc` when an export is missing.
    const types: {
      a?: RefactorTarget;
      b?: RefactorTargetStatus;
      c?: RenameConflict;
      d?: RenameFileGroup;
      e?: SafeDeleteImpactSummary;
      f?: UnlocatedReference;
      g?: UnmatchedEntry;
      h?: DeadCodeLanguageCoverage;
    } = {};
    expect(types).toEqual({});
  });
});
