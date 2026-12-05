import { existsSync, lstatSync } from "node:fs";
import path from "node:path";

import { GraphRepositoryError, type GitTreeEntry } from "@causoryn/domain/ports";
import { isLanguageSource, type InventoryEntry } from "@causoryn/indexing";
import type { PolicyDeny, WorkspaceAccessPolicy } from "@causoryn/workspace";
import { readGitTree } from "@causoryn/workspace/git";

import type { CheckNotification } from "./check-types.js";

/**
 * The analysed file set and the tracked-versus-analysed comparison (SEC-2, fix round 2).
 *
 * The set is the committed set: the working-tree content of the files tracked at `HEAD`,
 * filtered only by the default ignore list and the operator's `CAUSORYN_CONFIG` (both
 * trusted, operator-side). Untracked files are not analysed and are counted; the working
 * tree's own ignore files decide nothing. What the tracked set holds but the analysis did
 * not read is counted by reason. The reasons a change can use to hide a file (too large,
 * link or special, other) fail a strict run; files that only the operator's ignore list
 * left out do not.
 */

/** A tracked path is compared in NFC, and case-folded where the file system folds case. */
const FOLD_CASE = process.platform === "win32" || process.platform === "darwin";
const SYMLINK_MODE = "120000";

export function trackedKey(relativePath: string): string {
  const normalised = relativePath.normalize("NFC");
  return FOLD_CASE ? normalised.toLowerCase() : normalised;
}

/** The index reads these (the indexing planner's list, never a copy). */
function isSourcePath(relativePath: string): boolean {
  return isLanguageSource(path.posix.extname(relativePath).toLowerCase());
}

export type UnreadReason = "ignored" | "too-large" | "link-or-special" | "other";

export interface TrackedFilesSummary {
  readonly tooLarge: number;
  readonly ignored: number;
  readonly linkOrSpecial: number;
  readonly other: number;
  readonly total: number;
}

/** Unread tracked source files a change could have used to hide a file: everything but the operator's ignore list. */
export function strictBlockers(summary: TrackedFilesSummary): number {
  return summary.tooLarge + summary.linkOrSpecial + summary.other;
}

export interface ClassifyInput {
  /** The tree of `HEAD`. */
  readonly entries: readonly GitTreeEntry[];
  /** Workspace-relative paths the analysis read. */
  readonly analysed: Iterable<string>;
  /** Why a tracked source file was not read; `undefined` counts as "other". */
  readonly decide: (relativePath: string, mode: string) => UnreadReason | undefined;
}

/**
 * Counts the tracked source files that were not analysed, by reason. Every one gets its own
 * decision (there is no limit that could lump files into "other"). A submodule (a gitlink)
 * is not a file of this tree: its contents are not part of the comparison.
 */
export function classifyTrackedFiles(input: ClassifyInput): TrackedFilesSummary {
  const analysed = new Set([...input.analysed].map(trackedKey));
  let tooLarge = 0;
  let ignored = 0;
  let linkOrSpecial = 0;
  let other = 0;
  for (const entry of input.entries) {
    if (entry.type !== "blob" || !isSourcePath(entry.path)) continue;
    const relative = entry.path.normalize("NFC");
    if (analysed.has(trackedKey(relative))) continue;
    const reason = input.decide(relative, entry.mode);
    // A tracked symlink is a link unless the operator's ignore list covers it.
    const effective = entry.mode === SYMLINK_MODE && reason !== "ignored" ? "link-or-special" : reason;
    if (effective === "too-large") tooLarge += 1;
    else if (effective === "ignored") ignored += 1;
    else if (effective === "link-or-special") linkOrSpecial += 1;
    else other += 1;
  }
  return { tooLarge, ignored, linkOrSpecial, other, total: tooLarge + ignored + linkOrSpecial + other };
}

/** The fixed-template warning for a non-empty summary, or `undefined` when everything was read. */
export function trackedFilesNotification(summary: TrackedFilesSummary): CheckNotification | undefined {
  if (summary.total === 0) return undefined;
  return {
    code: "tracked-files-not-analysed",
    level: "warning",
    message: `${String(summary.total)} tracked source file(s) were not analysed (too large: ${String(summary.tooLarge)}, ignored: ${String(summary.ignored)}, link or special: ${String(summary.linkOrSpecial)}, other: ${String(summary.other)}); findings in them are not reported.`,
  };
}

export interface RestrictedFiles<T> {
  /** The walked files that are tracked at HEAD, in walk order. */
  readonly analysed: T[];
  /** Untracked language source files that were dropped. */
  readonly untracked: number;
}

/** Keeps the walked files that are tracked at HEAD and counts the untracked source files it drops. */
export function restrictToTracked<T extends { readonly relativePath: string }>(
  walked: readonly T[],
  tree: readonly GitTreeEntry[],
): RestrictedFiles<T> {
  const tracked = new Set<string>();
  for (const entry of tree) {
    if (entry.type === "blob") tracked.add(trackedKey(entry.path));
  }
  const analysed: T[] = [];
  let untracked = 0;
  for (const entry of walked) {
    if (tracked.has(trackedKey(entry.relativePath))) analysed.push(entry);
    else if (isSourcePath(entry.relativePath)) untracked += 1;
  }
  return { analysed, untracked };
}

