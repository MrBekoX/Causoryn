import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import type {
  EdgeKind,
  GraphEdge,
  GraphNode,
  NodeKind,
  SnapshotGraph,
} from "@causoryn/domain";
import {
  findOrphanSuppressions,
  findViolations,
  parseArchitectureBaseline,
  parseArchitecturePolicy,
  type ArchitectureBaseline,
  type ArchitecturePolicy,
  type ForbiddenDependencyRule,
  type GuardFinding,
} from "@causoryn/graph";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const RULES_PATH = path.join(REPO_ROOT, ".causoryn", "architecture.rules.yaml");
const BASELINE_PATH = path.join(REPO_ROOT, ".causoryn", "architecture.baseline.yaml");
const ADR_014_PATH = path.join(
  REPO_ROOT,
  "docs",
  "adr",
  "ADR-014-ts-native-onion-architecture.md",
);
const GITIGNORE_PATH = path.join(REPO_ROOT, ".gitignore");

function evaluateArchitectureGuard(
  snapshot: SnapshotGraph,
  policy: ArchitecturePolicy,
  baseline: ArchitectureBaseline,
): {
  readonly findings: readonly GuardFinding[];
  readonly suppressedCount: number;
  readonly unsuppressedCount: number;
} {
  const findings = findViolations(snapshot, policy, baseline);
  const suppressedCount = findings.filter((finding) => finding.suppressed).length;
  return {
    findings,
    suppressedCount,
    unsuppressedCount: findings.length - suppressedCount,
  };
}

function makeNode(
  id: string,
  kind: NodeKind,
  relativePath: string,
  qualifiedName = relativePath,
): GraphNode {
  return {
    id,
    kind,
    qualifiedName,
    location: {
      relativePath,
      startLine: 1,
      endLine: 1,
      sourceHash: `sha256:${id}`,
    },
    attributes: {},
  };
}

function makeEdge(
  id: string,
  from: string,
  to: string,
  kind: EdgeKind = "IMPORTS",
): GraphEdge {
  return {
    id,
    from,
    to,
    kind,
    resolution: "verified",
    evidenceIds: [`ev-${id}`],
  };
}

function makeSnapshot(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
): SnapshotGraph {
  return {
    meta: {
      id: "snapshot:repo-architecture-policy-test",
      workspaceId: "ws-policy-test",
      revision: { id: "rev-1", sequence: 1 },
      configHash: "cfg-policy-test",
      analyzerFingerprint: "fp-policy-test",
      state: "ready",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    nodes: [...nodes],
    edges: [...edges],
    evidence: [],
  };
}

/**
 * The repository's real module graph: one Module node per production source file under
 * packages/<name>/src and adapters/<name>/src, and one IMPORTS edge per static import, re-export,
 * side-effect import or dynamic import whose specifier resolves to another such file (relative
 * paths, and `@causoryn/*` specifiers through each package.json `exports` map). Type-only imports
 * count too. Specifiers are read with `ts.preProcessFile`, so imports inside comments are ignored.
 */
function buildRepositoryImportGraph(): {
  readonly snapshot: SnapshotGraph;
  readonly fileCount: number;
  readonly unresolved: readonly string[];
} {
  const toRel = (absolute: string): string => path.relative(REPO_ROOT, absolute).split(path.sep).join("/");
  const packageDirs: string[] = [];
  for (const top of ["packages", "adapters"]) {
    for (const entry of readdirSync(path.join(REPO_ROOT, top), { withFileTypes: true })) {
      const dir = path.join(REPO_ROOT, top, entry.name);
      if (entry.isDirectory() && existsSync(path.join(dir, "src")) && existsSync(path.join(dir, "package.json"))) {
        packageDirs.push(dir);
      }
    }
  }
  const entryPoints = new Map<string, string>();
  for (const dir of packageDirs) {
    const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      name: string;
      exports?: Record<string, string | { default?: string }>;
    };
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      const file = typeof target === "string" ? target : target.default;
      if (typeof file === "string" && file.endsWith(".ts")) {
        entryPoints.set(subpath === "." ? manifest.name : manifest.name + subpath.slice(1), toRel(path.join(dir, file)));
      }
    }
  }
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [full] : [];
    });
  const files = packageDirs.flatMap((dir) => walk(path.join(dir, "src"))).sort();
  const known = new Set(files.map(toRel));
  const nodes = files.map((file) => makeNode(`mod:${toRel(file)}`, "Module", toRel(file)));
  const edges: GraphEdge[] = [];
  const unresolved: string[] = [];
  for (const file of files) {
    const from = toRel(file);
    const info = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
    for (const { fileName: specifier } of info.importedFiles) {
      let target: string | undefined;
      if (specifier.startsWith(".")) {
        const base = path.resolve(path.dirname(file), specifier.replace(/.js$/, ".ts"));
        target = [base, `${base}.ts`, path.join(base, "index.ts")].map(toRel).find((candidate) => known.has(candidate));
      } else if (specifier === "causoryn" || specifier.startsWith("@causoryn/")) {
        target = entryPoints.get(specifier);
      } else {
        continue; // npm packages and Node.js built-ins are outside the module graph
      }
      if (target === undefined || !known.has(target)) {
        unresolved.push(`${from} -> ${specifier}`);
        continue;
      }
      edges.push(makeEdge(`imp:${from}->${target}`, `mod:${from}`, `mod:${target}`));
    }
  }
  return { snapshot: makeSnapshot(nodes, edges), fileCount: files.length, unresolved };
}

