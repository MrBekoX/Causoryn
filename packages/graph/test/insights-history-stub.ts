/**
 * Hand-built `GitHistory` values for the churn and coupling tests, so their
 * arithmetic is verified against numbers computed by hand rather than against
 * a second run of the code under test.
 */
import type { GitHistory } from "../src/insights-git-history.js";
import { buildInsightLimits, type HistoryCommit } from "../src/insights-types.js";

export type StubFile = readonly [path: string, added: number | null, removed: number | null];

export function stubCommit(
  index: number,
  files: readonly StubFile[],
  options: { readonly time?: number; readonly author?: number | null; readonly mass?: boolean } = {},
): HistoryCommit {
  return {
    id: index.toString(16).padStart(40, "0"),
    time: options.time ?? 1_700_000_000 + index * 3600,
    author: options.author === undefined ? null : options.author,
    files: options.mass === true ? [] : files.map(([path, added, removed]) => ({ path, added, removed })),
    fileCount: files.length,
    massChange: options.mass === true,
  };
}

/** Builds a history from commits listed newest first. */
export function stubHistory(commits: readonly HistoryCommit[], overrides: { readonly authors?: number | null } = {}): GitHistory {
  const times = commits.map((commit) => commit.time);
  return {
    commit: "a".repeat(40),
    commits,
    window: {
      maxCommits: 1000,
      maxAgeDays: 365,
      maxFilesPerCommit: 100,
      mergePolicy: "skip-merges",
      followRenames: true,
      commitsRead: commits.length,
      commitsInWindow: commits.length,
      massCommits: commits.filter((commit) => commit.massChange).length,
      renamesFollowed: 0,
      anchorAt: times.length === 0 ? null : new Date(Math.max(...times) * 1000).toISOString(),
      newestCommitAt: times.length === 0 ? null : new Date(Math.max(...times) * 1000).toISOString(),
      oldestCommitAt: times.length === 0 ? null : new Date(Math.min(...times) * 1000).toISOString(),
      distinctAuthors: overrides.authors === undefined ? null : overrides.authors,
    },
    limits: buildInsightLimits({
      truncatedBy: [],
      skipped: {
        massCommits: commits.filter((commit) => commit.massChange).length,
        unsafePaths: 0,
        malformedTokens: 0,
        retainedEntries: 0,
      },
      notes: [],
    }),
  };
}
