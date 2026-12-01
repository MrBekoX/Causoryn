import type { GraphEdge, GraphNode } from "@causoryn/domain";

import {
  nodeIdentityRelativePath,
  type SymbolSearchHit,
  type SymbolSearchStore,
} from "@causoryn/domain/ports";
import {
  cmpAgentContext as cmp,
  compareAgentContextNodeKey as compareNodeKey,
  hasTestIntent,
  isTestSourceNode,
  LEG_ORDER,
  MAX_FTS_HITS,
  MAX_ITEM_EVIDENCE_IDS,
  MAX_PROXIMITY_NODES,
  PRIORITY_MULTIPLIER_PRODUCTION,
  PRIORITY_MULTIPLIER_TEST,
  PRIORITY_MULTIPLIER_UNKNOWN_EXTERNAL,
  PROXIMITY_EXCLUDED_NODE_KINDS,
  roundScore,
  type AgentContextItem,
  type AgentContextLeg,
  type Candidate,
  type FileFreshness,
  type NodeTokenProfile,
  type ProximityNeighbor,
  type QueryConcept,
} from "./agent-context-types.js";

/**
 * Bütçeli BFS: exact seed'lerden her iki yönde, depth ve ayrık keşif tavanlı.
 */
function runProximityBfs(
  seeds: readonly GraphNode[],
  adjacency: ReadonlyMap<string, readonly ProximityNeighbor[]>,
  nodesById: ReadonlyMap<string, GraphNode>,
  maxDepth: number,
  getCandidate: (node: GraphNode) => Candidate,
): boolean {
  const visited = new Set<string>();
  for (const seed of seeds) {
    visited.add(seed.id);
    const candidate = getCandidate(seed);
    candidate.scores.proximity = 1; // depth 0 → 1/(1+0)
    candidate.legs.add("graph-proximity");
    candidate.depth = 0;
  }
  const queue: { id: string; depth: number; parentEdgeId: string }[] = [];
  for (const seed of seeds) {
    queue.push({ id: seed.id, depth: 0, parentEdgeId: "" });
  }
  let head = 0;
  let discovered = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) break;
    if (current.depth >= maxDepth) continue;
    for (const neighbor of adjacency.get(current.id) ?? []) {
      if (visited.has(neighbor.other)) continue;
      if (discovered >= MAX_PROXIMITY_NODES) return true;
      visited.add(neighbor.other);
      discovered += 1;
      const targetNode = nodesById.get(neighbor.other);
      if (targetNode === undefined) continue;
      const depth = current.depth + 1;
      const candidate = getCandidate(targetNode);
      candidate.scores.proximity = 1 / (1 + depth);
      candidate.legs.add("graph-proximity");
      candidate.depth = depth;
      candidate.parentEdgeId = neighbor.edgeId;
      queue.push({ id: neighbor.other, depth, parentEdgeId: neighbor.edgeId });
    }
  }
  return false;
}

export function runProximityLeg(
  sortedNodes: readonly GraphNode[],
  sortedEdges: readonly GraphEdge[],
  nodesById: ReadonlyMap<string, GraphNode>,
  candidates: ReadonlyMap<string, Candidate>,
  maxProximityDepth: number,
  getCandidate: (node: GraphNode) => Candidate,
  rationales: string[],
): void {
  const adjacency = new Map<string, ProximityNeighbor[]>();
  for (const node of sortedNodes) adjacency.set(node.id, []);
  for (const edge of sortedEdges) {
    const fromNode = nodesById.get(edge.from);
    const toNode = nodesById.get(edge.to);
    if (fromNode === undefined || toNode === undefined) continue;
    if (
      PROXIMITY_EXCLUDED_NODE_KINDS.has(fromNode.kind) ||
      PROXIMITY_EXCLUDED_NODE_KINDS.has(toNode.kind)
    ) {
      continue;
    }
    if (edge.kind === "CONTAINS") {
      adjacency.get(edge.from)?.push({ edgeId: edge.id, other: edge.to });
      continue;
    }
    adjacency.get(edge.from)?.push({ edgeId: edge.id, other: edge.to });
    adjacency.get(edge.to)?.push({ edgeId: edge.id, other: edge.from });
  }
  for (const neighbors of adjacency.values()) {
    neighbors.sort((a, b) => cmp(a.edgeId, b.edgeId));
  }
  const seeds = sortedNodes.filter((node) => candidates.has(node.id));
  const proximityTruncated = runProximityBfs(
    seeds,
    adjacency,
    nodesById,
    maxProximityDepth,
    getCandidate,
  );
  if (proximityTruncated) {
    rationales.push(
      `graph-proximity ceiling reached: exploration was limited to ${String(MAX_PROXIMITY_NODES)} nodes (resource budget)`,
    );
  }
}

