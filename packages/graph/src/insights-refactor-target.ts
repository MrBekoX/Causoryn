import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import { cmp, nodePath, ownerPrefix } from "./insights-graph-shared.js";
import type { RefactorTarget } from "./insights-refactor-types.js";

/** Lookups and target resolution shared by the rename and safe-delete previews (built once per call). */

export interface SnapshotIndex {
  readonly nodeById: ReadonlyMap<string, GraphNode>;
  readonly byQualifiedName: ReadonlyMap<string, readonly GraphNode[]>;
  readonly fileByPath: ReadonlyMap<string, GraphNode>;
}

export function buildSnapshotIndex(snapshot: SnapshotGraph): SnapshotIndex {
  const nodeById = new Map<string, GraphNode>();
  const byQualifiedName = new Map<string, GraphNode[]>();
  const fileByPath = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) {
    nodeById.set(node.id, node);
    const same = byQualifiedName.get(node.qualifiedName);
    if (same === undefined) byQualifiedName.set(node.qualifiedName, [node]);
    else same.push(node);
    if (node.kind === "File") fileByPath.set(node.qualifiedName, node);
  }
  return { nodeById, byQualifiedName, fileByPath };
}

export type TargetResolution =
  | { readonly status: "ok"; readonly node: GraphNode }
  | { readonly status: "unresolved-target" }
  | { readonly status: "ambiguous-target"; readonly candidates: readonly string[] };

/** A node id wins; otherwise an exact qualifiedName that matches exactly one node. */
export function resolveTarget(index: SnapshotIndex, symbol: string): TargetResolution {
  const byId = index.nodeById.get(symbol);
  if (byId !== undefined) return { status: "ok", node: byId };
  const byName = index.byQualifiedName.get(symbol) ?? [];
  if (byName.length === 1) return { status: "ok", node: byName[0] as GraphNode };
  if (byName.length === 0) return { status: "unresolved-target" };
  return { status: "ambiguous-target", candidates: byName.map((node) => node.id).sort(cmp) };
}

export function targetOf(node: GraphNode): RefactorTarget {
  const relativePath = nodePath(node);
  return {
    nodeId: node.id,
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(relativePath === undefined ? {} : { relativePath }),
  };
}

/**
 * The owning type of a member: a structural parent found by the scan, else the node named by
 * the qualified-name prefix in the same file ("Owner.member").
 */
export function owningNodes(
  index: SnapshotIndex,
  node: GraphNode,
  structuralOwners: readonly GraphNode[],
): readonly GraphNode[] {
  if (structuralOwners.length > 0) return structuralOwners;
  const prefix = ownerPrefix(node.qualifiedName);
  if (prefix === undefined) return [];
  const path = nodePath(node);
  const found = (index.byQualifiedName.get(prefix) ?? []).find((other) => nodePath(other) === path);
  return found === undefined ? [] : [found];
}
