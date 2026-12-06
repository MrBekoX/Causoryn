import {
  EDGE_KIND_SET,
  isNameResolvableNode,
  layerEdgeFilter,
  preferCodeNodes,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";

import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  CERTAINTY_STRENGTH_MAP,
  cmpImpact as cmp,
  CONTAINER_NODE_KINDS,
  DEFAULT_IMPACT_EDGE_KIND_SET,
  FILE_FORWARD_SEED_MAX_DEPTH,
  IMPACT_LIMIT_CEILINGS,
  MAX_IMPACT_PATH_EVIDENCE_IDS,
  requireImpactLimit as requireLimit,
  RESOLUTION_STRENGTH,
  toImpactEdgeRef as toEdgeRef,
  weakestImpactResolution as weakestResolution,
  type AnalyzeImpactInput,
  type ImpactAffectedNode,
  type ImpactAppliedLimits,
  type ImpactCertainty,
  type ImpactEdgeRef,
  type ImpactPath,
  type ImpactResult,
  type ImpactTargetRef,
  type ImpactTruncatedBy,
  type ImpactUnresolvedTarget,
  type KeptPath,
  type PartialPath,
} from "./impact-types.js";

export {
  DEFAULT_IMPACT_EDGE_KINDS,
  IMPACT_LIMIT_CEILINGS,
  MAX_IMPACT_EDGE_EVIDENCE_IDS,
  MAX_IMPACT_PATH_EVIDENCE_IDS,
} from "./impact-types.js";
export type {
  AnalyzeImpactInput,
  ImpactAffectedNode,
  ImpactAppliedLimits,
  ImpactCertainty,
  ImpactEdgeRef,
  ImpactPath,
  ImpactResult,
  ImpactSummary,
  ImpactSummaryCell,
  ImpactTargetRef,
  ImpactTruncatedBy,
  ImpactUnresolvedTarget,
} from "./impact-types.js";

/**
 * causoryn_analyze_impact çekirdeği — TŞ v2.1 §13 (Sayfa 12) Impact
 * sözleşmesi, §10.2 (Sayfa 10) araç girdisi (targets/depth/edgeKinds),
 * §10.3 (Sayfa 11) certainty/pathEvidenceIds örneği, §20 (Sayfa 22)
 * results resource budget, §22 (Sayfa 22) "BFS impact" test stratejisi.
 */

/**
 * Etki analizini çalıştırır: hedef(ler) → ters kenar BFS (bounded) →
 * açıklanabilir impactPaths + certainty×resolution ayrık sınıflaması.
 * Determinizmin bozulmaması için girdi dizilerinin sırasına BAĞIMLI
 * DEĞİLDİR: komşuluklar edge.id, çıktılar kanonik anahtar sırasıyla
 * üretilir.
 */
