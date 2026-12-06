import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import {
  bareBuiltinPackage,
  classifyImport,
  dependencyKeys,
  normalizeCrateName,
  typesTarget,
  type ImportClass,
  type ImportContext,
} from "./insights-dependency-names.js";
import {
  FindingSink,
  MAX_FINDING_EVIDENCE_IDS,
  undeclaredFinding,
  unusedFinding,
} from "./insights-dependency-findings.js";
import {
  DependencyOptionsSchema,
  type DependencyEcosystemRow,
  type DependencyOptions,
  type DependencyTruncation,
  type DependencyUsageResult,
  type Group,
  type ImportInfo,
} from "./insights-dependency-types.js";
import {
  assertQueryableSnapshot,
  capList,
  cmp,
  dedupeSorted,
  ecosystemOfLanguage,
  isSourcePath,
  keepSmallest,
  languageOf,
  MAX_LISTED_ITEMS,
  nodePath,
  parseInsightOptions,
  posixDir,
  SYMBOL_KINDS,
  type Ecosystem,
} from "./insights-graph-shared.js";
import { parseManifests, type ParsedManifest } from "./insights-manifest-parse.js";

export {
  DEPENDENCY_LIMIT_CEILINGS,
  DependencyOptionsSchema,
  type DependencyEcosystemRow,
  type DependencyFinding,
  type DependencyFindingKind,
  type DependencyOptions,
  type DependencyUsageResult,
} from "./insights-dependency-types.js";

/**
 * Manifest vs usage (D22): declared dependencies against the imports the snapshot recorded
 * (IMPORTS edges to UnknownExternal nodes, plus cross-package file-to-file IMPORTS for npm
 * workspaces). Manifests are supplied as already-read text, so this module performs no I/O.
 * Mappings that cannot be proven yield `unknown`, never a guess. Every pass is linear in
 * nodes + edges + declarations: directory ownership is a memoized ancestor walk, declared
 * keys are indexed once per scope, and the findings list is a bounded order-independent top-K.
 */

const RESOLUTION_STRENGTH = { unresolved: 0, heuristic: 1, verified: 2 } as const;
const LANGUAGE_LABEL: Readonly<Record<Ecosystem, string>> = {
  npm: "TypeScript/JavaScript",
  nuget: "C#",
  pypi: "Python",
  go: "Go",
  cargo: "Rust",
};
/** Path segments of Rust sources that are layout, not module names. */
const RUST_LAYOUT_NAMES: ReadonlySet<string> = new Set(["src", "tests", "benches", "examples", "target", "bin", "lib", "main", "mod", "build"]);

function scopeKey(ecosystem: Ecosystem, dir: string): string {
  return `${ecosystem}\u0000${dir}`;
}

function createGroups(manifests: readonly ParsedManifest[]): Group[] {
  const byKey = new Map<string, ParsedManifest[]>();
  for (const manifest of manifests) {
    const key = scopeKey(manifest.ecosystem, manifest.dir);
    const list = byKey.get(key);
    if (list === undefined) byKey.set(key, [manifest]);
    else list.push(manifest);
  }
  return [...byKey.values()].map((members) => {
    const first = members[0] as ParsedManifest;
    const declaredKeys = new Map<string, ParsedManifest>();
    for (const manifest of members) {
      for (const dep of manifest.dependencies) {
        for (const key of dependencyKeys(first.ecosystem, dep.name)) {
          if (!declaredKeys.has(key)) declaredKeys.set(key, manifest);
        }
      }
    }
    return {
      ecosystem: first.ecosystem,
      dir: first.dir,
      manifests: members,
      files: new Set<string>(),
      imports: new Map<string, ImportInfo>(),
      keyIndex: new Map<string, ImportInfo>(),
      declaredKeys,
      workspaceUsed: new Set<string>(),
      builtinUsed: false,
    };
  });
}

interface Governor {
  /** The group whose directory is the longest ancestor-or-self of the file's directory. */
  readonly governing: (ecosystem: Ecosystem, path: string) => Group | undefined;
  /** Enclosing groups of the same ecosystem, nearest first. */
  readonly ancestors: (group: Group) => Group[];
}

