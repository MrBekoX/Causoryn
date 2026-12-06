import { isDerivedLayerNode } from "./derived-layer.js";
import type { GraphEdge } from "./graph-types.js";
import type { SnapshotGraph } from "./snapshot-types.js";

/**
 * The snapshot as it reads without the derived Package/Module layer: no node of a derived-layer
 * kind, no edge that touches one, and no evidence that only those edges cited (the layer's
 * manifest anchors and derivation records). Evidence that a kept edge cites, or that no edge
 * cites, stays.
 *
 * A layer node is one the indexer synthesized (see `isDerivedLayerNode`): a Package/Module-kind
 * node with no source location. A node of those kinds that carries a location is ordinary graph
 * content, so the view keeps it.
 *
 * Every consumer that is not about the layer (documentation export, agent context, graph diff,
 * verification, onboarding outside `topModules`, ...) reads this view, so its output is the one it
 * gave before the layer existed. The snapshot itself is returned untouched when it has no layer
 * node, so a workspace without the layer pays nothing.
 */
export function withoutDerivedLayer(snapshot: SnapshotGraph): SnapshotGraph {
  const layerIds = new Set<string>();
  for (const node of snapshot.nodes) {
    if (isDerivedLayerNode(node)) layerIds.add(node.id);
  }
  if (layerIds.size === 0) return snapshot;

  const edges: GraphEdge[] = [];
  const keptEvidence = new Set<string>();
  const droppedEvidence = new Set<string>();
  for (const edge of snapshot.edges) {
    const isLayer = layerIds.has(edge.from) || layerIds.has(edge.to);
    if (!isLayer) edges.push(edge);
    for (const evidenceId of edge.evidenceIds) {
      (isLayer ? droppedEvidence : keptEvidence).add(evidenceId);
    }
  }
  return {
    meta: snapshot.meta,
    nodes: snapshot.nodes.filter((node) => !layerIds.has(node.id)),
    edges,
    evidence: snapshot.evidence.filter(
      (record) => keptEvidence.has(record.id) || !droppedEvidence.has(record.id),
    ),
  };
}
