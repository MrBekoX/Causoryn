import { withoutDerivedLayer, type GraphNode, type SnapshotGraph } from "@causoryn/domain";

import {
  GraphRepositoryError,
  nodeIdentityRelativePath,
} from "@causoryn/domain/ports";
import {
  AGENT_CONTEXT_CONTRACT_NODE_KIND_SET,
  cmpAgentContext as cmp,
  compareAgentContextNodeKey as compareNodeKey,
  invalidAgentContextInput as invalidInput,
  LEG_ORDER,
  PROXIMITY_EXCLUDED_NODE_KINDS,
  resolveAgentContextLimits as resolveLimits,
  validateAgentContextOptionalInputs as validateOptionalInputs,
  type AgentContextInput,
  type AgentContextLeg,
  type AgentContextResult,
  type Candidate,
  type DegradedLeg,
  type NodeTokenProfile,
} from "./agent-context-types.js";
import {
  buildNodeTokenProfile,
  buildQueryConcepts,
  runExactLexicalLeg,
  tokenizeTask,
} from "./agent-context-tokens.js";
import {
  rankAndPackCandidates,
  runContractLeg,
  runFreshnessLeg,
  runFtsLeg,
  runProximityLeg,
} from "./agent-context-legs.js";

export {
  AGENT_CONTEXT_CONTRACT_NODE_KINDS,
  AGENT_CONTEXT_LIMIT_CEILINGS,
} from "./agent-context-types.js";
export type {
  AgentContextAppliedLimits,
  AgentContextInput,
  AgentContextItem,
  AgentContextLeg,
  AgentContextResult,
  AgentContextScores,
  DegradedLeg,
  FileFreshness,
} from "./agent-context-types.js";

/**
 * Agent GPS bağlam paketini üretir: görev metnini arama sorgusu olarak
 * sıralı ayaklarla puanlar, bütçeye kadar paketler. Saf ve deterministiktir;
 * JSON'a serileştirilebilir.
 */
