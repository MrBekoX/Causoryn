/**
 * Change coupling (logical coupling): file pairs that tend to change in the same
 * change set, computed like code-maat's `coupling` analysis.
 *
 * - Change sets above `maxChangeSetSize` files, and mass changes, are removed before
 *   anything is counted.
 * - `revisions` of a file = change sets that touched it; `sharedRevisions` of a pair =
 *   change sets that touched both.
 * - `degree` = 100 x shared / mean(revisionsA, revisionsB), rounded to 2 decimals.
 *   `confidenceAtoB` = 100 x shared / revisionsA (and the mirror) is the share of one
 *   file's change sets that also changed the other.
 * - A pair qualifies when both files have at least `minRevisions`, the pair has at
 *   least `minSharedRevisions` and its degree is at least `minDegree`.
 *
 * Cost is bounded: files below `minRevisions` never form pairs, tracked pairs are
 * capped (`maxTrackedPairs`) and so is the pair-counting work (`maxPairWork`, newest
 * change sets first). Hitting either bound is reported in `limits`, never silent. The
 * ceilings of those options are chosen so one synchronous call stays near a second on
 * an ordinary machine (measured: see `insights-coupling.test.ts`), because a caller
 * can raise every option to its ceiling and the call blocks the caller's event loop.
 * Pure and deterministic; no author names or e-mail addresses are read or returned.
 *
 * The history window drops file lists of commits above its own `maxFilesPerCommit` at
 * read time, so `maxChangeSetSize` can never admit more than that: the report states the
 * effective value and a note says so when the request was higher.
 */
import { z } from "zod";

import { compareStrings } from "./compare-types.js";
import type { GitHistory, GitHistoryWindow } from "./insights-git-history.js";
import {
  INSIGHT_DEFAULT_EVIDENCE_COMMITS,
  INSIGHT_MAX_EVIDENCE_COMMITS,
  buildInsightLimits,
  normalizeInsightPath,
  parseInsightOptions,
  roundInsight,
  type InsightLimits,
} from "./insights-types.js";

export const COUPLING_DEFAULTS = {
  minRevisions: 5,
  minSharedRevisions: 5,
  minDegree: 30,
  maxChangeSetSize: 30,
  maxResults: 50,
  maxTrackedPairs: 200_000,
  maxPairWork: 2_000_000,
} as const;

export const COUPLING_CEILINGS = {
  minRevisions: 1000,
  minSharedRevisions: 1000,
  maxChangeSetSize: 1000,
  maxResults: 500,
  maxTrackedPairs: 400_000,
  maxPairWork: 4_000_000,
} as const;

export const CouplingOptionsSchema = z.strictObject({
  minRevisions: z.number().int().min(1).max(COUPLING_CEILINGS.minRevisions).default(COUPLING_DEFAULTS.minRevisions),
  minSharedRevisions: z
    .number()
    .int()
    .min(1)
    .max(COUPLING_CEILINGS.minSharedRevisions)
    .default(COUPLING_DEFAULTS.minSharedRevisions),
  minDegree: z.number().min(0).max(100).default(COUPLING_DEFAULTS.minDegree),
  maxChangeSetSize: z
    .number()
    .int()
    .min(1)
    .max(COUPLING_CEILINGS.maxChangeSetSize)
    .default(COUPLING_DEFAULTS.maxChangeSetSize),
  maxResults: z.number().int().min(1).max(COUPLING_CEILINGS.maxResults).default(COUPLING_DEFAULTS.maxResults),
  evidenceCommits: z
    .number()
    .int()
    .min(0)
    .max(INSIGHT_MAX_EVIDENCE_COMMITS)
    .default(INSIGHT_DEFAULT_EVIDENCE_COMMITS),
  maxTrackedPairs: z
    .number()
    .int()
    .min(1)
    .max(COUPLING_CEILINGS.maxTrackedPairs)
    .default(COUPLING_DEFAULTS.maxTrackedPairs),
  maxPairWork: z.number().int().min(1).max(COUPLING_CEILINGS.maxPairWork).default(COUPLING_DEFAULTS.maxPairWork),
});

