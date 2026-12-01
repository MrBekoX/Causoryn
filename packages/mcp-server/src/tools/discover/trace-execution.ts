import type { Evidence, GraphEdge, GraphNode, SnapshotGraph } from "@causoryn/domain";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, staleWarningOf } from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";
import {
  evidenceRecordOf,
  EvidenceRecordSchema,
  resolveSymbolNode,
  SymbolContextNodeSchema,
  symbolNodeOf,
} from "../shared/symbol-resolve.js";

const DEFAULT_TRACE_MAX_DEPTH = 6;
const DEFAULT_TRACE_MAX_PATHS = 25;

export const TraceExecutionInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  entrypoint: z.string().min(1),
  maxDepth: z.number().int().min(0).optional(),
  maxPaths: z.number().int().min(0).optional(),
});

export const TracePathEdgeSchema = z.strictObject({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.string(),
  resolution: z.string(),
  evidenceIds: z.array(z.string()),
});

export const TracePathSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  resolution: z.enum(["verified", "heuristic", "unresolved"]),
  nodeIds: z.array(z.string()),
  edges: z.array(TracePathEdgeSchema),
  stoppedReason: z.enum(["leaf", "max-depth", "unresolved-edge"]),
});

export const TraceExecutionDataSchema = z.strictObject({
  workspaceId: z.string(),
  entrypoint: SymbolContextNodeSchema,
  maxDepth: z.number().int().positive(),
  maxPaths: z.number().int().positive(),
  pathCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  paths: z.array(TracePathSchema),
  nodes: z.array(SymbolContextNodeSchema),
  evidence: z.array(EvidenceRecordSchema),
});

function chainResolutionOf(
  resolutions: readonly string[],
): "verified" | "heuristic" | "unresolved" {
  if (resolutions.includes("unresolved")) return "unresolved";
  if (resolutions.includes("heuristic")) return "heuristic";
  return "verified";
}

interface TraceWalkPath {
  readonly nodeIds: readonly string[];
  readonly edges: readonly GraphEdge[];
  readonly stoppedReason: "leaf" | "max-depth" | "unresolved-edge";
}

interface TraceWalkResult {
  readonly paths: readonly TraceWalkPath[];
  readonly truncatedByPaths: boolean;
  readonly truncatedByDepth: boolean;
}

function walkCallPaths(
  snapshot: SnapshotGraph,
  startId: string,
  maxDepth: number,
  maxPaths: number,
): TraceWalkResult {
  const outgoing = new Map<string, GraphEdge[]>();
  for (const edge of snapshot.edges) {
    if (edge.kind !== "CALLS" && edge.kind !== "ROUTES_TO") continue;
    const list = outgoing.get(edge.from);
    if (list === undefined) {
      outgoing.set(edge.from, [edge]);
    } else {
      list.push(edge);
    }
  }

  const paths: TraceWalkPath[] = [];
  let truncatedByPaths = false;
  let truncatedByDepth = false;

  const tryRecord = (path: TraceWalkPath): boolean => {
    if (paths.length >= maxPaths) {
      truncatedByPaths = true;
      return false;
    }
    paths.push(path);
    return true;
  };

  const walk = (
    currentId: string,
    nodeIds: readonly string[],
    edges: readonly GraphEdge[],
    visited: ReadonlySet<string>,
  ): void => {
    if (truncatedByPaths) return;
    const successors = (outgoing.get(currentId) ?? []).filter(
      (edge) => !visited.has(edge.to),
    );
    if (edges.length >= maxDepth) {
      if (successors.length > 0) truncatedByDepth = true;
      tryRecord({
        nodeIds,
        edges,
        stoppedReason: successors.length > 0 ? "max-depth" : "leaf",
      });
      return;
    }
    if (successors.length === 0) {
      tryRecord({ nodeIds, edges, stoppedReason: "leaf" });
      return;
    }
    for (const edge of successors) {
      if (truncatedByPaths) return;
      const nextEdges = [...edges, edge];
      if (edge.resolution === "unresolved") {
        tryRecord({
          nodeIds: [...nodeIds, edge.to],
          edges: nextEdges,
          stoppedReason: "unresolved-edge",
        });
        continue;
      }
      walk(
        edge.to,
        [...nodeIds, edge.to],
        nextEdges,
        new Set([...visited, edge.to]),
      );
    }
  };

  walk(startId, [startId], [], new Set<string>([startId]));
  return { paths, truncatedByPaths, truncatedByDepth };
}

