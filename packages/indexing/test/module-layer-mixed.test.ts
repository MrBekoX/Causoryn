import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { snapshotCanonicalJson, type GraphNode, type SnapshotGraph } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { IndexService } from "../src/index.js";
import { TEST_INDEXING_ADAPTERS } from "./helpers/default-adapters.js";
import { dependsOnFromFileEdges, moduleLayerOf } from "./helpers/module-layer-view.js";

/**
 * Module/Package layer over a TS + C# + Python + Go + Rust workspace (the same fixtures as
 * `index-service-multilang.test.ts`, each below its own root directory, plus one manifest per
 * language). The layer only reads adapter output and the inventory, so the nodes and CONTAINS
 * edges are asserted whatever toolchain the machine has: a language whose worker is missing
 * is listed at L0 (File nodes only) and still gets its modules and package. DEPENDS_ON edges
 * are checked as a property of the IMPORTS/CALLS edges the workers really produced.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FIXTURES = [
  ["ts", "fixture-ts-orders"],
  ["cs", "fixture-csharp-orders"],
  ["py", "fixture-python-app"],
  ["go", "fixture-go-app"],
  ["rs", "fixture-rust-app"],
] as const;
const FIXED_NOW = "2026-12-05T00:00:00.000Z";
const GO_BINARY = process.env["CAUSORYN_GO_BINARY"]?.trim() || "go";

function copyTree(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const source = path.join(srcDir, entry.name);
    const target = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else if (entry.isFile()) copyFileSync(source, target);
  }
}

function makeMixedRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "causoryn-modlayer-mixed-"));
  for (const [sub, fixture] of FIXTURES) copyTree(path.join(REPO_ROOT, "examples", fixture), path.join(root, sub));
  writeFileSync(path.join(root, "ts", "package.json"), '{"name":"mixed-ts"}\n', "utf8");
  writeFileSync(
    path.join(root, "cs", "Orders.csproj"),
    '<Project Sdk="Microsoft.NET.Sdk.Web">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n',
    "utf8",
  );
  writeFileSync(path.join(root, "py", "pyproject.toml"), '[project]\nname = "mixed-py"\n', "utf8");
  writeFileSync(path.join(root, "rs", "Cargo.toml"), '[package]\nname = "mixed-rs"\nversion = "0.1.0"\n', "utf8");
  return root;
}

function runIndex(root: string, repository: InMemoryGraphRepository): Promise<{ snapshot: SnapshotGraph }> {
  return new IndexService({
    workspaceId: "modules-mixed",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository,
    adapters: TEST_INDEXING_ADAPTERS,
    clock: () => FIXED_NOW,
    limits: { maxFiles: 50_000 },
    go: { goBinaryPath: GO_BINARY },
  }).runIndexAsync(root);
}

function pathOf(node: GraphNode): string | undefined {
  const fromAttributes = node.attributes["relativePath"];
  return node.location?.relativePath ?? (typeof fromAttributes === "string" ? fromAttributes : undefined);
}

function dirOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  return slash < 0 ? "." : relativePath.slice(0, slash);
}

const pythonAvailable = spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!pythonAvailable) {
  console.error(
    "[module-layer-mixed] python not found: the Python-only dependency test is skipped (reported as not run)",
  );
}

/**
 * Python resolves `from services.x import y` against the workspace root, so the fixture only
 * links its modules when it IS the workspace; below `py/` (the mixed layout) its imports stay
 * unresolved and add no module dependency. This is the real-worker dependency case.
 */
describe.skipIf(!pythonAvailable)("module layer — Python workspace (real worker)", () => {
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "causoryn-modlayer-py-"));
    copyTree(path.join(REPO_ROOT, "examples", "fixture-python-app"), root);
  });
  afterAll(() => {
    if (root !== "") rmSync(root, { recursive: true, force: true });
  });

  it("folds the worker's cross-module imports into verified or heuristic DEPENDS_ON edges", async () => {
    const { snapshot } = await runIndex(root, new InMemoryGraphRepository());
    const layer = moduleLayerOf(snapshot);
    expect(layer.modules).toEqual([".", "repositories", "services"]);
    expect(layer.dependsOn).toEqual(dependsOnFromFileEdges(snapshot));
    const names = layer.dependsOn.map((line) => line.replace(/ \S+$/u, ""));
    expect(names).toEqual(expect.arrayContaining([". -> services", "services -> repositories"]));
    for (const line of layer.dependsOn) expect(line).not.toMatch(/ unresolved$/u);
  }, 120_000);
});