function createGovernor(groups: readonly Group[]): Governor {
  const byDir = new Map<string, Group>();
  for (const group of groups) byDir.set(scopeKey(group.ecosystem, group.dir), group);
  const memo = new Map<string, Group | undefined>();
  // Iterative on purpose: a hostile path with tens of thousands of segments must not overflow the stack.
  const resolveDir = (ecosystem: Ecosystem, start: string): Group | undefined => {
    const pending: string[] = [];
    let found: Group | undefined;
    let dir = start;
    for (;;) {
      const key = scopeKey(ecosystem, dir);
      if (memo.has(key)) {
        found = memo.get(key);
        break;
      }
      pending.push(key);
      const direct = byDir.get(key);
      if (direct !== undefined) {
        found = direct;
        break;
      }
      if (dir.length === 0) break;
      dir = posixDir(dir);
    }
    for (const key of pending) memo.set(key, found);
    return found;
  };
  return {
    governing: (ecosystem, path) => resolveDir(ecosystem, posixDir(path)),
    ancestors: (group) => {
      const chain: Group[] = [];
      let dir = group.dir;
      while (dir.length > 0) {
        dir = posixDir(dir);
        const found = byDir.get(scopeKey(group.ecosystem, dir));
        if (found !== undefined) chain.push(found);
      }
      return chain;
    },
  };
}

interface Survey {
  readonly context: ImportContext;
  /** Rust names that are the crate's own, per Cargo group (never a name the group declares as a dependency). */
  readonly rustFirstParty: ReadonlyMap<Group, ReadonlySet<string>>;
  readonly ungoverned: Map<Ecosystem, number>;
  readonly sourceFileCount: Map<Ecosystem, number>;
}

/** One pass over the nodes: source-file counts per scope plus the "own namespace" tables. */
function surveyNodes(snapshot: SnapshotGraph, governor: Governor, manifests: readonly ParsedManifest[]): Survey {
  const pythonFirstParty = new Set<string>();
  const csharpRoots = new Set<string>();
  const rustFirstParty = new Map<Group, Set<string>>();
  const rustNamesOf = (group: Group): Set<string> => {
    let names = rustFirstParty.get(group);
    if (names === undefined) {
      names = new Set<string>();
      for (const manifest of group.manifests) {
        for (const name of [manifest.name, manifest.libName]) {
          if (name !== undefined) names.add(normalizeCrateName(name));
        }
      }
      rustFirstParty.set(group, names);
    }
    return names;
  };
  const ungoverned = new Map<Ecosystem, number>();
  const sourceFileCount = new Map<Ecosystem, number>();
  for (const node of snapshot.nodes) {
    const language = languageOf(node);
    if (node.kind === "File" && isSourcePath(node.qualifiedName)) {
      const ecosystem = ecosystemOfLanguage(language);
      if (ecosystem === undefined) continue;
      sourceFileCount.set(ecosystem, (sourceFileCount.get(ecosystem) ?? 0) + 1);
      const group = governor.governing(ecosystem, node.qualifiedName);
      if (group === undefined) ungoverned.set(ecosystem, (ungoverned.get(ecosystem) ?? 0) + 1);
      else group.files.add(node.qualifiedName);
      if (ecosystem === "pypi") {
        const segments = node.qualifiedName.replace(/\.py$/, "").split("/");
        const first = segments[0] ?? "";
        pythonFirstParty.add(first);
        if ((first === "src" || first === "lib") && segments[1] !== undefined) pythonFirstParty.add(segments[1]);
      } else if (ecosystem === "cargo" && group !== undefined) {
        // Only this crate's own module layout counts: a sibling crate's `regex.rs` must not hide the `regex` dependency.
        const inside = group.dir.length === 0 ? node.qualifiedName : node.qualifiedName.slice(group.dir.length + 1);
        const names = rustNamesOf(group);
        for (const segment of inside.replace(/\.rs$/, "").split("/")) {
          if (!RUST_LAYOUT_NAMES.has(segment)) names.add(normalizeCrateName(segment));
        }
      }
    } else if (language === "csharp" && (SYMBOL_KINDS.has(node.kind) || node.kind === "Namespace")) {
      csharpRoots.add(node.qualifiedName.split(".")[0] ?? node.qualifiedName);
    }
  }
  // A crate always sees a name it declares as the dependency, even next to a same-named module.
  for (const [group, names] of rustFirstParty) {
    for (const key of group.declaredKeys.keys()) names.delete(key);
  }
  return {
    context: {
      pythonFirstParty,
      csharpRoots,
      rustFirstParty: new Set<string>(),
      goModules: manifests.flatMap((manifest) => (manifest.modulePath === undefined ? [] : [manifest.modulePath])),
    },
    rustFirstParty,
    ungoverned,
    sourceFileCount,
  };
}

