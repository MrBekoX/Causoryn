import {
  isLayerEdge,
  isStructuralContainment,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";

import type {
  PublishableState,
  SnapshotBuildInput,
  WorkspaceLanguageCoverageMeta,
  WorkspaceSummaryMeta,
} from "@causoryn/domain/ports";

export interface MemoryBuild {
  readonly buildId: string;
  readonly input: SnapshotBuildInput;
  readonly nodes: Map<string, GraphNode>;
  readonly edges: Map<string, GraphEdge>;
  readonly evidence: Map<string, Evidence>;
  state: "building" | "failed";
  failureReason?: string;
}

export interface PublishedEntry {
  readonly graph: SnapshotGraph;
  readonly publishedAt: string;
  readonly serial: number;
}

export interface MemoryFileFactRecord {
  readonly workspaceId: string;
  readonly relativePath: string;
  readonly contentHash: string;
  readonly analyzerFingerprint: string;
  readonly language: string;
  readonly publicInterfaceHash: string;
  readonly nodesJson: string;
  readonly edgesJson: string;
  readonly evidenceJson: string;
  readonly importedPathsJson: string;
  readonly updatedAt: string;
}

export function fileKey(workspaceId: string, relativePath: string): string {
  return `${workspaceId}\u0000${relativePath}`;
}

export function tupleOf(entry: PublishedEntry): readonly [number, string, number] {
  return [
    entry.graph.meta.revision.sequence,
    entry.publishedAt,
    entry.serial,
  ];
}

export function isNewerEntry(candidate: PublishedEntry, than: PublishedEntry): boolean {
  const a = tupleOf(candidate);
  const b = tupleOf(than);
  if (a[0] !== b[0]) return a[0] > (b[0] as number);
  if (a[1] !== b[1]) return a[1] > (b[1] as string);
  return a[2] > (b[2] as number);
}

interface MutableLangCoverage {
  files: number;
  hasNonFileSymbols: boolean;
  hasSemanticEdges: boolean;
  verifiedEdges: number;
  heuristicEdges: number;
  unresolvedEdges: number;
}

export function buildMemoryWorkspaceSummaryMeta(
  snapshot: SnapshotGraph,
  state: PublishableState,
  stale: boolean,
): WorkspaceSummaryMeta {
  let fileCount = 0;
  const entrypoints: string[] = [];
  const frameworkSet = new Set<string>();
  const nodeById = new Map<string, GraphNode>();

  const langBuckets = new Map<string, MutableLangCoverage>();
  const ensureLang = (lang: string): MutableLangCoverage => {
    let bucket = langBuckets.get(lang);
    if (bucket === undefined) {
      bucket = {
        files: 0,
        hasNonFileSymbols: false,
        hasSemanticEdges: false,
        verifiedEdges: 0,
        heuristicEdges: 0,
        unresolvedEdges: 0,
      };
      langBuckets.set(lang, bucket);
    }
    return bucket;
  };

  for (const node of snapshot.nodes) {
    nodeById.set(node.id, node);
    if (node.kind === "File") {
      fileCount += 1;
    }
    if (node.kind === "Endpoint" || node.kind === "Handler") {
      entrypoints.push(node.qualifiedName);
      if (node.kind === "Endpoint" && typeof node.attributes.framework === "string") {
        frameworkSet.add(node.attributes.framework);
      }
    }
    if (typeof node.language === "string" && node.language.length > 0) {
      const bucket = ensureLang(node.language);
      if (node.kind === "File") {
        bucket.files += 1;
      } else if (node.kind !== "Workspace" && node.kind !== "UnknownExternal") {
        bucket.hasNonFileSymbols = true;
      }
    }
  }

  const edgeKindCounts = new Map<string, number>();
  let verified = 0;
  let heuristic = 0;
  let unresolved = 0;
  let layerEdgeTotal = 0;
  let layerEdgeUnresolved = 0;

  for (const edge of snapshot.edges) {
    edgeKindCounts.set(edge.kind, (edgeKindCounts.get(edge.kind) ?? 0) + 1);
    if (edge.resolution === "verified") {
      verified += 1;
    } else if (edge.resolution === "heuristic") {
      heuristic += 1;
    } else {
      unresolved += 1;
    }

    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    // An edge with a derived Package/Module endpoint is structure: counted above (the summary
    // stays raw) but left out of the headline coverage figures, as `coverageOf` (mcp-server) and
    // the SQL aggregation of storage-sqlite do.
    if (isLayerEdge(edge, nodeById)) {
      layerEdgeTotal += 1;
      if (edge.resolution === "unresolved") layerEdgeUnresolved += 1;
    }
    // Structural containment (Workspace, Package and Module -> child) says nothing about what an
    // analyzer resolved, so it never counts towards a language bucket.
    if (isStructuralContainment(edge, nodeById)) continue;
    const lang =
      typeof fromNode?.language === "string" && fromNode.language.length > 0
        ? fromNode.language
        : typeof toNode?.language === "string" && toNode.language.length > 0
          ? toNode.language
          : undefined;
    if (lang === undefined) continue;
    const bucket = ensureLang(lang);
    if (edge.kind !== "CONTAINS") {
      bucket.hasSemanticEdges = true;
    }
    if (edge.resolution === "verified") {
      bucket.verifiedEdges += 1;
    } else if (edge.resolution === "heuristic") {
      bucket.heuristicEdges += 1;
    } else {
      bucket.unresolvedEdges += 1;
    }
  }

  entrypoints.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const frameworks = [...frameworkSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const sortedLangs = [...langBuckets.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const languages: Array<{ readonly language: string; readonly files: number }> = [];
  const languageCoverage: WorkspaceLanguageCoverageMeta[] = [];
  for (const lang of sortedLangs) {
    const bucket = langBuckets.get(lang)!;
    if (bucket.files > 0) {
      languages.push({ language: lang, files: bucket.files });
    }
    languageCoverage.push({
      language: lang,
      files: bucket.files,
      hasNonFileSymbols: bucket.hasNonFileSymbols,
      hasSemanticEdges: bucket.hasSemanticEdges,
      verifiedEdges: bucket.verifiedEdges,
      heuristicEdges: bucket.heuristicEdges,
      unresolvedEdges: bucket.unresolvedEdges,
    });
  }

  const edgesByKind: Record<string, number> = {};
  for (const kind of [...edgeKindCounts.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    edgesByKind[kind] = edgeKindCounts.get(kind) ?? 0;
  }

  return {
    snapshotId: snapshot.meta.id,
    workspaceId: snapshot.meta.workspaceId,
    state,
    revisionId: snapshot.meta.revision.id,
    revisionSequence: snapshot.meta.revision.sequence,
    stale,
    nodeCount: snapshot.nodes.length,
    edgeCount: snapshot.edges.length,
    evidenceCount: snapshot.evidence.length,
    fileCount,
    languages,
    frameworks,
    entrypoints,
    edgesByKind,
    resolutions: {
      verified,
      heuristic,
      unresolved,
    },
    languageCoverage,
    layerEdges: { total: layerEdgeTotal, unresolved: layerEdgeUnresolved },
  };
}
