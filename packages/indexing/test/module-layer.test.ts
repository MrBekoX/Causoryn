import {
  createEdge,
  nodeId,
  type EdgeKind,
  type GraphEdge,
  type GraphNode,
  type NodeKind,
  type Resolution,
} from "@causoryn/domain";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_MODULE_LAYER_LIMITS,
  ModuleLayerCollector,
  packageResolver,
  type ModuleLayerLimits,
} from "../src/module-layer.js";
import type { PackageManifest } from "../src/package-manifests.js";

const WS = "ws-modules";

function sym(
  kind: NodeKind,
  qualifiedName: string,
  relativePath: string | undefined,
  language?: string,
): GraphNode {
  return {
    id: nodeId({
      workspaceId: WS,
      kind,
      qualifiedName,
      ...(relativePath === undefined ? {} : { relativePath }),
    }),
    kind,
    qualifiedName,
    ...(language === undefined ? {} : { language }),
    ...(relativePath === undefined
      ? {}
      : {
          location: { relativePath, startLine: 1, endLine: 1, sourceHash: `h:${relativePath}` },
        }),
    attributes: relativePath === undefined ? {} : { relativePath },
  };
}

function file(relativePath: string, language = "typescript"): GraphNode {
  return sym("File", relativePath, relativePath, language);
}

function edge(
  kind: EdgeKind,
  from: GraphNode,
  to: GraphNode,
  resolution: Resolution,
  evidenceIds: readonly string[] = resolution === "verified" ? ["evidence:default"] : [],
): GraphEdge {
  return createEdge({ workspaceId: WS, kind, from: from.id, to: to.id, resolution, evidenceIds });
}

function manifest(relativePath: string, ecosystem: PackageManifest["ecosystem"], name?: string): PackageManifest {
  const slash = relativePath.lastIndexOf("/");
  return {
    relativePath,
    directory: slash < 0 ? "." : relativePath.slice(0, slash),
    ecosystem,
    contentHash: `hash:${relativePath}`,
    ...(name === undefined ? {} : { name }),
  };
}

function run(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  manifests: readonly PackageManifest[] = [],
  limits?: Partial<ModuleLayerLimits>,
) {
  const collector = new ModuleLayerCollector(limits);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) {
    collector.observeNode(node);
    if (node.kind === "File" && node.location !== undefined) {
      collector.observeInventoryEvidence(node.id, `evidence:inventory:${node.location.relativePath}`);
    }
  }
  for (const item of edges) {
    const from = byId.get(item.from);
    const to = byId.get(item.to);
    if (from === undefined || to === undefined) throw new Error("fixture edge endpoint missing");
    collector.observeEdge(item, from, to);
  }
  return collector.derive(manifests);
}

describe("ModuleLayerCollector — modules", () => {
  it("makes a module of every directory that directly contains an indexed file, for every language", () => {
    const layer = run(
      [
        file("top.ts"),
        file("src/x.ts"),
        file("src/deep/y.py", "python"),
        file("src/deep/z.py", "python"),
        file("tools/g.go", "go"),
        file("svc/Program.cs", "csharp"),
        file("crate/main.rs", "rust"),
        sym("Function", "x", "src/x.ts", "typescript"),
        sym("Function", "y", "src/deep/y.py", "python"),
        sym("Class", "Y", "src/deep/y.py", "python"),
      ],
      [],
    );
    expect(layer.modules.map((m) => m.directory)).toEqual([
      ".",
      "crate",
      "src",
      "src/deep",
      "svc",
      "tools",
    ]);
    const deep = layer.modules.find((m) => m.directory === "src/deep");
    expect(deep).toMatchObject({ fileCount: 2, languages: ["python"] });
    expect(deep?.files.map((f) => f.relativePath)).toEqual(["src/deep/y.py", "src/deep/z.py"]);
    expect(deep?.files[0]?.evidenceId).toBe("evidence:inventory:src/deep/y.py");
    expect(layer.modules.find((m) => m.directory === ".")).toMatchObject({
      fileCount: 1,
      languages: ["typescript"],
    });
    expect(layer.modules.every((m) => m.package === undefined)).toBe(true);
    expect(layer.packages).toEqual([]);
    expect(layer.truncated).toBe(false);
  });

  it("does not make a module of a directory that only contains other directories", () => {
    const layer = run([file("a/b/c.ts")], []);
    expect(layer.modules.map((m) => m.directory)).toEqual(["a/b"]);
  });
});

