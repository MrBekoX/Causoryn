import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { snapshotCanonicalJson, type SnapshotGraph } from "@causoryn/domain";
import { InMemoryGraphRepository, derivedDependencyKinds } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { addAdapterGraph } from "../src/graph-assembly.js";
import { IndexService } from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";
import { moduleLayerOf } from "./helpers/module-layer-view.js";

const FIXED_NOW = "2026-12-05T00:00:00.000Z";

// Compile-time guard (checked by tsc, a no-op at run time): a pipeline cannot assemble an adapter
// graph without the module layer collector, so no run can publish a layer-less snapshot under a
// `derive=modules1` fingerprint.
const layerIsRequired: undefined extends Parameters<typeof addAdapterGraph>[6] ? never : true = true;

const EXPECTED_PACKAGES = [".", "tools/pkg"];
const EXPECTED_MODULES = [".", "src/a", "src/b", "tools/pkg/lib"];
const EXPECTED_CONTAINS = [
  "Module:. -> File:top.ts",
  "Module:src/a -> File:src/a/x.ts",
  "Module:src/b -> File:src/b/y.ts",
  "Module:tools/pkg/lib -> File:tools/pkg/lib/t.ts",
  "Package:. -> Module:.",
  "Package:. -> Module:src/a",
  "Package:. -> Module:src/b",
  "Package:tools/pkg -> Module:tools/pkg/lib",
  "Workspace:modules-ws -> Package:.",
  "Workspace:modules-ws -> Package:tools/pkg",
];

