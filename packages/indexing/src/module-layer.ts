import { isContractNodeKind, type EdgeKind, type GraphEdge, type GraphNode, type Resolution } from "@causoryn/domain";

import { compareStrings, directoryOfPath, parentDirectory } from "./layer-paths.js";
import type { PackageEcosystem, PackageManifest } from "./package-manifests.js";

/**
 * Language-neutral Package/Module layer derived from the graph the adapters already built
 * (decision CD1, gap G2).
 *
 * - A `Module` is a directory that directly contains at least one indexed source file; its
 *   qualified name is the workspace-relative POSIX directory ("." for the root).
 * - A `Package` is a manifest root; a module belongs to the nearest enclosing package and a
 *   nested package owns its subtree.
 * - `Module -> Module` dependencies are folded from the file-level IMPORTS and CALLS edges that
 *   cross a module boundary. The derived label is the WEAKEST underlying label
 *   (verified > heuristic > unresolved), so it is never `verified` unless every underlying edge
 *   is, and its evidence is the underlying evidence ids (the smallest ones, capped).
 *
 * The collector is a streaming fold: it sees every node and edge once while the adapter graphs
 * are assembled, keeps O(files + distinct module pairs) state, and `derive` is a pure function of
 * that state, so the layer does not depend on the order adapters or files are visited in.
 *
 * Run order: language adapters, then the contract layer, and this layer LAST (it derives from the
 * final graph). A contract is not code: a contract node is never a module member (only `File`
 * nodes are), and no edge that touches one (PRODUCES_CONTRACT / CONSUMES_CONTRACT, or any other
 * kind) is folded into a module dependency.
 */

export interface ModuleLayerLimits {
  readonly maxModules: number;
  readonly maxPackages: number;
  readonly maxDependencies: number;
  readonly maxEvidenceIdsPerDependency: number;
  /** Manifest paths stored on one package node; the rest are only counted. */
  readonly maxManifestsPerPackage: number;
}

/**
 * Bounds of the derived layer. Higher-value facts are emitted first when a bound bites
 * (modules and packages by indexed files, dependencies by label strength then observed edges),
 * and the truncation is announced in the run warnings after the last phase (K-036 style).
 */
export const DEFAULT_MODULE_LAYER_LIMITS: ModuleLayerLimits = {
  maxModules: 10_000,
  maxPackages: 2_000,
  maxDependencies: 50_000,
  maxEvidenceIdsPerDependency: 20,
  maxManifestsPerPackage: 20,
};

export interface ModuleFile {
  readonly relativePath: string;
  readonly nodeId: string;
  /** Inventory evidence of the file, the evidence of its `Module -> File` CONTAINS edge. */
  readonly evidenceId: string;
}

export interface ModuleSummary {
  /** Workspace-relative POSIX directory, "." for the workspace root. */
  readonly directory: string;
  readonly fileCount: number;
  readonly languages: readonly string[];
  /** Directory of the nearest enclosing package, when there is one. */
  readonly package?: string;
  readonly files: readonly ModuleFile[];
}

export interface PackageSummary {
  readonly directory: string;
  readonly name?: string;
  /** The first manifest paths of the package root in path order, at most `maxManifestsPerPackage`. */
  readonly manifests: readonly string[];
  /** Manifest paths beyond `manifests` (0 unless the cap bit). */
  readonly omittedManifests: number;
  readonly ecosystems: readonly PackageEcosystem[];
  /** First manifest in path order: the package's evidence anchor. */
  readonly manifestPath: string;
  readonly manifestHash: string;
  /** Directory of the nearest enclosing package, when there is one. */
  readonly parentPackage?: string;
}

export interface ModuleDependency {
  readonly from: string;
  readonly to: string;
  readonly resolution: Resolution;
  /** The file-level edge kinds folded into this dependency, sorted (IMPORTS and/or CALLS). */
  readonly kinds: readonly EdgeKind[];
  /** The smallest underlying evidence ids, at most `maxEvidenceIdsPerDependency`. */
  readonly evidenceIds: readonly string[];
  readonly evidenceCapped: boolean;
  /** Number of underlying IMPORTS/CALLS edges folded into this dependency. */
  readonly observedEdges: number;
}

export interface ModuleLayer {
  readonly modules: readonly ModuleSummary[];
  readonly packages: readonly PackageSummary[];
  readonly dependencies: readonly ModuleDependency[];
  readonly warnings: readonly string[];
  /** True when a limit left facts out (the run is then reported partial). */
  readonly truncated: boolean;
}

const RESOLUTION_RANK: Readonly<Record<Resolution, number>> = {
  verified: 2,
  heuristic: 1,
  unresolved: 0,
};
const RANK_RESOLUTION: readonly Resolution[] = ["unresolved", "heuristic", "verified"];
const DEPENDENCY_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>(["IMPORTS", "CALLS"]);

