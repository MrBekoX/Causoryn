import { isDerivedLayerNode, type EdgeKind, type Evidence, type GraphEdge, type GraphNode } from "@causoryn/domain";

import { derivedDependencyKinds } from "./derived-dependency.js";

/**
 * Edge selection of a `no-cycles` rule with `scope: modules` (the derived Package/Module layer).
 *
 * - A `DEPENDS_ON` edge the indexer derived from file-level IMPORTS/CALLS carries a derivation
 *   record (see `derived-dependency.ts`) and is used only when the kinds it folds meet the
 *   rule's `edgeKinds`, so the rule keeps its exact meaning: an `[IMPORTS]` rule never sees a
 *   CALLS-only dependency. A rule that lists `DEPENDS_ON` itself uses every `DEPENDS_ON` edge.
 * - Every other edge kind is used when the rule lists it, as in any other scope.
 * - An edge between a directory and its own ancestor or descendant directory is containment, not
 *   dependency between independent modules (a barrel is the usual case); it is dropped, so a
 *   cycle needs distinct, unrelated directories. The root "." is the ancestor of all.
 *
 * The returned edges carry only their source evidence: the derivation record is bookkeeping.
 */
export function selectModuleScopeEdges(
  edges: readonly GraphEdge[],
  nodeById: ReadonlyMap<string, GraphNode>,
  evidence: readonly Evidence[],
  ruleKinds: ReadonlySet<EdgeKind>,
): GraphEdge[] {
  const derivationKinds = new Map<string, readonly EdgeKind[]>();
  for (const record of evidence) {
    const kinds = derivedDependencyKinds(record.kind);
    if (kinds !== undefined) derivationKinds.set(record.id, kinds);
  }

  const selected: GraphEdge[] = [];
  for (const edge of edges) {
    let used = ruleKinds.has(edge.kind);
    let sourceEvidence = edge.evidenceIds;
    if (edge.kind === "DEPENDS_ON") {
      const folded = new Set<EdgeKind>();
      const own: string[] = [];
      for (const id of edge.evidenceIds) {
        const kinds = derivationKinds.get(id);
        if (kinds === undefined) own.push(id);
        else for (const kind of kinds) folded.add(kind);
      }
      if (folded.size > 0) {
        used = used || [...folded].some((kind) => ruleKinds.has(kind));
        sourceEvidence = own;
      }
    }
    if (!used) continue;
    if (isContainmentPair(nodeById.get(edge.from), nodeById.get(edge.to))) continue;
    selected.push(sourceEvidence === edge.evidenceIds ? edge : { ...edge, evidenceIds: sourceEvidence });
  }
  return selected;
}

function isDirectoryNode(node: GraphNode | undefined): node is GraphNode {
  return node !== undefined && isDerivedLayerNode(node);
}

/** One directory is the other's ancestor ("/"-aligned prefix; "." is the ancestor of all). */
function isContainmentPair(from: GraphNode | undefined, to: GraphNode | undefined): boolean {
  if (!isDirectoryNode(from) || !isDirectoryNode(to)) return false;
  return isAncestorOf(from.qualifiedName, to.qualifiedName) || isAncestorOf(to.qualifiedName, from.qualifiedName);
}

function isAncestorOf(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return false;
  return ancestor === "." || descendant.startsWith(`${ancestor}/`);
}
