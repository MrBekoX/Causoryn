import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

/** Module/Package layer of a snapshot as sorted plain strings, for readable assertions. */
export interface ModuleLayerView {
  readonly packages: readonly string[];
  readonly modules: readonly string[];
  /** `Kind:from -> Kind:to` for CONTAINS edges of the layer (Workspace -> File excluded). */
  readonly contains: readonly string[];
  /** `from -> to resolution` for Module -> Module DEPENDS_ON edges. */
  readonly dependsOn: readonly string[];
}

const LAYER_KINDS: ReadonlySet<string> = new Set(["Package", "Module"]);

function label(node: GraphNode): string {
  return `${node.kind}:${node.qualifiedName}`;
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function pathOf(node: GraphNode): string | undefined {
  const fromAttributes = node.attributes["relativePath"];
  return node.location?.relativePath ?? (typeof fromAttributes === "string" ? fromAttributes : undefined);
}

function directoryOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  return slash < 0 ? "." : relativePath.slice(0, slash);
}

const STRENGTH = { verified: 2, heuristic: 1, unresolved: 0 } as const;
const LABEL = ["unresolved", "heuristic", "verified"] as const;

/**
 * Independent oracle of the Module -> Module dependencies: folds the snapshot's own IMPORTS and
 * CALLS edges by the directory of the files they connect, labelled with the weakest underlying
 * resolution. Same `from -> to resolution` strings (sorted) as `ModuleLayerView.dependsOn`.
 */
export function dependsOnFromFileEdges(snapshot: SnapshotGraph): string[] {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const weakest = new Map<string, number>();
  for (const edge of snapshot.edges) {
    if (edge.kind !== "IMPORTS" && edge.kind !== "CALLS") continue;
    const fromNode = byId.get(edge.from);
    const toNode = byId.get(edge.to);
    if (fromNode === undefined || toNode === undefined) continue;
    const fromPath = pathOf(fromNode);
    const toPath = pathOf(toNode);
    if (fromPath === undefined || toPath === undefined) continue;
    const from = directoryOf(fromPath);
    const to = directoryOf(toPath);
    if (from === to) continue;
    const key = `${from} -> ${to}`;
    weakest.set(key, Math.min(weakest.get(key) ?? 2, STRENGTH[edge.resolution]));
  }
  return sorted([...weakest.entries()].map(([key, strength]) => `${key} ${LABEL[strength] ?? "unresolved"}`));
}

export function moduleLayerOf(snapshot: SnapshotGraph): ModuleLayerView {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const contains: string[] = [];
  const dependsOn: string[] = [];
  for (const edge of snapshot.edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (edge.kind === "CONTAINS" && (LAYER_KINDS.has(from.kind) || LAYER_KINDS.has(to.kind))) {
      contains.push(`${label(from)} -> ${label(to)}`);
    }
    if (edge.kind === "DEPENDS_ON" && from.kind === "Module" && to.kind === "Module") {
      dependsOn.push(`${from.qualifiedName} -> ${to.qualifiedName} ${edge.resolution}`);
    }
  }
  return {
    packages: sorted(snapshot.nodes.filter((n) => n.kind === "Package").map((n) => n.qualifiedName)),
    modules: sorted(snapshot.nodes.filter((n) => n.kind === "Module").map((n) => n.qualifiedName)),
    contains: sorted(contains),
    dependsOn: sorted(dependsOn),
  };
}
