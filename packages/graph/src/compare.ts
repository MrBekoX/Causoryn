import {
  API_SURFACE_NODE_KIND_SET,
  compareIdentityKey,
  compareStrings,
  copyIdentity,
  deepFreeze,
  describeNodeDelta,
  edgeChangeSortKey,
  edgeKeyOf,
  nodeChangeSortKey,
  renameSortKey,
  validateContentSet,
  type ArchitectureDiff,
  type CompareContentSet,
  type CompareEdge,
  type CompareNodeIdentity,
  type DiffContentSetsOptions,
  type EdgeChange,
  type NodeChange,
} from "./compare-types.js";
import { matchRenameCandidates } from "./compare-rename.js";

export {
  API_SURFACE_NODE_KINDS,
  COMPARE_WARNING_RENAME_MATCHING_SKIPPED,
  compareIdentityKey,
  createSharedRenameMatchingBudget,
  RENAME_MATCHING_BUDGET,
} from "./compare-types.js";
export type {
  ArchitectureDiff,
  CompareContentSet,
  CompareEdge,
  CompareNode,
  CompareNodeIdentity,
  DiffContentSetsOptions,
  EdgeChange,
  NodeChange,
  RenameComponents,
  RenameConfidence,
  RenameMatch,
  SharedRenameMatchingBudget,
  UncertainMatch,
} from "./compare-types.js";

/**
 * Saf Architecture Diff çekirdeği: iki içerik kümesi → belgeli, deterministik
 * diff. Girdi sırasından bağımsızdır; sonuç derin dondurulur (ADR-005 geleneği).
 * Rename matching is bounded by RENAME_MATCHING_BUDGET; when it is skipped the
 * diff keeps its shape and `options.onWarning` receives the reason.
 */