export function traceExecution(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof TraceExecutionInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);
  const snapshot = read.snapshot;

  if (input.maxDepth === 0) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "maxDepth=0 is invalid: at least 1 edge depth is required",
    );
  }
  if (input.maxPaths === 0) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "maxPaths=0 is invalid: at least 1 path is required",
    );
  }
  const depthCeiling = deps.config.results.maxDepth;
  const pathsCeiling = deps.config.results.maxPaths;
  const requestedDepth = input.maxDepth ?? DEFAULT_TRACE_MAX_DEPTH;
  const requestedPaths = input.maxPaths ?? DEFAULT_TRACE_MAX_PATHS;
  const effectiveMaxDepth = Math.min(requestedDepth, depthCeiling);
  const effectiveMaxPaths = Math.min(requestedPaths, pathsCeiling);
  const clampedWarnings: string[] = [];
  if (input.maxDepth !== undefined && input.maxDepth > depthCeiling) {
    clampedWarnings.push(
      `maxDepth=${String(input.maxDepth)} exceeds server ceiling results.maxDepth=${String(depthCeiling)}; clamped to ${String(effectiveMaxDepth)}`,
    );
  }
  if (input.maxPaths !== undefined && input.maxPaths > pathsCeiling) {
    clampedWarnings.push(
      `maxPaths=${String(input.maxPaths)} exceeds server ceiling results.maxPaths=${String(pathsCeiling)}; clamped to ${String(effectiveMaxPaths)}`,
    );
  }

  const start = resolveSymbolNode(snapshot, input.entrypoint);
  const { paths, truncatedByPaths, truncatedByDepth } = walkCallPaths(
    snapshot,
    start.id,
    effectiveMaxDepth,
    effectiveMaxPaths,
  );

  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const usedNodeIds = new Set<string>();
  for (const path of paths) {
    for (const id of path.nodeIds) usedNodeIds.add(id);
  }
  const contextNodes: GraphNode[] = [];
  for (const id of usedNodeIds) {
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
  const evidenceSeen = new Set<string>();
  const evidence: Evidence[] = [];
  for (const path of paths) {
    for (const edge of path.edges) {
      for (const id of edge.evidenceIds) {
        if (evidenceSeen.has(id)) continue;
        const record = evidenceById.get(id);
        if (record === undefined) continue;
        evidenceSeen.add(id);
        evidence.push(record);
      }
    }
  }
  evidence.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const anyUnresolved = paths.some((path) =>
    path.edges.some((edge) => edge.resolution === "unresolved"),
  );
  const unresolvedPathCount = paths.filter((path) =>
    path.edges.some((edge) => edge.resolution === "unresolved"),
  ).length;
  const heuristicPathCount = paths.filter((path) =>
    path.edges.some((edge) => edge.resolution === "heuristic"),
  ).length;

  const warnings = [...staleWarningOf(read), ...clampedWarnings];
  if (anyUnresolved) {
    warnings.push(
      `${String(unresolvedPathCount)} path(s) stopped at an unresolved edge; unresolved edges are kept separate from verified/heuristic edges`,
    );
  }
  if (heuristicPathCount > 0) {
    warnings.push(
      `${String(heuristicPathCount)} path(s) include heuristic edges and are labeled "heuristic" rather than verified`,
    );
  }
  if (truncatedByPaths) {
    warnings.push(
      `paths truncated at maxPaths=${String(effectiveMaxPaths)}; additional paths may exist (raise maxPaths up to results.maxPaths)`,
    );
  }
  if (truncatedByDepth) {
    warnings.push(
      `call chain truncated at maxDepth=${String(effectiveMaxDepth)}; deeper edges exist (raise maxDepth up to results.maxDepth)`,
    );
  }

  const status: "ok" | "partial" =
    read.snapshot.meta.state === "partial" || anyUnresolved ? "partial" : "ok";

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: snapshot.meta.id,
    status,
    coverage: coverageOf(snapshot),
    warnings,
    data: {
      workspaceId,
      entrypoint: symbolNodeOf(start),
      maxDepth: effectiveMaxDepth,
      maxPaths: effectiveMaxPaths,
      pathCount: paths.length,
      truncated: truncatedByPaths || truncatedByDepth,
      paths: paths.map((path, index) => ({
        index,
        resolution: chainResolutionOf(path.edges.map((edge) => edge.resolution)),
        nodeIds: [...path.nodeIds],
        edges: path.edges.map((edge) => ({
          id: edge.id,
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
          resolution: edge.resolution,
          evidenceIds: [...edge.evidenceIds],
        })),
        stoppedReason: path.stoppedReason,
      })),
      nodes: contextNodes.map(symbolNodeOf),
      evidence: evidence.map(evidenceRecordOf),
    },
  });
}
