import {
  GraphRepositoryError,
  type GitReader,
  type ReadGitTreeOptions,
  type RunGitOptions,
} from "@causoryn/domain/ports";

import {
  RENAME_MATCHING_BUDGET,
  type CompareContentSet,
} from "./compare.js";
import type {
  ArchitectureBaseline,
  ArchitecturePolicy,
} from "./guard-policy-schema.js";

/** Revizyon noktası başına mimari snapshot blob'u (git yolu, '/' ayıracı). */
export const TIMELINE_SNAPSHOT_BLOB_PATH = ".causoryn/architecture-snapshot.json";

/**
 * Explicit trust warning attached when a timeline point falls back to reading a
 * repo-committed `.causoryn/architecture-snapshot.json` git blob.
 */
export const TIMELINE_TRUST_WARNING_COMMITTED_GIT_BLOB =
  "snapshot-loaded-from-committed-git-blob" as const;

export type TimelineTrustWarning = typeof TIMELINE_TRUST_WARNING_COMMITTED_GIT_BLOB;

/** Trend değerlendirmesinde policy blob'unun git yolu ('/' ayıracı). */
export const TIMELINE_POLICY_BLOB_PATH = ".causoryn/architecture.rules.yaml";

/** Trend değerlendirmesinde baseline (suppression) blob'unun git yolu. */
export const TIMELINE_BASELINE_BLOB_PATH = ".causoryn/architecture.baseline.yaml";

/** Uygulanan sınırlar; istek tavanı aşarsa tavana kırpılır (bkz. impact.ts). */
export interface TimelineLimits {
  readonly maxRevisions: number;
  readonly maxRangeWalk: number;
}

export const TIMELINE_DEFAULTS: TimelineLimits = {
  maxRevisions: 12,
  maxRangeWalk: 100,
};

export const TIMELINE_CEILINGS: TimelineLimits = {
  maxRevisions: 60,
  maxRangeWalk: 500,
};

export const TIMELINE_MAX_REFS = 100;

export const TIMELINE_RENAME_MATCHING_BUDGET: Readonly<{
  readonly maxCandidatePairs: number;
  readonly maxTokenComparisons: number;
}> = Object.freeze({
  maxCandidatePairs: 2 * RENAME_MATCHING_BUDGET.maxCandidatePairs,
  maxTokenComparisons: 2 * RENAME_MATCHING_BUDGET.maxTokenComparisons,
});

export const MIN_MAX_REVISIONS = 2;
export const MIN_MAX_RANGE_WALK = 2;
/** Tag zinciri peel derinliği sınırı (tag→tag→... zincirlerine karşı). */
export const MAX_TAG_PEEL_DEPTH = 5;
/** sha1 ve sha256 depoları (git 2.40+ sha256 backend) — yalnızca ayrıştırma. */
export const SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
export const WORKING_TREE_REF = "working-tree";

const MAX_REF_LENGTH = 200;
const REF_PATTERN = /^[A-Za-z0-9._/-]+(?:[~^][0-9]{0,6})*$/;

export type TimelineSnapshotLookup = (
  commitSha: string,
  ref: string,
) => CompareContentSet | undefined | Promise<CompareContentSet | undefined>;

export interface TimelineReconstructUnanalyzed {
  readonly status: "unanalyzed";
  readonly reason: string;
}

export type TimelineReconstructFromGitTree = (
  repoRoot: string,
  ref: string,
  commitSha?: string,
) => Promise<CompareContentSet | TimelineReconstructUnanalyzed | undefined>;

/** Git read options with an explicit Ring 0 `GitReader` port adapter. */
export interface TimelineGitOptions extends RunGitOptions {
  readonly gitReader: GitReader;
}

/** Options for `reconstructFileContentSetFromGitTree`. */
export interface ReconstructFileContentSetOptions extends ReadGitTreeOptions {
  readonly gitReader: GitReader;
}

/** Options for `readTimelinePointFromGit`. */
export interface ReadTimelinePointOptions extends TimelineGitOptions {
  readonly snapshotLookup?: TimelineSnapshotLookup;
  readonly reconstructFromGitTree?: TimelineReconstructFromGitTree;
  /** Pre-resolved canonical commit SHA when already computed by the caller. */
  readonly commitSha?: string;
}

/** Tek revizyon noktasının içerik sonucu: analiz edildi ya da edilemedi. */
export type TimelinePointContent =
  | {
      readonly status: "analyzed";
      readonly contentSet: CompareContentSet;
      /** Set when snapshot content came from an untrusted repo-committed git blob. */
      readonly trustWarning?: TimelineTrustWarning;
    }
  | { readonly status: "unanalyzed"; readonly reason: string };

/** Saf çekirdek girdisi noktası. `ref` güvenlik deseniyle doğrulanır. */
export interface TimelinePointInput {
  readonly ref: string;
  readonly content: TimelinePointContent;
}