describe("ModuleLayerCollector — packages", () => {
  it("assigns each module to the nearest enclosing package; a nested package owns its subtree", () => {
    const layer = run(
      [
        file("main.ts"),
        file("tools/t.ts"),
        file("packages/a/src/a.ts"),
        file("packages/a/sub/pkg/s.go", "go"),
        file("packages/b/b.ts"),
      ],
      [],
      [
        manifest("package.json", "npm", "root"),
        manifest("packages/a/package.json", "npm", "pkg-a"),
        manifest("packages/a/sub/go.mod", "go", "example.com/sub"),
      ],
    );
    const owner = Object.fromEntries(layer.modules.map((m) => [m.directory, m.package]));
    expect(owner).toEqual({
      ".": ".",
      tools: ".",
      "packages/a/src": "packages/a",
      "packages/a/sub/pkg": "packages/a/sub",
      "packages/b": ".",
    });
    expect(layer.packages.map((p) => [p.directory, p.parentPackage, p.name])).toEqual([
      [".", undefined, "root"],
      ["packages/a", ".", "pkg-a"],
      ["packages/a/sub", "packages/a", "example.com/sub"],
    ]);
  });

  it("merges several manifests of one directory into one package with sorted lists", () => {
    const layer = run(
      [file("tools/t.py", "python")],
      [],
      [
        manifest("tools/pyproject.toml", "python", "tools-py"),
        manifest("tools/package.json", "npm", "tools-js"),
      ],
    );
    expect(layer.packages).toHaveLength(1);
    expect(layer.packages[0]).toMatchObject({
      directory: "tools",
      manifests: ["tools/package.json", "tools/pyproject.toml"],
      ecosystems: ["npm", "python"],
      name: "tools-js",
      manifestPath: "tools/package.json",
      manifestHash: "hash:tools/package.json",
    });
  });

  it("groups thousands of manifests of one directory in linear time and bounds the stored list", () => {
    const manyManifests = Array.from({ length: 30_000 }, (_, index) =>
      manifest(`app/p${String(index).padStart(5, "0")}.csproj`, "dotnet"),
    );
    const started = Date.now();
    const layer = run([file("app/main.cs", "csharp")], [], manyManifests);
    // About 0.04 s here; the budget leaves a loaded machine plenty of room (a quadratic grouping
    // needs seconds).
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(layer.packages).toHaveLength(1);
    const pkg = layer.packages[0];
    // The first 20 manifest paths in byte order, then the count of the rest.
    expect(pkg?.manifests).toHaveLength(20);
    expect(pkg?.manifests[0]).toBe("app/p00000.csproj");
    expect(pkg?.manifests[19]).toBe("app/p00019.csproj");
    expect(pkg?.omittedManifests).toBe(29_980);
    expect(pkg?.ecosystems).toEqual(["dotnet"]);
    expect(layer.warnings.some((w) => w.includes("manifest") && w.includes("29980"))).toBe(true);
    // A bounded list is information loss, not a truncation of the layer itself.
    expect(layer.truncated).toBe(false);
  });

  it("does not announce anything while the manifest list fits the cap", () => {
    const layer = run(
      [file("app/main.cs", "csharp")],
      [],
      [manifest("app/a.csproj", "dotnet"), manifest("app/b.csproj", "dotnet")],
    );
    expect(layer.packages[0]?.manifests).toEqual(["app/a.csproj", "app/b.csproj"]);
    expect(layer.packages[0]?.omittedManifests).toBe(0);
    expect(layer.warnings).toEqual([]);
  });

  it("keeps a manifest root without source files as a package that owns no module", () => {
    const layer = run([file("src/a.ts")], [], [manifest("docs/package.json", "npm")]);
    expect(layer.packages.map((p) => p.directory)).toEqual(["docs"]);
    expect(layer.modules.map((m) => m.package)).toEqual([undefined]);
  });
});