/** Workspace-relative path of the file a node came from, when it has one. */
function pathOf(node: GraphNode): string | undefined {
  if (node.location !== undefined) return node.location.relativePath;
  const fromAttributes = node.attributes["relativePath"];
  return typeof fromAttributes === "string" ? fromAttributes : undefined;
}

interface FileRecord {
  readonly relativePath: string;
  readonly language: string | undefined;
  evidenceId: string | undefined;
}

interface DependencyAccumulator {
  rank: number;
  observedEdges: number;
  kinds: Set<EdgeKind>;
  /** Sorted, at most `maxEvidenceIdsPerDependency` distinct ids: the smallest seen. */
  evidenceIds: string[];
  evidenceOverflow: boolean;
}

function insertSorted(sorted: string[], value: string): void {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((sorted[mid] as string) < value) low = mid + 1;
    else high = mid;
  }
  sorted.splice(low, 0, value);
}

/**
 * How a run treats the derived layer: its bounds (`limits`, internal override) and whether it is
 * built at all (`enabled`). A run that is not published (the history analysis of a commit) turns
 * the layer off so the layer's own limits cannot change that run's state or warnings.
 */
export interface ModuleLayerSettings {
  readonly limits: Partial<ModuleLayerLimits> | undefined;
  readonly enabled: boolean;
}

export class ModuleLayerCollector {
  private readonly limits: ModuleLayerLimits;
  private readonly files = new Map<string, FileRecord>();
  private readonly dependencies = new Map<string, DependencyAccumulator>();

  /** A disabled collector observes nothing and `finishModuleLayer` then adds no layer. */
  constructor(
    limits: Partial<ModuleLayerLimits> = {},
    readonly enabled = true,
  ) {
    this.limits = { ...DEFAULT_MODULE_LAYER_LIMITS, ...limits };
  }

  static forRun(settings: ModuleLayerSettings): ModuleLayerCollector {
    return new ModuleLayerCollector(settings.limits, settings.enabled);
  }

  /** Only `File` nodes matter: they define the modules; every other node is ignored. */
  observeNode(node: GraphNode): void {
    if (!this.enabled || node.kind !== "File") return;
    const relativePath = pathOf(node);
    if (relativePath === undefined || this.files.has(node.id)) return;
    this.files.set(node.id, { relativePath, language: node.language, evidenceId: undefined });
  }

  /** Records the inventory evidence of a File node (the evidence of its CONTAINS edge). */
  observeInventoryEvidence(fileNodeId: string, evidenceId: string): void {
    if (!this.enabled) return;
    const file = this.files.get(fileNodeId);
    if (file !== undefined) file.evidenceId = evidenceId;
  }

  observeEdge(edge: GraphEdge, from: GraphNode, to: GraphNode): void {
    if (!this.enabled || !DEPENDENCY_EDGE_KINDS.has(edge.kind)) return;
    // A contract node carries its spec file's path; an edge that touches one is a contract link,
    // not a code dependency of the directory the spec file happens to sit in.
    if (isContractNodeKind(from.kind) || isContractNodeKind(to.kind)) return;
    const fromPath = pathOf(from);
    const toPath = pathOf(to);
    if (fromPath === undefined || toPath === undefined) return;
    const fromDirectory = directoryOfPath(fromPath);
    const toDirectory = directoryOfPath(toPath);
    if (fromDirectory === toDirectory) return;
    const key = `${fromDirectory}\u0000${toDirectory}`;
    let acc = this.dependencies.get(key);
    if (acc === undefined) {
      acc = { rank: 2, observedEdges: 0, kinds: new Set(), evidenceIds: [], evidenceOverflow: false };
      this.dependencies.set(key, acc);
    }
    acc.observedEdges += 1;
    acc.kinds.add(edge.kind);
    acc.rank = Math.min(acc.rank, RESOLUTION_RANK[edge.resolution]);
    this.foldEvidence(acc, edge.evidenceIds);
  }

  private foldEvidence(acc: DependencyAccumulator, evidenceIds: readonly string[]): void {
    const cap = this.limits.maxEvidenceIdsPerDependency;
    for (const id of evidenceIds) {
      if (acc.evidenceIds.includes(id)) continue;
      if (acc.evidenceIds.length < cap) {
        insertSorted(acc.evidenceIds, id);
        continue;
      }
      acc.evidenceOverflow = true;
      const largest = acc.evidenceIds[acc.evidenceIds.length - 1] as string;
      if (id < largest) {
        acc.evidenceIds.pop();
        insertSorted(acc.evidenceIds, id);
      }
    }
  }

