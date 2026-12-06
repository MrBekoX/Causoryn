import {
  EDGE_KINDS,
  layerEdgeFilter,
  type Evidence,
  type GraphEdge,
  type GraphNode,
} from "@causoryn/domain";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";
import {
  evidenceRecordOf,
  EvidenceRecordSchema,
  resolveSymbolNode,
  SymbolContextEdgeSchema,
  SymbolContextNodeSchema,
  symbolNodeOf,
} from "../shared/symbol-resolve.js";

export const GetSymbolContextInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  symbolId: z.string().min(1),
  edgeKinds: z.array(z.string().min(1)).optional(),
  depth: z.number().int().positive().optional(),
});

export const GetSymbolContextDataSchema = z.strictObject({
  workspaceId: z.string(),
  symbol: SymbolContextNodeSchema,
  depth: z.number().int().positive(),
  edgeKinds: z.array(z.string()).nullable(),
  truncated: z.boolean(),
  totalNodes: z.number().int().nonnegative(),
  nodes: z.array(SymbolContextNodeSchema),
  edges: z.array(SymbolContextEdgeSchema),
  evidence: z.array(EvidenceRecordSchema),
});

export function getSymbolContext(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof GetSymbolContextInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);
  const snapshot = read.snapshot;

  let allowedKinds: ReadonlySet<string> | null = null;
  if (input.edgeKinds !== undefined) {
    const known = new Set<string>(EDGE_KINDS);
    const invalid = input.edgeKinds.filter((kind) => !known.has(kind));
    if (invalid.length > 0) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `invalid edgeKinds value(s): ${invalid.join(", ")}; edgeKinds must be a subset of EDGE_KINDS`,
      );
    }
    allowedKinds = new Set(input.edgeKinds);
  }

  const depth = input.depth ?? 1;
  if (depth > deps.config.results.maxDepth) {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `depth=${String(depth)} exceeds the results.maxDepth ceiling (${String(deps.config.results.maxDepth)})`,
    );
  }

  const start = resolveSymbolNode(snapshot, input.symbolId);

  // The derived Package/Module layer shows only when the start is one of its nodes (a direct lookup
  // by id); the context of any other symbol is the one it had before the layer.
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node] as const));
  const skipsLayerEdge = layerEdgeFilter([start.id], nodeById);
  const incidentByNode = new Map<string, GraphEdge[]>();
  for (const edge of snapshot.edges) {
    if (allowedKinds !== null && !allowedKinds.has(edge.kind)) continue;
    if (skipsLayerEdge(edge)) continue;
    for (const endpoint of [edge.from, edge.to]) {
      const list = incidentByNode.get(endpoint);
      if (list === undefined) {
        incidentByNode.set(endpoint, [edge]);
      } else {
        list.push(edge);
      }
    }
  }

  const visited = new Set<string>([start.id]);
  const collectedEdgeIds = new Set<string>();
  const collectedEdges: GraphEdge[] = [];
  const maxNodes = deps.config.results.maxNodes;
  let frontier: string[] = [start.id];
  let cappedByMaxNodes = false;
  for (let level = 0; level < depth; level += 1) {
    const next: string[] = [];
    for (const nodeId of frontier) {
      if (visited.size >= maxNodes) {
        cappedByMaxNodes = true;
        break;
      }
      let nodeRejected = false;
      for (const edge of incidentByNode.get(nodeId) ?? []) {
        const other = edge.from === nodeId ? edge.to : edge.from;
        if (!visited.has(other)) {
          if (visited.size >= maxNodes) {
            cappedByMaxNodes = true;
            nodeRejected = true;
            break;
          }
          visited.add(other);
          next.push(other);
        }
        if (!collectedEdgeIds.has(edge.id)) {
          collectedEdgeIds.add(edge.id);
          collectedEdges.push(edge);
        }
      }
      if (nodeRejected) break;
    }
    frontier = next.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (cappedByMaxNodes) break;
  }

  let truncatedByDepth = false;
  if (!cappedByMaxNodes) {
    depthCheck: for (const nodeId of frontier) {
      for (const edge of incidentByNode.get(nodeId) ?? []) {
        const other = edge.from === nodeId ? edge.to : edge.from;
        if (!visited.has(other)) {
          truncatedByDepth = true;
          break depthCheck;
        }
      }
    }
  }
  const truncated = truncatedByDepth || cappedByMaxNodes;

  const contextNodes: GraphNode[] = [];
  for (const id of visited) {
    const node = nodeById.get(id);
    if (node !== undefined) contextNodes.push(node);
  }
  contextNodes.sort((a, b) => {
    if (a.qualifiedName !== b.qualifiedName) {
      return a.qualifiedName < b.qualifiedName ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const evidenceById = new Map(snapshot.evidence.map((item) => [item.id, item]));
  const evidenceSet = new Set<string>();
  const evidence: Evidence[] = [];
  for (const edge of collectedEdges) {
    for (const id of edge.evidenceIds) {
      if (evidenceSet.has(id)) continue;
      const record = evidenceById.get(id);
      if (record === undefined) continue;
      evidenceSet.add(id);
      evidence.push(record);
    }
  }
  evidence.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const warnings = staleWarningOf(read);
  if (cappedByMaxNodes) {
    warnings.push(
      `context truncated at the results.maxNodes ceiling (${String(maxNodes)}); narrow it with depth or edgeKinds`,
    );
  }
  if (truncatedByDepth) {
    warnings.push(
      `context truncated at the requested depth=${String(depth)}; deeper neighbors exist (increase depth, up to results.maxDepth)`,
    );
  }

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(snapshot),
    warnings,
    data: {
      workspaceId,
      symbol: symbolNodeOf(start),
      depth,
      edgeKinds: allowedKinds === null ? null : [...allowedKinds].sort(),
      truncated,
      totalNodes: contextNodes.length,
      nodes: contextNodes.map(symbolNodeOf),
      edges: [...collectedEdges]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((edge) => ({
          id: edge.id,
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
          resolution: edge.resolution,
          evidenceIds: [...edge.evidenceIds],
        })),
      evidence: evidence.map(evidenceRecordOf),
    },
  });
}
