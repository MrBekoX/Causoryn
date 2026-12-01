import type {
  GraphEdge,
  GraphNode,
  Resolution,
  SnapshotGraph,
} from "@causoryn/domain";

import {
  MATCH_LEVEL_STRENGTH,
  type RawSignal,
  type TestPlanAppliedLimits,
  type TestPlanCandidate,
  type TestPlanEdgeRef,
  type TestPlanSymbolRef,
  type TestPlanTruncatedBy,
} from "./test-plan-types.js";

export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Güç sıralaması: verified en güçlü, unresolved en zayıf (TŞ §13). */
const RESOLUTION_STRENGTH: Readonly<Record<Resolution, number>> = {
  verified: 3,
  heuristic: 2,
  unresolved: 1,
};

function weakestResolution(a: Resolution, b: Resolution): Resolution {
  return RESOLUTION_STRENGTH[a] <= RESOLUTION_STRENGTH[b] ? a : b;
}

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

/** Son uzantıyı keser; gizli dosya (.rc) korumasıyla. */
function stripLastExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return name;
  return name.slice(0, idx);
}

/**
 * Snapshot dosya yolundan test-affinity taban adı: "X.test.ts" → "X",
 * "X.spec.ts" → "X", "XTests.cs" → "X". Affinity yoksa null.
 */
function testAffinityBase(filePath: string): string | null {
  const stem = stripLastExtension(basenameOf(filePath));
  for (const marker of [".test", ".spec", ".tests"]) {
    if (stem.length > marker.length && stem.endsWith(marker)) {
      return stem.slice(0, stem.length - marker.length);
    }
  }
  for (const suffix of ["Tests", "Test", "Spec"]) {
    if (stem.length > suffix.length && stem.endsWith(suffix)) {
      return stem.slice(0, stem.length - suffix.length);
    }
  }
  return null;
}

/** Değişen dosya yolundan isim bağlamı tabanı: "src/a/X.ts" → "X". */
function changedFileBase(path: string): string {
  return stripLastExtension(basenameOf(path));
}

/** Sembol adının son nokta segmenti: "A.B.XService" → "XService". */
function lastSegment(qualifiedName: string): string {
  const idx = qualifiedName.lastIndexOf(".");
  return idx === -1 ? qualifiedName : qualifiedName.slice(idx + 1);
}

/** File node'unun yol karşılığı (TS adapter convention'ı önceliklidir). */
export function filePathOf(node: GraphNode): string {
  return node.qualifiedName.includes("/")
    ? node.qualifiedName
    : (node.location?.relativePath ?? node.qualifiedName);
}

function toEdgeRef(edge: GraphEdge): TestPlanEdgeRef {
  return {
    edgeId: edge.id,
    kind: edge.kind,
    from: edge.from,
    to: edge.to,
    resolution: edge.resolution,
    evidenceIds: [...edge.evidenceIds].sort(cmp),
  };
}

/** call-site BFS kısmi zinciri (impact.ts PartialPath örüntüsü). */
interface PartialCallChain {
  readonly nodes: readonly string[];
  readonly edgeRefs: readonly TestPlanEdgeRef[];
  readonly weakest: Resolution;
}

/** Sinyal 1 — direct: değişen her node'a gelen TESTS kenarları. */
export function collectDirectSignals(
  changedNodes: readonly GraphNode[],
  incomingTests: ReadonlyMap<string, readonly GraphEdge[]>,
  nodeById: ReadonlyMap<string, GraphNode>,
  rawSignals: RawSignal[],
): void {
  for (const changed of changedNodes) {
    for (const edge of incomingTests.get(changed.id) ?? []) {
      const test = nodeById.get(edge.from);
      if (test === undefined) continue; // savunma: snapshot'tan gelen id
      rawSignals.push({
        testNodeId: test.id,
        testQualifiedName: test.qualifiedName,
        testKind: test.kind,
        changedNodeId: changed.id,
        matchLevel: "direct",
        strength: MATCH_LEVEL_STRENGTH.direct,
        resolution: edge.resolution,
        depth: 1,
        reason: `direct: "${test.qualifiedName}" (${test.kind}) is linked to changed "${changed.qualifiedName}" by a TESTS edge (edge: ${edge.id}, resolution: ${edge.resolution})`,
        edgeRefs: [toEdgeRef(edge)],
        evidenceIds: [...edge.evidenceIds],
      });
    }
  }
}

/**
 * Sinyal 2 — call-site: değişen SEMBOLLERden ters CALLS BFS (basit yollar,
 * edge.id kanonik sırası). Test node'una ulaşan zincir adaydır; test
 * node'undan ileri genişlenmez; node başına tek (en kısa) zincir tutulur.
 */