export type CouplingOptions = z.input<typeof CouplingOptionsSchema>;
export type ResolvedCouplingOptions = z.output<typeof CouplingOptionsSchema>;

export interface CouplingPair {
  /** The two paths, `a` sorting before `b`. */
  readonly a: string;
  readonly b: string;
  readonly revisionsA: number;
  readonly revisionsB: number;
  readonly sharedRevisions: number;
  /** Percent, 0..100: 100 x shared / mean(revisionsA, revisionsB). */
  readonly degree: number;
  /** Percent of A's change sets that also changed B. */
  readonly confidenceAtoB: number;
  /** Percent of B's change sets that also changed A. */
  readonly confidenceBtoA: number;
  /** Newest shared change sets (full commit ids). */
  readonly evidenceCommits: readonly string[];
}

export interface CouplingReport {
  /** Resolved full id of the commit the history ends at. */
  readonly commit: string;
  readonly window: GitHistoryWindow;
  readonly thresholds: {
    readonly minRevisions: number;
    readonly minSharedRevisions: number;
    readonly minDegree: number;
    /** What the caller asked for. */
    readonly maxChangeSetSize: number;
    /**
     * What actually applied: the smaller of `maxChangeSetSize` and the history window's
     * `maxFilesPerCommit` (larger commits arrive as mass changes without a file list).
     */
    readonly effectiveMaxChangeSetSize: number;
  };
  readonly pairs: readonly CouplingPair[];
  readonly totals: {
    /** Change sets that took part in the counts. */
    readonly changeSetsConsidered: number;
    /** Mass changes and change sets above `maxChangeSetSize`. */
    readonly changeSetsIgnored: number;
    /** Files with at least `minRevisions` revisions. */
    readonly filesConsidered: number;
    /** Pairs that met every threshold, before `maxResults`. */
    readonly pairsQualifying: number;
    readonly reported: number;
  };
  readonly limits: InsightLimits;
}

interface ConsideredChangeSet {
  readonly id: string;
  readonly paths: readonly string[];
}

interface Selection {
  readonly considered: ConsideredChangeSet[];
  readonly revisions: Map<string, number>;
  readonly ignoredMass: number;
  readonly ignoredOversized: number;
  readonly outsideScope: Set<string>;
}

function selectChangeSets(history: GitHistory, maxChangeSetSize: number, scope: ReadonlySet<string> | undefined): Selection {
  const considered: ConsideredChangeSet[] = [];
  const revisions = new Map<string, number>();
  const outsideScope = new Set<string>();
  let ignoredMass = 0;
  let ignoredOversized = 0;
  for (const commit of history.commits) {
    if (commit.massChange) {
      ignoredMass += 1;
      continue;
    }
    if (commit.fileCount > maxChangeSetSize) {
      ignoredOversized += 1;
      continue;
    }
    const paths = new Set<string>();
    for (const file of commit.files) {
      if (scope !== undefined && !scope.has(file.path)) {
        outsideScope.add(file.path);
        continue;
      }
      paths.add(file.path);
    }
    for (const path of paths) revisions.set(path, (revisions.get(path) ?? 0) + 1);
    considered.push({ id: commit.id, paths: [...paths] });
  }
  return { considered, revisions, ignoredMass, ignoredOversized, outsideScope };
}

interface PairCounts {
  /** Key = idA * fileCount + idB, with idA < idB. */
  readonly shared: Map<number, number>;
  /** Per processed change set, the ascending ids of its eligible files. */
  readonly processedIds: number[][];
  readonly pairsDropped: number;
  readonly stoppedByWork: boolean;
}