describe("repo architecture policy (.causoryn/architecture.{rules,baseline}.yaml)", () => {
  it("permanently locks .causoryn/architecture.baseline.yaml to zero suppressions and preserves all Ring 0–3 boundaries & no-module-cycles with zero orphan suppressions", () => {
    expect(existsSync(RULES_PATH), ".causoryn/architecture.rules.yaml must exist").toBe(true);
    expect(existsSync(BASELINE_PATH), ".causoryn/architecture.baseline.yaml must exist").toBe(true);

    const baselineRaw = readFileSync(BASELINE_PATH, "utf8");
    const policy = parseArchitecturePolicy(readFileSync(RULES_PATH, "utf8"));
    const baseline = parseArchitectureBaseline(baselineRaw);

    expect(policy.version).toBe(1);
    expect(baseline.version).toBe(1);
    expect(baselineRaw).toMatch(/^\s*suppressions:\s*\[\s*\]\s*$/m);

    const noCycles = policy.rules.find((rule) => rule.id === "no-module-cycles");
    expect(noCycles).toBeDefined();
    expect(noCycles?.type).toBe("no-cycles");
    if (noCycles?.type === "no-cycles") {
      expect(noCycles.scope).toBe("modules");
      expect(noCycles.edgeKinds).toEqual(["IMPORTS"]);
    }

    for (const rule of policy.rules) {
      expect(rule.severity).toBe("error");
      expect(rule.description?.trim().length).toBeGreaterThan(0);
      if (rule.type === "forbidden-dependency") {
        expect(rule.to.source, `${rule.id} must not use broad packages/** trap`).not.toBe("packages/**");
      }
    }

    const forbiddenById = new Map<string, ForbiddenDependencyRule>();
    for (const rule of policy.rules) {
      if (rule.type === "forbidden-dependency") {
        forbiddenById.set(rule.id, rule);
      }
    }

    const requiredRingBoundaryRuleIds: readonly string[] = [
      // Ring 0 leaf: packages/domain
      "domain-no-graph",
      "domain-no-workspace",
      "domain-no-indexing",
      "domain-no-storage-sqlite",
      "domain-no-mcp-server",
      "domain-no-contracts",
      "domain-no-preflight",
      "domain-no-verification",
      "domain-no-wiki",
      "domain-no-sidecar-ipc",
      "domain-no-causoryn",
      "domain-no-adapters",
      // Ring 1 pure core packages
      ...["graph", "contracts", "preflight", "verification", "wiki"].flatMap((pkg) => [
        `${pkg}-no-mcp-server`,
        `${pkg}-no-indexing`,
        `${pkg}-no-storage-sqlite`,
        `${pkg}-no-causoryn`,
        `${pkg}-no-adapters`,
      ]),
      // Ring 1 orchestration
      "indexing-no-adapters",
      // Ring 2 storage, workspace, sidecar-ipc, adapters
      "storage-sqlite-no-graph",
      "workspace-no-graph",
      "workspace-no-indexing",
      "workspace-no-mcp-server",
      "workspace-no-storage-sqlite",
      "workspace-no-contracts",
      "workspace-no-preflight",
      "workspace-no-verification",
      "workspace-no-wiki",
      "workspace-no-causoryn",
      "workspace-no-adapters",
      "sidecar-ipc-no-adapters",
      "sidecar-ipc-no-mcp-server",
      "sidecar-ipc-no-graph",
      "sidecar-ipc-no-indexing",
      "sidecar-ipc-no-storage-sqlite",
      "sidecar-ipc-no-domain",
      "sidecar-ipc-no-workspace",
      "sidecar-ipc-no-workspace-security",
      "sidecar-ipc-no-workspace-git",
      "sidecar-ipc-no-workspace-io",
      "sidecar-ipc-no-contracts",
      "sidecar-ipc-no-preflight",
      "sidecar-ipc-no-verification",
      "sidecar-ipc-no-wiki",
      "sidecar-ipc-no-causoryn",
      "adapters-no-indexing",
      "adapters-no-graph",
      "adapters-no-mcp-server",
      "adapters-no-storage-sqlite",
      "adapters-no-contracts",
      "adapters-no-preflight",
      "adapters-no-verification",
      "adapters-no-wiki",
      "adapters-no-causoryn",
      // Ring 1 -> Ring 2: only graph/contracts/indexing -> workspace and indexing -> sidecar-ipc (ADR-014)
      "preflight-no-workspace",
      "verification-no-workspace",
      "wiki-no-workspace",
      "graph-no-sidecar-ipc",
      "contracts-no-sidecar-ipc",
      "preflight-no-sidecar-ipc",
      "verification-no-sidecar-ipc",
      "wiki-no-sidecar-ipc",
      // Ring 3 non-composition vertical slices
      "mcp-server-tools-no-adapters",
    ];

    for (const ruleId of requiredRingBoundaryRuleIds) {
      const rule = forbiddenById.get(ruleId);
      expect(rule, `Required Onion ring boundary rule missing: ${ruleId}`).toBeDefined();
      expect(rule?.severity, `${ruleId} must remain error severity`).toBe("error");
      expect(rule?.edgeKinds, `${ruleId} must enforce IMPORTS`).toEqual(["IMPORTS"]);
    }

    expect(findOrphanSuppressions(policy, baseline)).toEqual([]);
    expect(baseline.suppressions).toEqual([]);
    expect(baseline.suppressions).toHaveLength(0);
  });

  it("catches forbidden outward/cross-ring edges, Wave-1 Onion violations, and module cycles on synthetic graphs", () => {
    const policy = parseArchitecturePolicy(readFileSync(RULES_PATH, "utf8"));
    const baseline = parseArchitectureBaseline(readFileSync(BASELINE_PATH, "utf8"));
    const snap = makeSnapshot(
      [
        makeNode("f-domain", "File", "packages/domain/src/ids.ts"),
        makeNode("f-graph", "File", "packages/graph/src/guard.ts"),
        makeNode("f-mcp", "File", "packages/mcp-server/src/server.ts"),
        makeNode("f-mcp-svc", "File", "packages/mcp-server/src/services-fake.ts"),
        makeNode("f-mcp-ctx", "File", "packages/mcp-server/src/context.ts"),
        makeNode("f-mcp-tools", "File", "packages/mcp-server/src/tools/discover/map-system.ts"),
        makeNode("f-mcp-ctx-dir", "File", "packages/mcp-server/src/context/stores.ts"),
        makeNode("f-mcp-rt-dir", "File", "packages/mcp-server/src/runtime/cli-args.ts"),
        makeNode("f-mcp-hist-dir", "File", "packages/mcp-server/src/history/commit-runner.ts"),
        makeNode("f-mcp-ign-dir", "File", "packages/mcp-server/src/ignore/walks.ts"),
        makeNode("f-ts", "File", "adapters/typescript/src/analyzer.ts"),
        makeNode("f-idx", "File", "packages/indexing/src/index-service.ts"),
        makeNode("f-sql", "File", "packages/storage-sqlite/src/sqlite-repository.ts"),
        makeNode("f-ipc", "File", "packages/sidecar-ipc/src/index.ts"),
        makeNode("f-ws", "File", "packages/workspace/src/index.ts"),
        makeNode("f-ws-sec", "File", "packages/workspace/src/security/windows-acl.ts"),
        makeNode("f-ws-git", "File", "packages/workspace/src/git/git-read.ts"),
        makeNode("f-ws-io", "File", "packages/workspace/src/io/source-revision.ts"),
        makeNode("m-a", "Module", "packages/graph/modA", "modA"),
        makeNode("m-b", "Module", "packages/graph/modB", "modB"),
      ],
      [
        makeEdge("e-dom-gr", "f-domain", "f-graph"),
        makeEdge("e-gr-mcp", "f-graph", "f-mcp"),
        makeEdge("e-ts-idx", "f-ts", "f-idx"),
        makeEdge("e-ipc-ws", "f-ipc", "f-ws"),
        makeEdge("e-ipc-sec", "f-ipc", "f-ws-sec"),
        makeEdge("e-ipc-git", "f-ipc", "f-ws-git"),
        makeEdge("e-ipc-io", "f-ipc", "f-ws-io"),
        makeEdge("e-ws-gr", "f-ws", "f-graph"),
        makeEdge("e-mcp-ts", "f-mcp", "f-ts"),
        makeEdge("e-mcp-svc-ts", "f-mcp-svc", "f-ts"),
        makeEdge("e-mcp-ctx-ts", "f-mcp-ctx", "f-ts"),
        makeEdge("e-mcp-tools-ts", "f-mcp-tools", "f-ts"),
        makeEdge("e-mcp-ctx-dir-ts", "f-mcp-ctx-dir", "f-ts"),
        makeEdge("e-mcp-rt-dir-ts", "f-mcp-rt-dir", "f-ts"),
        makeEdge("e-mcp-hist-dir-ts", "f-mcp-hist-dir", "f-ts"),
        makeEdge("e-mcp-ign-dir-ts", "f-mcp-ign-dir", "f-ts"),
        makeEdge("e-sql-gr", "f-sql", "f-graph"),
        makeEdge("e-idx-ts", "f-idx", "f-ts"),
        makeEdge("e-cyc-1", "m-a", "m-b"),
        makeEdge("e-cyc-2", "m-b", "m-a"),
      ],
    );

    const result = evaluateArchitectureGuard(snap, policy, baseline);
    const ruleIds = new Set(result.findings.map((finding) => finding.ruleId));

    expect(ruleIds.has("domain-no-graph")).toBe(true);
    expect(ruleIds.has("graph-no-mcp-server")).toBe(true);
    expect(ruleIds.has("adapters-no-indexing")).toBe(true);
    expect(ruleIds.has("sidecar-ipc-no-workspace")).toBe(true);
    expect(ruleIds.has("sidecar-ipc-no-workspace-security")).toBe(true);
    expect(ruleIds.has("sidecar-ipc-no-workspace-git")).toBe(true);
    expect(ruleIds.has("sidecar-ipc-no-workspace-io")).toBe(true);
    expect(ruleIds.has("workspace-no-graph")).toBe(true);
    expect(ruleIds.has("mcp-server-no-adapters")).toBe(true);
    expect(ruleIds.has("mcp-server-config-context-no-adapters")).toBe(true);
    expect(ruleIds.has("mcp-server-tools-no-adapters")).toBe(true);
    expect(ruleIds.has("mcp-server-context-dir-no-adapters")).toBe(true);
    expect(ruleIds.has("mcp-server-runtime-dir-no-adapters")).toBe(true);
    expect(ruleIds.has("mcp-server-history-dir-no-adapters")).toBe(true);
    expect(ruleIds.has("mcp-server-ignore-dir-no-adapters")).toBe(true);
    expect(ruleIds.has("storage-sqlite-no-graph")).toBe(true);
    expect(ruleIds.has("indexing-no-adapters")).toBe(true);
    expect(ruleIds.has("no-module-cycles")).toBe(true);
    expect(result.suppressedCount).toBe(0);
    expect(result.unsuppressedCount).toBe(19);
  });

  it("covers every non-composition packages/mcp-server/src/**/*.ts file with an adapters/** forbidden-dependency rule", () => {
    const policy = parseArchitecturePolicy(readFileSync(RULES_PATH, "utf8"));
    const adapterForbidRules = policy.rules.filter(
      (rule): rule is ForbiddenDependencyRule =>
        rule.type === "forbidden-dependency" &&
        rule.to.source === "adapters/**" &&
        rule.from.source.startsWith("packages/mcp-server/src/"),
    );

    const mcpSrcDir = path.join(REPO_ROOT, "packages", "mcp-server", "src");
    const tsFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
          tsFiles.push(path.relative(REPO_ROOT, full).replace(/\\/g, "/"));
        }
      }
    };
    walk(mcpSrcDir);
    expect(tsFiles.length).toBeGreaterThan(20);

    for (const relPath of tsFiles) {
      const isCompositionRoot =
        relPath.startsWith("packages/mcp-server/src/composition/") ||
        relPath === "packages/mcp-server/src/index-worker-entry.ts";
      const matchingRuleIds = adapterForbidRules
        .filter((rule) => rule.from.matches(relPath))
        .map((rule) => rule.id);
      if (isCompositionRoot) {
        expect(
          matchingRuleIds,
          `Composition root ${relPath} must remain allowed to import adapters/**`,
        ).toEqual([]);
      } else {
        expect(
          matchingRuleIds.length,
          `Non-composition mcp-server module ${relPath} must be covered by an adapters/** forbidden-dependency rule`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it("allows valid inward edges, ADR-014 composition root adapter edges, and sidecar-ipc -> workspace/src/exec", () => {
    const policy = parseArchitecturePolicy(readFileSync(RULES_PATH, "utf8"));
    const baseline = parseArchitectureBaseline(readFileSync(BASELINE_PATH, "utf8"));

    const snap = makeSnapshot(
      [
        makeNode("f-dom-a", "File", "packages/domain/src/a.ts"),
        makeNode("f-dom-b", "File", "packages/domain/src/b.ts"),
        makeNode("f-graph", "File", "packages/graph/src/guard.ts"),
        makeNode("f-contracts", "File", "packages/contracts/src/yaml-document.ts"),
        makeNode("f-ws", "File", "packages/workspace/src/index.ts"),
        makeNode("f-ws-exec", "File", "packages/workspace/src/exec/executable-resolution.ts"),
        makeNode("f-mcp", "File", "packages/mcp-server/src/context.ts"),
        makeNode("f-mcp-comp", "File", "packages/mcp-server/src/composition/fake.ts"),
        makeNode("f-mcp-worker", "File", "packages/mcp-server/src/index-worker-entry.ts"),
        makeNode("f-py", "File", "adapters/python/src/analyzer.ts"),
        makeNode("f-ts", "File", "adapters/typescript/src/index.ts"),
        makeNode("f-ipc", "File", "packages/sidecar-ipc/src/index.ts"),
        makeNode("f-idx-a", "File", "packages/indexing/src/a.ts"),
        makeNode("f-idx-b", "File", "packages/indexing/src/b.ts"),
        makeNode("f-sql", "File", "packages/storage-sqlite/src/sqlite-repository.ts"),
      ],
      [
        makeEdge("e-dom-intra", "f-dom-a", "f-dom-b"),
        makeEdge("e-gr-dom", "f-graph", "f-dom-a"),
        makeEdge("e-gr-con", "f-graph", "f-contracts"),
        makeEdge("e-gr-ws", "f-graph", "f-ws"),
        makeEdge("e-mcp-gr", "f-mcp", "f-graph"),
        makeEdge("e-mcp-ws", "f-mcp", "f-ws"),
        makeEdge("e-mcp-comp-ts", "f-mcp-comp", "f-ts"),
        makeEdge("e-mcp-worker-ts", "f-mcp-worker", "f-ts"),
        makeEdge("e-ipc-exec", "f-ipc", "f-ws-exec"),
        makeEdge("e-py-dom", "f-py", "f-dom-a"),
        makeEdge("e-py-ipc", "f-py", "f-ipc"),
        makeEdge("e-idx-intra", "f-idx-a", "f-idx-b"),
        makeEdge("e-idx-dom", "f-idx-a", "f-dom-a"),
        makeEdge("e-sql-dom", "f-sql", "f-dom-a"),
      ],
    );

    const result = evaluateArchitectureGuard(snap, policy, baseline);
    expect(result.findings).toEqual([]);
    expect(result.suppressedCount).toBe(0);
    expect(result.unsuppressedCount).toBe(0);
  });

  it("enforces storage-sqlite -> graph and indexing -> adapters as unsuppressed errors with empty Wave-1 baseline", () => {
    const policy = parseArchitecturePolicy(readFileSync(RULES_PATH, "utf8"));
    const baseline = parseArchitectureBaseline(readFileSync(BASELINE_PATH, "utf8"));

    const snap = makeSnapshot(
      [
        makeNode("f-sql-repo", "File", "packages/storage-sqlite/src/sqlite-repository.ts"),
        makeNode("f-graph-repo", "File", "packages/graph/src/memory-repository.ts"),
        makeNode("f-idx-svc", "File", "packages/indexing/src/index-service.ts"),
        makeNode("f-idx-root", "File", "packages/indexing/src/index.ts"),
        makeNode("f-ts", "File", "adapters/typescript/src/index.ts"),
        makeNode("f-py", "File", "adapters/python/src/index.ts"),
        makeNode("f-dom", "File", "packages/domain/src/ids.ts"),
      ],
      [
        makeEdge("e-sql-gr", "f-sql-repo", "f-graph-repo"),
        makeEdge("e-idx-ts", "f-idx-svc", "f-ts"),
        makeEdge("e-idx-py", "f-idx-root", "f-py"),
        makeEdge("e-dom-gr", "f-dom", "f-graph-repo"),
      ],
    );

    const result = evaluateArchitectureGuard(snap, policy, baseline);
    expect(result.findings).toHaveLength(4);
    expect(result.suppressedCount).toBe(0);
    expect(result.unsuppressedCount).toBe(4);
    expect(result.findings.map((finding) => finding.ruleId).sort()).toEqual([
      "domain-no-graph",
      "indexing-no-adapters",
      "indexing-no-adapters",
      "storage-sqlite-no-graph",
    ]);
  });

  it("holds on the repository's real import graph: zero findings, zero suppressions (dogfooding, ADR-014)", () => {
    const policy = parseArchitecturePolicy(readFileSync(RULES_PATH, "utf8"));
    const baseline = parseArchitectureBaseline(readFileSync(BASELINE_PATH, "utf8"));
    const { snapshot, fileCount, unresolved } = buildRepositoryImportGraph();

    // The graph really is the repository: every workspace import resolves, and the size is plausible.
    expect(unresolved).toEqual([]);
    expect(fileCount).toBeGreaterThan(300);
    expect(snapshot.edges.length).toBeGreaterThan(1000);

    const result = evaluateArchitectureGuard(snapshot, policy, baseline);
    expect(
      result.findings.map((finding) => `${finding.ruleId}: ${finding.fromPath ?? finding.from} -> ${finding.toPath ?? finding.to}${finding.cycle ? ` [${finding.cycle.join(", ")}]` : ""}`),
    ).toEqual([]);
    expect(result.suppressedCount).toBe(0);
  });

  it("tracks .causoryn/architecture.{rules,baseline}.yaml in .gitignore while keeping runtime artifacts ignored", () => {
    const gitignore = readFileSync(GITIGNORE_PATH, "utf8");
    const lines = gitignore.split(/\r?\n/).map((line) => line.trim());
    expect(lines).not.toContain(".causoryn/");
    expect(lines).toContain(".causoryn/*");
    expect(lines).toContain("!.causoryn/architecture.rules.yaml");
    expect(lines).toContain("!.causoryn/architecture.baseline.yaml");
  });

  it("documents ADR-014 as Implemented (Wave 0–4 complete) with required sections and public-safe hygiene", () => {
    expect(existsSync(ADR_014_PATH), "ADR-014 must exist").toBe(true);
    const adr = readFileSync(ADR_014_PATH, "utf8");

    for (const requiredToken of [
      "Uygulandı",
      "Implemented",
      "2026-12-02",
      "Ring 0",
      "Ring 1",
      "Ring 2",
      "Ring 3",
      "@causoryn/domain/ports",
      "CanonicalRootPath",
      "RelativePath",
      "SnapshotId",
      "WorkspaceId",
      "packages/mcp-server/src/composition/",
      "packages/mcp-server/src/tools/*",
      "src/index-worker-entry.ts",
      "@causoryn/workspace",
      "packages/causoryn",
      '"dependencies": {}',
      "500",
      "WAVE_3_ALLOWLIST = []",
      "suppressions: []",
      "Agent Map",
      "Wave 0",
      "Wave 1",
      "Wave 2",
      "Wave 3",
      "Wave 4",
    ]) {
      expect(adr, `ADR-014 missing: ${requiredToken}`).toContain(requiredToken);
    }

    expect(adr).not.toMatch(/\bwiki\//);
    expect(adr).not.toMatch(/\braw\//);
  });
});