export function runContractLeg(
  sortedNodes: readonly GraphNode[],
  profilesByNodeId: ReadonlyMap<string, NodeTokenProfile>,
  queryTokens: readonly string[],
  inputContractSymbols: readonly string[] | undefined,
  snapshotContractSymbols: readonly string[],
  getCandidate: (node: GraphNode) => Candidate,
  rationales: string[],
): void {
  const contractSet = new Set<string>([
    ...(inputContractSymbols ?? []),
    ...snapshotContractSymbols,
  ]);
  if (queryTokens.length === 0) {
    rationales.push(
      "contract: an empty query set cannot intersect any contract (leg ran, no contribution)",
    );
  }
  for (const node of sortedNodes) {
    if (!contractSet.has(node.qualifiedName)) continue;
    const profile = profilesByNodeId.get(node.id);
    if (profile === undefined) continue;
    const intersects = queryTokens.some((token) => profile.primaryExact.has(token));
    if (!intersects) continue;
    const candidate = getCandidate(node);
    candidate.scores.contract = 1;
    candidate.legs.add("contract");
  }
}

export function runFtsLeg(
  symbolSearch: SymbolSearchStore,
  task: string,
  snapshotId: string,
  queryTokens: readonly string[],
  ftsFallbackTokens: readonly string[],
  nodesById: ReadonlyMap<string, GraphNode>,
  getCandidate: (node: GraphNode) => Candidate,
  rationales: string[],
): void {
  if (queryTokens.length === 0) {
    rationales.push(
      "fts: the store was not queried for an empty query set (leg ran, no contribution)",
    );
    return;
  }

  const primaryHits = symbolSearch.searchSymbols(task, MAX_FTS_HITS, snapshotId);
  let droppedUnknown = 0;

  if (primaryHits.length > 0 || ftsFallbackTokens.length <= 1) {
    const seen = new Set<string>();
    let rank = 0;
    for (const hit of primaryHits) {
      if (seen.has(hit.nodeId)) continue;
      seen.add(hit.nodeId);
      const node = nodesById.get(hit.nodeId);
      if (node === undefined) {
        droppedUnknown += 1;
        continue;
      }
      if (PROXIMITY_EXCLUDED_NODE_KINDS.has(node.kind)) continue;
      rank += 1;
      const candidate = getCandidate(node);
      if (candidate.scores.fts < 1 / rank) candidate.scores.fts = 1 / rank;
      candidate.legs.add("fts");
    }
  } else {
    const perTokenLimit = Math.min(20, MAX_FTS_HITS);
    const aggregated = new Map<
      string,
      { node: GraphNode; matchedQueries: number; bestRank: number }
    >();
    const unknownIds = new Set<string>();
    for (const token of ftsFallbackTokens) {
      const tokenHits: readonly SymbolSearchHit[] =
        symbolSearch.searchSymbols(token, perTokenLimit, snapshotId);
      const seenInToken = new Set<string>();
      let rank = 0;
      for (const hit of tokenHits) {
        if (seenInToken.has(hit.nodeId)) continue;
        seenInToken.add(hit.nodeId);
        const node = nodesById.get(hit.nodeId);
        if (node === undefined) {
          unknownIds.add(hit.nodeId);
          continue;
        }
        if (PROXIMITY_EXCLUDED_NODE_KINDS.has(node.kind)) continue;
        rank += 1;
        const prev = aggregated.get(node.id);
        if (prev === undefined) {
          aggregated.set(node.id, { node, matchedQueries: 1, bestRank: rank });
        } else {
          prev.matchedQueries += 1;
          if (rank < prev.bestRank) prev.bestRank = rank;
        }
      }
    }
    droppedUnknown = unknownIds.size;
    for (const entry of aggregated.values()) {
      const candidate = getCandidate(entry.node);
      const coverageComponent = entry.matchedQueries / ftsFallbackTokens.length;
      const rankComponent = 1 / entry.bestRank;
      const ftsScore = coverageComponent * 0.8 + rankComponent * 0.2;
      if (candidate.scores.fts < ftsScore) candidate.scores.fts = ftsScore;
      candidate.legs.add("fts");
    }
  }

  if (droppedUnknown > 0) {
    rationales.push(
      `fts: dropped ${String(droppedUnknown)} hit(s) whose nodeId is not in the snapshot`,
    );
  }
}