function countSharedRevisions(
  considered: readonly ConsideredChangeSet[],
  idOf: ReadonlyMap<string, number>,
  fileCount: number,
  options: ResolvedCouplingOptions,
): PairCounts {
  const shared = new Map<number, number>();
  const processedIds: number[][] = [];
  let work = 0;
  let pairsDropped = 0;
  let stoppedByWork = false;
  for (const changeSet of considered) {
    const ids: number[] = [];
    for (const path of changeSet.paths) {
      const id = idOf.get(path);
      if (id !== undefined) ids.push(id);
    }
    ids.sort((left, right) => left - right);
    const pairWork = (ids.length * (ids.length - 1)) / 2;
    if (work + pairWork > options.maxPairWork) {
      stoppedByWork = true;
      break;
    }
    work += pairWork;
    for (let first = 0; first < ids.length; first += 1) {
      for (let second = first + 1; second < ids.length; second += 1) {
        const key = (ids[first] as number) * fileCount + (ids[second] as number);
        const known = shared.get(key);
        if (known !== undefined) shared.set(key, known + 1);
        else if (shared.size < options.maxTrackedPairs) shared.set(key, 1);
        else pairsDropped += 1;
      }
    }
    processedIds.push(ids);
  }
  return { shared, processedIds, pairsDropped, stoppedByWork };
}

interface RankedPair {
  readonly first: number;
  readonly second: number;
  readonly shared: number;
  readonly degree: number;
}

function rankQualifyingPairs(
  counts: ReadonlyMap<number, number>,
  files: readonly string[],
  revisions: ReadonlyMap<string, number>,
  options: ResolvedCouplingOptions,
): RankedPair[] {
  const ranked: RankedPair[] = [];
  for (const [key, shared] of counts) {
    if (shared < options.minSharedRevisions) continue;
    const first = Math.floor(key / files.length);
    const second = key % files.length;
    const revisionsA = revisions.get(files[first] as string) as number;
    const revisionsB = revisions.get(files[second] as string) as number;
    const degree = roundInsight((200 * shared) / (revisionsA + revisionsB), 2);
    if (degree >= options.minDegree) ranked.push({ first, second, shared, degree });
  }
  ranked.sort((left, right) => {
    if (left.degree !== right.degree) return right.degree - left.degree;
    if (left.shared !== right.shared) return right.shared - left.shared;
    const byFirst = compareStrings(files[left.first] as string, files[right.first] as string);
    return byFirst !== 0 ? byFirst : compareStrings(files[left.second] as string, files[right.second] as string);
  });
  return ranked;
}

/** Newest shared change sets per selected pair; one pass over the processed change sets. */
function collectEvidence(
  selected: readonly RankedPair[],
  considered: readonly ConsideredChangeSet[],
  processedIds: readonly (readonly number[])[],
  limit: number,
): string[][] {
  const evidence: string[][] = selected.map(() => []);
  if (limit === 0 || selected.length === 0) return evidence;
  const byFirst = new Map<number, { readonly second: number; readonly target: string[] }[]>();
  selected.forEach((pair, index) => {
    const list = byFirst.get(pair.first) ?? [];
    list.push({ second: pair.second, target: evidence[index] as string[] });
    byFirst.set(pair.first, list);
  });
  processedIds.forEach((ids, index) => {
    const present = new Set(ids);
    const commitId = (considered[index] as ConsideredChangeSet).id;
    for (const id of ids) {
      for (const item of byFirst.get(id) ?? []) {
        if (item.target.length < limit && present.has(item.second)) item.target.push(commitId);
      }
    }
  });
  return evidence;
}

function buildScope(snapshotPaths: readonly string[] | undefined): {
  readonly scope: Set<string> | undefined;
  readonly invalid: number;
} {
  if (snapshotPaths === undefined) return { scope: undefined, invalid: 0 };
  const scope = new Set<string>();
  let invalid = 0;
  for (const raw of snapshotPaths) {
    const path = normalizeInsightPath(raw);
    if (path === undefined) invalid += 1;
    else scope.add(path);
  }
  return { scope, invalid };
}