export function diffContentSets(
  base: CompareContentSet,
  target: CompareContentSet,
  options: DiffContentSetsOptions = {},
): ArchitectureDiff {
  const baseSet = validateContentSet(base);
  const targetSet = validateContentSet(target);

  // 1) Ortak kimlikler: değişen/değişmeyen; yalnız tabanda/yalnız hedefte olanlar.
  const changed: NodeChange[] = [];
  const changedByKey = new Map<string, NodeChange>();
  let unchangedNodeCount = 0;
  const baseOnlyKeys: string[] = [];
  for (const key of baseSet.sortedKeys) {
    const own = baseSet.nodesByKey.get(key);
    if (own === undefined) continue; // imkânsız; savunma katmanı
    const counterpart = targetSet.nodesByKey.get(key);
    if (counterpart === undefined) {
      baseOnlyKeys.push(key);
      continue;
    }
    const delta = describeNodeDelta(own.node, counterpart.node);
    if (delta === null) {
      unchangedNodeCount += 1;
      continue;
    }
    const change: NodeChange = {
      classification: "changed",
      node: counterpart.identity,
      ...(delta.changeType.length === 0 ? {} : { changeType: delta.changeType }),
      ...(delta.changedAttributeKeys.length === 0
        ? {}
        : { changedAttributeKeys: delta.changedAttributeKeys }),
    };
    changed.push(change);
    changedByKey.set(key, change);
  }
  const targetOnlyKeys = targetSet.sortedKeys.filter(
    (key) => !baseSet.nodesByKey.has(key),
  );

  // 2) Rename matching: taban çıkarılanları sırayla, en iyi hedef adayla eşle.
  const removedCandidates = baseOnlyKeys.map((key) => {
    const node = baseSet.nodesByKey.get(key);
    if (node === undefined) throw new Error("internal error: removed rename candidate is missing");
    return node;
  });
  const addedCandidates = targetOnlyKeys.map((key) => {
    const node = targetSet.nodesByKey.get(key);
    if (node === undefined) throw new Error("internal error: added rename candidate is missing");
    return node;
  });

  const { renamed, uncertain, consumedTargetKeys, consumedBaseKeys, renameMap } =
    matchRenameCandidates(removedCandidates, addedCandidates, options);

  // 3) Eşleşmeyen artıklar: bağımsız ekleme/çıkarma.
  const added: NodeChange[] = [];
  for (const key of targetOnlyKeys) {
    if (consumedTargetKeys.has(key)) continue;
    const node = targetSet.nodesByKey.get(key);
    if (node === undefined) continue;
    added.push({ classification: "added", node: node.identity });
  }
  const removed: NodeChange[] = [];
  for (const key of baseOnlyKeys) {
    if (consumedBaseKeys.has(key)) continue;
    const node = baseSet.nodesByKey.get(key);
    if (node === undefined) continue;
    removed.push({ classification: "removed", node: node.identity });
  }

  // 4) Kenarlar: taban kenarları güvenli rename'lerle hedef kimlik uzayına
  //    çevrilir; sonra doğrudan anahtar karşılaştırması yapılır. Kenar
  //    kimlikleri her iki kümede de tekil zorlandığından (compare/duplicate-edge)
  //    eşleşme kova sırasına değil yalnızca anahtara bağlıdır.
  const translate = (identity: CompareNodeIdentity): CompareNodeIdentity => {
    const mapped = renameMap.get(compareIdentityKey(identity));
    return mapped === undefined ? copyIdentity(identity) : copyIdentity(mapped);
  };
  const baseEdgeIndex = new Map<string, CompareEdge>();
  for (const edge of baseSet.edges) {
    baseEdgeIndex.set(edgeKeyOf(edge.kind, translate(edge.from), translate(edge.to)), edge);
  }

  const edgeAdded: EdgeChange[] = [];
  const edgeRemoved: EdgeChange[] = [];
  const edgeChanged: EdgeChange[] = [];
  let edgeUnchangedCount = 0;
  for (const edge of targetSet.edges) {
    const key = edgeKeyOf(edge.kind, edge.from, edge.to);
    const counterpart = baseEdgeIndex.get(key);
    if (counterpart !== undefined) baseEdgeIndex.delete(key);
    if (counterpart === undefined) {
      edgeAdded.push({
        changeType: "added",
        kind: edge.kind,
        from: copyIdentity(edge.from),
        to: copyIdentity(edge.to),
        targetResolution: edge.resolution,
      });
      continue;
    }
    if (counterpart.resolution === edge.resolution) {
      edgeUnchangedCount += 1;
    } else {
      edgeChanged.push({
        changeType: "resolution-changed",
        kind: edge.kind,
        from: copyIdentity(edge.from),
        to: copyIdentity(edge.to),
        baseResolution: counterpart.resolution,
        targetResolution: edge.resolution,
      });
    }
  }
  for (const edge of baseEdgeIndex.values()) {
    edgeRemoved.push({
      changeType: "removed",
      kind: edge.kind,
      from: copyIdentity(edge.from),
      to: copyIdentity(edge.to),
      baseResolution: edge.resolution,
    });
  }

  // 5) Kanonik düzen: her dizi belirleyici anahtarla sıralanır (girdi sırası
  //    sonucu etkilemez — determinizm invariant'ı).
  added.sort((a, b) => compareStrings(nodeChangeSortKey(a), nodeChangeSortKey(b)));
  removed.sort((a, b) => compareStrings(nodeChangeSortKey(a), nodeChangeSortKey(b)));
  changed.sort((a, b) => compareStrings(nodeChangeSortKey(a), nodeChangeSortKey(b)));
  renamed.sort((a, b) => compareStrings(renameSortKey(a), renameSortKey(b)));
  uncertain.sort((a, b) => compareStrings(renameSortKey(a), renameSortKey(b)));
  edgeAdded.sort((a, b) => compareStrings(edgeChangeSortKey(a), edgeChangeSortKey(b)));
  edgeRemoved.sort((a, b) => compareStrings(edgeChangeSortKey(a), edgeChangeSortKey(b)));
  edgeChanged.sort((a, b) => compareStrings(edgeChangeSortKey(a), edgeChangeSortKey(b)));

  // 6) API yüzeyi: endpoint/contract türlerindeki değişimlerin izdüşümü.
  const inSurface = (identity: CompareNodeIdentity): boolean =>
    API_SURFACE_NODE_KIND_SET.has(identity.kind);
  const apiSurface = {
    added: added.filter((change) => inSurface(change.node)),
    removed: removed.filter((change) => inSurface(change.node)),
    changed: changed.filter((change) => inSurface(change.node)),
    renamed: renamed.filter((match) => inSurface(match.from)),
    uncertain: uncertain.filter((match) => inSurface(match.from)),
  };

  return deepFreeze({
    added,
    removed,
    changed,
    renamed,
    uncertain,
    unchangedNodeCount,
    edges: {
      added: edgeAdded,
      removed: edgeRemoved,
      changed: edgeChanged,
      unchangedCount: edgeUnchangedCount,
    },
    apiSurface,
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      renamed: renamed.length,
      uncertain: uncertain.length,
      unchangedNodes: unchangedNodeCount,
      edgeAdded: edgeAdded.length,
      edgeRemoved: edgeRemoved.length,
      edgeChanged: edgeChanged.length,
      edgeUnchanged: edgeUnchangedCount,
      apiSurfaceChanges:
        apiSurface.added.length +
        apiSurface.removed.length +
        apiSurface.changed.length +
        apiSurface.renamed.length +
        apiSurface.uncertain.length,
    },
  });
}
