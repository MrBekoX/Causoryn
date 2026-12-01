import { GraphRepositoryError } from "@causoryn/domain/ports";

import {
  assertValidGitRef,
  deepFreeze,
  isAbsolutePath,
  MIN_MAX_RANGE_WALK,
  MIN_MAX_REVISIONS,
  resolveTimelineLimit as resolveLimit,
  TIMELINE_CEILINGS,
  TIMELINE_DEFAULTS,
  TIMELINE_MAX_REFS,
  type ArchitectureTimelineWithTrend,
  type ReadTimelinePointOptions,
  type TimelineGitInput,
  type TimelineGitOptions,
  type TimelinePointInput,
  type TimelineTrendPointInput,
} from "./timeline-types.js";
import {
  buildArchitectureTimeline,
  selectSampledIndices,
} from "./timeline-core.js";
import { buildTimelineViolationTrend } from "./timeline-trend.js";
import {
  assertGitReader,
  readTimelinePointFromGit,
  readTimelineTrendBaselineFromGit,
  readTimelineTrendPolicyFromGit,
  resolveCommitId,
  resolveRangeCommitChain,
} from "./timeline-git.js";

export {
  describeManifestShapeError,
  TIMELINE_BASELINE_BLOB_PATH,
  TIMELINE_CEILINGS,
  TIMELINE_DEFAULTS,
  TIMELINE_MAX_REFS,
  TIMELINE_POLICY_BLOB_PATH,
  TIMELINE_RENAME_MATCHING_BUDGET,
  TIMELINE_SNAPSHOT_BLOB_PATH,
  TIMELINE_TRUST_WARNING_COMMITTED_GIT_BLOB,
} from "./timeline-types.js";
export type {
  ArchitectureTimeline,
  ArchitectureTimelinePoint,
  ArchitectureTimelineWithTrend,
  BuildArchitectureTimelineInput,
  BuildTimelineViolationTrendInput,
  ReadTimelinePointOptions,
  ReconstructFileContentSetOptions,
  TimelineChangeSummary,
  TimelineDiffInterval,
  TimelineGitInput,
  TimelineGitOptions,
  TimelineInterval,
  TimelineLimits,
  TimelinePointContent,
  TimelinePointInput,
  TimelineReconstructFromGitTree,
  TimelineReconstructUnanalyzed,
  TimelineSamplingReport,
  TimelineSnapshotLookup,
  TimelineTrendBaselineResult,
  TimelineTrendMetric,
  TimelineTrendPointEvaluation,
  TimelineTrendPointInput,
  TimelineTrendPolicyResult,
  TimelineTrendSeries,
  TimelineTrendSeriesValue,
  TimelineTrendStep,
  TimelineTrustWarning,
  TimelineUnanalyzedInterval,
  TimelineViolationTrend,
} from "./timeline-types.js";
export {
  buildArchitectureTimeline,
  selectSampledIndices,
  serializeSnapshotContentSet,
} from "./timeline-core.js";
export { buildTimelineViolationTrend } from "./timeline-trend.js";
export {
  readTimelinePointFromGit,
  readTimelineTrendBaselineFromGit,
  readTimelineTrendPolicyFromGit,
  reconstructFileContentSetFromGitTree,
} from "./timeline-git.js";

/**
 * Spawn orkestrasyonu: refs listesi YA DA bounded aralık → seçilmiş
 * noktaların içerikleri salt-okunur git okumasıyla toplanır → saf çekirdek.
 */
