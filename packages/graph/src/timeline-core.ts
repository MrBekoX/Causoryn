import {
  canonicalJson,
  type GraphEdge,
  type GraphNode,
  withoutDerivedLayer,
  type JsonValue,
  type SnapshotGraph,
} from "@causoryn/domain";
import { GraphRepositoryError } from "@causoryn/domain/ports";

import type {
  CompareContentSet,
  CompareNode,
  CompareNodeIdentity,
} from "./compare.js";
import {
  API_SURFACE_NODE_KINDS,
  createSharedRenameMatchingBudget,
  diffContentSets,
} from "./compare.js";
import {
  assertValidGitRef,
  byGraphId,
  deepFreeze,
  describeManifestShapeError,
  MIN_MAX_RANGE_WALK,
  MIN_MAX_REVISIONS,
  resolveTimelineLimit as resolveLimit,
  TIMELINE_CEILINGS,
  TIMELINE_DEFAULTS,
  TIMELINE_RENAME_MATCHING_BUDGET,
  TIMELINE_SNAPSHOT_BLOB_PATH,
  type ArchitectureTimeline,
  type ArchitectureTimelinePoint,
  type BuildArchitectureTimelineInput,
  type TimelineInterval,
  type TimelinePointInput,
} from "./timeline-types.js";

const API_SURFACE_NODE_KIND_SET: ReadonlySet<string> = new Set(
  API_SURFACE_NODE_KINDS,
);

/** GraphNode → CompareNode kaydı (blob sözleşmesi; kimlik + tanımlı alanlar). */
function contentNodeOf(node: GraphNode): CompareNode {
  const attributes = node.attributes;
  return {
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(node.location === undefined ? {} : { relativePath: node.location.relativePath }),
    ...(node.language === undefined ? {} : { language: node.language }),
    ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
  };
}

function contentIdentityOf(
  nodesById: ReadonlyMap<string, GraphNode>,
  nodeId: string,
  edgeKind: string,
): CompareNodeIdentity {
  const node = nodesById.get(nodeId);
  if (node === undefined) {
    throw new GraphRepositoryError(
      "compare/dangling-edge",
      `Edge endpoint does not match any snapshot node (${edgeKind}): ${nodeId}`,
    );
  }
  return {
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(node.location === undefined ? {} : { relativePath: node.location.relativePath }),
  };
}

/**
 * Blob üreticisi: yayınlanmış bir SnapshotGraph'tan CompareContentSet üretir.
 */
export function serializeSnapshotContentSet(fullSnapshot: SnapshotGraph): string {
  // History and graph diff compare what the analyzers found; the derived Package/Module layer is
  // not part of the content set.
  const snapshot = withoutDerivedLayer(fullSnapshot);
  const nodesById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) {
    nodesById.set(node.id, node);
  }
  const contentSet: CompareContentSet = {
    nodes: [...snapshot.nodes].sort(byGraphId).map(contentNodeOf),
    edges: [...snapshot.edges].sort(byGraphId).map((edge: GraphEdge) => ({
      kind: edge.kind,
      from: contentIdentityOf(nodesById, edge.from, edge.kind),
      to: contentIdentityOf(nodesById, edge.to, edge.kind),
      resolution: edge.resolution,
    })),
  };
  return canonicalJson(contentSet as unknown as JsonValue);
}

/**
 * Deterministik eşit aralıklı örnekleme: uçlar (ilk ve son indeks) her zaman korunur.
 */
export function selectSampledIndices(
  count: number,
  maxRevisions: number,
): readonly number[] {
  if (
    typeof maxRevisions !== "number" ||
    !Number.isInteger(maxRevisions) ||
    maxRevisions < MIN_MAX_REVISIONS
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-limit",
      `maxRevisions must be an integer >= ${MIN_MAX_REVISIONS}: ${String(maxRevisions)}`,
    );
  }
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
    throw new GraphRepositoryError(
      "timeline/invalid-limit",
      `count must be an integer >= 0: ${String(count)}`,
    );
  }
  if (count <= maxRevisions) {
    return Array.from({ length: count }, (_, index) => index);
  }
  const selected: number[] = [];
  for (let step = 0; step < maxRevisions; step++) {
    const index = Math.floor((step * (count - 1)) / (maxRevisions - 1));
    if (selected[selected.length - 1] !== index) {
      selected.push(index);
    }
  }
  return selected;
}

function assertPointContract(point: TimelinePointInput): void {
  assertValidGitRef(point.ref);
  const content = point.content;
  if (
    content === null ||
    typeof content !== "object" ||
    (content.status !== "analyzed" && content.status !== "unanalyzed")
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      `Point content status must be 'analyzed' or 'unanalyzed': ${point.ref}`,
    );
  }
  if (content.status === "analyzed") {
    const shapeError = describeManifestShapeError(content.contentSet);
    if (shapeError !== null) {
      throw new GraphRepositoryError(
        "timeline/invalid-input",
        `Analyzed point content does not match the content contract (${point.ref}): ${shapeError}`,
      );
    }
    if (
      content.trustWarning !== undefined &&
      (typeof content.trustWarning !== "string" || content.trustWarning.length === 0)
    ) {
      throw new GraphRepositoryError(
        "timeline/invalid-input",
        `Analyzed point trustWarning, when present, must be a non-empty string: ${point.ref}`,
      );
    }
  } else if (
    typeof content.reason !== "string" ||
    content.reason.length === 0
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      `Unanalyzed point must carry a reason string: ${point.ref}`,
    );
  }
}

/**
 * Saf Architecture Timeline çekirdeği: sıralı revizyon noktaları →
 * sampling + ardışık diff özetleri + açık unanalyzed-interval kayıtları.
 */