describe("ModuleLayerCollector — dependencies", () => {
  const a = file("src/a/x.ts");
  const a2 = file("src/a/x2.ts");
  const b = file("src/b/y.ts");
  const c = file("src/c/z.ts");
  const aFn = sym("Function", "x", "src/a/x.ts", "typescript");
  const bFn = sym("Function", "y", "src/b/y.ts", "typescript");
  const external = sym("UnknownExternal", "lodash", undefined);
  const nodes = [a, a2, b, c, aFn, bFn, external];

  it("derives Module -> Module edges from cross-module IMPORTS and CALLS only", () => {
    const layer = run(nodes, [
      edge("IMPORTS", a, b, "verified", ["evidence:2"]),
      edge("CALLS", aFn, bFn, "verified", ["evidence:1"]),
      edge("IMPORTS", a, a2, "verified", ["evidence:same-module"]),
      edge("IMPORTS", b, c, "heuristic"),
      edge("INHERITS", c, a, "verified", ["evidence:inherits"]),
      edge("IMPORTS", a, external, "unresolved"),
      edge("CONTAINS", a, aFn, "verified", ["evidence:contains"]),
    ]);
    expect(layer.dependencies.map((d) => [d.from, d.to, d.resolution, d.evidenceIds, d.observedEdges])).toEqual([
      ["src/a", "src/b", "verified", ["evidence:1", "evidence:2"], 2],
      ["src/b", "src/c", "heuristic", [], 1],
    ]);
  });

  it("labels the derived edge with the weakest underlying resolution", () => {
    const labels = (resolutions: readonly Resolution[]): Resolution | undefined => {
      const edges = resolutions.map((resolution, index) =>
        edge(index % 2 === 0 ? "IMPORTS" : "CALLS", index % 2 === 0 ? a : aFn, index % 2 === 0 ? b : bFn, resolution, [
          `evidence:${String(index)}`,
        ]),
      );
      return run(nodes, edges).dependencies[0]?.resolution;
    };
    expect(labels(["verified", "verified", "verified"])).toBe("verified");
    expect(labels(["verified", "heuristic"])).toBe("heuristic");
    expect(labels(["heuristic", "verified", "verified"])).toBe("heuristic");
    expect(labels(["verified", "unresolved"])).toBe("unresolved");
    expect(labels(["heuristic", "unresolved", "verified"])).toBe("unresolved");
  });

  it("caps the evidence ids of a derived edge to the smallest ids and says so", () => {
    const edges = ["e5", "e3", "e1", "e4", "e2"].map((id, index) =>
      edge(index % 2 === 0 ? "IMPORTS" : "CALLS", index % 2 === 0 ? a : aFn, index % 2 === 0 ? b : bFn, "verified", [
        `evidence:${id}`,
      ]),
    );
    const layer = run(nodes, edges, [], { maxEvidenceIdsPerDependency: 3 });
    expect(layer.dependencies[0]?.evidenceIds).toEqual(["evidence:e1", "evidence:e2", "evidence:e3"]);
    expect(layer.dependencies[0]?.evidenceCapped).toBe(true);
    expect(layer.dependencies[0]?.resolution).toBe("verified");
    expect(layer.warnings.some((w) => w.includes("evidence ids") && w.includes("3"))).toBe(true);
    expect(layer.truncated).toBe(false);
    // Within the cap nothing is announced.
    expect(run(nodes, edges.slice(0, 2)).warnings).toEqual([]);
  });

  it("never labels a derived edge verified without evidence", () => {
    const layer = run(nodes, [edge("IMPORTS", a, b, "verified", ["evidence:only"])]);
    expect(layer.dependencies[0]?.resolution).toBe("verified");
    expect(layer.dependencies[0]?.evidenceIds.length).toBeGreaterThan(0);
  });

  it("records the sorted file-level kinds each derived dependency was folded from", () => {
    const layer = run(nodes, [
      edge("IMPORTS", a, b, "verified", ["evidence:1"]),
      edge("CALLS", aFn, bFn, "verified", ["evidence:2"]),
      edge("IMPORTS", b, c, "heuristic"),
      edge("CALLS", c, b, "heuristic"),
    ]);
    expect(layer.dependencies.map((d) => [d.from, d.to, d.kinds])).toEqual([
      ["src/a", "src/b", ["CALLS", "IMPORTS"]],
      ["src/b", "src/c", ["IMPORTS"]],
      ["src/c", "src/b", ["CALLS"]],
    ]);
  });
});