export function analyzeImpact(
  snapshot: SnapshotGraph,
  input: AnalyzeImpactInput,
): ImpactResult {
  // 1) Snapshot durumu: yalnızca yayımlanabilir snapshot sorgulanır
  //    (TŞ §9: building okuma yollarında görünmez, failed yayın akışına girmez).
  const state = snapshot.meta?.state;
  if (state !== "ready" && state !== "partial") {
    throw new GraphRepositoryError(
      "graph/impact-snapshot-state",
      `impact analysis only runs on a ready or partial snapshot; snapshot state: ${String(state)}`,
    );
  }

  // 2) Hedef girdisi: boş/blank reddedilir; yinelenen hedef tekilleşir.
  const requestedTargets = input.targets;
  if (requestedTargets === undefined || requestedTargets.length === 0) {
    throw new GraphRepositoryError(
      "graph/impact-invalid-input",
      "targets must not be empty: at least one node id or exact qualifiedName is required",
    );
  }
  for (const target of requestedTargets) {
    if (typeof target !== "string" || target.trim().length === 0) {
      throw new GraphRepositoryError(
        "graph/impact-invalid-input",
        `targets members must not be empty or blank: ${String(target)}`,
      );
    }
  }
  const uniqueTargets = [...new Set(requestedTargets)].sort(cmp);

  // 3) Sınırlar: tavan (TŞ §20) aşılırsa kırpılır ve rationale düşer.
  const rationales: string[] = [];
  const limits: ImpactAppliedLimits = {
    maxDepth: requireLimit("maxDepth", input.maxDepth, IMPACT_LIMIT_CEILINGS.maxDepth, rationales),
    maxPaths: requireLimit("maxPaths", input.maxPaths, IMPACT_LIMIT_CEILINGS.maxPaths, rationales),
    maxNodes: requireLimit("maxNodes", input.maxNodes, IMPACT_LIMIT_CEILINGS.maxNodes, rationales),
  };

  // 4) edgeKinds semantic validation: default excludes CONTAINS (includes INHERITS/IMPLEMENTS);
  //    explicit caller edgeKinds must be a subset of EDGE_KINDS and may opt into CONTAINS.
  let allowedKinds: ReadonlySet<string> = DEFAULT_IMPACT_EDGE_KIND_SET;
  const explicitContains =
    input.edgeKinds !== undefined && input.edgeKinds.includes("CONTAINS");
  if (input.edgeKinds !== undefined) {
    const invalid = input.edgeKinds.filter((kind) => !EDGE_KIND_SET.has(kind));
    if (invalid.length > 0) {
      throw new GraphRepositoryError(
        "graph/impact-invalid-input",
        `invalid edgeKinds member(s): ${invalid.join(", ")}; edgeKinds must be a subset of EDGE_KINDS`,
      );
    }
    allowedKinds = new Set(input.edgeKinds);
  }

  // 5) Node/evidence maps + reverse dependency adjacency + forward File containment map
  //    (canonical edge.id ordering for determinism).
  const nodeById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodeById.set(node.id, node);
  // The derived Package/Module layer is walked only when a target is one of its nodes (a direct
  // lookup by id); any other analysis must not climb into it through an opted-in CONTAINS edge.
  const skipsLayerEdge = layerEdgeFilter(uniqueTargets, nodeById);
  const incomingByNode = new Map<string, GraphEdge[]>();
  const forwardContainsByNode = new Map<string, GraphEdge[]>();
  const edgeRefById = new Map<string, ImpactEdgeRef>();
  const danglingEdgeIds: string[] = [];
  for (const edge of snapshot.edges) {
    if (skipsLayerEdge(edge)) continue;
    const isForwardContain = edge.kind === "CONTAINS" || edge.kind === "DECLARES";
    const isAllowedReverse = allowedKinds.has(edge.kind);
    if (!isAllowedReverse && !isForwardContain) continue;
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) {
      if (isAllowedReverse) {
        danglingEdgeIds.push(edge.id);
      }
      continue;
    }
    if (isForwardContain) {
      const fwdList = forwardContainsByNode.get(edge.from);
      if (fwdList === undefined) {
        forwardContainsByNode.set(edge.from, [edge]);
      } else {
        fwdList.push(edge);
      }
    }
    if (isAllowedReverse) {
      const list = incomingByNode.get(edge.to);
      if (list === undefined) {
        incomingByNode.set(edge.to, [edge]);
      } else {
        list.push(edge);
      }
    }
  }
  for (const list of incomingByNode.values()) list.sort((a, b) => cmp(a.id, b.id));
  for (const list of forwardContainsByNode.values()) list.sort((a, b) => cmp(a.id, b.id));
  const uniqueDangling = [...new Set(danglingEdgeIds)].sort(cmp);
  for (const edgeId of uniqueDangling) {
    rationales.push(
      `edge ignored: an endpoint is not in the snapshot node set (edge:${edgeId})`,
    );
  }
  const getEdgeRef = (edge: GraphEdge): ImpactEdgeRef => {
    const cached = edgeRefById.get(edge.id);
    if (cached !== undefined) return cached;
    const created = toEdgeRef(edge);
    edgeRefById.set(edge.id, created);
    return created;
  };

  // 6) Hedef çözümleme: önce node kimliği, sonra tam qualifiedName.
  //    0 eşleşme → unresolved; >1 eşleşme → belirsiz (adaylarla raporlanır;
  //    çekirdek otomatik kesinleştirme yapmaz — TŞ §10.3).
  const targets: ImpactTargetRef[] = [];
  const unresolvedTargets: ImpactUnresolvedTarget[] = [];
  for (const target of uniqueTargets) {
    const byId = nodeById.get(target);
    if (byId !== undefined) {
      targets.push({
        nodeId: byId.id,
        kind: byId.kind,
        qualifiedName: byId.qualifiedName,
      });
      continue;
    }
    // The derived Package/Module layer is excluded first (it is structure, not a symbol); a contract node
    // (an operationId, a message name) then never competes with a code symbol of the same name.
    const byName = preferCodeNodes(
      snapshot.nodes.filter((node) => node.qualifiedName === target && isNameResolvableNode(node)),
    );
    if (byName.length === 1) {
      const node = byName[0] as GraphNode;
      targets.push({ nodeId: node.id, kind: node.kind, qualifiedName: node.qualifiedName });
      continue;
    }
    if (byName.length === 0) {
      unresolvedTargets.push({
        target,
        reason: `target not resolved: "${target}" was not found in the published snapshot as a node id or an exact qualifiedName`,
      });
    } else {
      const candidateIds = byName.map((node) => node.id).sort(cmp);
      unresolvedTargets.push({
        target,
        reason: `ambiguous target: the exact qualifiedName "${target}" matches ${String(byName.length)} nodes (${candidateIds.join(", ")}); target it by node id`,
      });
    }
  }
  for (const entry of unresolvedTargets) {
    rationales.push(`${entry.reason}`);
  }
  const targetIdSet = new Set(targets.map((target) => target.nodeId));

  // 7) Bounded reverse BFS: simple paths, canonical edge.id expansion order.
  //    For changed File targets (when caller did not explicitly request CONTAINS),
  //    forward-seed symbols declared inside that File (downward CONTAINS/DECLARES up to
  //    2 hops into non-container symbols) so callers/implementors of symbols defined in
  //    the changed file are discovered WITHOUT traversing upward CONTAINS to Workspace.
  const keptPaths: KeptPath[] = [];
  const truncatedBy = new Set<ImpactTruncatedBy>();
  const seedsByTarget = new Map<string, string[]>();
  const containedSeedIds = new Set<string>();
  if (targets.length > 0) {
    const affectedSeen = new Set<string>();
    const queue: PartialPath[] = [];
    for (const target of targets) {
      const targetSeeds: string[] = [target.nodeId];
      queue.push({
        targetNodeId: target.nodeId,
        nodes: [target.nodeId],
        edgeRefs: [],
        weakest: "verified",
        hasUnresolved: false,
      });

      if (target.kind === "File" && !explicitContains && allowedKinds.size > 0) {
        const discoveredSymbols = new Set<string>();
        const seedFrontier: Array<{ id: string; depth: number }> = [
          { id: target.nodeId, depth: 0 },
        ];
        let seedHead = 0;
        while (seedHead < seedFrontier.length) {
          const item = seedFrontier[seedHead]!;
          seedHead += 1;
          if (item.depth >= FILE_FORWARD_SEED_MAX_DEPTH) continue;
          for (const fwdEdge of forwardContainsByNode.get(item.id) ?? []) {
            const childId = fwdEdge.to;
            if (discoveredSymbols.has(childId) || targetIdSet.has(childId)) continue;
            const childNode = nodeById.get(childId);
            if (childNode === undefined || CONTAINER_NODE_KINDS.has(childNode.kind)) continue;
            discoveredSymbols.add(childId);
            seedFrontier.push({ id: childId, depth: item.depth + 1 });
          }
        }
        const sortedContained = [...discoveredSymbols].sort(cmp);
        for (const childId of sortedContained) {
          containedSeedIds.add(childId);
          targetSeeds.push(childId);
          queue.push({
            targetNodeId: target.nodeId,
            nodes: [childId],
            edgeRefs: [],
            weakest: "verified",
            hasUnresolved: false,
          });
        }
      }
      seedsByTarget.set(target.nodeId, targetSeeds);
    }

    let head = 0;
    while (head < queue.length) {
      const partial = queue[head] as PartialPath;
      head += 1;
      const isSeed = partial.nodes.length === 1;
      if (!isSeed && keptPaths.length >= limits.maxPaths) {
        truncatedBy.add("maxPaths");
        break;
      }

      // Genişleme: ters kenarlar (to → from), edge.id sırasıyla.
      const current = partial.nodes[partial.nodes.length - 1] as string;
      const nextDepth = partial.nodes.length; // mevcut kenar sayısı + 1
      const extensions: PartialPath[] = [];
      let hasUntakenNeighbor = false;
      for (const edge of incomingByNode.get(current) ?? []) {
        const next = edge.from;
        // Basit yol + hedef/file-seed dışlaması: hedefler etki kümesine girmez,
        // yol üzerine yazılmaz (bilinçli kural, truncated SAYILMAZ).
        if (
          partial.nodes.includes(next) ||
          targetIdSet.has(next) ||
          containedSeedIds.has(next)
        ) {
          continue;
        }
        if (nextDepth > limits.maxDepth) {
          hasUntakenNeighbor = true;
          truncatedBy.add("maxDepth");
          continue;
        }
        if (!affectedSeen.has(next) && affectedSeen.size >= limits.maxNodes) {
          hasUntakenNeighbor = true;
          truncatedBy.add("maxNodes");
          continue;
        }
        affectedSeen.add(next); // kuyruğa alınan uçlar bütçeye yazılır
        extensions.push({
          targetNodeId: partial.targetNodeId,
          nodes: [...partial.nodes, next],
          edgeRefs: [...partial.edgeRefs, getEdgeRef(edge)],
          weakest: weakestResolution(partial.weakest, edge.resolution),
          hasUnresolved: partial.hasUnresolved || edge.resolution === "unresolved",
        });
      }

      if (!isSeed) {
        const depth = partial.edgeRefs.length;
        const certainty: ImpactCertainty = partial.hasUnresolved
          ? "possible"
          : depth === 1
            ? "direct"
            : "indirect";
        keptPaths.push({
          pathId: `impactpath:${String(keptPaths.length + 1).padStart(4, "0")}`,
          partial,
          certainty,
          truncated: hasUntakenNeighbor,
        });
      }
      queue.push(...extensions);
    }
  }

  // 8) ImpactPath çıktısı: kanonik yol sırası (BFS emission), kanıt
  //    birleşimi tekrarsız + sıralı + tavanlı.
  const paths: ImpactPath[] = [];
  for (const kept of keptPaths) {
    const endpointId = kept.partial.nodes[kept.partial.nodes.length - 1] as string;
    const endpoint = nodeById.get(endpointId);
    if (endpoint === undefined) continue; // savunma: snapshot'tan gelen id
    const evidenceSet = new Set<string>();
    for (const ref of kept.partial.edgeRefs) {
      for (const id of ref.evidenceIds) evidenceSet.add(id);
    }
    paths.push({
      pathId: kept.pathId,
      targetNodeId: kept.partial.targetNodeId,
      endpointNodeId: endpoint.id,
      endpointQualifiedName: endpoint.qualifiedName,
      endpointKind: endpoint.kind,
      depth: kept.partial.edgeRefs.length,
      certainty: kept.certainty,
      resolution: kept.partial.weakest,
      truncated: kept.truncated,
      edges: kept.partial.edgeRefs,
      evidenceIds: [...evidenceSet].sort(cmp).slice(0, MAX_IMPACT_PATH_EVIDENCE_IDS),
    });
  }

  // 9) Etkilenen node özetleri: en güçlü temsilî yol seçimi
  //    (certainty ↓, resolution ↓, depth ↑, pathId ↑) — deterministik.
  const candidatesByNode = new Map<string, { path: ImpactPath; targetNodeId: string }[]>();
  for (const path of paths) {
    const list = candidatesByNode.get(path.endpointNodeId);
    if (list === undefined) {
      candidatesByNode.set(path.endpointNodeId, [{ path, targetNodeId: path.targetNodeId }]);
    } else {
      list.push({ path, targetNodeId: path.targetNodeId });
    }
  }
  const affectedNodes: ImpactAffectedNode[] = [];
  for (const [nodeId, candidates] of candidatesByNode) {
    const sorted = [...candidates].sort((a, b) => {
      const certaintyGap =
        CERTAINTY_STRENGTH_MAP[b.path.certainty] - CERTAINTY_STRENGTH_MAP[a.path.certainty];
      if (certaintyGap !== 0) return certaintyGap;
      const resolutionGap =
        RESOLUTION_STRENGTH[b.path.resolution] - RESOLUTION_STRENGTH[a.path.resolution];
      if (resolutionGap !== 0) return resolutionGap;
      if (a.path.depth !== b.path.depth) return a.path.depth - b.path.depth;
      return cmp(a.path.pathId, b.path.pathId);
    });
    const representative = sorted[0];
    if (representative === undefined) continue;
    const node = nodeById.get(nodeId);
    if (node === undefined) continue;
    affectedNodes.push({
      nodeId: node.id,
      kind: node.kind,
      qualifiedName: node.qualifiedName,
      minDepth: Math.min(...sorted.map((entry) => entry.path.depth)),
      pathCount: sorted.length,
      certainty: representative.path.certainty,
      resolution: representative.path.resolution,
      truncated: representative.path.truncated,
      pathEvidenceIds: representative.path.evidenceIds,
      targetNodeIds: [...new Set(sorted.map((entry) => entry.targetNodeId))].sort(cmp),
    });
  }
  affectedNodes.sort((a, b) => {
    const nameGap = cmp(a.qualifiedName, b.qualifiedName);
    return nameGap !== 0 ? nameGap : cmp(a.nodeId, b.nodeId);
  });

  // 10) İzolasyon rationale'i: ters kenarı hiç olmayan hedef açıkça raporlanır.
  for (const target of targets) {
    const targetSeeds = seedsByTarget.get(target.nodeId) ?? [target.nodeId];
    const hasIncoming = targetSeeds.some(
      (seedId) => (incomingByNode.get(seedId) ?? []).length > 0,
    );
    if (!hasIncoming) {
      rationales.push(
        `isolated target: "${target.qualifiedName}" (${target.nodeId}) has no incoming edges; no direct dependents were found, so no impact candidates were produced`,
      );
    }
  }

  // 11) Summary matrisi: certainty × resolution AYRI hücreler (TŞ §13).
  type MutableCell = { verified: number; heuristic: number; unresolved: number };
  const emptyCell = (): MutableCell => ({ verified: 0, heuristic: 0, unresolved: 0 });
  const pathCounts: Record<ImpactCertainty, number> = { direct: 0, indirect: 0, possible: 0 };
  const nodeMatrix: Record<ImpactCertainty, MutableCell> = {
    direct: emptyCell(),
    indirect: emptyCell(),
    possible: emptyCell(),
  };
  for (const path of paths) pathCounts[path.certainty] += 1;
  for (const node of affectedNodes) nodeMatrix[node.certainty][node.resolution] += 1;

  // 12) Kesme raporu: truncatedBy sabit kanonik sırada (TŞ §20).
  const truncatedByOrder: ImpactTruncatedBy[] = ["maxDepth", "maxNodes", "maxPaths"];
  const truncatedByList = truncatedByOrder.filter((reason) => truncatedBy.has(reason));

  const uniqueRationales = [...new Set(rationales)].sort(cmp);

  return {
    snapshotId: snapshot.meta.id,
    targets,
    unresolvedTargets,
    affectedNodes,
    paths,
    summary: {
      paths: pathCounts,
      affectedNodes: nodeMatrix,
      totalPaths: paths.length,
      totalAffectedNodes: affectedNodes.length,
    },
    truncated: truncatedByList.length > 0 || paths.some((path) => path.truncated),
    truncatedBy: truncatedByList,
    limits,
    rationales: uniqueRationales,
  };
}