  derive(manifests: readonly PackageManifest[]): ModuleLayer {
    const warnings: string[] = [];
    const truncations: string[] = [];

    const blankDirectories = new Set<string>();
    const modules = this.keepModules(truncations, blankDirectories);
    const packages = this.keepPackages(manifests, modules, truncations, warnings, blankDirectories);
    const owner = packageResolver(packages);

    const moduleSummaries: ModuleSummary[] = [...modules.values()]
      .sort((a, b) => compareStrings(a.directory, b.directory))
      .map((module) => {
        const pkg = owner(module.directory);
        return { ...module, ...(pkg === undefined ? {} : { package: pkg }) };
      });

    const packageSummaries: PackageSummary[] = [...packages.values()]
      .sort((a, b) => compareStrings(a.directory, b.directory))
      .map((pkg) => {
        const above = parentDirectory(pkg.directory);
        const parent = above === undefined ? undefined : owner(above);
        return { ...pkg, ...(parent === undefined ? {} : { parentPackage: parent }) };
      });

    const dependencies = this.keepDependencies(new Set(modules.keys()), truncations);
    if (blankDirectories.size > 0) {
      // A directory whose name is only whitespace has no usable node name: its files stay in the
      // graph, the layer leaves the directory out and the run is published partial.
      const count = blankDirectories.size;
      truncations.push(
        `module layer: ${String(count)} ${count === 1 ? "directory with a blank name was" : "directories with a blank name were"} left out`,
      );
    }
    const capped = dependencies.filter((dependency) => dependency.evidenceCapped).length;
    if (capped > 0) {
      warnings.push(
        `module layer: ${String(capped)} derived dependency edges list only the first ` +
          `${String(this.limits.maxEvidenceIdsPerDependency)} of their evidence ids (smallest ids kept)`,
      );
    }
    warnings.push(...truncations);
    return {
      modules: moduleSummaries,
      packages: packageSummaries,
      dependencies,
      warnings,
      truncated: truncations.length > 0,
    };
  }

  /** Modules with their files; the `maxModules` ones with the most files survive. */
  private keepModules(
    truncations: string[],
    blankDirectories: Set<string>,
  ): Map<string, Omit<ModuleSummary, "package">> {
    const byDirectory = new Map<string, { files: ModuleFile[]; languages: Set<string> }>();
    for (const [nodeId, file] of this.files) {
      if (file.evidenceId === undefined) continue; // no inventory evidence: no verifiable CONTAINS edge
      const directory = directoryOfPath(file.relativePath);
      if (isBlankDirectory(directory)) {
        blankDirectories.add(directory);
        continue;
      }
      let entry = byDirectory.get(directory);
      if (entry === undefined) {
        entry = { files: [], languages: new Set() };
        byDirectory.set(directory, entry);
      }
      entry.files.push({ relativePath: file.relativePath, nodeId, evidenceId: file.evidenceId });
      if (file.language !== undefined) entry.languages.add(file.language);
    }
    const ranked = [...byDirectory.entries()].sort(
      (a, b) => b[1].files.length - a[1].files.length || compareStrings(a[0], b[0]),
    );
    const kept = new Map<string, Omit<ModuleSummary, "package">>();
    for (const [directory, entry] of ranked.slice(0, this.limits.maxModules)) {
      const files = entry.files.sort((a, b) => compareStrings(a.relativePath, b.relativePath));
      kept.set(directory, {
        directory,
        fileCount: files.length,
        languages: [...entry.languages].sort(compareStrings),
        files,
      });
    }
    if (ranked.length > kept.size) {
      truncations.push(
        `module layer truncated: kept the ${String(kept.size)} modules with the most files of ` +
          `${String(ranked.length)}; ${String(ranked.length - kept.size)} modules and their ` +
          `dependencies were left out (limit ${String(this.limits.maxModules)})`,
      );
    }
    return kept;
  }