export function runFreshnessLeg(
  sortedNodes: readonly GraphNode[],
  fileFreshness: readonly FileFreshness[],
  candidates: ReadonlyMap<string, Candidate>,
): void {
  const fileUpdatedAt = new Map<string, string>();
  for (const record of fileFreshness) {
    if (record.relativePath.length === 0 || record.updatedAt.length === 0) {
      continue;
    }
    const existing = fileUpdatedAt.get(record.relativePath);
    if (existing === undefined || cmp(record.updatedAt, existing) > 0) {
      fileUpdatedAt.set(record.relativePath, record.updatedAt);
    }
  }
  const distinct = [...new Set(fileUpdatedAt.values())].sort(cmp).reverse();
  const scoreOfTimestamp = new Map<string, number>();
  distinct.forEach((timestamp, index) => {
    scoreOfTimestamp.set(
      timestamp,
      (distinct.length - index) / distinct.length,
    );
  });
  for (const node of sortedNodes) {
    const relativePath = nodeIdentityRelativePath(node);
    if (relativePath === undefined) continue;
    const updatedAt = fileUpdatedAt.get(relativePath);
    if (updatedAt === undefined) continue;
    const score = scoreOfTimestamp.get(updatedAt);
    if (score === undefined) continue;
    const candidate = candidates.get(node.id);
    if (candidate === undefined) continue;
    candidate.scores.freshness = score;
    candidate.legs.add("freshness");
  }
}

function resolveEvidenceIds(
  candidate: Candidate,
  evidenceByEdgeId: ReadonlyMap<string, readonly string[]>,
  incidentEvidence: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  const raw =
    candidate.depth !== undefined &&
    candidate.depth >= 1 &&
    candidate.parentEdgeId !== undefined &&
    candidate.parentEdgeId.length > 0
      ? (evidenceByEdgeId.get(candidate.parentEdgeId) ?? [])
      : (incidentEvidence.get(candidate.node.id) ?? []);
  return [...new Set(raw)].sort(cmp).slice(0, MAX_ITEM_EVIDENCE_IDS);
}

/** Katkı veren en güçlü (erken) ayaka göre SABİT şablon reason. */
function resolveReason(candidate: Candidate): string {
  for (const leg of LEG_ORDER) {
    if (!candidate.legs.has(leg)) continue;
    switch (leg) {
      case "exact-symbol":
        return "exact-symbol: task tokens exactly match the symbol name tokens";
      case "graph-proximity": {
        const depth = candidate.depth ?? 0;
        return `graph-proximity: connected to an exactly matched symbol at edge depth ${String(depth)}`;
      }
      case "contract":
        return "contract: contract surface symbol that shares tokens with the task";
      case "freshness":
        return "freshness: ranked by file freshness";
      case "fts":
        return "fts: symbol_fts match";
    }
  }
  return "agent-context: structural candidate";
}

