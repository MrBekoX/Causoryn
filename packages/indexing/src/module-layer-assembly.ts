import { createEdge, nodeId, type GraphNode, type SourceSpan } from "@causoryn/domain";
import type { GraphRepository } from "@causoryn/domain/ports";
import { derivedDependencyEvidenceKind } from "@causoryn/graph";

import type { BuildPublisher, OpenedBuild } from "./build-publisher.js";
import { appendAll, toEvidence } from "./graph-assembly.js";
import { INDEXING_VERSION } from "./index-service-types.js";
import type { InventoryEntry } from "./inventory.js";
import type { ModuleLayer, ModuleLayerCollector } from "./module-layer.js";
import { detectPackageManifests } from "./package-manifests.js";

export interface ModuleLayerOutcome {
  /** Run warnings of the layer (evidence-cap note, truncation announcements). */
  readonly warnings: readonly string[];
  /** True when a limit left facts out; the run must then be published partial. */
  readonly truncated: boolean;
  readonly packageCount: number;
  readonly moduleCount: number;
  readonly dependencyCount: number;
}

function layerNode(
  workspaceId: string,
  kind: "Package" | "Module",
  directory: string,
  attributes: Record<string, unknown>,
): GraphNode {
  return {
    id: nodeId({ workspaceId, kind, qualifiedName: directory }),
    kind,
    qualifiedName: directory,
    // Language-neutral on purpose: a language tag would make the layer count towards the
    // per-language coverage of the files it groups.
    attributes,
  };
}

/**
 * Pipeline entry: derives the layer (before the transaction opens, so the write lock is not held
 * while the tree is folded), adds it to the build `opened` (inside the run's transaction), appends
 * the layer's warnings to the run warnings and returns whether a limit left facts out, in which
 * case the run must be published partial. Package manifests come from the inventory the run
 * already read; nothing is read from disk here.
 */
export function finishModuleLayer(
  publisher: BuildPublisher,
  opened: OpenedBuild,
  collector: ModuleLayerCollector,
  entries: readonly InventoryEntry[],
  warnings: string[],
): boolean {
  if (!collector.enabled) return false;
  const layer = collector.derive(detectPackageManifests(entries));
  const outcome = publisher.withTransaction(() =>
    addModuleLayer(publisher.repository, publisher.workspaceId, opened.buildId, opened.workspaceNode, layer),
  );
  appendAll(warnings, outcome.warnings);
  return outcome.truncated;
}

/**
 * Adds an already derived Package/Module layer to a finished build: Package and Module nodes,
 * `Workspace -> Package`, `Package -> Module` (or `Workspace -> Module` for a module that no
 * package encloses) and `Module -> File` CONTAINS edges, and `Module -> Module` DEPENDS_ON edges
 * folded from the file-level IMPORTS and CALLS edges.
 *
 * Every verified edge carries evidence that exists in the build: the file's inventory evidence,
 * the package manifest's span, or the evidence ids of the underlying edges.
 */
