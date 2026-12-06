/**
 * The derived Package/Module layer: what it is, and the one predicate set every consumer shares.
 *
 * A derived layer node is a node the indexer synthesizes from the file tree: its kind is one of
 * `DERIVED_LAYER_NODE_KINDS` and it has no source location (no file anchor, no span). That is the
 * only definition; nodes, their edges and their structural containment are all decided from it,
 * in memory (`isDerivedLayerNode`) and in the SQL summary (`kind IN (...) AND relative_path IS
 * NULL`, kept in step by a parity test). A node of those kinds that does carry a location came
 * from an analyzer and is ordinary graph content, so the layer never hides or counts it.
 * (Adapters must not emit location-less Package/Module nodes; the indexing assembly rejects them.)
 */

/** Node kinds the indexer's derived layers create (today the Package/Module layer). */
export const DERIVED_LAYER_NODE_KINDS: ReadonlySet<string> = new Set(["Package", "Module"]);

/** The part of a node the layer predicates read; a full `GraphNode` satisfies it. */
export interface LayerNodeShape {
  readonly kind: string;
  readonly location?: unknown;
}

/** True for a node the indexer synthesized for the derived layer: a layer kind and no location. */
export function isDerivedLayerNode(node: LayerNodeShape): boolean {
  return DERIVED_LAYER_NODE_KINDS.has(node.kind) && node.location === undefined;
}

/** The one predicate every name-based lookup applies: derived-layer nodes are never candidates. */
export function isNameResolvableNode(node: LayerNodeShape): boolean {
  return !isDerivedLayerNode(node);
}

/**
 * True for an edge with a derived-layer node at either end (CONTAINS into or out of a Package or
 * Module, or a derived DEPENDS_ON). Such an edge is structure: it is left out of analyzer
 * coverage and visible only to the tools that are about the layer. An endpoint that is not in
 * `nodeById` counts as not derived.
 */
export function isLayerEdge(
  edge: { readonly from: string; readonly to: string },
  nodeById: ReadonlyMap<string, LayerNodeShape>,
): boolean {
  const from = nodeById.get(edge.from);
  const to = nodeById.get(edge.to);
  return (
    (from !== undefined && isDerivedLayerNode(from)) || (to !== undefined && isDerivedLayerNode(to))
  );
}

/**
 * True for a CONTAINS edge that leaves a structural container (the workspace root or a derived
 * layer node): it says nothing about what an analyzer resolved, so it belongs to no per-language
 * coverage bucket.
 */
export function isStructuralContainment(
  edge: { readonly kind: string; readonly from: string },
  nodeById: ReadonlyMap<string, LayerNodeShape>,
): boolean {
  if (edge.kind !== "CONTAINS") return false;
  const from = nodeById.get(edge.from);
  return from !== undefined && (from.kind === "Workspace" || isDerivedLayerNode(from));
}

/**
 * The skip predicate of a graph walk: true for an edge the walk must not follow. The layer is
 * walked only when a start node is one of its nodes (a direct lookup by id); a walk from any other
 * node must not wander into it through an opted-in CONTAINS edge or a derived DEPENDS_ON edge.
 * `nodeById` must hold every node of the snapshot, not only the layer's.
 */
export function layerEdgeFilter(
  startIds: Iterable<string>,
  nodeById: ReadonlyMap<string, LayerNodeShape>,
): (edge: { readonly from: string; readonly to: string }) => boolean {
  for (const id of startIds) {
    const start = nodeById.get(id);
    if (start !== undefined && isDerivedLayerNode(start)) return () => false;
  }
  return (edge) => isLayerEdge(edge, nodeById);
}

/**
 * Prefix of the evidence `kind` of a derivation record: a content-addressed record that carries
 * no source span by design because it states how a derived edge was folded (the file-level edge
 * kinds), not where code lies. It is complete as it is and never counts as missing data.
 */
export const DERIVATION_EVIDENCE_KIND_PREFIX = "module-layer:";

/** True for a derivation record (see `DERIVATION_EVIDENCE_KIND_PREFIX`). */
export function isDerivationEvidence(evidence: { readonly kind: string }): boolean {
  return evidence.kind.startsWith(DERIVATION_EVIDENCE_KIND_PREFIX);
}