describe("ModuleLayerCollector — determinism", () => {
  it("returns the same layer whatever the order nodes, edges and manifests arrive in", () => {
    const files = [file("src/a/x.ts"), file("src/b/y.ts"), file("lib/z.py", "python"), file("main.ts")];
    const [a, b, z] = files as [GraphNode, GraphNode, GraphNode, GraphNode];
    const edges = [
      edge("IMPORTS", a, b, "verified", ["evidence:b", "evidence:a"]),
      edge("IMPORTS", b, z, "heuristic"),
      edge("CALLS", z, a, "unresolved"),
    ];
    const manifests = [manifest("package.json", "npm", "r"), manifest("lib/pyproject.toml", "python", "l")];
    const forward = run(files, edges, manifests);
    const shuffled = run([...files].reverse(), [...edges].reverse(), [...manifests].reverse());
    expect(JSON.stringify(shuffled)).toBe(JSON.stringify(forward));
    expect(forward.dependencies.map((d) => `${d.from}>${d.to}`)).toEqual([
      "lib>src/a",
      "src/a>src/b",
      "src/b>lib",
    ]);
  });
});

describe("ModuleLayerCollector — caps", () => {
  const dirs = ["m1", "m2", "m3", "m4"];
  const counts: Record<string, number> = { m1: 1, m2: 3, m3: 2, m4: 2 };
  const fileNodes = dirs.flatMap((dir) =>
    Array.from({ length: counts[dir] ?? 0 }, (_, index) => file(`${dir}/f${String(index)}.ts`)),
  );
  const first = (dir: string): GraphNode => {
    const node = fileNodes.find((n) => n.location?.relativePath.startsWith(`${dir}/`));
    if (node === undefined) throw new Error("fixture");
    return node;
  };

  it("keeps the modules with the most files first and announces the truncation last", () => {
    const layer = run(fileNodes, [edge("IMPORTS", first("m1"), first("m2"), "verified", ["evidence:a"])], [], {
      maxModules: 2,
    });
    expect(layer.modules.map((m) => m.directory)).toEqual(["m2", "m3"]);
    expect(layer.dependencies).toEqual([]);
    expect(layer.truncated).toBe(true);
    const last = layer.warnings[layer.warnings.length - 1] ?? "";
    expect(last).toContain("module layer");
    expect(last).toContain("truncated");
    expect(last).toContain("2 module");
  });

  it("keeps the packages that own the most indexed files first", () => {
    const layer = run(
      fileNodes,
      [],
      [
        manifest("m1/package.json", "npm"),
        manifest("m2/package.json", "npm"),
        manifest("m3/package.json", "npm"),
      ],
      { maxPackages: 2 },
    );
    expect(layer.packages.map((p) => p.directory)).toEqual(["m2", "m3"]);
    expect(layer.truncated).toBe(true);
    expect(layer.warnings.some((w) => w.includes("package"))).toBe(true);
    // Modules of the dropped package fall back to no package.
    expect(layer.modules.find((m) => m.directory === "m1")?.package).toBeUndefined();
  });

  it("keeps the strongest derived edges first: resolution, then observed edges, then name", () => {
    const [m1, m2, m3, m4] = ["m1", "m2", "m3", "m4"].map(first) as [GraphNode, GraphNode, GraphNode, GraphNode];
    const edges = [
      edge("IMPORTS", m1, m2, "heuristic"),
      edge("IMPORTS", m2, m3, "verified", ["evidence:1"]),
      edge("IMPORTS", m3, m4, "verified", ["evidence:2"]),
      edge("IMPORTS", m4, m1, "unresolved"),
      edge("CALLS", m3, m4, "verified", ["evidence:3"]),
    ];
    const layer = run(fileNodes, edges, [], { maxDependencies: 2 });
    expect(layer.dependencies.map((d) => `${d.from}>${d.to}`)).toEqual(["m2>m3", "m3>m4"].sort());
    expect(layer.dependencies.map((d) => d.observedEdges).sort()).toEqual([1, 2]);
    expect(layer.truncated).toBe(true);
    expect(layer.warnings[layer.warnings.length - 1]).toContain("2 derived dependency");
  });

  it("exposes the default limits as finite positive integers", () => {
    for (const value of Object.values(DEFAULT_MODULE_LAYER_LIMITS)) {
      expect(Number.isInteger(value) && value > 0).toBe(true);
    }
  });
});