/** One pass over the IMPORTS edges: fills every scope's imports, workspace usage and built-in flag. */
function collectImports(
  snapshot: SnapshotGraph,
  nodeById: ReadonlyMap<string, GraphNode>,
  governor: Governor,
  survey: Survey,
): Map<Ecosystem, number> {
  const importEdges = new Map<Ecosystem, number>();
  const cargoContexts = new Map<Group, ImportContext>();
  const contextFor = (ecosystem: Ecosystem, group: Group): ImportContext => {
    if (ecosystem !== "cargo") return survey.context;
    let scoped = cargoContexts.get(group);
    if (scoped === undefined) {
      scoped = { ...survey.context, rustFirstParty: survey.rustFirstParty.get(group) ?? new Set<string>() };
      cargoContexts.set(group, scoped);
    }
    return scoped;
  };
  for (const edge of snapshot.edges) {
    if (edge.kind !== "IMPORTS") continue;
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined || from.kind !== "File") continue;
    const ecosystem = ecosystemOfLanguage(languageOf(from));
    if (ecosystem === undefined) continue;
    importEdges.set(ecosystem, (importEdges.get(ecosystem) ?? 0) + 1);
    const group = governor.governing(ecosystem, from.qualifiedName);
    if (group === undefined) continue;

    if (to.kind === "File") {
      const target = governor.governing(ecosystem, nodePath(to) ?? "");
      const owner = target?.manifests.find((manifest) => manifest.name !== undefined)?.name;
      if (ecosystem === "npm" && target !== undefined && target !== group && owner !== undefined) {
        group.workspaceUsed.add(owner);
      }
      continue;
    }
    if (to.kind !== "UnknownExternal") continue;
    let classified: ImportClass = classifyImport(ecosystem, to.qualifiedName, contextFor(ecosystem, group));
    if (classified.kind === "skip" && ecosystem === "npm" && classified.reason === "node built-in") {
      // A bare built-in name can also be an npm polyfill the manifest really declares (events, buffer, ...).
      const bare = bareBuiltinPackage(to.qualifiedName.trim());
      if (bare !== undefined && group.declaredKeys.has(bare)) {
        classified = { kind: "external", name: bare, keys: [bare], mapped: true };
      } else {
        group.builtinUsed = true;
      }
    }
    if (classified.kind === "skip") continue;
    let info = group.imports.get(classified.name);
    if (info === undefined) {
      info = {
        name: classified.name,
        keys: classified.keys,
        mapped: classified.mapped,
        resolution: edge.resolution,
        importers: new Set<string>(),
        evidence: [],
      };
      group.imports.set(classified.name, info);
      for (const key of classified.keys) if (!group.keyIndex.has(key)) group.keyIndex.set(key, info);
    }
    if (RESOLUTION_STRENGTH[edge.resolution] > RESOLUTION_STRENGTH[info.resolution]) info.resolution = edge.resolution;
    info.importers.add(from.qualifiedName);
    for (const id of edge.evidenceIds) keepSmallest(info.evidence, id, MAX_FINDING_EVIDENCE_IDS);
  }
  return importEdges;
}

