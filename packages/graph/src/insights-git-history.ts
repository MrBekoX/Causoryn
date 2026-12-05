/**
 * Bounded, read-only git history reader for the churn and change-coupling
 * engines. One `git log` call through the injected `GitReader.runGit` port
 * (argv only; the runner validates the exact shape, see
 * `packages/workspace/src/git/git-log-validation.ts`), parsed with
 * `parseGitLogOutput`, then reduced to a window of change sets:
 *
 * - at most `maxCommits` change sets (git is asked for one more to detect truncation),
 * - at most `maxAgeDays` older than the analysed commit (never the wall clock),
 * - change sets above `maxFilesPerCommit` files are mass changes: no file list, reported,
 * - renames are followed newest to oldest so every path is the one the file has at the tip.
 *
 * Merge policy: `skip-merges` (default) prints every non-merge commit once and no
 * merge commit; `first-parent` walks the mainline only and shows each merge as one
 * change set against its first parent.
 *
 * The age window is anchored on the committer time of the analysed commit (read with
 * `git cat-file commit`), not on the newest commit printed: a single far-future committer
 * time somewhere in the history therefore cannot push the cut past every real commit.
 * Commits dated later than the analysed commit stay in the window, are counted and
 * reported. When the analysed commit's own time is unusable the newest commit read with a
 * usable time is the anchor and a note says so. Never the wall clock.
 *
 * Known limit: if the analysed commit itself carries a far-future committer time (up to 12
 * digits), the window is anchored there and can come out nearly empty; `window.anchorAt`
 * and a note show the instant used. A committer time git prints with more than 12 digits
 * (or not as a number) is clamped, marked, counted in `skipped.unusableCommitTimes` and
 * never used as an anchor; its change set keeps its own files.
 *
 * Minimum git: 2.24 for the default policy, 2.31 for `mergePolicy: "first-parent"`
 * (`--diff-merges=first-parent`); see `packages/workspace/src/git/git-log-validation.ts`
 * for the sources. Older git fails with `insights/git-log-failed` and a message that names
 * the version.
 *
 * Numstat decides what is "binary" with git's attribute rules, which include the
 * working-tree `.gitattributes` and `.git/info/attributes` of the checkout; the runner
 * switches off only `core.attributesFile`. A note on every result says so.
 *
 * No author name or e-mail address leaves this module: authors are reduced to an
 * opaque ordinal per distinct author and a count.
 */
import { z } from "zod";

import { GraphRepositoryError, type GitReader, type RunGitOptions } from "@causoryn/domain/ports";

import { compareStrings } from "./compare-types.js";
import { parseCommitterTime, parseGitLogOutput, type ParsedLogCommit } from "./insights-git-log-parse.js";
import {
  buildInsightLimits,
  isoFromSeconds,
  parseInsightOptions,
  type HistoryCommit,
  type HistoryFileChange,
  type InsightLimits,
} from "./insights-types.js";
import { WORKING_TREE_REF } from "./timeline-types.js";

const FORMAT_PLAIN = "--format=%H%x1f%P%x1f%ct";
const FORMAT_WITH_AUTHORS = "--format=%H%x1f%P%x1f%ct%x1f%ae";
const SECONDS_PER_DAY = 86_400;
/** Memory bound on parsed entries; a larger log is reported as truncated. */
const MAX_RETAINED_ENTRIES = 1_000_000;
/** A raw commit object larger than this is not buffered just to read its committer time. */
const COMMIT_OBJECT_MAX_BYTES = 256 * 1024;
/** What git says when it does not know one of the flags of the fixed history query. */
const UNRECOGNIZED_ARGUMENT = /unrecognized argument|unknown option|unknown value for --diff-merges/i;

export const GIT_HISTORY_DEFAULTS = {
  maxCommits: 1000,
  maxAgeDays: 365,
  maxFilesPerCommit: 100,
  timeoutMs: 30_000,
  maxOutputBytes: 16 * 1024 * 1024,
} as const;

export const GIT_HISTORY_CEILINGS = {
  maxCommits: 10_000,
  maxAgeDays: 3650,
  maxFilesPerCommit: 5000,
  timeoutMs: 120_000,
  maxOutputBytes: 32 * 1024 * 1024,
} as const;