export function buildArchitectureTimeline(
  input: BuildArchitectureTimelineInput,
): ArchitectureTimeline {
  const maxRevisions = resolveLimit(
    "maxRevisions",
    input.maxRevisions,
    TIMELINE_DEFAULTS.maxRevisions,
    TIMELINE_CEILINGS.maxRevisions,
    MIN_MAX_REVISIONS,
  );
  const maxRangeWalk = resolveLimit(
    "maxRangeWalk",
    input.maxRangeWalk,
    TIMELINE_DEFAULTS.maxRangeWalk,
    TIMELINE_CEILINGS.maxRangeWalk,
    MIN_MAX_RANGE_WALK,
  );

  const points = input.points;
  if (!Array.isArray(points)) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "points must be an array",
    );
  }
  if (points.length < MIN_MAX_REVISIONS) {
    throw new GraphRepositoryError(
      "timeline/insufficient-points",
      `A timeline needs at least ${MIN_MAX_REVISIONS} points (${points.length} given)`,
    );
  }
  const seenRefs = new Set<string>();
  for (const point of points) {
    assertPointContract(point);
    if (seenRefs.has(point.ref)) {
      throw new GraphRepositoryError(
        "timeline/duplicate-ref",
        `Ref was given more than once: ${point.ref}`,
      );
    }
    seenRefs.add(point.ref);
  }

  const selection = selectSampledIndices(points.length, maxRevisions);
  const selectedSet = new Set(selection);

  const skipped: { sourceIndex: number; ref: string }[] = [];
  for (let index = 0; index < points.length; index++) {
    if (!selectedSet.has(index)) {
      const point = points[index];
      if (point === undefined) continue;
      skipped.push({ sourceIndex: index, ref: point.ref });
    }
  }

  const pointsOut: ArchitectureTimelinePoint[] = [];
  const warnings: string[] = [];
  let analyzedCount = 0;
  let unanalyzedCount = 0;
  selection.forEach((sourceIndex, index) => {
    const point = points[sourceIndex];
    if (point === undefined) {
      throw new GraphRepositoryError(
        "timeline/invalid-input",
        `Selection index is outside the points array: ${String(sourceIndex)}`,
      );
    }
    const content = point.content;
    if (content.status === "analyzed") {
      const set = content.contentSet;
      const apiSurfaceNodeCount = set.nodes.filter(
        (node: CompareNode) => API_SURFACE_NODE_KIND_SET.has(node.kind),
      ).length;
      pointsOut.push({
        index,
        sourceIndex,
        ref: point.ref,
        status: "analyzed",
        nodeCount: set.nodes.length,
        edgeCount: set.edges.length,
        apiSurfaceNodeCount,
        ...(content.trustWarning === undefined
          ? {}
          : { trustWarning: content.trustWarning }),
      });
      if (content.trustWarning !== undefined) {
        warnings.push(
          `${content.trustWarning}: ref '${point.ref}' loaded from committed git blob (${TIMELINE_SNAPSHOT_BLOB_PATH}) rather than local engine verification`,
        );
      }
      analyzedCount += 1;
    } else {
      pointsOut.push({
        index,
        sourceIndex,
        ref: point.ref,
        status: "unanalyzed",
        unanalyzedReason: content.reason,
      });
      unanalyzedCount += 1;
    }
  });

  const intervals: TimelineInterval[] = [];
  const renameBudget = createSharedRenameMatchingBudget(TIMELINE_RENAME_MATCHING_BUDGET);
  for (let step = 1; step < selection.length; step++) {
    const fromSource = selection[step - 1];
    const toSource = selection[step];
    if (fromSource === undefined || toSource === undefined) continue;
    const fromPoint = points[fromSource];
    const toPoint = points[toSource];
    if (fromPoint === undefined || toPoint === undefined) continue;
    const base = {
      fromIndex: step - 1,
      toIndex: step,
      fromSourceIndex: fromSource,
      toSourceIndex: toSource,
      fromRef: fromPoint.ref,
      toRef: toPoint.ref,
    };
    const fromContent = fromPoint.content;
    const toContent = toPoint.content;
    if (fromContent.status !== "analyzed" || toContent.status !== "analyzed") {
      intervals.push({
        kind: "unanalyzed-interval",
        ...base,
        reasons: {
          ...(fromContent.status !== "analyzed"
            ? { from: fromContent.reason }
            : {}),
          ...(toContent.status !== "analyzed" ? { to: toContent.reason } : {}),
        },
      });
      continue;
    }
    try {
      const diff = diffContentSets(fromContent.contentSet, toContent.contentSet, {
        onWarning: (warning) => {
          warnings.push(`interval '${fromPoint.ref}'..'${toPoint.ref}': ${warning}`);
        },
        sharedBudget: renameBudget,
      });
      intervals.push({
        kind: "diff",
        ...base,
        changes: { ...diff.summary },
      });
    } catch (error) {
      if (error instanceof GraphRepositoryError && error.code.startsWith("compare/")) {
        intervals.push({
          kind: "unanalyzed-interval",
          ...base,
          reasons: { pair: `${error.code}: ${error.message}` },
        });
        continue;
      }
      throw error;
    }
  }

  return deepFreeze({
    requestedPoints: points.length,
    analyzedPoints: analyzedCount,
    unanalyzedPoints: unanalyzedCount,
    points: pointsOut,
    intervals,
    sampling: {
      applied: selection.length < points.length,
      maxRevisions,
      requestedPoints: points.length,
      selectedCount: selection.length,
      skipped,
    },
    limits: { maxRevisions, maxRangeWalk },
    warnings,
  });
}
