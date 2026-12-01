import {
  canonicalJson,
  DomainError,
  EDGE_KIND_SET,
  RESOLUTION_SET,
  sha256Hex,
  utf8Encode,
  type GraphEdge,
  type GraphNode,
  type JsonValue,
  type SnapshotGraph,
} from "@causoryn/domain";
import { GraphRepositoryError } from "@causoryn/domain/ports";

import {
  compareIdentityKey,
  type CompareContentSet,
  type CompareNode,
} from "./compare.js";
import type { ArchitectureBaseline } from "./guard-policy-schema.js";
import { findViolations } from "./guard.js";
import {
  assertValidGitRef,
  byGraphId,
  deepFreeze,
  describeManifestShapeError,
  TIMELINE_POLICY_BLOB_PATH,
  type BuildTimelineViolationTrendInput,
  type TimelineTrendMetric,
  type TimelineTrendPointEvaluation,
  type TimelineTrendPointInput,
  type TimelineTrendSeries,
  type TimelineTrendSeriesValue,
  type TimelineTrendStep,
  type TimelineViolationTrend,
} from "./timeline-types.js";

/** Baseline blob'u olmayan ref'ler boş baseline ile değerlendirilir. */
const EMPTY_TREND_BASELINE: ArchitectureBaseline = {
  version: 1,
  suppressions: [],
};

const TREND_METRICS: readonly TimelineTrendMetric[] = [
  "no-cycles",
  "forbidden-dependency",
];

function contentSetHash(contentSet: CompareContentSet): string {
  try {
    return sha256Hex(utf8Encode(canonicalJson(contentSet as unknown as JsonValue)));
  } catch (error) {
    if (error instanceof DomainError) {
      throw new GraphRepositoryError(
        "compare/non-json-attribute",
        `Content set cannot be serialized to JSON: ${error.message}`,
      );
    }
    throw error;
  }
}

function convertContentSetToSnapshotGraph(
  contentSet: CompareContentSet,
): SnapshotGraph {
  const shapeError = describeManifestShapeError(contentSet);
  if (shapeError !== null) {
    throw new GraphRepositoryError(
      "timeline/trend-invalid-content",
      `Trend content does not match the content contract: ${shapeError}`,
    );
  }
  const nodeByKey = new Map<string, CompareNode>();
  for (const node of contentSet.nodes) {
    const key = compareIdentityKey(node);
    if (nodeByKey.has(key)) {
      throw new GraphRepositoryError(
        "compare/duplicate-node",
        `Duplicate node identity in the same content set: ${key}`,
      );
    }
    nodeByKey.set(key, node);
  }
  const graphNodes: GraphNode[] = [...nodeByKey.entries()].map(([key, node]) => {
    const relativePath = node.relativePath;
    return {
      id: key,
      kind: node.kind,
      qualifiedName: node.qualifiedName,
      ...(node.language === undefined ? {} : { language: node.language }),
      ...(relativePath === undefined
        ? {}
        : {
            location: {
              relativePath,
              startLine: 1,
              endLine: 1,
              sourceHash: "timeline-trend-synthetic",
            },
          }),
      attributes: node.attributes ?? {},
    };
  });
  const edgeKeys = new Set<string>();
  const graphEdges: GraphEdge[] = [];
  for (const edge of contentSet.edges) {
    if (!EDGE_KIND_SET.has(edge.kind)) {
      throw new GraphRepositoryError(
        "compare/unknown-edge-kind",
        `Unknown edge kind: ${String(edge.kind)}`,
      );
    }
    if (!RESOLUTION_SET.has(edge.resolution)) {
      throw new GraphRepositoryError(
        "compare/unknown-resolution",
        `Unknown resolution value: ${String(edge.resolution)}`,
      );
    }
    const fromKey = compareIdentityKey(edge.from);
    const toKey = compareIdentityKey(edge.to);
    if (!nodeByKey.has(fromKey) || !nodeByKey.has(toKey)) {
      throw new GraphRepositoryError(
        "compare/dangling-edge",
        `Edge endpoint does not match any node in the set (${edge.kind}): ${
          nodeByKey.has(fromKey) ? toKey : fromKey
        }`,
      );
    }
    const edgeKey = canonicalJson([edge.kind, fromKey, toKey]);
    if (edgeKeys.has(edgeKey)) {
      throw new GraphRepositoryError(
        "compare/duplicate-edge",
        `Duplicate edge identity in the same content set: ${edgeKey}`,
      );
    }
    edgeKeys.add(edgeKey);
    graphEdges.push({
      id: edgeKey,
      from: fromKey,
      to: toKey,
      kind: edge.kind,
      resolution: edge.resolution,
      evidenceIds: [],
    });
  }
  return {
    meta: {
      id: `timeline-trend:${contentSetHash(contentSet)}`,
      workspaceId: "timeline-trend",
      revision: { id: "timeline-trend", sequence: 0 },
      configHash: "timeline-trend",
      analyzerFingerprint: "timeline-trend",
      state: "ready",
      createdAt: "1970-01-01T00:00:00.000Z",
    },
    nodes: [...graphNodes].sort(byGraphId),
    edges: [...graphEdges].sort(byGraphId),
    evidence: [],
  };
}