export function analyzeDependencyUsage(
  snapshot: SnapshotGraph,
  rawOptions: DependencyOptions,
): DependencyUsageResult {
  const options = parseInsightOptions(DependencyOptionsSchema, rawOptions, "analyzeDependencyUsage");
  assertQueryableSnapshot(snapshot, "dependency usage analysis");
  const parsed = parseManifests(options.manifests);
  const rationales: string[] = [...parsed.warnings];

  const nodeById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodeById.set(node.id, node);

  const groups = createGroups(parsed.manifests);
  const governor = createGovernor(groups);
  const survey = surveyNodes(snapshot, governor, parsed.manifests);
  const importEdges = collectImports(snapshot, nodeById, governor, survey);

  const rows: DependencyEcosystemRow[] = [...new Set(parsed.manifests.map((manifest) => manifest.ecosystem))]
    .sort(cmp)
    .map((ecosystem) => {
      const edges = importEdges.get(ecosystem) ?? 0;
      const evaluated = edges > 0;
      return {
        ecosystem,
        manifests: parsed.manifests.filter((manifest) => manifest.ecosystem === ecosystem).length,
        sourceFiles: survey.sourceFileCount.get(ecosystem) ?? 0,
        filesWithoutManifest: survey.ungoverned.get(ecosystem) ?? 0,
        importEdges: edges,
        evaluated,
        note: evaluated
          ? ""
          : `no IMPORTS edges for ${LANGUAGE_LABEL[ecosystem]} files in the graph; dependency usage was not evaluated`,
      };
    });
  const evaluatedEcosystems = new Set(rows.filter((row) => row.evaluated).map((row) => row.ecosystem));

  const sink = new FindingSink(options.maxFindings);
  const npmScriptTokens = new Map<string, Set<string>>();
  const workspaceNames = new Map<Ecosystem, Set<string>>();
  for (const manifest of parsed.manifests) {
    if (manifest.kind === "package.json") npmScriptTokens.set(manifest.dir, new Set(manifest.entries.scriptTokens));
    if (manifest.name !== undefined) {
      const names = workspaceNames.get(manifest.ecosystem) ?? new Set<string>();
      names.add(manifest.name);
      workspaceNames.set(manifest.ecosystem, names);
    }
  }
  const sortedGroups = [...groups].sort((a, b) => cmp(a.ecosystem + a.dir, b.ecosystem + b.dir));
  for (const group of sortedGroups) {
    if (!evaluatedEcosystems.has(group.ecosystem)) continue;
    if (group.files.size === 0) {
      const label = group.manifests.map((manifest) => manifest.relativePath).join(", ");
      rationales.push(`${label}: no source files in the graph are governed by this manifest; unused declarations were not judged`);
    } else {
      const scripts = npmScriptTokens.get(group.dir) ?? new Set<string>();
      for (const manifest of group.manifests) {
        for (const dep of manifest.dependencies) {
          if (dep.section === "indirect") continue;
          const direct = dependencyKeys(group.ecosystem, dep.name).some((key) => group.keyIndex.has(key));
          const target = group.ecosystem === "npm" ? typesTarget(dep.name) : undefined;
          const viaTypes =
            target !== undefined && (group.keyIndex.has(target) || (target === "node" && group.builtinUsed));
          if (direct || viaTypes || group.workspaceUsed.has(dep.name) || scripts.has(dep.name)) continue;
          sink.add(unusedFinding(group, manifest, dep, target !== undefined));
        }
      }
    }
    const ancestors = governor.ancestors(group);
    const ownWorkspaceNames = workspaceNames.get(group.ecosystem);
    for (const info of [...group.imports.values()].sort((a, b) => cmp(a.name, b.name))) {
      if (info.keys.some((key) => group.declaredKeys.has(key))) continue;
      if (group.ecosystem === "npm" && ownWorkspaceNames?.has(info.name) === true) continue;
      sink.add(undeclaredFinding(group, info, ancestors));
    }
  }

  const distinctRationales = dedupeSorted(rationales);
  const findings = sink.result();
  const findingsTruncated = sink.total() > options.maxFindings;
  const listsTruncated = distinctRationales.length > MAX_LISTED_ITEMS;
  const truncatedBy: DependencyTruncation[] = [];
  if (findingsTruncated) truncatedBy.push("maxFindings");
  if (listsTruncated) truncatedBy.push("maxListedItems");
  return {
    snapshotId: snapshot.meta.id,
    findings,
    ecosystems: rows,
    summary: {
      totalFindings: sink.total(),
      unusedDeclared: sink.counts["unused-declared"],
      undeclaredImports: sink.counts["undeclared-import"],
      unknown: sink.counts.unknown,
    },
    truncated: truncatedBy.length > 0,
    truncatedBy,
    limits: { maxFindings: options.maxFindings, maxListedItems: MAX_LISTED_ITEMS },
    rationales: capList(distinctRationales),
    rationaleCount: distinctRationales.length,
  };
}