export function collectCallSiteSignals(
  identifiedSymbols: readonly TestPlanSymbolRef[],
  incomingCalls: ReadonlyMap<string, readonly GraphEdge[]>,
  nodeById: ReadonlyMap<string, GraphNode>,
  limits: TestPlanAppliedLimits,
  rawSignals: RawSignal[],
  truncatedBy: Set<TestPlanTruncatedBy>,
): void {
  const callSiteRecorded = new Set<string>();
  let signalBudgetReached = false;
  for (const symbol of identifiedSymbols) {
    if (signalBudgetReached) break;
    const rootKind = nodeById.get(symbol.nodeId)?.kind;
    if (rootKind === "Test") continue; // kök zaten test node'u: sinyal yok
    const enqueued = new Set<string>([symbol.nodeId]);
    const queue: PartialCallChain[] = [
      { nodes: [symbol.nodeId], edgeRefs: [], weakest: "verified" },
    ];
    let head = 0;
    while (head < queue.length) {
      const partial = queue[head] as PartialCallChain;
      head += 1;
      const current = partial.nodes[partial.nodes.length - 1] as string;
      for (const edge of incomingCalls.get(current) ?? []) {
        const next = edge.from;
        if (partial.nodes.includes(next)) continue; // basit yol
        const nextDepth = partial.edgeRefs.length + 1;
        if (nextDepth > limits.maxDepth) {
          truncatedBy.add("maxDepth");
          continue;
        }
        const nextNode = nodeById.get(next);
        if (nextNode === undefined) continue; // savunma: dangling
        const weakest = weakestResolution(partial.weakest, edge.resolution);
        if (nextNode.kind === "Test") {
          const recordKey = `${symbol.nodeId}\u0000${next}`;
          if (!callSiteRecorded.has(recordKey)) {
            callSiteRecorded.add(recordKey);
            if (rawSignals.length >= limits.maxCandidates) {
              signalBudgetReached = true;
              truncatedBy.add("maxCandidates");
              break;
            }
            const chainIds = [...partial.edgeRefs, toEdgeRef(edge)]
              .map((ref) => ref.edgeId)
              .join(" → ");
            rawSignals.push({
              testNodeId: nextNode.id,
              testQualifiedName: nextNode.qualifiedName,
              testKind: nextNode.kind,
              changedNodeId: symbol.nodeId,
              matchLevel: "call-site",
              strength: MATCH_LEVEL_STRENGTH["call-site"],
              resolution: weakest,
              depth: nextDepth,
              reason: `call-site: test "${nextNode.qualifiedName}" reaches changed symbol "${symbol.qualifiedName}" through a ${String(nextDepth)}-step CALLS chain (weakest resolution: ${weakest}; chain: ${chainIds})`,
              edgeRefs: [...partial.edgeRefs, toEdgeRef(edge)],
              evidenceIds: [...partial.edgeRefs, toEdgeRef(edge)].flatMap(
                (ref) => ref.evidenceIds,
              ),
            });
          }
          continue; // test node'undan ileri gidilmez
        }
        if (enqueued.has(next)) continue;
        enqueued.add(next);
        queue.push({
          nodes: [...partial.nodes, next],
          edgeRefs: [...partial.edgeRefs, toEdgeRef(edge)],
          weakest,
        });
      }
      if (signalBudgetReached) break;
    }
  }
}

/**
 * Sinyal 3 — naming: değişen dosya adı/sembol adı ↔ snapshot test dosyası
 * isim bağlamı. Resolution daima heuristic; kenar/kanıt yok.
 */