describe("module layer — IndexService pipelines (TypeScript workspace)", () => {
  let root: string;
  const adapters = createTestIndexingAdapters();

  const write = (relativePath: string, body: string): void => {
    const target = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body, "utf8");
  };

  const service = (repository: InMemoryGraphRepository): IndexService =>
    new IndexService({
      workspaceId: "modules-ws",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository,
      adapters,
      clock: () => FIXED_NOW,
      limits: { maxFiles: 1000 },
    });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "causoryn-modlayer-"));
    write("package.json", '{"name":"demo-root","version":"1.0.0"}\n');
    write(
      "src/a/x.ts",
      'import { y } from "../b/y";\nexport function x(): number {\n  return y() + 1;\n}\n',
    );
    write("src/b/y.ts", "export function y(): number {\n  return 1;\n}\n");
    write("tools/pkg/package.json", '{"name":"tool"}\n');
    write("tools/pkg/lib/t.ts", "export const t = 1;\n");
    write("top.ts", "export const top = 1;\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function expectLayer(snapshot: SnapshotGraph, dependsOn: readonly string[]): void {
    const layer = moduleLayerOf(snapshot);
    expect(layer.packages).toEqual(EXPECTED_PACKAGES);
    expect(layer.modules).toEqual(EXPECTED_MODULES);
    expect(layer.contains).toEqual(EXPECTED_CONTAINS);
    expect(layer.dependsOn).toEqual(dependsOn);
  }

  it("runIndexAsync publishes Package/Module nodes, CONTAINS and verified DEPENDS_ON with real evidence", async () => {
    const result = await service(new InMemoryGraphRepository()).runIndexAsync(root);
    expect(result.snapshot.meta.state).toBe("ready");
    expectLayer(result.snapshot, ["src/a -> src/b verified"]);

    const evidenceIds = new Set(result.snapshot.evidence.map((e) => e.id));
    const byId = new Map(result.snapshot.nodes.map((n) => [n.id, n]));
    const depends = result.snapshot.edges.filter((e) => e.kind === "DEPENDS_ON");
    expect(depends).toHaveLength(1);
    expect(depends[0]?.evidenceIds.length).toBeGreaterThan(0);
    for (const id of depends[0]?.evidenceIds ?? []) expect(evidenceIds.has(id)).toBe(true);
    // Every derived edge of the layer is backed by evidence that exists in the snapshot.
    for (const edge of result.snapshot.edges) {
      const from = byId.get(edge.from);
      if (from?.kind !== "Package" && from?.kind !== "Module") continue;
      expect(edge.evidenceIds.length).toBeGreaterThan(0);
      for (const id of edge.evidenceIds) expect(evidenceIds.has(id)).toBe(true);
    }

    const pkg = result.snapshot.nodes.find((n) => n.kind === "Package" && n.qualifiedName === "tools/pkg");
    expect(pkg?.language).toBeUndefined();
    // Exact attribute sets: only attributes that describe the directory's structure. Counts that
    // change with every added file or symbol (files, symbols, modules) are not stored, so
    // compare_architecture does not report a Module/Package as changed on every edit; the counts
    // are the CONTAINS edges of the node.
    expect(pkg?.attributes).toEqual({
      directory: "tools/pkg",
      name: "tool",
      manifests: ["tools/pkg/package.json"],
      ecosystems: ["npm"],
      manifestPath: "tools/pkg/package.json",
      parentPackage: ".",
    });
    const moduleNode = result.snapshot.nodes.find((n) => n.kind === "Module" && n.qualifiedName === "src/a");
    expect(moduleNode?.language).toBeUndefined();
    expect(moduleNode?.attributes).toEqual({
      directory: "src/a",
      languages: ["typescript"],
      package: ".",
    });
    for (const node of result.snapshot.nodes) {
      if (node.kind !== "Package" && node.kind !== "Module") continue;
      expect(JSON.stringify(node)).not.toMatch(/[A-Za-z]:[\\/]|\\\\/);
    }
  });

  it("a derived DEPENDS_ON edge lists a derivation record that names the file-level kinds it folds", async () => {
    const result = await service(new InMemoryGraphRepository()).runIndexAsync(root);
    const edge = result.snapshot.edges.find((e) => e.kind === "DEPENDS_ON");
    const records = new Map(result.snapshot.evidence.map((e) => [e.id, e]));
    const derivations = (edge?.evidenceIds ?? [])
      .map((id) => records.get(id))
      .filter((record) => record !== undefined && derivedDependencyKinds(record.kind) !== undefined);
    // Exactly one record, listed first, no span (it is bookkeeping, not source evidence).
    expect(derivations).toHaveLength(1);
    expect(edge?.evidenceIds[0]).toBe(derivations[0]?.id);
    // x.ts imports y.ts and calls y(): both file-level kinds are folded into the one edge.
    expect(derivedDependencyKinds(derivations[0]?.kind ?? "")).toEqual(["CALLS", "IMPORTS"]);
    expect(derivations[0]?.span).toBeUndefined();
    // The remaining ids are the underlying source evidence (spans of the real IMPORTS edge).
    const underlying = (edge?.evidenceIds ?? []).slice(1).map((id) => records.get(id));
    expect(underlying.length).toBeGreaterThan(0);
    expect(underlying.every((record) => record?.span !== undefined)).toBe(true);
  });

  it("adding a symbol or a file inside a module leaves the Module and Package nodes unchanged", async () => {
    const nodesOf = (snapshot: SnapshotGraph): string[] =>
      snapshot.nodes
        .filter((n) => n.kind === "Module" || n.kind === "Package")
        .map((n) => JSON.stringify(n))
        .sort();
    const before = nodesOf((await service(new InMemoryGraphRepository()).runIndexAsync(root)).snapshot);
    write(
      "src/a/x.ts",
      'import { y } from "../b/y";\nexport function x(): number {\n  return y() + 1;\n}\nexport function extra(): number {\n  return 2;\n}\n',
    );
    write("src/a/more.ts", "export const more = 1;\n");
    const after = nodesOf((await service(new InMemoryGraphRepository()).runIndexAsync(root)).snapshot);
    expect(after).toEqual(before);
  });

  it("modules without an enclosing package hang from the Workspace node", async () => {
    rmSync(path.join(root, "package.json"));
    rmSync(path.join(root, "tools", "pkg", "package.json"));
    const result = await service(new InMemoryGraphRepository()).runIndexAsync(root);
    const layer = moduleLayerOf(result.snapshot);
    expect(layer.packages).toEqual([]);
    expect(layer.modules).toEqual(EXPECTED_MODULES);
    expect(layer.contains).toEqual([
      "Module:. -> File:top.ts",
      "Module:src/a -> File:src/a/x.ts",
      "Module:src/b -> File:src/b/y.ts",
      "Module:tools/pkg/lib -> File:tools/pkg/lib/t.ts",
      "Workspace:modules-ws -> Module:.",
      "Workspace:modules-ws -> Module:src/a",
      "Workspace:modules-ws -> Module:src/b",
      "Workspace:modules-ws -> Module:tools/pkg/lib",
    ]);
    const unowned = result.snapshot.nodes.find((n) => n.kind === "Module" && n.qualifiedName === "src/a");
    expect(unowned?.attributes["package"]).toBeUndefined();
  });

  it("the synchronous runIndex derives the same layer", () => {
    const result = service(new InMemoryGraphRepository()).runIndex(root);
    expectLayer(result.snapshot, ["src/a -> src/b verified"]);
  });

  it("is deterministic: two independent runs publish byte-identical layers", async () => {
    const first = await service(new InMemoryGraphRepository()).runIndexAsync(root);
    const second = await service(new InMemoryGraphRepository()).runIndexAsync(root);
    expect(snapshotCanonicalJson(second.snapshot)).toBe(snapshotCanonicalJson(first.snapshot));
    expect(moduleLayerOf(second.snapshot)).toEqual(moduleLayerOf(first.snapshot));
  });

  it("runIncrementalIndexAsync follows file edits: a removed import removes the dependency, a new one adds it", async () => {
    const repository = new InMemoryGraphRepository();
    const svc = service(repository);
    await svc.runIndexAsync(root);

    write("src/a/x.ts", "export function x(): number {\n  return 1;\n}\n");
    const removed = await svc.runIncrementalIndexAsync(root, ["src/a/x.ts"]);
    expect(removed.published).toBe(true);
    expectLayer(removed.snapshot, []);

    write(
      "src/a/x.ts",
      'import { t } from "../../tools/pkg/lib/t";\nexport function x(): number {\n  return t;\n}\n',
    );
    const added = await svc.runIncrementalIndexAsync(root, ["src/a/x.ts"]);
    expect(added.published).toBe(true);
    expectLayer(added.snapshot, ["src/a -> tools/pkg/lib verified"]);
  });

  it("runIncrementalIndex (sync) follows file edits as well", async () => {
    const repository = new InMemoryGraphRepository();
    const svc = service(repository);
    await svc.runIndexAsync(root);
    write("src/a/x.ts", "export function x(): number {\n  return 1;\n}\n");
    const removed = svc.runIncrementalIndex(root, ["src/a/x.ts"]);
    expect(removed.published).toBe(true);
    expectLayer(removed.snapshot, []);
  });

  it("a manifest added later is an index-relevant change: the no-change shortcut must not skip it", async () => {
    const repository = new InMemoryGraphRepository();
    const svc = service(repository);
    const first = await svc.runIndexAsync(root);
    expect(moduleLayerOf(first.snapshot).packages).toEqual(EXPECTED_PACKAGES);

    write("src/a/pyproject.toml", '[project]\nname = "late-pkg"\n');
    const later = await svc.runIncrementalIndexAsync(root, ["src/a/pyproject.toml"]);

    expect(later.published).toBe(true);
    expect(later.outcome).toBe("published");
    expect(moduleLayerOf(later.snapshot).packages).toEqual([".", "src/a", "tools/pkg"]);
    const added = later.snapshot.nodes.find((n) => n.kind === "Package" && n.qualifiedName === "src/a");
    expect(added?.attributes).toMatchObject({ name: "late-pkg", ecosystems: ["python"] });
    const owner = later.snapshot.nodes.find((n) => n.kind === "Module" && n.qualifiedName === "src/a");
    expect(owner?.attributes).toMatchObject({ package: "src/a" });
  });

  it("never leaves layer evidence that no edge cites: a package without modules adds no containment record", async () => {
    // A manifest-only directory is a package that owns no module, so nothing cites a containment
    // record for it; such a record would be evidence of nothing.
    write("empty/package.json", '{"name":"nothing-here"}\n');
    const result = await service(new InMemoryGraphRepository()).runIndexAsync(root);
    const cited = new Set(result.snapshot.edges.flatMap((edge) => edge.evidenceIds));
    const layerRecords = result.snapshot.evidence.filter(
      (record) => record.rationale.startsWith("module layer:") || record.rationale.startsWith("package manifest:"),
    );
    expect(layerRecords.length).toBeGreaterThan(0);
    expect(layerRecords.filter((record) => !cited.has(record.id))).toEqual([]);
    const containment = layerRecords.filter((record) => record.rationale.includes("lies under the package root"));
    // Only the two packages that own a module (".", "tools/pkg") have one.
    expect(containment).toHaveLength(2);
    expect(moduleLayerOf(result.snapshot).packages).toContain("empty");
  });

  it("addAdapterGraph requires the layer collector (compile-time guard)", () => {
    expect(layerIsRequired).toBe(true);
  });

  it("an unchanged workspace is still a no-op: the derive segment does not defeat the shortcut", async () => {
    const repository = new InMemoryGraphRepository();
    const svc = service(repository);
    const first = await svc.runIndexAsync(root);
    const again = await svc.runIncrementalIndexAsync(root);
    expect(again.outcome).toBe("unchanged");
    expect(again.snapshotId).toBe(first.snapshotId);
  });
});
