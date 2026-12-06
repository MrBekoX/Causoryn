import { withoutDerivedLayer, type Evidence, type GraphNode, type SnapshotGraph } from "@causoryn/domain";

import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  aggregateResolution,
  ARCHITECTURE_DEFAULT_MAX_MODULES,
  ArchitectureProjectionOptionsSchema,
  cmpStr,
  isTestPathOrNodes,
  matchesPrefix,
  MAX_EVIDENCE_PER_EDGE,
  MAX_TOP_EXTERNALS,
  META_ROOT_KINDS,
  normalizePosixPath,
  sanitizeExternalName,
  type ArchitectureProjection,
  type ArchitectureProjectionOptions,
  type ExternalTargetSummary,
  type ProjectedCycle,
  type ProjectedEdgeKindCount,
  type ProjectedLanguageCount,
  type ProjectedModuleEdge,
  type ProjectedResolutionCounts,
} from "./architecture-projection-types.js";
import {
  adaptiveClusterFiles,
  buildModuleLabelsAndGroups,
  computeModuleSccs,
  computeTopologicalLayers,
} from "./architecture-projection-clustering.js";
import {
  buildDeterministicFlows,
  buildEntrypointsAndContracts,
  buildEvidenceCatalog,
  buildProjectedModules,
  buildRiskHotspots,
} from "./architecture-projection-details.js";

export {
  ARCHITECTURE_DEFAULT_MAX_MODULES,
  ARCHITECTURE_MAX_MODULES,
  ARCHITECTURE_MIN_MODULES,
  ArchitectureProjectionOptionsSchema,
} from "./architecture-projection-types.js";
export type {
  ArchitectureProjection,
  ArchitectureProjectionOptions,
  ArchitectureSummaryStats,
  ExternalBoundarySummary,
  ExternalTargetSummary,
  ProjectedContract,
  ProjectedCycle,
  ProjectedEdgeKindCount,
  ProjectedEntrypoint,
  ProjectedEvidenceRecord,
  ProjectedFlow,
  ProjectedFlowStep,
  ProjectedLanguageCount,
  ProjectedModule,
  ProjectedModuleCounts,
  ProjectedModuleEdge,
  ProjectedResolutionCounts,
  ProjectedSymbolRef,
  RiskHotspot,
} from "./architecture-projection-types.js";

function assertNoDanglingEdges(snapshot: SnapshotGraph): void {
  const ids = new Set(snapshot.nodes.map((n) => n.id));
  for (const edge of snapshot.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) {
      throw new GraphRepositoryError(
        "export/dangling-edge",
        `Edge endpoint points to an unknown node: ${edge.id}`,
      );
    }
  }
}