export function collectNamingSignals(
  snapshot: SnapshotGraph,
  identifiedSymbols: readonly TestPlanSymbolRef[],
  matchedFileNodes: readonly GraphNode[],
  fileNodeByPath: ReadonlyMap<string, GraphNode>,
  nodeById: ReadonlyMap<string, GraphNode>,
  rawSignals: RawSignal[],
): void {
  const testBaseToPath = new Map<string, string[]>();
  const testNodeByPath = new Map<string, GraphNode[]>();
  for (const node of snapshot.nodes) {
    if (node.kind === "File") {
      const base = testAffinityBase(filePathOf(node));
      if (base !== null) {
        const list = testBaseToPath.get(base);
        if (list === undefined) testBaseToPath.set(base, [filePathOf(node)]);
        else if (!list.includes(filePathOf(node))) list.push(filePathOf(node));
      }
    } else if (node.kind === "Test" && node.location !== undefined) {
      const path = node.location.relativePath;
      const list = testNodeByPath.get(path);
      if (list === undefined) testNodeByPath.set(path, [node]);
      else list.push(node);
      const base = testAffinityBase(path);
      if (base !== null) {
        const bases = testBaseToPath.get(base);
        if (bases === undefined) testBaseToPath.set(base, [path]);
        else if (!bases.includes(path)) bases.push(path);
      }
    }
  }
  for (const list of testBaseToPath.values()) list.sort(cmp);
  for (const list of testNodeByPath.values()) {
    list.sort((a, b) => cmp(a.qualifiedName, b.qualifiedName));
  }

  const baseOrigins = new Map<string, Set<string>>();
  const addOrigin = (base: string, nodeId: string): void => {
    const set = baseOrigins.get(base);
    if (set === undefined) baseOrigins.set(base, new Set([nodeId]));
    else set.add(nodeId);
  };
  for (const symbol of identifiedSymbols) {
    addOrigin(lastSegment(symbol.qualifiedName), symbol.nodeId);
  }
  for (const node of matchedFileNodes) {
    addOrigin(changedFileBase(filePathOf(node)), node.id);
  }

  for (const base of [...baseOrigins.keys()].sort(cmp)) {
    const originIds = baseOrigins.get(base) ?? new Set<string>();
    const paths = testBaseToPath.get(base) ?? [];
    for (const path of paths) {
      const testNodes = testNodeByPath.get(path) ?? [];
      const fileNode = fileNodeByPath.get(path);
      const targets: GraphNode[] =
        testNodes.length > 0 ? testNodes : fileNode === undefined ? [] : [fileNode];
      for (const target of targets) {
        for (const originId of [...originIds].sort(cmp)) {
          const originNode = nodeById.get(originId);
          if (originNode === undefined) continue;
          if (target.id === originId) continue; // kendine isim bağlamı adayı yok
          rawSignals.push({
            testNodeId: target.id,
            testQualifiedName: target.qualifiedName,
            testKind: target.kind,
            changedNodeId: originId,
            matchLevel: "naming",
            strength: MATCH_LEVEL_STRENGTH.naming,
            resolution: "heuristic",
            depth: 0,
            reason: `naming: path "${path}" matches changed name "${base}" by test-file naming convention (heuristic, low confidence; file-name similarity alone is not evidence)`,
            edgeRefs: [],
            evidenceIds: [],
          });
        }
      }
    }
  }
}

/**
 * Birleşme + kanonik aday sırası + kimlik ataması; maxCandidates bütçesi.
 * (changedNodeId, testNodeId) başına tek aday; en güçlü sinyal kazanır,
 * evidence birleşimi tüm sinyallerden toplanır.
 */
export function mergeRawSignals(
  rawSignals: readonly RawSignal[],
  nodeById: ReadonlyMap<string, GraphNode>,
  maxCandidates: number,
  truncatedBy: Set<TestPlanTruncatedBy>,
): TestPlanCandidate[] {
  const grouped = new Map<string, RawSignal[]>();
  for (const signal of rawSignals) {
    const key = `${signal.changedNodeId}\u0000${signal.testNodeId}`;
    const list = grouped.get(key);
    if (list === undefined) grouped.set(key, [signal]);
    else list.push(signal);
  }

  const merged: TestPlanCandidate[] = [];
  for (const signals of grouped.values()) {
    const sorted = [...signals].sort((a, b) => {
      if (a.strength !== b.strength) return b.strength - a.strength;
      if (a.depth !== b.depth) return a.depth - b.depth;
      const aEdge = a.edgeRefs[0]?.edgeId ?? "";
      const bEdge = b.edgeRefs[0]?.edgeId ?? "";
      const edgeGap = cmp(aEdge, bEdge);
      if (edgeGap !== 0) return edgeGap;
      return cmp(a.reason, b.reason);
    });
    const strongest = sorted[0];
    if (strongest === undefined) continue;
    const evidence = new Set<string>();
    for (const signal of sorted) {
      for (const id of signal.evidenceIds) evidence.add(id);
    }
    const changedNode = nodeById.get(strongest.changedNodeId);
    if (changedNode === undefined) continue; // savunma
    merged.push({
      candidateId: "",
      testNodeId: strongest.testNodeId,
      testQualifiedName: strongest.testQualifiedName,
      testKind: strongest.testKind,
      changedNodeId: strongest.changedNodeId,
      changedQualifiedName: changedNode.qualifiedName,
      matchLevel: strongest.matchLevel,
      resolution: strongest.resolution,
      depth: strongest.depth,
      reason: strongest.reason,
      evidenceIds: [...evidence].sort(cmp),
      edges: strongest.edgeRefs,
    });
  }

  merged.sort((a, b) => {
    const changedGap = cmp(a.changedNodeId, b.changedNodeId);
    if (changedGap !== 0) return changedGap;
    const strengthGap =
      MATCH_LEVEL_STRENGTH[b.matchLevel] - MATCH_LEVEL_STRENGTH[a.matchLevel];
    if (strengthGap !== 0) return strengthGap;
    const testGap = cmp(a.testNodeId, b.testNodeId);
    if (testGap !== 0) return testGap;
    return 0;
  });

  let candidates = merged;
  if (merged.length > maxCandidates) {
    candidates = merged.slice(0, maxCandidates);
    truncatedBy.add("maxCandidates");
  }
  return candidates.map((candidate, index) => ({
    ...candidate,
    candidateId: `testplan:${String(index + 1).padStart(4, "0")}`,
  }));
}