describe("module layer — mixed-language workspace", () => {
  let root = "";
  let snapshot: SnapshotGraph;
  let secondCanonical = "";

  beforeAll(async () => {
    root = makeMixedRoot();
    const first = await runIndex(root, new InMemoryGraphRepository());
    snapshot = first.snapshot;
    const second = await runIndex(root, new InMemoryGraphRepository());
    secondCanonical = snapshotCanonicalJson(second.snapshot);
  }, 600_000);

  afterAll(() => {
    if (root !== "") rmSync(root, { recursive: true, force: true });
  });

  it("makes one package per language root and names it from its manifest", () => {
    const layer = moduleLayerOf(snapshot);
    expect(layer.packages).toEqual(["cs", "go", "py", "rs", "ts"]);
    const goModule = /^module\s+(\S+)/m.exec(readFileSync(path.join(root, "go", "go.mod"), "utf8"))?.[1];
    const names = Object.fromEntries(
      snapshot.nodes
        .filter((n) => n.kind === "Package")
        .map((n) => [n.qualifiedName, [n.attributes["name"], n.attributes["ecosystems"]]]),
    );
    expect(names).toEqual({
      cs: ["Orders", ["dotnet"]],
      go: [goModule, ["go"]],
      py: ["mixed-py", ["python"]],
      rs: ["mixed-rs", ["cargo"]],
      ts: ["mixed-ts", ["npm"]],
    });
  });

  it("makes a module of every directory that holds source files, whatever the language", () => {
    expect(moduleLayerOf(snapshot).modules).toEqual([
      "cs",
      "cs/Controllers",
      "cs/Repositories",
      "cs/Services",
      "go",
      "go/repositories",
      "go/services",
      "py",
      "py/repositories",
      "py/services",
      "rs",
      "ts/src",
      "ts/src/http",
      "ts/src/repositories",
      "ts/src/routes",
      "ts/src/services",
    ]);
  });

  it("contains every indexed file in exactly one module, and every module in its language package", () => {
    const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));
    const owners = new Map<string, string[]>();
    for (const edge of snapshot.edges) {
      if (edge.kind !== "CONTAINS") continue;
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      if (from?.kind !== "Module" || to?.kind !== "File") continue;
      owners.set(to.qualifiedName, [...(owners.get(to.qualifiedName) ?? []), from.qualifiedName]);
    }
    const files = snapshot.nodes.filter((n) => n.kind === "File");
    expect(files).toHaveLength(18);
    for (const file of files) {
      expect(owners.get(file.qualifiedName), file.qualifiedName).toEqual([dirOf(pathOf(file) ?? "")]);
    }
    for (const node of snapshot.nodes) {
      if (node.kind !== "Module") continue;
      expect(node.attributes["package"], node.qualifiedName).toBe(node.qualifiedName.split("/")[0]);
    }
  });

  it("derives DEPENDS_ON as the weakest label over the real cross-module IMPORTS and CALLS", () => {
    const actual = moduleLayerOf(snapshot).dependsOn;
    expect(actual).toEqual(dependsOnFromFileEdges(snapshot));
    // The TypeScript adapter always runs: its fixture imports across directories.
    expect(actual).toEqual(
      expect.arrayContaining([
        "ts/src -> ts/src/http verified",
        "ts/src/routes -> ts/src/services verified",
        "ts/src/services -> ts/src/repositories verified",
      ]),
    );
    // No dependency crosses language roots.
    for (const line of actual) {
      const parts = /^(\S+) -> (\S+) \S+$/u.exec(line);
      expect(parts, line).not.toBeNull();
      expect((parts?.[1] ?? "").split("/")[0]).toBe((parts?.[2] ?? "").split("/")[0]);
    }
  });

  it("is deterministic: a second independent run is byte-identical", () => {
    expect(secondCanonical).toBe(snapshotCanonicalJson(snapshot));
  });
});
