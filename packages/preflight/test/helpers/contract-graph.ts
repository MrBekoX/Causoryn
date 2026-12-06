import {
  createSnapshot,
  nodeId,
  type EdgeKind,
  type NodeKind,
  type Resolution,
  type SnapshotEdgeInput,
  type SnapshotGraph,
  type SnapshotNodeInput,
  type SourceSpan,
} from "@causoryn/domain";

/**
 * Fixture helpers of the contract-link preflight tests: synthetic snapshot graphs
 * shaped like what the analyzers and the contract index emit. One definition of the node, edge
 * and evidence shape, so the test files cannot drift apart when the domain shape changes.
 */

export interface NodeRef {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

export interface Graph {
  readonly nodes: SnapshotNodeInput[];
  readonly edges: SnapshotEdgeInput[];
}

export const CREATED_AT = "2026-12-06T09:00:00.000Z";

export function span(relativePath: string, startLine = 1, endLine = 10): SourceSpan {
  return { relativePath, startLine, endLine, sourceHash: `sha256:${relativePath}` };
}

/** The id of a node in `workspaceId`. */
export function idOf(
  workspaceId: string,
  kind: NodeKind,
  qualifiedName: string,
  relativePath?: string,
): string {
  return nodeId({
    workspaceId,
    kind,
    qualifiedName,
    ...(relativePath === undefined ? {} : { relativePath }),
  });
}

/** A code or contract node anchored on `relativePath` (the way the adapters and the index emit them). */
export function node(kind: NodeKind, qualifiedName: string, relativePath: string): SnapshotNodeInput {
  return { kind, qualifiedName, relativePath, location: span(relativePath) };
}

/** A node of the derived layer: no location, no relativePath (what the module layer synthesizes). */
export function layerNode(kind: "Package" | "Module", qualifiedName: string): SnapshotNodeInput {
  return { kind, qualifiedName };
}

export function ref(kind: NodeKind, qualifiedName: string, relativePath?: string): NodeRef {
  return { kind, qualifiedName, ...(relativePath === undefined ? {} : { relativePath }) };
}

export function edge(
  kind: EdgeKind,
  from: NodeRef,
  to: NodeRef,
  resolution: Resolution = "verified",
): SnapshotEdgeInput {
  const where = from.relativePath ?? "derived";
  return {
    kind,
    from,
    to,
    resolution,
    evidence: [
      {
        kind: kind === "PRODUCES_CONTRACT" || kind === "CONSUMES_CONTRACT" ? "contract-match" : "ast-span",
        span: span(where),
        analyzerId: "test/analyzer",
        analyzerVersion: "0.0.0",
        rationale: `${kind} fixture edge`,
      },
    ],
  };
}

/** A ready snapshot of `graph`; `tag` names the revision and the config of the test file. */
export function snapshotFor(
  workspaceId: string,
  tag: string,
  graph: Graph,
  fingerprint = `fp-${tag}|derive=contracts2+modules1`,
): SnapshotGraph {
  return createSnapshot({
    workspaceId,
    revision: { id: `rev-${tag}`, sequence: 1 },
    configHash: `cfg-${tag}`,
    analyzerFingerprint: fingerprint,
    state: "ready",
    createdAt: CREATED_AT,
    nodes: graph.nodes,
    edges: graph.edges,
  });
}