/** Item inşası: alan sırası çıktı JSON determinizmini sabitler. */
function buildItem(
  candidate: Candidate,
  evidenceByEdgeId: ReadonlyMap<string, readonly string[]>,
  incidentEvidence: ReadonlyMap<string, readonly string[]>,
): AgentContextItem {
  const node = candidate.node;
  const relativePath = nodeIdentityRelativePath(node);
  const location = node.location;
  const legs: AgentContextLeg[] = LEG_ORDER.filter((leg) =>
    candidate.legs.has(leg),
  );
  const evidenceIds = resolveEvidenceIds(
    candidate,
    evidenceByEdgeId,
    incidentEvidence,
  );
  const reason = resolveReason(candidate);
  const body: Omit<AgentContextItem, "estimatedTokens"> = {
    nodeId: node.id,
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(relativePath === undefined ? {} : { relativePath }),
    ...(location === undefined
      ? {}
      : { span: { startLine: location.startLine, endLine: location.endLine } }),
    legs,
    scores: {
      exact: candidate.scores.exact,
      proximity: candidate.scores.proximity,
      contract: candidate.scores.contract,
      freshness: candidate.scores.freshness,
      fts: candidate.scores.fts,
    },
    ...(candidate.depth === undefined
      ? {}
      : { proximityDepth: candidate.depth }),
    evidenceIds,
    reason,
  };
  return {
    ...body,
    estimatedTokens: Math.ceil(JSON.stringify(body).length / 4),
  };
}

export interface PackedAgentContext {
  readonly contextItems: readonly AgentContextItem[];
  readonly estimatedTokens: number;
  readonly omittedCount: number;
  readonly candidateCount: number;
}

export function rankAndPackCandidates(
  candidates: ReadonlyMap<string, Candidate>,
  queryTokens: readonly string[],
  concepts: readonly QueryConcept[],
  tokenBudget: number,
  evidenceByEdgeId: ReadonlyMap<string, readonly string[]>,
  incidentEvidence: ReadonlyMap<string, readonly string[]>,
  rationales: string[],
): PackedAgentContext {
  const queryMentionsTests = hasTestIntent(queryTokens, concepts);
  for (const candidate of candidates.values()) {
    const multiplier =
      candidate.node.kind === "UnknownExternal"
        ? PRIORITY_MULTIPLIER_UNKNOWN_EXTERNAL
        : !queryMentionsTests && isTestSourceNode(candidate.node)
          ? PRIORITY_MULTIPLIER_TEST
          : PRIORITY_MULTIPLIER_PRODUCTION;
    if (multiplier !== 1) {
      candidate.scores.exact = roundScore(candidate.scores.exact * multiplier);
      candidate.scores.proximity = roundScore(candidate.scores.proximity * multiplier);
      candidate.scores.contract = roundScore(candidate.scores.contract * multiplier);
      candidate.scores.freshness = roundScore(candidate.scores.freshness * multiplier);
      candidate.scores.fts = roundScore(candidate.scores.fts * multiplier);
    }
  }

  const ranked = [...candidates.values()].sort((a, b) => {
    const byScores =
      b.scores.exact - a.scores.exact ||
      b.scores.proximity - a.scores.proximity ||
      b.scores.contract - a.scores.contract ||
      b.scores.freshness - a.scores.freshness ||
      b.scores.fts - a.scores.fts;
    if (byScores !== 0) return byScores;
    const byLocAgent =
      b.coverageRatio - a.coverageRatio ||
      b.identifierOrBasenameBoost - a.identifierOrBasenameBoost ||
      b.structuralImportance - a.structuralImportance;
    if (byLocAgent !== 0) return byLocAgent;
    return compareNodeKey(a.node, b.node);
  });

  if (ranked.length === 0) {
    rationales.push(
      `the ${String(queryTokens.length)} task token(s) produced no candidates in any leg; returning an empty context`,
    );
  }

  const contextItems: AgentContextItem[] = [];
  let totalEstimatedTokens = 0;
  let omittedCount = 0;
  for (const candidate of ranked) {
    const item = buildItem(candidate, evidenceByEdgeId, incidentEvidence);
    if (totalEstimatedTokens + item.estimatedTokens <= tokenBudget) {
      contextItems.push(item);
      totalEstimatedTokens += item.estimatedTokens;
    } else {
      omittedCount = ranked.length - contextItems.length;
      rationales.push(
        `tokenBudget exhausted: ${String(omittedCount)} candidate(s) left out of the package (applied budget ${String(tokenBudget)})`,
      );
      break;
    }
  }

  return {
    contextItems,
    estimatedTokens: totalEstimatedTokens,
    omittedCount,
    candidateCount: ranked.length,
  };
}
