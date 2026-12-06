/**
 * Churn hotspots: how often each snapshot file changed in a git history window,
 * how many lines moved, and a hotspot score that combines change frequency
 * with a size proxy taken from the snapshot (symbol count, or bytes when the
 * caller has them). Pure function of a `GitHistory` and the snapshot's file list.
 *
 * Score: `(revisions / most revisions) x (size / largest size)`, both maxima taken
 * over the candidate files (those with at least `minRevisions` revisions), rounded
 * to 6 decimals. It orders files inside one result; it is not comparable across
 * runs. Files without a size value are listed without a score, after scored files.
 *
 * Mass changes carry no file list and are not counted. No author names or
 * e-mail addresses are read or returned: authors are counted as opaque ordinals.
 */
import { z } from "zod";

import type { GraphNode } from "@causoryn/domain";

import { compareStrings } from "./compare-types.js";
import type { GitHistory, GitHistoryWindow } from "./insights-git-history.js";
import {
  INSIGHT_DEFAULT_EVIDENCE_COMMITS,
  INSIGHT_MAX_EVIDENCE_COMMITS,
  buildInsightLimits,
  isoFromSeconds,
  normalizeInsightPath,
  parseInsightOptions,
  roundInsight,
  type InsightLimits,
} from "./insights-types.js";

export const CHURN_DEFAULTS = { minRevisions: 2, maxResults: 50 } as const;
export const CHURN_CEILINGS = { minRevisions: 1000, maxResults: 500 } as const;

export const ChurnOptionsSchema = z.strictObject({
  minRevisions: z.number().int().min(1).max(CHURN_CEILINGS.minRevisions).default(CHURN_DEFAULTS.minRevisions),
  maxResults: z.number().int().min(1).max(CHURN_CEILINGS.maxResults).default(CHURN_DEFAULTS.maxResults),
  sizeProxy: z.enum(["symbols", "bytes"]).default("symbols"),
  evidenceCommits: z
    .number()
    .int()
    .min(0)
    .max(INSIGHT_MAX_EVIDENCE_COMMITS)
    .default(INSIGHT_DEFAULT_EVIDENCE_COMMITS),
});

export type ChurnOptions = z.input<typeof ChurnOptionsSchema>;

/** One snapshot file with the size values the caller has for it. */
export interface SnapshotFileMetric {
  /** Repository-relative path (`\` is accepted and read as `/`). */
  readonly path: string;
  /** Code symbols the snapshot found in the file. */
  readonly symbolCount?: number;
  /** File size in bytes. */
  readonly sizeBytes?: number;
}

export interface ChurnFileEntry {
  readonly path: string;
  /** Change sets that touched the file. */
  readonly revisions: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  /** Change sets in which git reported the file as binary (no line counts). */
  readonly binaryChanges: number;
  /** Distinct authors; `null` when the history was read without authors. */
  readonly authors: number | null;
  readonly firstChangeAt: string;
  readonly lastChangeAt: string;
  /** Size value used by the score (symbols or bytes); `null` when the snapshot has none. */
  readonly sizeValue: number | null;
  /** 0..1, `null` without a size value. */
  readonly score: number | null;
  /** Newest change sets that touched the file (full commit ids). */
  readonly evidenceCommits: readonly string[];
}

export interface ChurnReport {
  /** Resolved full id of the commit the history ends at. */
  readonly commit: string;
  readonly window: GitHistoryWindow;
  readonly sizeProxy: "symbols" | "bytes";
  readonly files: readonly ChurnFileEntry[];
  readonly totals: {
    /** Snapshot files that changed at least once in the window. */
    readonly filesWithChanges: number;
    /** Of those, files with at least `minRevisions` revisions. */
    readonly candidates: number;
    readonly reported: number;
  };
  readonly limits: InsightLimits;
}

/** Node kinds counted as code symbols of a file. */
const SYMBOL_KINDS: ReadonlySet<GraphNode["kind"]> = new Set(["Class", "Interface", "Type", "Function", "Method"]);