describe("ModuleLayerCollector — deep trees", () => {
  it("resolves the owning package of every directory of a deep tree without re-walking each chain", () => {
    const nodes: GraphNode[] = [];
    for (let chain = 0; chain < 10; chain += 1) {
      let directory = `c${String(chain)}`;
      for (let level = 0; level < 200; level += 1) {
        directory = `${directory}/l${String(level)}`;
        nodes.push(file(`${directory}/f.ts`));
      }
    }
    const started = Date.now();
    const layer = run(nodes, [], [manifest("package.json", "npm"), manifest("c0/l0/package.json", "npm")]);
    // About 0.01 s here (0.15 s without the owner cache); the budget leaves a loaded machine room.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(layer.modules).toHaveLength(2_000);
    const ownerOf = new Map(layer.modules.map((module) => [module.directory, module.package]));
    expect(ownerOf.get("c0/l0")).toBe("c0/l0");
    expect(ownerOf.get("c0/l0/l1/l2/l3")).toBe("c0/l0");
    expect(ownerOf.get("c3/l0/l1/l2")).toBe(".");
    const packages = new Map(layer.packages.map((pkg) => [pkg.directory, pkg.parentPackage]));
    expect(packages.get("c0/l0")).toBe(".");
    expect(packages.get(".")).toBeUndefined();
  });
});

/** A Map that counts how often its keys are asked for: the cost the resolver's memo exists to cut. */
class CountingMap<V> extends Map<string, V> {
  lookups = 0;
  override has(key: string): boolean {
    this.lookups += 1;
    return super.has(key);
  }
}

describe("packageResolver — a deep chain is walked once, not once per directory", () => {
  const DEPTH = 400;
  const chain: string[] = [];
  let directory = "root";
  for (let level = 0; level < DEPTH; level += 1) {
    directory = `${directory}/l${String(level)}`;
    chain.push(directory);
  }
  const distinct = chain.length + 1;

  it("asks the package set about each distinct directory about once, deepest directory first", () => {
    const packages = new CountingMap<true>([[".", true]]);
    const resolve = packageResolver(packages);
    for (const entry of [...chain].reverse()) expect(resolve(entry)).toBe(".");
    // Memoised: one lookup per directory of the chain (+ the root). Without the memo the deepest
    // first order walks the whole chain for each of the DEPTH directories (about DEPTH² / 2).
    expect(packages.lookups).toBeLessThanOrEqual(2 * distinct);
  });

  it("does the same shallowest directory first, and still finds a package in the middle", () => {
    const packages = new CountingMap<true>([
      [".", true],
      ["root/l0/l1/l2", true],
    ]);
    const resolve = packageResolver(packages);
    for (const entry of chain) {
      const expected = entry.split("/").length >= 4 && entry.startsWith("root/l0/l1/l2") ? "root/l0/l1/l2" : ".";
      expect(resolve(entry)).toBe(expected);
    }
    expect(packages.lookups).toBeLessThanOrEqual(2 * distinct);
  });
});

describe("ModuleLayerCollector — blank directory names", () => {
  const BLANK = "　";

  it("leaves out a directory whose name is only whitespace and says so as a truncation", () => {
    const layer = run(
      [file("src/a.ts"), file(`${BLANK}/hidden.ts`), file(`${BLANK}/also.ts`)],
      [],
      [manifest("package.json", "npm"), manifest(`${BLANK}/package.json`, "npm")],
    );
    expect(layer.modules.map((module) => module.directory)).toEqual(["src"]);
    expect(layer.packages.map((pkg) => pkg.directory)).toEqual(["."]);
    expect(layer.warnings).toContain("module layer: 1 directory with a blank name was left out");
    expect(layer.truncated).toBe(true);
  });

  it("does not treat an ordinary or a nested directory with spaces in its name as blank", () => {
    const layer = run([file("a b/c.ts"), file("src/ /d.ts"), file("top.ts")], []);
    expect(layer.modules.map((module) => module.directory)).toEqual([".", "a b", "src/ "]);
    expect(layer.truncated).toBe(false);
  });

  it("is a no-op for a dependency that touches a blank directory", () => {
    const from = file("src/a.ts");
    const to = file(`${BLANK}/b.ts`);
    const layer = run([from, to], [edge("IMPORTS", from, to, "verified")]);
    expect(layer.dependencies).toEqual([]);
    expect(layer.truncated).toBe(true);
  });
});