export const GitHistoryOptionsSchema = z.strictObject({
  maxCommits: z.number().int().min(1).max(GIT_HISTORY_CEILINGS.maxCommits).default(GIT_HISTORY_DEFAULTS.maxCommits),
  maxAgeDays: z.number().int().min(1).max(GIT_HISTORY_CEILINGS.maxAgeDays).default(GIT_HISTORY_DEFAULTS.maxAgeDays),
  maxFilesPerCommit: z
    .number()
    .int()
    .min(1)
    .max(GIT_HISTORY_CEILINGS.maxFilesPerCommit)
    .default(GIT_HISTORY_DEFAULTS.maxFilesPerCommit),
  mergePolicy: z.enum(["skip-merges", "first-parent"]).default("skip-merges"),
  followRenames: z.boolean().default(true),
  countAuthors: z.boolean().default(true),
  timeoutMs: z.number().int().min(1000).max(GIT_HISTORY_CEILINGS.timeoutMs).default(GIT_HISTORY_DEFAULTS.timeoutMs),
  maxOutputBytes: z
    .number()
    .int()
    .min(4096)
    .max(GIT_HISTORY_CEILINGS.maxOutputBytes)
    .default(GIT_HISTORY_DEFAULTS.maxOutputBytes),
});

export type GitHistoryOptions = z.input<typeof GitHistoryOptionsSchema>;
export type ResolvedGitHistoryOptions = z.output<typeof GitHistoryOptionsSchema>;

/** What the window covers; every number is a count or a derived ISO time. */
export interface GitHistoryWindow {
  readonly maxCommits: number;
  readonly maxAgeDays: number;
  readonly maxFilesPerCommit: number;
  readonly mergePolicy: "skip-merges" | "first-parent";
  readonly followRenames: boolean;
  /** Change sets returned by git within `maxCommits`. */
  readonly commitsRead: number;
  /** Change sets left after the age filter (mass changes included). */
  readonly commitsInWindow: number;
  readonly massCommits: number;
  readonly renamesFollowed: number;
  /**
   * The instant `maxAgeDays` counts back from, ISO 8601 UTC: the committer time of the
   * analysed commit (or of the newest change set read when that time was unreadable).
   */
  readonly anchorAt: string | null;
  /** Committer time of the newest change set in the window, ISO 8601 UTC. */
  readonly newestCommitAt: string | null;
  /** Committer time of the oldest change set in the window, ISO 8601 UTC. */
  readonly oldestCommitAt: string | null;
  /** Distinct authors in the window; `null` when authors were not requested. */
  readonly distinctAuthors: number | null;
}

export interface GitHistory {
  /** Resolved full id of the commit the history ends at. */
  readonly commit: string;
  /** Change sets, newest first. */
  readonly commits: readonly HistoryCommit[];
  readonly window: GitHistoryWindow;
  readonly limits: InsightLimits;
}

function mapRunFailure(error: unknown, mergePolicy: "skip-merges" | "first-parent"): unknown {
  if (error instanceof GraphRepositoryError && error.code === "compare/git-command-failed") {
    if (/maxBuffer/i.test(error.message)) {
      return new GraphRepositoryError(
        "insights/git-output-too-large",
        "The git log output exceeded the byte budget; lower maxCommits or maxFilesPerCommit, or raise maxOutputBytes.",
      );
    }
    if (UNRECOGNIZED_ARGUMENT.test(error.message)) {
      const advice =
        mergePolicy === "first-parent"
          ? "mergePolicy 'first-parent' needs git 2.31 or newer (it uses --diff-merges=first-parent); use mergePolicy 'skip-merges' or upgrade git."
          : "The history insights need git 2.24 or newer; upgrade git.";
      const said = error.message.split("\n")[0]?.slice(0, 200) ?? "";
      return new GraphRepositoryError(
        "insights/git-log-failed",
        `git does not understand part of the history query. ${advice} (git said: ${said})`,
      );
    }
    return new GraphRepositoryError("insights/git-log-failed", error.message);
  }
  return error;
}

/**
 * Committer time of `commit`, or `undefined` when it cannot be read (a failed or oversized
 * `cat-file`, an unexpected layout). Never throws: the caller falls back and says so.
 */
async function readCommitterTime(
  gitReader: GitReader,
  repoRoot: string,
  commit: string,
  timeoutMs: number,
): Promise<number | undefined> {
  try {
    const raw = await (gitReader.runGit as NonNullable<GitReader["runGit"]>)(
      repoRoot,
      ["cat-file", "commit", commit],
      { timeoutMs, maxBufferBytes: COMMIT_OBJECT_MAX_BYTES },
    );
    return parseCommitterTime(raw);
  } catch {
    return undefined;
  }
}