export function projectArchitecture(
  fullSnapshot: SnapshotGraph,
  rawOptions?: ArchitectureProjectionOptions,
): ArchitectureProjection {
  const parsedOpts = ArchitectureProjectionOptionsSchema.safeParse(rawOptions ?? {});
  if (!parsedOpts.success) {
    const issue = parsedOpts.error.issues[0];
    throw new GraphRepositoryError(
      "export/invalid-options",
      `Invalid architecture projection options: ${issue?.message ?? parsedOpts.error.message}`,
    );
  }
  // The derived Package/Module layer is not part of this view: its nodes would become modules of
  // their own and its edges would double the dependencies of the directories they fold.
  const snapshot = withoutDerivedLayer(fullSnapshot);
  assertNoDanglingEdges(snapshot);

  const maxModules = parsedOpts.data.maxModules ?? ARCHITECTURE_DEFAULT_MAX_MODULES;
  const includeTests = parsedOpts.data.includeTests ?? true;
  const normalizedPrefix =
    parsedOpts.data.pathPrefix === undefined
      ? undefined
      : normalizePosixPath(parsedOpts.data.pathPrefix);

  const sortedNodes = [...snapshot.nodes].sort((a, b) => cmpStr(a.id, b.id));
  const sortedEdges = [...snapshot.edges].sort((a, b) => cmpStr(a.id, b.id));
  const sortedEvidence = [...snapshot.evidence].sort((a, b) => cmpStr(a.id, b.id));

  const nodeById = new Map<string, GraphNode>(sortedNodes.map((n) => [n.id, n]));
  const evidenceById = new Map<string, Evidence>(sortedEvidence.map((e) => [e.id, e]));

  const totalResCounts = { verified: 0, heuristic: 0, unresolved: 0 };
  const externalInboundCounts = new Map<string, number>();
  let externalEdgeCount = 0;

  for (const edge of sortedEdges) {
    totalResCounts[edge.resolution] += 1;
    const toNode = nodeById.get(edge.to);
    if (toNode?.kind === "UnknownExternal") {
      externalEdgeCount += 1;
      externalInboundCounts.set(toNode.id, (externalInboundCounts.get(toNode.id) ?? 0) + 1);
    }
  }

  const externalNodes = sortedNodes.filter((n) => n.kind === "UnknownExternal");
  const topExternalTargets: ExternalTargetSummary[] = externalNodes
    .map((n) => ({
      qualifiedName: sanitizeExternalName(n.qualifiedName),
      ...(n.language === undefined ? {} : { language: n.language }),
      inboundEdgeCount: externalInboundCounts.get(n.id) ?? 0,
    }))
    .sort((a, b) =>
      b.inboundEdgeCount !== a.inboundEdgeCount
        ? b.inboundEdgeCount - a.inboundEdgeCount
        : cmpStr(a.qualifiedName, b.qualifiedName),
    )
    .slice(0, MAX_TOP_EXTERNALS);

  const internalNodes: GraphNode[] = [];
  const fileSet = new Set<string>();
  const pathlessNodes: GraphNode[] = [];

  for (const node of sortedNodes) {
    if (META_ROOT_KINDS.has(node.kind) || node.kind === "UnknownExternal") continue;
    const rawRel = node.location?.relativePath;
    if (rawRel !== undefined) {
      const rel = normalizePosixPath(rawRel);
      if (normalizedPrefix !== undefined && !matchesPrefix(rel, normalizedPrefix)) continue;
      internalNodes.push(node);
      fileSet.add(rel);
    } else if (normalizedPrefix === undefined) {
      internalNodes.push(node);
      pathlessNodes.push(node);
    }
  }

  const langFiles = new Map<string, Set<string>>();
  const langNodes = new Map<string, number>();
  for (const node of internalNodes) {
    const lang = node.language ?? "unknown";
    langNodes.set(lang, (langNodes.get(lang) ?? 0) + 1);
    if (node.location?.relativePath !== undefined) {
      let set = langFiles.get(lang);
      if (set === undefined) {
        set = new Set();
        langFiles.set(lang, set);
      }
      set.add(normalizePosixPath(node.location.relativePath));
    }
  }
  const languages: ProjectedLanguageCount[] = [...langNodes.entries()]
    .map(([language, nodeCount]) => ({
      language,
      fileCount: langFiles.get(language)?.size ?? 0,
      nodeCount,
    }))
    .sort((a, b) =>
      b.fileCount !== a.fileCount
        ? b.fileCount - a.fileCount
        : b.nodeCount !== a.nodeCount
          ? b.nodeCount - a.nodeCount
          : cmpStr(a.language, b.language),
    );

  const sortedFiles = [...fileSet].sort(cmpStr);
  const distinctPathlessKinds = [...new Set(pathlessNodes.map((n) => n.kind))].sort(cmpStr);
  const pathlessReserve =
    pathlessNodes.length === 0
      ? 0
      : sortedFiles.length === 0
        ? maxModules
        : Math.min(Math.max(1, Math.min(distinctPathlessKinds.length, 4)), maxModules - 1);
  const pathBudget = sortedFiles.length === 0 ? 0 : Math.max(1, maxModules - pathlessReserve);
  const fileClusters =
    pathBudget > 0 ? adaptiveClusterFiles(sortedFiles, pathBudget) : [];

  const fileToClusterKey = new Map<string, string>();
  const clusterFilesByKey = new Map<string, readonly string[]>();
  for (const c of fileClusters) {
    clusterFilesByKey.set(c.key, c.files);
    for (const f of c.files) {
      fileToClusterKey.set(f, c.key);
    }
  }

  const remainingVirtualSlots = Math.max(0, maxModules - fileClusters.length);
  const pathlessKeyByNodeId = new Map<string, string>();
  if (pathlessNodes.length > 0 && remainingVirtualSlots > 0) {
    const sortedPathless = [...pathlessNodes].sort((a, b) => {
      const k = cmpStr(a.kind, b.kind);
      if (k !== 0) return k;
      const q = cmpStr(a.qualifiedName, b.qualifiedName);
      return q !== 0 ? q : cmpStr(a.id, b.id);
    });
    const distinctVirtualNames = [...new Set(sortedPathless.map((n) => n.qualifiedName))].sort(cmpStr);
    if (distinctVirtualNames.length <= remainingVirtualSlots) {
      for (const n of sortedPathless) {
        pathlessKeyByNodeId.set(n.id, `virtual:${n.qualifiedName}`);
      }
    } else if (distinctPathlessKinds.length <= remainingVirtualSlots) {
      for (const n of sortedPathless) {
        pathlessKeyByNodeId.set(n.id, `virtual:${n.kind}`);
      }
    } else {
      const directKinds = new Set(
        distinctPathlessKinds.slice(0, Math.max(0, remainingVirtualSlots - 1)),
      );
      for (const n of sortedPathless) {
        pathlessKeyByNodeId.set(
          n.id,
          directKinds.has(n.kind) ? `virtual:${n.kind}` : "virtual:other",
        );
      }
    }
  }

  const clusterNodesByKey = new Map<string, GraphNode[]>();
  const nodeIdToClusterKey = new Map<string, string>();

  for (const node of internalNodes) {
    let key: string | undefined;
    if (node.location?.relativePath !== undefined) {
      key = fileToClusterKey.get(normalizePosixPath(node.location.relativePath));
    } else {
      key = pathlessKeyByNodeId.get(node.id);
    }
    if (key === undefined) continue;
    let bucket = clusterNodesByKey.get(key);
    if (bucket === undefined) {
      bucket = [];
      clusterNodesByKey.set(key, bucket);
    }
    bucket.push(node);
    nodeIdToClusterKey.set(node.id, key);
  }

  const activeClusterKeys: string[] = [];
  for (const key of [...clusterNodesByKey.keys()].sort(cmpStr)) {
    const nodes = clusterNodesByKey.get(key) ?? [];
    if (!includeTests && isTestPathOrNodes(key, nodes)) {
      for (const n of nodes) nodeIdToClusterKey.delete(n.id);
      continue;
    }
    activeClusterKeys.push(key);
  }

  const { labels: labelByKey, groups: groupByKey } = buildModuleLabelsAndGroups(activeClusterKeys);
  const moduleIdByKey = new Map<string, string>(activeClusterKeys.map((k) => [k, `mod:${k}`]));
  const nodeToModuleId = new Map<string, string>();
  for (const [nid, key] of nodeIdToClusterKey.entries()) {
    const mid = moduleIdByKey.get(key);
    if (mid !== undefined) nodeToModuleId.set(nid, mid);
  }

  const nodeDegree = new Map<string, number>();
  const internalEdgeCountByMod = new Map<string, number>();
  const unresolvedCountByMod = new Map<string, number>();
  const evidenceIdsByMod = new Map<string, Set<string>>();

  interface EdgeAcc {
    readonly from: string;
    readonly to: string;
    weight: number;
    verified: number;
    heuristic: number;
    unresolved: number;
    readonly kinds: Map<string, number>;
    readonly evidenceIds: Set<string>;
  }
  const edgeAccMap = new Map<string, EdgeAcc>();

  const recordModEvidence = (modId: string, evIds: readonly string[]): void => {
    let set = evidenceIdsByMod.get(modId);
    if (set === undefined) {
      set = new Set();
      evidenceIdsByMod.set(modId, set);
    }
    for (const id of evIds) {
      if (evidenceById.has(id)) set.add(id);
    }
  };

  for (const edge of sortedEdges) {
    const fromMod = nodeToModuleId.get(edge.from);
    const toMod = nodeToModuleId.get(edge.to);

    if (fromMod !== undefined) {
      nodeDegree.set(edge.from, (nodeDegree.get(edge.from) ?? 0) + 1);
      if (edge.resolution === "unresolved") {
        unresolvedCountByMod.set(fromMod, (unresolvedCountByMod.get(fromMod) ?? 0) + 1);
      }
      recordModEvidence(fromMod, edge.evidenceIds);
    }
    if (toMod !== undefined) {
      nodeDegree.set(edge.to, (nodeDegree.get(edge.to) ?? 0) + 1);
      recordModEvidence(toMod, edge.evidenceIds);
    }

    if (edge.kind === "CONTAINS") continue;
    if (fromMod === undefined || toMod === undefined) continue;

    if (fromMod === toMod) {
      internalEdgeCountByMod.set(fromMod, (internalEdgeCountByMod.get(fromMod) ?? 0) + 1);
      continue;
    }

    const pairKey = `${fromMod}\0${toMod}`;
    let acc = edgeAccMap.get(pairKey);
    if (acc === undefined) {
      acc = {
        from: fromMod,
        to: toMod,
        weight: 0,
        verified: 0,
        heuristic: 0,
        unresolved: 0,
        kinds: new Map(),
        evidenceIds: new Set(),
      };
      edgeAccMap.set(pairKey, acc);
    }
    acc.weight += 1;
    acc[edge.resolution] += 1;
    acc.kinds.set(edge.kind, (acc.kinds.get(edge.kind) ?? 0) + 1);
    for (const evId of edge.evidenceIds) {
      if (evidenceById.has(evId)) acc.evidenceIds.add(evId);
    }
  }

  const activeModuleIds = activeClusterKeys.map((k) => `mod:${k}`);
  const adj = new Map<string, string[]>();
  for (const mid of activeModuleIds) adj.set(mid, []);
  for (const acc of edgeAccMap.values()) {
    adj.get(acc.from)?.push(acc.to);
  }
  for (const list of adj.values()) list.sort(cmpStr);

  const scc = computeModuleSccs(activeModuleIds, adj);

  const fanInMap = new Map<string, number>();
  const fanOutMap = new Map<string, number>();

  const projectedEdges: ProjectedModuleEdge[] = [...edgeAccMap.values()]
    .map((acc) => {
      fanOutMap.set(acc.from, (fanOutMap.get(acc.from) ?? 0) + 1);
      fanInMap.set(acc.to, (fanInMap.get(acc.to) ?? 0) + 1);
      const fromComp = scc.compOf.get(acc.from);
      const toComp = scc.compOf.get(acc.to);
      const isCycle =
        fromComp !== undefined &&
        toComp !== undefined &&
        fromComp === toComp &&
        (scc.components[fromComp]?.length ?? 0) >= 2;
      const resolutionCounts: ProjectedResolutionCounts = {
        verified: acc.verified,
        heuristic: acc.heuristic,
        unresolved: acc.unresolved,
      };
      const kinds: ProjectedEdgeKindCount[] = [...acc.kinds.entries()]
        .map(([kind, count]) => ({ kind, count }))
        .sort((a, b) => (b.count !== a.count ? b.count - a.count : cmpStr(a.kind, b.kind)));
      const evIds = [...acc.evidenceIds].sort(cmpStr).slice(0, MAX_EVIDENCE_PER_EDGE);
      return {
        id: `medge:${acc.from}->${acc.to}`,
        from: acc.from,
        to: acc.to,
        weight: acc.weight,
        resolution: aggregateResolution(resolutionCounts),
        resolutionCounts,
        kinds,
        isCycle,
        evidenceIds: evIds,
      };
    })
    .sort((a, b) => cmpStr(a.id, b.id));

  const layerByMod = computeTopologicalLayers(scc, projectedEdges);

  const cycles: ProjectedCycle[] = [];
  let cycleIndex = 0;
  for (const comp of scc.components) {
    if (comp.length < 2) continue;
    cycleIndex += 1;
    const compSet = new Set(comp);
    let edgeCount = 0;
    for (const e of projectedEdges) {
      if (compSet.has(e.from) && compSet.has(e.to)) edgeCount += 1;
    }
    cycles.push({
      id: `cycle:${String(cycleIndex)}`,
      moduleIds: comp,
      edgeCount,
    });
  }

  const projectedModules = buildProjectedModules({
    activeClusterKeys,
    clusterNodesByKey,
    clusterFilesByKey,
    labelByKey,
    groupByKey,
    layerByMod,
    fanInMap,
    fanOutMap,
    internalEdgeCountByMod,
    unresolvedCountByMod,
    evidenceIdsByMod,
    nodeDegree,
  });

  const { entrypoints, contracts } = buildEntrypointsAndContracts(
    internalNodes,
    nodeToModuleId,
  );

  const deterministicFlows = buildDeterministicFlows(
    snapshot.meta.state,
    sortedEdges,
    nodeById,
    nodeToModuleId,
    entrypoints,
  );

  const riskHotspots = buildRiskHotspots(projectedModules, scc);
  const evidenceCatalog = buildEvidenceCatalog(projectedModules, projectedEdges, evidenceById);

  return {
    meta: snapshot.meta,
    summary: {
      totalRawNodes: sortedNodes.length,
      totalRawEdges: sortedEdges.length,
      totalRawEvidence: sortedEvidence.length,
      analyzedFiles: sortedFiles.length,
      moduleCount: projectedModules.length,
      moduleEdgeCount: projectedEdges.length,
      cycleCount: cycles.length,
      entrypointCount: entrypoints.length,
      contractCount: contracts.length,
      flowCount: deterministicFlows.length,
      resolutionCounts: totalResCounts,
      languages,
      maxModulesApplied: maxModules,
      ...(normalizedPrefix === undefined ? {} : { pathPrefixApplied: normalizedPrefix }),
    },
    modules: projectedModules,
    edges: projectedEdges,
    cycles,
    entrypoints,
    contracts,
    deterministicFlows,
    externalSummary: {
      nodeCount: externalNodes.length,
      unresolvedEdgeCount: externalEdgeCount,
      topExternalTargets,
    },
    riskHotspots,
    evidenceCatalog,
  };
}