export function generateAgentContext(
  fullSnapshot: SnapshotGraph,
  input: AgentContextInput,
): AgentContextResult {
  // A task finds code, not structure: the derived Package/Module layer (whose names are plain
  // directory paths) takes no part in the name, search, contract or proximity legs.
  const snapshot = withoutDerivedLayer(fullSnapshot);
  // 1) Girdi sözleşmesi: görev metni zorunlu ve boş olmayan arama verisidir.
  if (typeof input.task !== "string" || input.task.trim().length === 0) {
    throw invalidInput("task must be a non-empty task description (it is used as the search query)");
  }
  validateOptionalInputs(input);

  // 2) Snapshot durumu: yalnızca yayımlanabilir snapshot işlenir.
  const state = snapshot.meta.state;
  if (state !== "ready" && state !== "partial") {
    throw new GraphRepositoryError(
      "graph/agent-context-snapshot-state",
      `agent context only runs on a ready or partial snapshot; snapshot state: ${String(state)}`,
    );
  }

  const rationales: string[] = [];
  const { tokenBudget, maxProximityDepth } = resolveLimits(input, rationales);
  const queryTokens = tokenizeTask(input.task);

  // 3) Ayak uygunluğu: girdisi olmayan ayaklar degrade edilir (hata değil).
  const degradedLegs: DegradedLeg[] = [];
  const snapshotContractSymbols = [...new Set(
    snapshot.nodes
      .filter((node) => AGENT_CONTEXT_CONTRACT_NODE_KIND_SET.has(node.kind))
      .map((node) => node.qualifiedName),
  )].sort(cmp);
  const contractProvided =
    (input.contractSymbols !== undefined && input.contractSymbols.length > 0) ||
    snapshotContractSymbols.length > 0;
  const freshnessProvided =
    input.fileFreshness !== undefined && input.fileFreshness.length > 0;
  const ftsProvided = input.symbolSearch !== undefined;
  if (!contractProvided) {
    degradedLegs.push({
      leg: "contract",
      reason:
        "contract leg skipped: the snapshot has no contract records (the ApiContract/EventContract/SchemaContract/ContractVersion surface is empty) and no contractSymbols were given (this is not an error)",
    });
  }
  if (!freshnessProvided) {
    degradedLegs.push({
      leg: "freshness",
      reason:
        "freshness leg skipped: no fileFreshness was given (no per-file updatedAt mapping)",
    });
  }
  if (!ftsProvided) {
    degradedLegs.push({
      leg: "fts",
      reason:
        "fts leg skipped: no symbolSearch store was given (symbol_fts unavailable)",
    });
  }
  const legsApplied: AgentContextLeg[] = LEG_ORDER.filter((leg) => {
    if (leg === "contract") return contractProvided;
    if (leg === "freshness") return freshnessProvided;
    if (leg === "fts") return ftsProvided;
    return true;
  });

  if (queryTokens.length === 0) {
    rationales.push(
      "the task text produced no search tokens; no leg can match an empty query set",
    );
  }

  // 4) Node/edge indexes + structural importance (non-CONTAINS degree, canonical order).
  const nodesById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodesById.set(node.id, node);
  const sortedNodes = [...snapshot.nodes].sort(compareNodeKey);
  const sortedEdges = [...snapshot.edges].sort((a, b) => cmp(a.id, b.id));

  const evidenceByEdgeId = new Map<string, readonly string[]>();
  const incidentEvidence = new Map<string, string[]>();
  const nonContainsInDegree = new Map<string, number>();
  const nonContainsOutDegree = new Map<string, number>();
  const directContainedByFile = new Map<string, string[]>();
  const containingFileIdByNodeId = new Map<string, string>();
  const fileNodeByPath = new Map<string, GraphNode>();
  const incomingCallsToExternal = new Map<string, string[]>();

  for (const node of sortedNodes) {
    if (node.kind !== "File") continue;
    const rel = nodeIdentityRelativePath(node) ?? node.qualifiedName;
    fileNodeByPath.set(rel.replace(/\\/g, "/"), node);
  }

  for (const edge of sortedEdges) {
    evidenceByEdgeId.set(edge.id, edge.evidenceIds);
    for (const endpointId of [edge.from, edge.to]) {
      const list = incidentEvidence.get(endpointId) ?? [];
      // Appended one by one, never spread into push(...) (security scan F47).
      for (const evidenceId of edge.evidenceIds) list.push(evidenceId);
      incidentEvidence.set(endpointId, list);
    }
    if (edge.kind === "CONTAINS") {
      const fromNode = nodesById.get(edge.from);
      const toNode = nodesById.get(edge.to);
      if (
        fromNode?.kind === "File" &&
        toNode !== undefined &&
        !PROXIMITY_EXCLUDED_NODE_KINDS.has(toNode.kind) &&
        toNode.kind !== "File"
      ) {
        const list = directContainedByFile.get(fromNode.id);
        if (list === undefined) {
          directContainedByFile.set(fromNode.id, [toNode.id]);
        } else {
          list.push(toNode.id);
        }
        if (!containingFileIdByNodeId.has(toNode.id)) {
          containingFileIdByNodeId.set(toNode.id, fromNode.id);
        }
      }
      continue;
    }
    if (edge.kind === "CALLS") {
      const toNode = nodesById.get(edge.to);
      if (toNode?.kind === "UnknownExternal") {
        const callers = incomingCallsToExternal.get(toNode.id);
        if (callers === undefined) {
          incomingCallsToExternal.set(toNode.id, [edge.from]);
        } else {
          callers.push(edge.from);
        }
      }
    }
    nonContainsOutDegree.set(edge.from, (nonContainsOutDegree.get(edge.from) ?? 0) + 1);
    nonContainsInDegree.set(edge.to, (nonContainsInDegree.get(edge.to) ?? 0) + 1);
  }

  const structuralImportanceByNodeId = new Map<string, number>();
  for (const node of sortedNodes) {
    let inDeg = nonContainsInDegree.get(node.id) ?? 0;
    const outDeg = nonContainsOutDegree.get(node.id) ?? 0;
    if (node.kind === "File") {
      for (const childId of directContainedByFile.get(node.id) ?? []) {
        inDeg += 0.5 * (nonContainsInDegree.get(childId) ?? 0);
      }
    }
    structuralImportanceByNodeId.set(node.id, Math.log1p(inDeg * 2 + outDeg));
  }

  const candidates = new Map<string, Candidate>();
  const getCandidate = (node: GraphNode): Candidate => {
    const existing = candidates.get(node.id);
    if (existing !== undefined) return existing;
    const created: Candidate = {
      node,
      scores: { exact: 0, proximity: 0, contract: 0, freshness: 0, fts: 0 },
      legs: new Set<AgentContextLeg>(),
      coverageRatio: 0,
      identifierOrBasenameBoost: 0,
      structuralImportance: structuralImportanceByNodeId.get(node.id) ?? 0,
    };
    candidates.set(node.id, created);
    return created;
  };

  // 5) exact-symbol & LocAgent lexical localization leg.
  const { concepts, meaningfulCount, ftsFallbackTokens } = buildQueryConcepts(input.task);
  const profilesByNodeId = new Map<string, NodeTokenProfile>();
  for (const node of sortedNodes) {
    profilesByNodeId.set(node.id, buildNodeTokenProfile(node));
  }

  runExactLexicalLeg({
    sortedNodes,
    nodesById,
    profilesByNodeId,
    directContainedByFile,
    containingFileIdByNodeId,
    fileNodeByPath,
    incomingCallsToExternal,
    concepts,
    meaningfulCount,
    getCandidate,
  });

  // 6) graph-proximity leg: bounded BFS from lexical seeds.
  runProximityLeg(
    sortedNodes,
    sortedEdges,
    nodesById,
    candidates,
    maxProximityDepth,
    getCandidate,
    rationales,
  );

  // 7) contract leg.
  if (contractProvided) {
    runContractLeg(
      sortedNodes,
      profilesByNodeId,
      queryTokens,
      input.contractSymbols,
      snapshotContractSymbols,
      getCandidate,
      rationales,
    );
  }

  // 8) fts leg.
  if (ftsProvided && input.symbolSearch !== undefined) {
    runFtsLeg(
      input.symbolSearch,
      input.task,
      snapshot.meta.id,
      queryTokens,
      ftsFallbackTokens,
      nodesById,
      getCandidate,
      rationales,
    );
  }

  // 9) freshness leg.
  if (freshnessProvided && input.fileFreshness !== undefined) {
    runFreshnessLeg(sortedNodes, input.fileFreshness, candidates);
  }

  // 10-11) Priority multipliers, composite ranking, and tokenBudget packaging.
  const packed = rankAndPackCandidates(
    candidates,
    queryTokens,
    concepts,
    tokenBudget,
    evidenceByEdgeId,
    incidentEvidence,
    rationales,
  );

  return {
    snapshotId: snapshot.meta.id,
    snapshotState: state,
    queryTokens,
    tokenBudget,
    estimatedTokens: packed.estimatedTokens,
    contextItems: packed.contextItems,
    omittedCount: packed.omittedCount,
    candidateCount: packed.candidateCount,
    legsApplied,
    degradedLegs,
    rationales,
  };
}