interface Reduced {
  readonly commits: HistoryCommit[];
  readonly massCommits: number;
  readonly renamesFollowed: number;
}

function addCounts(left: number | null, right: number | null): number | null {
  return left === null || right === null ? null : left + right;
}

/** Applies mass-change filtering and (newest to oldest) rename following. */
function reduceCommits(
  parsed: readonly ParsedLogCommit[],
  options: ResolvedGitHistoryOptions,
): Reduced {
  const alias = new Map<string, string>();
  const commits: HistoryCommit[] = [];
  let massCommits = 0;
  let renamesFollowed = 0;
  for (const commit of parsed) {
    const mass = commit.fileCount > options.maxFilesPerCommit;
    if (mass) massCommits += 1;
    const merged = new Map<string, { added: number | null; removed: number | null }>();
    for (const entry of commit.entries) {
      const target = alias.get(entry.path) ?? entry.path;
      if (options.followRenames && entry.from !== undefined) {
        alias.set(entry.from, target);
        renamesFollowed += 1;
      }
      if (mass) continue;
      const known = merged.get(target);
      merged.set(
        target,
        known === undefined
          ? { added: entry.added, removed: entry.removed }
          : { added: addCounts(known.added, entry.added), removed: addCounts(known.removed, entry.removed) },
      );
    }
    const files: HistoryFileChange[] = [...merged.entries()]
      .sort((a, b) => compareStrings(a[0], b[0]))
      .map(([path, counts]) => ({ path, added: counts.added, removed: counts.removed }));
    commits.push({
      id: commit.id,
      time: commit.time,
      author: commit.author,
      files,
      fileCount: commit.fileCount,
      massChange: mass,
    });
  }
  return { commits, massCommits, renamesFollowed };
}

/**
 * Reads the change-set history that ends at `ref` (default `HEAD`). Throws
 * `insights/invalid-options`, `insights/invalid-input`, `insights/git-output-too-large`,
 * `insights/git-log-failed`, or the runner's own `compare/*` errors (bad ref, bad root, no git).
 */