export interface BuildArchitectureTimelineInput {
  readonly points: readonly TimelinePointInput[];
  readonly maxRevisions?: number;
  readonly maxRangeWalk?: number;
}

/** Spawn katmanı girdisi: refs listesi YA DA bounded commit aralığı. */
export interface TimelineGitInput {
  readonly refs?: readonly string[];
  readonly range?: { readonly from: string; readonly to: string };
  readonly maxRevisions?: number;
  readonly maxRangeWalk?: number;
  readonly snapshotLookup?: TimelineSnapshotLookup;
  readonly reconstructFromGitTree?: TimelineReconstructFromGitTree;
}

export interface ArchitectureTimelinePoint {
  readonly index: number;
  readonly sourceIndex: number;
  readonly ref: string;
  readonly status: "analyzed" | "unanalyzed";
  readonly nodeCount?: number;
  readonly edgeCount?: number;
  readonly apiSurfaceNodeCount?: number;
  readonly unanalyzedReason?: string;
  readonly trustWarning?: TimelineTrustWarning;
}

export interface TimelineChangeSummary {
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly renamed: number;
  readonly uncertain: number;
  readonly unchangedNodes: number;
  readonly edgeAdded: number;
  readonly edgeRemoved: number;
  readonly edgeChanged: number;
  readonly edgeUnchanged: number;
  readonly apiSurfaceChanges: number;
}

export interface TimelineDiffInterval {
  readonly kind: "diff";
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly fromSourceIndex: number;
  readonly toSourceIndex: number;
  readonly fromRef: string;
  readonly toRef: string;
  readonly changes: TimelineChangeSummary;
}

export interface TimelineUnanalyzedInterval {
  readonly kind: "unanalyzed-interval";
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly fromSourceIndex: number;
  readonly toSourceIndex: number;
  readonly fromRef: string;
  readonly toRef: string;
  readonly reasons: {
    readonly from?: string;
    readonly to?: string;
    readonly pair?: string;
  };
}

export type TimelineInterval = TimelineDiffInterval | TimelineUnanalyzedInterval;

export interface TimelineSamplingReport {
  readonly applied: boolean;
  readonly maxRevisions: number;
  readonly requestedPoints: number;
  readonly selectedCount: number;
  readonly skipped: readonly {
    readonly sourceIndex: number;
    readonly ref: string;
  }[];
}

export interface ArchitectureTimeline {
  readonly requestedPoints: number;
  readonly analyzedPoints: number;
  readonly unanalyzedPoints: number;
  readonly points: readonly ArchitectureTimelinePoint[];
  readonly intervals: readonly TimelineInterval[];
  readonly sampling: TimelineSamplingReport;
  readonly limits: {
    readonly maxRevisions: number;
    readonly maxRangeWalk: number;
  };
  readonly warnings: readonly string[];
}

/** Trend metrikleri — C2 guard kural türleri (TŞ §12) ile bire bir. */
export type TimelineTrendMetric = "no-cycles" | "forbidden-dependency";

export type TimelineTrendPolicyResult =
  | { readonly status: "ok"; readonly policy: ArchitecturePolicy }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly reason: string };

export type TimelineTrendBaselineResult =
  | { readonly status: "ok"; readonly baseline: ArchitectureBaseline }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly reason: string };

export interface TimelineTrendPointInput {
  readonly ref: string;
  readonly content: TimelinePointContent;
  readonly policy: TimelineTrendPolicyResult;
  readonly baseline: TimelineTrendBaselineResult;
}

export interface BuildTimelineViolationTrendInput {
  readonly points: readonly TimelineTrendPointInput[];
}

export type TimelineTrendPointEvaluation =
  | {
      readonly index: number;
      readonly ref: string;
      readonly status: "evaluated";
      readonly evaluatedRules: number;
      readonly noCyclesViolations: number;
      readonly noCyclesSuppressed: number;
      readonly forbiddenDependencyViolations: number;
      readonly forbiddenDependencySuppressed: number;
    }
  | {
      readonly index: number;
      readonly ref: string;
      readonly status: "unavailable";
      readonly reason: string;
    };

export type TimelineTrendSeriesValue =
  | {
      readonly index: number;
      readonly ref: string;
      readonly count: number;
    }
  | {
      readonly index: number;
      readonly ref: string;
      readonly count: null;
      readonly reason: string;
    };

export interface TimelineTrendStep {
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly fromRef: string;
  readonly toRef: string;
  readonly fromCount: number;
  readonly toCount: number;
  readonly direction: "increasing" | "decreasing" | "flat";
}

export interface TimelineTrendSeries {
  readonly metric: TimelineTrendMetric;
  readonly values: readonly TimelineTrendSeriesValue[];
  readonly steps: readonly TimelineTrendStep[];
  readonly direction: "increasing" | "decreasing" | "flat" | "undetermined";
}