  /** Packages from the manifests (one per manifest directory); the biggest ones survive. */
  private keepPackages(
    manifests: readonly PackageManifest[],
    modules: ReadonlyMap<string, Omit<ModuleSummary, "package">>,
    truncations: string[],
    notes: string[],
    blankDirectories: Set<string>,
  ): Map<string, Omit<PackageSummary, "parentPackage">> {
    const byDirectory = new Map<string, PackageManifest[]>();
    for (const manifest of [...manifests].sort((a, b) => compareStrings(a.relativePath, b.relativePath))) {
      if (isBlankDirectory(manifest.directory)) {
        blankDirectories.add(manifest.directory);
        continue;
      }
      const group = byDirectory.get(manifest.directory);
      if (group === undefined) byDirectory.set(manifest.directory, [manifest]);
      else group.push(manifest); // push, never re-spread: grouping stays linear
    }
    const cap = this.limits.maxManifestsPerPackage;
    let omittedTotal = 0;
    let omittingPackages = 0;
    const all = new Map<string, Omit<PackageSummary, "parentPackage">>();
    for (const [directory, group] of byDirectory) {
      const anchor = group[0] as PackageManifest;
      const name = group.find((manifest) => manifest.name !== undefined)?.name;
      const omitted = Math.max(0, group.length - cap);
      if (omitted > 0) {
        omittedTotal += omitted;
        omittingPackages += 1;
      }
      all.set(directory, {
        directory,
        ...(name === undefined ? {} : { name }),
        manifests: group.slice(0, cap).map((manifest) => manifest.relativePath),
        omittedManifests: omitted,
        ecosystems: [...new Set(group.map((manifest) => manifest.ecosystem))].sort(compareStrings),
        manifestPath: anchor.relativePath,
        manifestHash: anchor.contentHash,
      });
    }
    if (omittedTotal > 0) {
      // Information loss, not a truncation of the layer: the package and its anchor manifest stay.
      notes.push(
        `module layer: ${String(omittingPackages)} packages list only the first ${String(cap)} of their ` +
          `manifest paths (${String(omittedTotal)} manifest paths are counted, not listed)`,
      );
    }
    if (all.size <= this.limits.maxPackages) return all;

    const filesOwned = new Map<string, number>();
    const ownerOf = packageResolver(all);
    for (const module of modules.values()) {
      const pkg = ownerOf(module.directory);
      if (pkg !== undefined) filesOwned.set(pkg, (filesOwned.get(pkg) ?? 0) + module.fileCount);
    }
    const ranked = [...all.keys()].sort(
      (a, b) => (filesOwned.get(b) ?? 0) - (filesOwned.get(a) ?? 0) || compareStrings(a, b),
    );
    const kept = new Map<string, Omit<PackageSummary, "parentPackage">>();
    for (const directory of ranked.slice(0, this.limits.maxPackages)) {
      kept.set(directory, all.get(directory) as Omit<PackageSummary, "parentPackage">);
    }
    truncations.push(
      `module layer truncated: kept the ${String(kept.size)} packages that own the most indexed files of ` +
        `${String(all.size)}; ${String(all.size - kept.size)} packages were left out ` +
        `(limit ${String(this.limits.maxPackages)})`,
    );
    return kept;
  }

  /** Derived dependencies between surviving modules; the strongest `maxDependencies` survive. */
  private keepDependencies(modules: ReadonlySet<string>, truncations: string[]): ModuleDependency[] {
    const all: ModuleDependency[] = [];
    for (const [key, acc] of this.dependencies) {
      const separator = key.indexOf("\u0000");
      const from = key.slice(0, separator);
      const to = key.slice(separator + 1);
      if (!modules.has(from) || !modules.has(to)) continue;
      all.push({
        from,
        to,
        resolution: RANK_RESOLUTION[acc.rank] as Resolution,
        kinds: [...acc.kinds].sort(compareStrings),
        evidenceIds: [...acc.evidenceIds],
        evidenceCapped: acc.evidenceOverflow,
        observedEdges: acc.observedEdges,
      });
    }
    const strongestFirst = (a: ModuleDependency, b: ModuleDependency): number =>
      RESOLUTION_RANK[b.resolution] - RESOLUTION_RANK[a.resolution] ||
      b.observedEdges - a.observedEdges ||
      compareStrings(a.from, b.from) ||
      compareStrings(a.to, b.to);
    const kept = all.sort(strongestFirst).slice(0, this.limits.maxDependencies);
    if (all.length > kept.length) {
      truncations.push(
        `module layer truncated: kept the ${String(kept.length)} derived dependency edges with the ` +
          `strongest label and most observed edges of ${String(all.length)}; ` +
          `${String(all.length - kept.length)} were left out (limit ${String(this.limits.maxDependencies)})`,
      );
    }
    return kept.sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  }
}

/** True for a directory whose name `nodeId` would reject: empty once trimmed. */
function isBlankDirectory(directory: string): boolean {
  return directory.trim().length === 0;
}

/**
 * Resolver of the nearest package at or above a directory (the directory itself, then its parents
 * up to the root). The answer for every directory walked is remembered, so resolving all the
 * directories of a deep tree visits each distinct directory once instead of re-walking its whole
 * chain of parents (quadratic in the depth, and every step copies a path string).
 *
 * Exported for the test that counts the lookups; not part of the package's public surface.
 */
export function packageResolver(packages: ReadonlyMap<string, unknown>): (directory: string) => string | undefined {
  const cache = new Map<string, string | undefined>();
  return (directory) => {
    const walked: string[] = [];
    let current: string | undefined = directory;
    let owner: string | undefined;
    while (current !== undefined) {
      if (cache.has(current)) {
        owner = cache.get(current);
        break;
      }
      if (packages.has(current)) {
        owner = current;
        cache.set(current, current);
        break;
      }
      walked.push(current);
      current = parentDirectory(current);
    }
    for (const visited of walked) cache.set(visited, owner);
    return owner;
  };
}
