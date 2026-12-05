import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import {
  isTestPath,
  keepSmallest,
  languageOf,
  lastIdentifier,
  nodePath,
  REGISTRATION_KINDS,
  STRUCTURAL_EDGE_KINDS,
  USAGE_EDGE_KINDS,
} from "./insights-graph-shared.js";

/**
 * Phase 1 of dead-code analysis: ONE pass over the edges that records everything the later
 * phases ask about. Every collection is a Map/Set (no scans) and every bounded sample keeps the
 * smallest ids, so the index is identical for any node/edge array order.
 */

export const MAX_EVIDENCE_PER_NODE = 8;

export interface UsageCount {
  nonTest: number;
  test: number;
}

export interface UsageIndex {
  readonly nodeById: ReadonlyMap<string, GraphNode>;
  readonly idsByQualifiedName: ReadonlyMap<string, readonly string[]>;
  readonly fileByPath: ReadonlyMap<string, GraphNode>;
  /** Incoming usage per node id (self loops and external targets excluded). */
  readonly usage: ReadonlyMap<string, UsageCount>;
  /** Incoming usage per declaring file path (usage from a different file). */
  readonly fileUsage: ReadonlyMap<string, UsageCount>;
  /** The smallest evidence ids of structural edges that declare a node. */
  readonly declaredEvidence: ReadonlyMap<string, readonly string[]>;
  /** The smallest evidence ids of test usage edges per target node. */
  readonly testEvidence: ReadonlyMap<string, readonly string[]>;
  /** Member id → ids of every non-file container that declares it (a list: no parent is dropped by edge order). */
  readonly ownersOf: ReadonlyMap<string, readonly string[]>;
  /** Ids of nodes that inherit or implement something. */
  readonly heritageFrom: ReadonlySet<string>;
  readonly registeredNodes: ReadonlySet<string>;
  readonly registeredPaths: ReadonlySet<string>;
  /** Nodes some heuristic edge lists among several candidate targets. */
  readonly ambiguousTargets: ReadonlySet<string>;
  /** Last identifiers of unresolved calls (possible dynamic dispatch). */
  readonly dynamicNames: ReadonlySet<string>;
  /** File id → ids of the files it imports. */
  readonly importAdjacency: ReadonlyMap<string, readonly string[]>;
  /** File ids that another file imports. */
  readonly importedFileIds: ReadonlySet<string>;
  readonly importLanguages: ReadonlySet<string>;
  readonly usageLanguages: ReadonlySet<string>;
  /** Languages with at least one REFERENCES edge: type, JSX and value references are visible only for these. */
  readonly referenceLanguages: ReadonlySet<string>;
}

function bump(map: Map<string, UsageCount>, key: string, isTest: boolean): void {
  const current = map.get(key) ?? { nonTest: 0, test: 0 };
  if (isTest) current.test += 1;
  else current.nonTest += 1;
  map.set(key, current);
}

function sample(map: Map<string, string[]>, key: string, ids: readonly string[]): void {
  let list = map.get(key);
  if (list === undefined) {
    list = [];
    map.set(key, list);
  }
  for (const id of ids) keepSmallest(list, id, MAX_EVIDENCE_PER_NODE);
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

export function collectUsage(snapshot: SnapshotGraph): UsageIndex {
  const nodeById = new Map<string, GraphNode>();
  const idsByQualifiedName = new Map<string, string[]>();
  const fileByPath = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) {
    nodeById.set(node.id, node);
    push(idsByQualifiedName, node.qualifiedName, node.id);
    if (node.kind === "File") fileByPath.set(node.qualifiedName, node);
  }

  const usage = new Map<string, UsageCount>();
  const fileUsage = new Map<string, UsageCount>();
  const testEvidence = new Map<string, string[]>();
  const declaredEvidence = new Map<string, string[]>();
  const ownersOf = new Map<string, string[]>();
  const heritageFrom = new Set<string>();
  const registeredNodes = new Set<string>();
  const registeredPaths = new Set<string>();
  const ambiguousTargets = new Set<string>();
  const dynamicNames = new Set<string>();
  const importAdjacency = new Map<string, string[]>();
  const importedFileIds = new Set<string>();
  const importLanguages = new Set<string>();
  const usageLanguages = new Set<string>();
  const referenceLanguages = new Set<string>();

  for (const edge of snapshot.edges) {
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;

    if (STRUCTURAL_EDGE_KINDS.has(edge.kind)) {
      sample(declaredEvidence, to.id, edge.evidenceIds);
      if (from.kind !== "File" && from.kind !== "Workspace") push(ownersOf, to.id, from.id);
      continue;
    }
    if (edge.ambiguity !== undefined) {
      for (const candidate of edge.ambiguity.candidates) {
        if (nodeById.has(candidate)) ambiguousTargets.add(candidate);
        else for (const id of idsByQualifiedName.get(candidate) ?? []) ambiguousTargets.add(id);
      }
    }
    if (edge.kind === "INHERITS" || edge.kind === "IMPLEMENTS") heritageFrom.add(from.id);
    if (REGISTRATION_KINDS.has(edge.kind)) {
      registeredNodes.add(from.id);
      const path = nodePath(from);
      if (path !== undefined) registeredPaths.add(path);
    }
    const isTestsEdge = edge.kind === "TESTS";
    if (!USAGE_EDGE_KINDS.has(edge.kind) && !isTestsEdge) continue;

    const fromLanguage = languageOf(from);
    if (fromLanguage !== undefined) {
      usageLanguages.add(fromLanguage);
      if (edge.kind === "IMPORTS") importLanguages.add(fromLanguage);
      if (edge.kind === "REFERENCES") referenceLanguages.add(fromLanguage);
    }
    if (edge.kind === "IMPORTS" && from.kind === "File" && to.kind === "File") {
      push(importAdjacency, from.id, to.id);
      if (from.id !== to.id) importedFileIds.add(to.id);
    }
    if (to.kind === "UnknownExternal") {
      if (edge.resolution === "unresolved" && edge.kind === "CALLS") {
        dynamicNames.add(lastIdentifier(to.qualifiedName));
      }
      continue;
    }
    if (from.id === to.id) continue;

    const fromPath = nodePath(from);
    const isTest = from.kind === "Test" || isTestsEdge || isTestPath(fromPath);
    bump(usage, to.id, isTest);
    const toPath = nodePath(to);
    if (toPath !== undefined && toPath !== fromPath) bump(fileUsage, toPath, isTest);
    if (isTest) sample(testEvidence, to.id, edge.evidenceIds);
  }

  return {
    nodeById,
    idsByQualifiedName,
    fileByPath,
    usage,
    fileUsage,
    declaredEvidence,
    testEvidence,
    ownersOf,
    heritageFrom,
    registeredNodes,
    registeredPaths,
    ambiguousTargets,
    dynamicNames,
    importAdjacency,
    importedFileIds,
    importLanguages,
    usageLanguages,
    referenceLanguages,
  };
}