export function addModuleLayer(
  repository: GraphRepository,
  workspaceId: string,
  buildId: string,
  workspaceNode: GraphNode,
  layer: ModuleLayer,
): ModuleLayerOutcome {
  const packageNodes = new Map<string, GraphNode>();
  // Per package: the manifest span, and the containment record created the first time a module
  // needs it (a record no edge cites would be evidence of nothing).
  const manifestEvidence = new Map<
    string,
    { readonly span: SourceSpan; containment?: string }
  >();
  const containmentEvidenceOf = (directory: string): string | undefined => {
    const entry = manifestEvidence.get(directory);
    if (entry === undefined) return undefined;
    if (entry.containment === undefined) {
      const record = toEvidence(workspaceId, {
        kind: "inventory",
        span: entry.span,
        analyzerId: "causoryn-indexing",
        analyzerVersion: INDEXING_VERSION,
        rationale: "module layer: the directory lies under the package root marked by this manifest",
      });
      repository.addEvidence(buildId, record);
      entry.containment = record.id;
    }
    return entry.containment;
  };
  for (const pkg of layer.packages) {
    // Structure only: counts that move with every added file or module are not stored (they would
    // make compare_architecture report the node as changed on every edit); they are the node's
    // CONTAINS edges.
    const node = layerNode(workspaceId, "Package", pkg.directory, {
      directory: pkg.directory,
      ...(pkg.name === undefined ? {} : { name: pkg.name }),
      manifests: [...pkg.manifests],
      ...(pkg.omittedManifests > 0 ? { omittedManifests: pkg.omittedManifests } : {}),
      ecosystems: [...pkg.ecosystems],
      manifestPath: pkg.manifestPath,
      ...(pkg.parentPackage === undefined ? {} : { parentPackage: pkg.parentPackage }),
    });
    packageNodes.set(pkg.directory, node);
    repository.addNode(buildId, node);

    const span = { relativePath: pkg.manifestPath, startLine: 1, endLine: 1, sourceHash: pkg.manifestHash };
    const anchor = toEvidence(workspaceId, {
      kind: "inventory",
      span,
      analyzerId: "causoryn-indexing",
      analyzerVersion: INDEXING_VERSION,
      rationale: "package manifest: the manifest file marks this directory as a package root",
    });
    repository.addEvidence(buildId, anchor);
    manifestEvidence.set(pkg.directory, { span });
    repository.addEdge(
      buildId,
      createEdge({
        workspaceId,
        kind: "CONTAINS",
        from: workspaceNode.id,
        to: node.id,
        resolution: "verified",
        evidenceIds: [anchor.id],
      }),
    );
  }

  const moduleNodes = new Map<string, GraphNode>();
  for (const module of layer.modules) {
    const node = layerNode(workspaceId, "Module", module.directory, {
      directory: module.directory,
      languages: [...module.languages],
      ...(module.package === undefined ? {} : { package: module.package }),
    });
    moduleNodes.set(module.directory, node);
    repository.addNode(buildId, node);
  }

  for (const module of layer.modules) {
    const node = moduleNodes.get(module.directory) as GraphNode;
    const owner = module.package === undefined ? undefined : packageNodes.get(module.package);
    const ownerEvidence = module.package === undefined ? undefined : containmentEvidenceOf(module.package);
    const parent = owner ?? workspaceNode;
    const parentEvidence = ownerEvidence ?? (module.files[0]?.evidenceId as string);
    repository.addEdge(
      buildId,
      createEdge({
        workspaceId,
        kind: "CONTAINS",
        from: parent.id,
        to: node.id,
        resolution: "verified",
        evidenceIds: [parentEvidence],
      }),
    );
    for (const file of module.files) {
      repository.addEdge(
        buildId,
        createEdge({
          workspaceId,
          kind: "CONTAINS",
          from: node.id,
          to: file.nodeId,
          resolution: "verified",
          evidenceIds: [file.evidenceId],
        }),
      );
    }
  }

  // One derivation record per distinct set of folded kinds, listed first in the edge's evidence
  // (the edge has no attribute bag): `scope: modules` rules read the kinds back from it.
  const derivationIds = new Map<string, string>();
  for (const dependency of layer.dependencies) {
    const from = moduleNodes.get(dependency.from);
    const to = moduleNodes.get(dependency.to);
    if (from === undefined || to === undefined) continue;
    const kind = derivedDependencyEvidenceKind(dependency.kinds);
    let derivationId = derivationIds.get(kind);
    if (derivationId === undefined) {
      const record = toEvidence(workspaceId, {
        kind,
        analyzerId: "causoryn-indexing",
        analyzerVersion: INDEXING_VERSION,
        rationale: `module layer: derived from ${dependency.kinds.join(" and ")} edges between files of the two directories`,
      });
      repository.addEvidence(buildId, record);
      derivationId = record.id;
      derivationIds.set(kind, derivationId);
    }
    repository.addEdge(
      buildId,
      createEdge({
        workspaceId,
        kind: "DEPENDS_ON",
        from: from.id,
        to: to.id,
        resolution: dependency.resolution,
        evidenceIds: [derivationId, ...dependency.evidenceIds],
      }),
    );
  }

  return {
    warnings: layer.warnings,
    truncated: layer.truncated,
    packageCount: layer.packages.length,
    moduleCount: layer.modules.length,
    dependencyCount: layer.dependencies.length,
  };
}