export function untrackedNotification(count: number): CheckNotification | undefined {
  if (count === 0) return undefined;
  return {
    code: "untracked-files-not-analysed",
    level: "note",
    message: `${String(count)} untracked source file(s) were not analysed: only the files tracked at HEAD are read. Commit them to include them.`,
  };
}

/** True when the operator's own configuration (ignore patterns, extension filter) refused the path. */
function isOperatorDeny(decision: PolicyDeny): boolean {
  return (
    decision.reason.includes("matches an ignore rule") ||
    decision.reason.startsWith("extension is ") ||
    decision.reason.startsWith("files without an extension")
  );
}

type FileKind = "regular" | "special" | "missing";

function fileKind(absolute: string): FileKind {
  try {
    return lstatSync(absolute).isFile() ? "regular" : "special";
  } catch {
    return "missing";
  }
}

/**
 * Why a tracked source file was not read. Anything this cannot positively tie to the
 * operator's configuration is reported as a reason that fails a strict run (fail closed).
 * Every file gets its own decision (a stat each); a directory the operator's ignore list
 * covers is decided once, so a committed `vendor/` of tens of thousands of files costs one
 * check per directory, not one per file.
 */
export function decideUnread(
  policy: WorkspaceAccessPolicy,
  canonicalRoot: string,
): (relativePath: string, mode: string) => UnreadReason {
  const ignoredDirs = new Map<string, boolean>();
  const dirIsIgnored = (dir: string): boolean => {
    if (dir === ".") return false;
    let ignored = ignoredDirs.get(dir);
    if (ignored === undefined) {
      const decision = policy.checkPath(canonicalRoot, dir);
      ignored = !decision.allowed && isOperatorDeny(decision);
      ignoredDirs.set(dir, ignored);
    }
    return ignored;
  };
  return (relativePath) => {
    if (dirIsIgnored(path.posix.dirname(relativePath))) return "ignored";
    const decision = policy.checkFile(canonicalRoot, relativePath);
    if (!decision.allowed && isOperatorDeny(decision)) return "ignored";
    const kind = fileKind(path.join(canonicalRoot, ...relativePath.split("/")));
    if (kind === "special") return "link-or-special";
    if (kind === "missing") return "other";
    return !decision.allowed && decision.code === "workspace/limit-exceeded" ? "too-large" : "other";
  };
}

const NOT_COMPARED: CheckNotification = {
  code: "tracked-files-not-compared",
  level: "note",
  message:
    "The tracked source files could not be compared with the analysed files (the workspace is not the root of a git checkout with a readable HEAD, or its tree is too large); the whole working tree was analysed and files that were not analysed cannot be named.",
};

/** The tree of HEAD through the hardened read-only git runner, or `undefined` when it cannot be listed. */
async function listTrackedFiles(canonicalRoot: string): Promise<readonly GitTreeEntry[] | undefined> {
  // Paths of the tree are relative to the repository root; only a workspace that is that root compares meaningfully.
  if (!existsSync(path.join(canonicalRoot, ".git"))) return undefined;
  try {
    return await readGitTree(canonicalRoot, "HEAD");
  } catch (error) {
    if (error instanceof GraphRepositoryError) return undefined;
    throw error;
  }
}

export interface CommittedScopeInput {
  readonly canonicalRoot: string;
  readonly policy: WorkspaceAccessPolicy;
  /** Everything the walk of the working tree read. */
  readonly walked: readonly InventoryEntry[];
}

export interface CommittedScope {
  /** The files to analyse: the tracked ones, or everything walked when HEAD cannot be listed. */
  readonly analysed: readonly InventoryEntry[];
  /** `undefined` when the tracked files could not be listed. */
  readonly summary: TrackedFilesSummary | undefined;
  readonly notifications: readonly CheckNotification[];
}

/** Narrows the walked files to the committed set and compares the tracked tree with what was read. */
export async function scopeToCommitted(input: CommittedScopeInput): Promise<CommittedScope> {
  const tree = await listTrackedFiles(input.canonicalRoot);
  if (tree === undefined) return { analysed: input.walked, summary: undefined, notifications: [NOT_COMPARED] };
  const { analysed, untracked } = restrictToTracked(input.walked, tree);
  const summary = classifyTrackedFiles({
    entries: tree,
    analysed: analysed.map((entry) => entry.relativePath),
    decide: decideUnread(input.policy, input.canonicalRoot),
  });
  const notifications = [trackedFilesNotification(summary), untrackedNotification(untracked)].filter(
    (note): note is CheckNotification => note !== undefined,
  );
  return { analysed, summary, notifications };
}