export interface TimelineViolationTrend {
  readonly evaluatedPoints: number;
  readonly unavailablePoints: number;
  readonly points: readonly TimelineTrendPointEvaluation[];
  readonly series: readonly TimelineTrendSeries[];
}

export interface ArchitectureTimelineWithTrend extends ArchitectureTimeline {
  readonly trend: TimelineViolationTrend;
}

/** Pure cross-platform absolute-path check (POSIX `/...`, Windows `C:\...` / `\\...`). */
export function isAbsolutePath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return true;
  return /^[A-Za-z]:[\\/]/.test(value);
}

/** Pure git ref grammar check (matches `@causoryn/workspace/git` `assertValidGitRef`). */
export function assertValidGitRef(ref: string): string {
  if (
    typeof ref !== "string" ||
    ref.length === 0 ||
    ref.length > MAX_REF_LENGTH ||
    !REF_PATTERN.test(ref)
  ) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Invalid ref format (pattern: [A-Za-z0-9._/-]+(?:[~^][0-9]{0,6})*, length 1–${String(MAX_REF_LENGTH)}): ${String(ref)}`,
    );
  }
  if (ref.startsWith("-")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '-' (including '--'; it could be read as a command-line option): ${ref}`,
    );
  }
  if (ref.startsWith(".")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '.': ${ref}`,
    );
  }
  if (ref.startsWith("/")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '/': ${ref}`,
    );
  }
  if (ref.includes("..")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '..': ${ref}`,
    );
  }
  if (ref.includes("@{")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '@{': ${ref}`,
    );
  }
  if (ref.includes("//")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '//': ${ref}`,
    );
  }
  const suffixStart = ref.search(/[~^]/);
  const baseRef = suffixStart >= 0 ? ref.slice(0, suffixStart) : ref;
  if (baseRef.endsWith("/")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not end with '/': ${ref}`,
    );
  }
  if (baseRef.endsWith(".lock")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not end with '.lock': ${ref}`,
    );
  }
  return ref;
}

/** Node/edge dizilerini id'ye göre kanonik sıraya alır (determinizm). */
export function byGraphId<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

export function resolveTimelineLimit(
  name: "maxRevisions" | "maxRangeWalk",
  requested: number | undefined,
  defaultValue: number,
  ceiling: number,
  minimum: number,
): number {
  if (requested === undefined) return defaultValue;
  if (
    typeof requested !== "number" ||
    !Number.isInteger(requested) ||
    requested < minimum
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-limit",
      `${name} must be an integer >= ${minimum}: ${String(requested)}`,
    );
  }
  return Math.min(requested, ceiling);
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Yüzeysel şekil denetimi; returns null when the shape is valid.
 */
export function describeManifestShapeError(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "root must be an object";
  }
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.nodes)) return "nodes is not an array";
  if (!Array.isArray(record.edges)) return "edges is not an array";
  for (const node of record.nodes) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      return "node entry is not an object";
    }
    const nodeRecord = node as Record<string, unknown>;
    if (typeof nodeRecord.kind !== "string" || nodeRecord.kind.length === 0) {
      return "node 'kind' must be a non-empty string";
    }
    if (
      typeof nodeRecord.qualifiedName !== "string" ||
      nodeRecord.qualifiedName.length === 0
    ) {
      return "node 'qualifiedName' must be a non-empty string";
    }
    if (
      nodeRecord.relativePath !== undefined &&
      typeof nodeRecord.relativePath !== "string"
    ) {
      return "node 'relativePath', when present, must be a string";
    }
    if (
      nodeRecord.signature !== undefined &&
      typeof nodeRecord.signature !== "string"
    ) {
      return "node 'signature', when present, must be a string";
    }
  }
  for (const edge of record.edges) {
    if (edge === null || typeof edge !== "object" || Array.isArray(edge)) {
      return "edge entry is not an object";
    }
    const edgeRecord = edge as Record<string, unknown>;
    if (typeof edgeRecord.kind !== "string" || edgeRecord.kind.length === 0) {
      return "edge 'kind' must be a non-empty string";
    }
    if (typeof edgeRecord.resolution !== "string") {
      return "edge 'resolution' must be a string";
    }
    for (const side of ["from", "to"] as const) {
      const endpoint = edgeRecord[side];
      if (endpoint === null || typeof endpoint !== "object" || Array.isArray(endpoint)) {
        return `edge '${side}' endpoint is not an object`;
      }
      const endpointRecord = endpoint as Record<string, unknown>;
      if (
        typeof endpointRecord.kind !== "string" ||
        typeof endpointRecord.qualifiedName !== "string" ||
        endpointRecord.qualifiedName.length === 0
      ) {
        return `edge '${side}' endpoint must carry kind and qualifiedName`;
      }
    }
  }
  return null;
}
