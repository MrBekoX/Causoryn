import { z } from "zod";

/**
 * Output data of `causoryn_git_insights`, one strict object per mode. No author name
 * or e-mail address is ever part of it: authors are counts, owners come from the
 * CODEOWNERS file exactly as declared there.
 */

const Count = z.number().int().nonnegative();
const Iso = z.string();

const WindowSchema = z.strictObject({
  maxCommits: Count,
  maxAgeDays: Count,
  maxFilesPerCommit: Count,
  mergePolicy: z.enum(["skip-merges", "first-parent"]),
  followRenames: z.boolean(),
  commitsRead: Count,
  commitsInWindow: Count,
  massCommits: Count,
  renamesFollowed: Count,
  anchorAt: Iso.nullable(),
  newestCommitAt: Iso.nullable(),
  oldestCommitAt: Iso.nullable(),
  distinctAuthors: Count.nullable(),
});

/** Truncation and skip report every mode carries (flattened `InsightLimits`). */
const LimitFields = {
  truncated: z.boolean(),
  truncatedBy: z.array(z.string()),
  skipped: z.record(z.string(), Count),
  notes: z.array(z.string()),
};

export const ChurnDataSchema = z.strictObject({
  mode: z.literal("churn"),
  snapshotId: z.string(),
  notice: z.string(),
  /** Full id of the commit the history ends at. */
  commit: z.string(),
  ref: z.string(),
  window: WindowSchema,
  sizeProxy: z.enum(["symbols", "bytes"]),
  files: z.array(
    z.strictObject({
      path: z.string(),
      revisions: Count,
      linesAdded: Count,
      linesRemoved: Count,
      binaryChanges: Count,
      authors: Count.nullable(),
      firstChangeAt: Iso,
      lastChangeAt: Iso,
      sizeValue: z.number().nonnegative().nullable(),
      score: z.number().nullable(),
      evidenceCommits: z.array(z.string()),
    }),
  ),
  totals: z.strictObject({ filesWithChanges: Count, candidates: Count, reported: Count }),
  ...LimitFields,
});

export const CouplingDataSchema = z.strictObject({
  mode: z.literal("coupling"),
  snapshotId: z.string(),
  notice: z.string(),
  commit: z.string(),
  ref: z.string(),
  window: WindowSchema,
  thresholds: z.strictObject({
    minRevisions: Count,
    minSharedRevisions: Count,
    minDegree: z.number().nonnegative(),
    maxChangeSetSize: Count,
    effectiveMaxChangeSetSize: Count,
  }),
  pairs: z.array(
    z.strictObject({
      a: z.string(),
      b: z.string(),
      revisionsA: Count,
      revisionsB: Count,
      sharedRevisions: Count,
      degree: z.number().nonnegative(),
      confidenceAtoB: z.number().nonnegative(),
      confidenceBtoA: z.number().nonnegative(),
      evidenceCommits: z.array(z.string()),
    }),
  ),
  totals: z.strictObject({
    changeSetsConsidered: Count,
    changeSetsIgnored: Count,
    filesConsidered: Count,
    pairsQualifying: Count,
    reported: Count,
  }),
  ...LimitFields,
});

export const OwnershipDataSchema = z.strictObject({
  mode: z.literal("ownership"),
  snapshotId: z.string(),
  notice: z.string(),
  /** Commit the CODEOWNERS file was read at; null for the working tree. */
  commit: z.string().nullable(),
  ref: z.string().nullable(),
  source: z.strictObject({
    path: z.string().nullable(),
    rules: Count,
    skippedLines: Count,
    skippedByReason: z.record(z.string(), Count),
    warnings: z.array(z.strictObject({ line: Count, reason: z.string() })),
  }),
  files: z.array(
    z.strictObject({
      path: z.string(),
      owners: z.array(z.string()),
      rule: z.strictObject({ line: Count, pattern: z.string() }).nullable(),
    }),
  ),
  owners: z.array(z.strictObject({ owner: z.string(), files: Count })),
  directories: z.array(
    z.strictObject({ directory: z.string(), files: Count, owned: Count, unowned: Count }),
  ),
  unowned: z.strictObject({
    total: Count,
    byReason: z.record(z.string(), Count),
    files: z.array(z.strictObject({ path: z.string(), reason: z.enum(["no-rule", "explicitly-unowned"]) })),
  }),
  totals: z.strictObject({ files: Count, owned: Count, unowned: Count, notEvaluated: Count }),
  ...LimitFields,
});

export const GitInsightsDataSchema = z.union([ChurnDataSchema, CouplingDataSchema, OwnershipDataSchema]);