function evaluateTrendPoint(
  index: number,
  point: TimelineTrendPointInput,
): TimelineTrendPointEvaluation {
  assertValidGitRef(point.ref);
  const base = { index, ref: point.ref };
  if (point.content.status !== "analyzed") {
    return { ...base, status: "unavailable", reason: point.content.reason };
  }
  if (point.policy.status === "missing") {
    return {
      ...base,
      status: "unavailable",
      reason: `policy-not-found: ${TIMELINE_POLICY_BLOB_PATH}`,
    };
  }
  if (point.policy.status === "invalid") {
    return {
      ...base,
      status: "unavailable",
      reason: `policy-invalid: ${point.policy.reason}`,
    };
  }
  if (point.baseline.status === "invalid") {
    return {
      ...base,
      status: "unavailable",
      reason: `baseline-invalid: ${point.baseline.reason}`,
    };
  }
  try {
    const snapshot = convertContentSetToSnapshotGraph(point.content.contentSet);
    const findings = findViolations(
      snapshot,
      point.policy.policy,
      point.baseline.status === "ok" ? point.baseline.baseline : EMPTY_TREND_BASELINE,
    );
    let noCycles = 0;
    let noCyclesSuppressed = 0;
    let forbidden = 0;
    let forbiddenSuppressed = 0;
    for (const finding of findings) {
      if (finding.ruleType === "no-cycles") {
        if (finding.suppressed) noCyclesSuppressed += 1;
        else noCycles += 1;
      } else {
        if (finding.suppressed) forbiddenSuppressed += 1;
        else forbidden += 1;
      }
    }
    return {
      ...base,
      status: "evaluated",
      evaluatedRules: point.policy.policy.rules.length,
      noCyclesViolations: noCycles,
      noCyclesSuppressed,
      forbiddenDependencyViolations: forbidden,
      forbiddenDependencySuppressed: forbiddenSuppressed,
    };
  } catch (error) {
    if (
      error instanceof GraphRepositoryError &&
      (error.code.startsWith("compare/") ||
        error.code === "timeline/trend-invalid-content")
    ) {
      return {
        ...base,
        status: "unavailable",
        reason: `${error.code}: ${error.message}`,
      };
    }
    throw error;
  }
}

function buildTrendSeries(
  metric: TimelineTrendMetric,
  evaluations: readonly TimelineTrendPointEvaluation[],
): TimelineTrendSeries {
  const values: TimelineTrendSeriesValue[] = evaluations.map((evaluation) => {
    if (evaluation.status !== "evaluated") {
      return {
        index: evaluation.index,
        ref: evaluation.ref,
        count: null,
        reason: evaluation.reason,
      };
    }
    return {
      index: evaluation.index,
      ref: evaluation.ref,
      count:
        metric === "no-cycles"
          ? evaluation.noCyclesViolations
          : evaluation.forbiddenDependencyViolations,
    };
  });
  const steps: TimelineTrendStep[] = [];
  let previous:
    | Extract<TimelineTrendPointEvaluation, { status: "evaluated" }>
    | undefined;
  for (const evaluation of evaluations) {
    if (evaluation.status !== "evaluated") {
      continue;
    }
    const current = evaluation;
    const currentCount =
      metric === "no-cycles"
        ? current.noCyclesViolations
        : current.forbiddenDependencyViolations;
    if (previous !== undefined) {
      const previousCount =
        metric === "no-cycles"
          ? previous.noCyclesViolations
          : previous.forbiddenDependencyViolations;
      steps.push({
        fromIndex: previous.index,
        toIndex: current.index,
        fromRef: previous.ref,
        toRef: current.ref,
        fromCount: previousCount,
        toCount: currentCount,
        direction:
          currentCount > previousCount
            ? "increasing"
            : currentCount < previousCount
              ? "decreasing"
              : "flat",
      });
    }
    previous = current;
  }
  const available = values.filter(
    (value): value is { index: number; ref: string; count: number } =>
      value.count !== null,
  );
  let direction: TimelineTrendSeries["direction"] = "undetermined";
  if (available.length >= 2) {
    const first = available[0];
    const last = available[available.length - 1];
    if (first !== undefined && last !== undefined) {
      direction =
        last.count > first.count
          ? "increasing"
          : last.count < first.count
            ? "decreasing"
            : "flat";
    }
  }
  return { metric, values, steps, direction };
}

/**
 * Saf ihlal trendi çekirdeği (sprint-6 E5).
 */
export function buildTimelineViolationTrend(
  input: BuildTimelineViolationTrendInput,
): TimelineViolationTrend {
  const points = input.points;
  if (!Array.isArray(points)) {
    throw new GraphRepositoryError(
      "timeline/trend-invalid-input",
      "points must be an array",
    );
  }
  if (points.length === 0) {
    throw new GraphRepositoryError(
      "timeline/trend-invalid-input",
      "a trend needs at least 1 point (0 given)",
    );
  }
  const seenRefs = new Set<string>();
  for (const point of points) {
    if (point === null || typeof point !== "object") {
      throw new GraphRepositoryError(
        "timeline/trend-invalid-input",
        "every point must be an object",
      );
    }
    if (typeof point.ref !== "string" || point.ref.length === 0) {
      throw new GraphRepositoryError(
        "timeline/trend-invalid-input",
        "point ref must be a non-empty string",
      );
    }
    if (seenRefs.has(point.ref)) {
      throw new GraphRepositoryError(
        "timeline/trend-invalid-input",
        `Ref was given more than once: ${point.ref}`,
      );
    }
    seenRefs.add(point.ref);
  }

  const evaluations = points.map((point, index) =>
    deepFreeze(evaluateTrendPoint(index, point)),
  );
  const trend = deepFreeze({
    evaluatedPoints: evaluations.filter(
      (evaluation) => evaluation.status === "evaluated",
    ).length,
    unavailablePoints: evaluations.filter(
      (evaluation) => evaluation.status === "unavailable",
    ).length,
    points: evaluations,
    series: TREND_METRICS.map((metric) =>
      buildTrendSeries(metric, evaluations),
    ),
  });
  return trend;
}