export async function buildArchitectureTimelineFromGit(
  repoRoot: string,
  input: TimelineGitInput,
  options: TimelineGitOptions,
): Promise<ArchitectureTimelineWithTrend> {
  if (!isAbsolutePath(repoRoot)) {
    throw new GraphRepositoryError(
      "compare/invalid-repo-root",
      `repoRoot must be an absolute path: ${repoRoot}`,
    );
  }
  const hasRefs = input.refs !== undefined;
  const hasRange = input.range !== undefined;
  if (hasRefs === hasRange) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "exactly one of refs or range must be given",
    );
  }
  if (
    input.snapshotLookup !== undefined &&
    typeof input.snapshotLookup !== "function"
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "snapshotLookup must be a function",
    );
  }
  if (
    input.reconstructFromGitTree !== undefined &&
    typeof input.reconstructFromGitTree !== "function"
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "reconstructFromGitTree must be a function",
    );
  }
  assertGitReader(options);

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

  let identifiers: readonly string[];
  if (hasRefs) {
    const refs = input.refs ?? [];
    if (!Array.isArray(refs)) {
      throw new GraphRepositoryError("timeline/invalid-input", "refs must be an array");
    }
    if (refs.length < MIN_MAX_REVISIONS) {
      throw new GraphRepositoryError(
        "timeline/insufficient-points",
        `A timeline needs at least ${MIN_MAX_REVISIONS} refs (${refs.length} given)`,
      );
    }
    if (refs.length > TIMELINE_MAX_REFS) {
      throw new GraphRepositoryError(
        "timeline/invalid-limit",
        `refs accepts at most ${String(TIMELINE_MAX_REFS)} entries (${String(refs.length)} given); use range with maxRangeWalk for longer histories`,
      );
    }
    const seen = new Set<string>();
    for (const ref of refs) {
      assertValidGitRef(ref);
      if (seen.has(ref)) {
        throw new GraphRepositoryError(
          "timeline/duplicate-ref",
          `Ref was given more than once: ${ref}`,
        );
      }
      seen.add(ref);
    }
    for (const ref of refs) {
      await resolveCommitId(repoRoot, ref, options);
    }
    identifiers = refs;
  } else {
    const range = input.range;
    if (range === undefined) {
      throw new GraphRepositoryError(
        "timeline/invalid-input",
        "range must not be undefined",
      );
    }
    const chain = await resolveRangeCommitChain(
      repoRoot,
      range.from,
      range.to,
      maxRangeWalk,
      options,
    );
    if (chain.length < MIN_MAX_REVISIONS) {
      throw new GraphRepositoryError(
        "timeline/invalid-range",
        `Range resolved to a single commit (from and to point to the same object): ` +
          `${range.from}, ${range.to}`,
      );
    }
    identifiers = chain.map((id, position) => {
      if (position === 0) return range.from;
      if (position === chain.length - 1) return range.to;
      return id;
    });
  }

  const selection = selectSampledIndices(identifiers.length, maxRevisions);
  const selectedSet = new Set(selection);

  const pointOptions: ReadTimelinePointOptions = {
    ...options,
    ...(input.snapshotLookup === undefined ? {} : { snapshotLookup: input.snapshotLookup }),
    ...(input.reconstructFromGitTree === undefined
      ? {}
      : { reconstructFromGitTree: input.reconstructFromGitTree }),
  };

  const points: TimelinePointInput[] = [];
  const trendPoints: TimelineTrendPointInput[] = [];
  for (let index = 0; index < identifiers.length; index++) {
    const ref = identifiers[index];
    if (ref === undefined) continue;
    if (!selectedSet.has(index)) {
      points.push({
        ref,
        content: { status: "unanalyzed", reason: "skipped-by-sampling" },
      });
      continue;
    }
    const content = await readTimelinePointFromGit(repoRoot, ref, pointOptions);
    points.push({ ref, content });
    trendPoints.push({
      ref,
      content,
      policy: await readTimelineTrendPolicyFromGit(repoRoot, ref, options),
      baseline: await readTimelineTrendBaselineFromGit(repoRoot, ref, options),
    });
  }

  const base = buildArchitectureTimeline({
    points,
    maxRevisions,
    maxRangeWalk,
  });
  const trend = buildTimelineViolationTrend({ points: trendPoints });
  return deepFreeze({ ...base, trend });
}