/**
 * Computes change coupling over the history. `snapshotPaths`, when given, limits the
 * analysis to those files (an empty list means no files); without it every path that
 * appears in the history is considered, including files deleted since. Throws
 * `insights/invalid-options` for bad options; odd input paths are counted, not thrown on.
 */
export function computeChangeCoupling(
  history: GitHistory,
  rawOptions?: CouplingOptions,
  snapshotPaths?: readonly string[],
): CouplingReport {
  const options = parseInsightOptions(CouplingOptionsSchema, rawOptions, "coupling");
  const { scope, invalid } = buildScope(snapshotPaths);
  const selection = selectChangeSets(history, options.maxChangeSetSize, scope);

  const files = [...selection.revisions.entries()]
    .filter(([, count]) => count >= options.minRevisions)
    .map(([path]) => path)
    .sort(compareStrings);
  const idOf = new Map(files.map((path, index) => [path, index] as const));
  const counts = countSharedRevisions(selection.considered, idOf, files.length, options);
  const ranked = rankQualifyingPairs(counts.shared, files, selection.revisions, options);
  const selected = ranked.slice(0, options.maxResults);
  const evidence = collectEvidence(selected, selection.considered, counts.processedIds, options.evidenceCommits);

  const pairs: CouplingPair[] = selected.map((pair, index) => {
    const a = files[pair.first] as string;
    const b = files[pair.second] as string;
    const revisionsA = selection.revisions.get(a) as number;
    const revisionsB = selection.revisions.get(b) as number;
    return {
      a,
      b,
      revisionsA,
      revisionsB,
      sharedRevisions: pair.shared,
      degree: pair.degree,
      confidenceAtoB: roundInsight((100 * pair.shared) / revisionsA, 2),
      confidenceBtoA: roundInsight((100 * pair.shared) / revisionsB, 2),
      evidenceCommits: evidence[index] as string[],
    };
  });

  const truncatedBy = new Set(history.limits.truncatedBy);
  if (ranked.length > selected.length) truncatedBy.add("maxResults");
  if (counts.pairsDropped > 0) truncatedBy.add("maxTrackedPairs");
  if (counts.stoppedByWork) truncatedBy.add("maxPairWork");
  const notes = [...history.limits.notes];
  const effectiveMaxChangeSetSize = Math.min(options.maxChangeSetSize, history.window.maxFilesPerCommit);
  if (options.maxChangeSetSize > history.window.maxFilesPerCommit) {
    notes.push(
      `maxChangeSetSize (${String(options.maxChangeSetSize)}) is above the history window's maxFilesPerCommit (${String(
        history.window.maxFilesPerCommit,
      )}): larger change sets were dropped when the history was read, so ${String(effectiveMaxChangeSetSize)} applies.`,
    );
  }
  if (counts.pairsDropped > 0 || counts.stoppedByWork) {
    notes.push(
      "Shared revision counts cover only the pairs and change sets that fit the work budgets, so degrees can be understated.",
    );
  }
  return {
    commit: history.commit,
    window: history.window,
    thresholds: {
      minRevisions: options.minRevisions,
      minSharedRevisions: options.minSharedRevisions,
      minDegree: options.minDegree,
      maxChangeSetSize: options.maxChangeSetSize,
      effectiveMaxChangeSetSize,
    },
    pairs,
    totals: {
      changeSetsConsidered: selection.considered.length,
      changeSetsIgnored: selection.ignoredMass + selection.ignoredOversized,
      filesConsidered: files.length,
      pairsQualifying: ranked.length,
      reported: pairs.length,
    },
    limits: buildInsightLimits({
      truncatedBy,
      skipped: {
        ...history.limits.skipped,
        oversizedChangeSets: selection.ignoredOversized,
        notInSnapshot: selection.outsideScope.size,
        invalidInputPaths: invalid,
        pairsDropped: counts.pairsDropped,
        changeSetsNotProcessed: selection.considered.length - counts.processedIds.length,
      },
      notes,
    }),
  };
}