/**
 * Reads the per-file size proxy out of a snapshot: one entry per `File` node, with
 * the number of class, interface, type, function and method nodes located in it.
 * Sorted by path; files with an unsafe path are left out.
 */
export function collectSnapshotFileMetrics(snapshot: { readonly nodes: readonly GraphNode[] }): SnapshotFileMetric[] {
  const symbolsByPath = new Map<string, number>();
  const filePaths = new Set<string>();
  for (const node of snapshot.nodes) {
    if (node.kind === "File") {
      const path = normalizeInsightPath(node.location?.relativePath ?? node.qualifiedName);
      if (path !== undefined) filePaths.add(path);
    } else if (SYMBOL_KINDS.has(node.kind) && node.location !== undefined) {
      const path = normalizeInsightPath(node.location.relativePath);
      if (path !== undefined) symbolsByPath.set(path, (symbolsByPath.get(path) ?? 0) + 1);
    }
  }
  return [...filePaths]
    .sort(compareStrings)
    .map((path) => ({ path, symbolCount: symbolsByPath.get(path) ?? 0 }));
}

interface SizeValues {
  symbolCount: number | null;
  sizeBytes: number | null;
}

function validMetric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Larger value wins, so duplicate caller entries give the same result in any order. */
function maxOrNull(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

function indexSnapshotFiles(files: readonly SnapshotFileMetric[]): {
  readonly sizes: Map<string, SizeValues>;
  readonly invalidPaths: number;
  readonly invalidMetrics: number;
} {
  const sizes = new Map<string, SizeValues>();
  let invalidPaths = 0;
  let invalidMetrics = 0;
  for (const file of files) {
    const path = normalizeInsightPath(file.path);
    if (path === undefined) {
      invalidPaths += 1;
      continue;
    }
    const symbolCount = validMetric(file.symbolCount);
    const sizeBytes = validMetric(file.sizeBytes);
    if ((file.symbolCount !== undefined && symbolCount === null) || (file.sizeBytes !== undefined && sizeBytes === null)) {
      invalidMetrics += 1;
    }
    const known = sizes.get(path);
    sizes.set(path, {
      symbolCount: maxOrNull(known?.symbolCount ?? null, symbolCount),
      sizeBytes: maxOrNull(known?.sizeBytes ?? null, sizeBytes),
    });
  }
  return { sizes, invalidPaths, invalidMetrics };
}

interface FileAccumulator {
  revisions: number;
  linesAdded: number;
  linesRemoved: number;
  binaryChanges: number;
  authors: Set<number>;
  firstTime: number;
  lastTime: number;
  lastCommitIndex: number;
  evidence: string[];
}

interface Aggregation {
  readonly byPath: Map<string, FileAccumulator>;
  readonly pathsOutsideSnapshot: Set<string>;
}

function aggregateHistory(history: GitHistory, snapshot: Map<string, SizeValues>, evidenceCommits: number): Aggregation {
  const byPath = new Map<string, FileAccumulator>();
  const pathsOutsideSnapshot = new Set<string>();
  history.commits.forEach((commit, commitIndex) => {
    for (const file of commit.files) {
      if (!snapshot.has(file.path)) {
        pathsOutsideSnapshot.add(file.path);
        continue;
      }
      let entry = byPath.get(file.path);
      if (entry === undefined) {
        entry = {
          revisions: 0,
          linesAdded: 0,
          linesRemoved: 0,
          binaryChanges: 0,
          authors: new Set(),
          firstTime: commit.time,
          lastTime: commit.time,
          lastCommitIndex: -1,
          evidence: [],
        };
        byPath.set(file.path, entry);
      }
      if (entry.lastCommitIndex !== commitIndex) {
        entry.lastCommitIndex = commitIndex;
        entry.revisions += 1;
        if (commit.author !== null) entry.authors.add(commit.author);
        if (entry.evidence.length < evidenceCommits) entry.evidence.push(commit.id);
        entry.firstTime = Math.min(entry.firstTime, commit.time);
        entry.lastTime = Math.max(entry.lastTime, commit.time);
      }
      if (file.added === null || file.removed === null) {
        entry.binaryChanges += 1;
      } else {
        entry.linesAdded += file.added;
        entry.linesRemoved += file.removed;
      }
    }
  });
  return { byPath, pathsOutsideSnapshot };
}

function compareEntries(left: ChurnFileEntry, right: ChurnFileEntry): number {
  if (left.score !== right.score) {
    if (left.score === null) return 1;
    if (right.score === null) return -1;
    return right.score - left.score;
  }
  if (left.revisions !== right.revisions) return right.revisions - left.revisions;
  const leftChurn = left.linesAdded + left.linesRemoved;
  const rightChurn = right.linesAdded + right.linesRemoved;
  if (leftChurn !== rightChurn) return rightChurn - leftChurn;
  return compareStrings(left.path, right.path);
}

/**
 * Ranks the snapshot files that changed in the history window. Throws
 * `insights/invalid-options` for bad options; never throws for odd input paths
 * or metrics (they are counted in `limits.skipped`).
 */
export function computeChurnHotspots(
  history: GitHistory,
  files: readonly SnapshotFileMetric[],
  rawOptions?: ChurnOptions,
): ChurnReport {
  const options = parseInsightOptions(ChurnOptionsSchema, rawOptions, "churn");
  const snapshot = indexSnapshotFiles(files);
  const { byPath, pathsOutsideSnapshot } = aggregateHistory(history, snapshot.sizes, options.evidenceCommits);

  const candidates = [...byPath.entries()].filter(([, entry]) => entry.revisions >= options.minRevisions);
  const sizeOf = (path: string): number | null => {
    const values = snapshot.sizes.get(path);
    return values === undefined ? null : options.sizeProxy === "symbols" ? values.symbolCount : values.sizeBytes;
  };
  let maxRevisions = 0;
  let maxSize = 0;
  for (const [path, entry] of candidates) {
    maxRevisions = Math.max(maxRevisions, entry.revisions);
    maxSize = Math.max(maxSize, sizeOf(path) ?? 0);
  }

  const entries: ChurnFileEntry[] = candidates.map(([path, entry]) => {
    const sizeValue = sizeOf(path);
    const score =
      sizeValue === null ? null : maxSize === 0 ? 0 : roundInsight((entry.revisions / maxRevisions) * (sizeValue / maxSize), 6);
    return {
      path,
      revisions: entry.revisions,
      linesAdded: entry.linesAdded,
      linesRemoved: entry.linesRemoved,
      binaryChanges: entry.binaryChanges,
      authors: history.window.distinctAuthors === null ? null : entry.authors.size,
      firstChangeAt: isoFromSeconds(entry.firstTime),
      lastChangeAt: isoFromSeconds(entry.lastTime),
      sizeValue,
      score,
      evidenceCommits: entry.evidence,
    };
  });
  entries.sort(compareEntries);
  const reported = entries.slice(0, options.maxResults);

  const truncatedBy = new Set(history.limits.truncatedBy);
  if (entries.length > reported.length) truncatedBy.add("maxResults");
  const notes = [...history.limits.notes];
  const unscored = reported.filter((entry) => entry.score === null).length;
  if (unscored > 0) {
    notes.push(`${String(unscored)} reported file(s) have no ${options.sizeProxy} value in the snapshot and carry no score.`);
  }
  return {
    commit: history.commit,
    window: history.window,
    sizeProxy: options.sizeProxy,
    files: reported,
    totals: { filesWithChanges: byPath.size, candidates: entries.length, reported: reported.length },
    limits: buildInsightLimits({
      truncatedBy,
      skipped: {
        ...history.limits.skipped,
        notInSnapshot: pathsOutsideSnapshot.size,
        invalidInputPaths: snapshot.invalidPaths,
        invalidInputMetrics: snapshot.invalidMetrics,
      },
      notes,
    }),
  };
}