export async function readGitHistory(
  gitReader: GitReader,
  repoRoot: string,
  ref: string = "HEAD",
  rawOptions?: GitHistoryOptions,
): Promise<GitHistory> {
  const options = parseInsightOptions(GitHistoryOptionsSchema, rawOptions, "git history");
  if (typeof gitReader?.runGit !== "function" || typeof gitReader.resolveGitCommitRef !== "function") {
    throw new GraphRepositoryError(
      "insights/invalid-input",
      "gitReader must provide runGit and resolveGitCommitRef for history insights",
    );
  }

  const notes: string[] = [];
  let effectiveRef = ref;
  if (ref === WORKING_TREE_REF) {
    effectiveRef = "HEAD";
    notes.push("Ref 'working-tree' was read as HEAD: uncommitted changes are not part of the git history.");
  }
  const runOptions: RunGitOptions = { timeoutMs: options.timeoutMs, maxBufferBytes: options.maxOutputBytes };
  const commit = await gitReader.resolveGitCommitRef(repoRoot, effectiveRef, runOptions);

  const argv = [
    "log",
    "-z",
    "--numstat",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-show-signature",
    "--no-use-mailmap",
    "--encoding=UTF-8",
    options.followRenames ? "-M" : "--no-renames",
    ...(options.mergePolicy === "first-parent" ? ["--first-parent", "--diff-merges=first-parent"] : ["--no-merges"]),
    `--max-count=${String(options.maxCommits + 1)}`,
    options.countAuthors ? FORMAT_WITH_AUTHORS : FORMAT_PLAIN,
    "--end-of-options",
    commit,
  ];
  let output: string;
  try {
    output = await gitReader.runGit(repoRoot, argv, runOptions);
  } catch (error) {
    throw mapRunFailure(error, options.mergePolicy);
  }

  const parsed = parseGitLogOutput(output, {
    withAuthors: options.countAuthors,
    maxRetainedEntries: MAX_RETAINED_ENTRIES,
  });
  const truncatedBy: string[] = [];
  let read = parsed.commits;
  if (read.length > options.maxCommits) {
    read = read.slice(0, options.maxCommits);
    truncatedBy.push("maxCommits");
  }

  // The age window hangs off the analysed commit, so one far-future committer time cannot blank it.
  const tipTime = await readCommitterTime(gitReader, repoRoot, commit, options.timeoutMs);
  let anchor = tipTime;
  let futureDated = 0;
  if (tipTime === undefined) {
    // A clamped time is not a date, so it never anchors the window.
    for (const candidate of read) {
      if (!candidate.timeClamped) anchor = anchor === undefined ? candidate.time : Math.max(anchor, candidate.time);
    }
    notes.push(
      "The committer time of the analysed commit could not be read; maxAgeDays counts back from the newest change set read instead.",
    );
  } else {
    for (const candidate of read) if (candidate.time > tipTime) futureDated += 1;
  }
  const unusableTimes = parsed.commits.filter((candidate) => candidate.timeClamped).length;
  if (unusableTimes > 0) {
    notes.push(
      `${String(unusableTimes)} change set(s) have a committer time outside the supported range (1 to 12 digits): they keep their files, but the time was clamped (a longer number to the far future, anything else to 1970-01-01) and is not a real date.`,
    );
  }
  const anchorAt = anchor === undefined ? null : isoFromSeconds(anchor);
  const cutoff = anchor === undefined ? undefined : anchor - options.maxAgeDays * SECONDS_PER_DAY;
  const inWindow = cutoff === undefined ? read : read.filter((candidate) => candidate.time >= cutoff);
  if (inWindow.length < read.length) {
    truncatedBy.push("maxAgeDays");
    notes.push(
      `The age window left out older change sets: maxAgeDays counts back from ${String(anchorAt)}, the committer time of ${
        tipTime === undefined ? "the newest change set read" : "the analysed commit"
      }. If that instant is far in the future, the window can come out nearly empty; window.anchorAt shows the instant used.`,
    );
  }
  if (futureDated > 0) {
    notes.push(
      `${String(futureDated)} change set(s) carry a committer time later than the analysed commit (${String(anchorAt)}); they stay in the window and were ignored when the age window was anchored.`,
    );
  }
  if (parsed.droppedEntries > 0) truncatedBy.push("retainedEntries");

  const reduced = reduceCommits(inWindow, options);
  notes.push(
    "Added and removed line counts follow the repository's own attribute rules (the working-tree .gitattributes and .git/info/attributes): a path marked -diff or binary is counted as a binary change without line counts, so two checkouts of the same commit can differ.",
  );
  if (options.followRenames) {
    notes.push(
      "Renames are followed newest to oldest in git log order: exact on linear history, approximate across merged branches.",
    );
  } else {
    notes.push("Rename detection is off: a renamed file appears as a delete and an add.");
  }
  if (options.mergePolicy === "first-parent") {
    notes.push("Mainline view: each merge is one change set against its first parent; branch commits are folded into it.");
  }

  let newest = Number.NEGATIVE_INFINITY;
  let oldest = Number.POSITIVE_INFINITY;
  const authors = new Set<number>();
  for (const candidate of reduced.commits) {
    newest = Math.max(newest, candidate.time);
    oldest = Math.min(oldest, candidate.time);
    if (candidate.author !== null) authors.add(candidate.author);
  }
  const hasCommits = reduced.commits.length > 0;
  return {
    commit,
    commits: reduced.commits,
    window: {
      maxCommits: options.maxCommits,
      maxAgeDays: options.maxAgeDays,
      maxFilesPerCommit: options.maxFilesPerCommit,
      mergePolicy: options.mergePolicy,
      followRenames: options.followRenames,
      commitsRead: read.length,
      commitsInWindow: reduced.commits.length,
      massCommits: reduced.massCommits,
      renamesFollowed: reduced.renamesFollowed,
      anchorAt,
      newestCommitAt: hasCommits ? isoFromSeconds(newest) : null,
      oldestCommitAt: hasCommits ? isoFromSeconds(oldest) : null,
      distinctAuthors: options.countAuthors ? authors.size : null,
    },
    limits: buildInsightLimits({
      truncatedBy,
      skipped: {
        massCommits: reduced.massCommits,
        unsafePaths: parsed.skippedPaths,
        malformedTokens: parsed.malformedTokens,
        retainedEntries: parsed.droppedEntries,
        futureDatedCommits: futureDated,
        unusableCommitTimes: unusableTimes,
      },
      notes,
    }),
  };
}
