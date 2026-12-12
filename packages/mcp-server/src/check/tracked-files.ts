import { existsSync, lstatSync, readdirSync, type Dirent } from "node:fs";
import path from "node:path";

import { GraphRepositoryError, type GitTreeEntry } from "@causoryn/domain/ports";
import { isLanguageSource, MAX_INVENTORY_DEPTH, type InventoryEntry } from "@causoryn/indexing";
import {
  compileIgnoreRuleSet,
  IGNORE_MATCH_WORK_BUDGET,
  type IgnoreMatchBudget,
  type IgnoreRuleSet,
  type PolicyDeny,
  type WorkspaceAccessPolicy,
} from "@causoryn/workspace";
import { readGitTree } from "@causoryn/workspace/git";

import { discoverWorkspaceIgnoreConfig } from "../workspace-ignore-discovery.js";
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
 * left out do not, unless the change itself added or modified them (`--base` comparison).
 * Tracked paths that fold to one name cannot all be on disk, so only one counts as analysed.
 */

/** A tracked path is compared in NFC, and case-folded where the file system folds case. */
const FOLD_CASE = process.platform === "win32" || process.platform === "darwin";
const SYMLINK_MODE = "120000";

export function trackedKey(relativePath: string, foldCase: boolean = FOLD_CASE): string {
  const normalised = relativePath.normalize("NFC");
  return foldCase ? normalised.toLowerCase() : normalised;
}

/** The index reads these (the indexing planner's list, never a copy). */
function isSourcePath(relativePath: string): boolean {
  return isLanguageSource(path.posix.extname(relativePath).toLowerCase(), relativePath);
}

/** The order of git's own path bytes (UTF-8), so the "first" of a colliding group never depends on the input order. */
function compareRawPaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

export type UnreadReason = "ignored" | "too-large" | "link-or-special" | "other";

export interface TrackedFilesSummary {
  readonly tooLarge: number;
  readonly ignored: number;
  readonly linkOrSpecial: number;
  /** Includes the entries counted in `collided`. */
  readonly other: number;
  /** Entries beyond the first of a group of tracked paths that fold to one name (a subset of `other`). */
  readonly collided: number;
  /** Ignored files that are new or changed since `--base` (a subset of `ignored`). */
  readonly changedIgnored: number;
  readonly total: number;
}

/**
 * Unread tracked source files a change could have used to hide a file: every reason but the
 * operator's ignore list, plus the files that ignore list covers but the change added or modified.
 */
export function strictBlockers(summary: TrackedFilesSummary): number {
  return summary.tooLarge + summary.linkOrSpecial + summary.other + summary.changedIgnored;
}

export interface ClassifyInput {
  /** The tree of `HEAD`. */
  readonly entries: readonly GitTreeEntry[];
  /** Workspace-relative paths the analysis read. */
  readonly analysed: Iterable<string>;
  /** Why a tracked source file was not read; `undefined` counts as "other". */
  readonly decide: (relativePath: string, mode: string) => UnreadReason | undefined;
  /** The tree of `--base`; without it, changed and unchanged ignored files cannot be told apart. */
  readonly base?: readonly GitTreeEntry[];
  /** Whether names are case-folded (defaults to the platform's file system behaviour). */
  readonly foldCase?: boolean;
}

/** True when a tracked file is absent from the base tree or differs from it in blob id or mode (unknown ids count as changed). */
function changedSince(base: readonly GitTreeEntry[]): (entry: GitTreeEntry) => boolean {
  let before: Map<string, GitTreeEntry> | undefined;
  return (entry) => {
    before ??= new Map(base.filter((candidate) => candidate.type === "blob").map((candidate) => [candidate.path, candidate]));
    const old = before.get(entry.path);
    return (
      old === undefined || old.sha === undefined || entry.sha === undefined || old.sha !== entry.sha || old.mode !== entry.mode
    );
  };
}

/**
 * Counts the tracked source files that were not analysed, by reason. Every one gets its own
 * decision (there is no limit that could lump files into "other"). A submodule (a gitlink)
 * is not a file of this tree: its contents are not part of the comparison.
 *
 * Tracked paths that fold to one name (NFC everywhere, case where it is folded) cannot all be on
 * disk: the first of the group by raw path bytes is classified like any other file, every other
 * entry counts as `other` and `collided`. An unread file the operator's ignore list covers that
 * is new or changed since `--base` also counts as `changedIgnored`.
 */
export function classifyTrackedFiles(input: ClassifyInput): TrackedFilesSummary {
  const foldCase = input.foldCase ?? FOLD_CASE;
  const analysed = new Set([...input.analysed].map((file) => trackedKey(file, foldCase)));
  const changed = input.base === undefined ? undefined : changedSince(input.base);
  const firstOfGroup = new Map<string, GitTreeEntry>();
  let collided = 0;
  for (const entry of input.entries) {
    if (entry.type !== "blob" || !isSourcePath(entry.path)) continue;
    const key = trackedKey(entry.path, foldCase);
    const first = firstOfGroup.get(key);
    if (first === undefined) {
      firstOfGroup.set(key, entry);
      continue;
    }
    collided += 1;
    if (compareRawPaths(entry.path, first.path) < 0) firstOfGroup.set(key, entry);
  }
  let tooLarge = 0;
  let ignored = 0;
  let linkOrSpecial = 0;
  let other = collided;
  let changedIgnored = 0;
  for (const [key, entry] of firstOfGroup) {
    if (analysed.has(key)) continue;
    const reason = input.decide(entry.path.normalize("NFC"), entry.mode);
    // A tracked symlink is a link unless the operator's ignore list covers it.
    const effective = entry.mode === SYMLINK_MODE && reason !== "ignored" ? "link-or-special" : reason;
    if (effective === "too-large") tooLarge += 1;
    else if (effective === "ignored") {
      ignored += 1;
      if (changed?.(entry) === true) changedIgnored += 1;
    } else if (effective === "link-or-special") linkOrSpecial += 1;
    else other += 1;
  }
  return {
    tooLarge,
    ignored,
    linkOrSpecial,
    other,
    collided,
    changedIgnored,
    total: tooLarge + ignored + linkOrSpecial + other,
  };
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

/** Ignored files that the change added or modified: the operator's ignore list covers them, but a change must not hide a file. */
export function changedNotAnalysedNotification(count: number): CheckNotification | undefined {
  if (count === 0) return undefined;
  return {
    code: "tracked-files-changed-not-analysed",
    level: "warning",
    message: `${String(count)} tracked source file(s) that are new or changed since --base were not analysed because an ignore rule covers them; a change can hide code this way.`,
  };
}

export function collisionNotification(count: number): CheckNotification | undefined {
  if (count === 0) return undefined;
  return {
    code: "tracked-paths-collide",
    level: "warning",
    message: `${String(count)} tracked source file(s) share a path with another tracked file once case and Unicode form are folded, so only one of each group can be analysed; the others are counted as not analysed.`,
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

export const NOT_COMPARED: CheckNotification = {
  code: "tracked-files-not-compared",
  level: "note",
  message:
    "The tracked source files could not be compared with the analysed files (the workspace is not the root of a git checkout, HEAD or the --base ref cannot be listed, or a tree is too large); the whole working tree was analysed and files that were not analysed cannot be named.",
};

/** The tree of a ref through the hardened read-only git runner, or `undefined` when it cannot be listed. */
async function listTree(canonicalRoot: string, ref: string): Promise<readonly GitTreeEntry[] | undefined> {
  // Paths of the tree are relative to the repository root; only a workspace that is that root compares meaningfully.
  if (!existsSync(path.join(canonicalRoot, ".git"))) return undefined;
  try {
    return await readGitTree(canonicalRoot, ref);
  } catch (error) {
    if (error instanceof GraphRepositoryError) return undefined;
    throw error;
  }
}

export interface CommittedTrees {
  readonly head: readonly GitTreeEntry[];
  readonly base?: readonly GitTreeEntry[];
}

/** Resolves HEAD (and `--base` when given) before any working-tree walk so untracked trees can be avoided. */
export async function resolveCommittedTrees(
  canonicalRoot: string,
  baseRef?: string,
): Promise<CommittedTrees | undefined> {
  const head = await listTree(canonicalRoot, "HEAD");
  if (head === undefined) return undefined;
  if (baseRef === undefined) return { head };
  const base = await listTree(canonicalRoot, baseRef);
  if (base === undefined) return undefined;
  return { head, base };
}

/**
 * Selects one working-tree relative path per folded tracked key from `HEAD`,
 * skipping non-blobs and git symlinks (`120000`). Colliding groups pick the first
 * regular file on disk in deterministic git raw-byte order so a single on-disk file
 * is never read twice on case-folding filesystems while preserving SR-2 collision counts.
 */
export function selectTrackedCandidatePaths(
  canonicalRoot: string,
  tree: readonly GitTreeEntry[],
  foldCase: boolean = FOLD_CASE,
): string[] {
  const groups = new Map<string, GitTreeEntry[]>();
  for (const entry of tree) {
    if (entry.type !== "blob" || entry.mode === SYMLINK_MODE) continue;
    const key = trackedKey(entry.path, foldCase);
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [entry]);
    else list.push(entry);
  }
  const paths: string[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      paths.push((group[0] as GitTreeEntry).path);
      continue;
    }
    group.sort((left, right) => compareRawPaths(left.path, right.path));
    const existing = group.find(
      (entry) => fileKind(path.join(canonicalRoot, ...entry.path.split("/"))) === "regular",
    );
    paths.push((existing ?? (group[0] as GitTreeEntry)).path);
  }
  return paths;
}

const MAX_UNTRACKED_SCAN_ENTRIES = 25_000;
const SKIPPABLE_SCAN_CODES = new Set(["EPERM", "EACCES", "ENOENT"]);

function buildUntrackedGitignoreRules(canonicalRoot: string): IgnoreRuleSet | undefined {
  const discovered = discoverWorkspaceIgnoreConfig(canonicalRoot, { hasExplicitIgnore: true });
  if (discovered.extraIgnore.length === 0) return undefined;
  return compileIgnoreRuleSet(discovered.extraIgnore, {
    foldedPatterns: discovered.gitignoreIgnoreCase === true ? discovered.extraIgnore : [],
  });
}

function ignoredByGitignore(rules: IgnoreRuleSet | undefined, relativePosix: string, isDir: boolean): boolean {
  if (rules === undefined) return false;
  const budget: IgnoreMatchBudget = { remaining: IGNORE_MATCH_WORK_BUDGET };
  const result = rules.match(relativePosix, isDir, budget);
  return result.kind === "matched";
}

/**
 * Lightweight, bounded count of non-ignored untracked source files for the informational
 * `untracked-files-not-analysed` note. Never opens or hashes files, skips gitignored
 * trees (e.g. build output directories), skips symlinks, and ignores EPERM/EACCES/ENOENT.
 */
export function countUntrackedSourceFiles(
  canonicalRoot: string,
  policy: WorkspaceAccessPolicy,
  tree: readonly GitTreeEntry[],
): number {
  const trackedKeys = new Set<string>();
  for (const entry of tree) {
    if (entry.type === "blob") trackedKeys.add(trackedKey(entry.path));
  }
  const gitignore = buildUntrackedGitignoreRules(canonicalRoot);
  let untracked = 0;
  let visited = 0;

  const walk = (nativeRel: string, depth: number): void => {
    if (visited >= MAX_UNTRACKED_SCAN_ENTRIES || depth > MAX_INVENTORY_DEPTH) return;
    const abs = nativeRel === "" ? canonicalRoot : path.join(canonicalRoot, nativeRel);
    let dirents: Dirent[];
    try {
      dirents = readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== undefined && SKIPPABLE_SCAN_CODES.has(code)) return;
      throw error;
    }
    for (const dirent of dirents) {
      visited += 1;
      if (visited > MAX_UNTRACKED_SCAN_ENTRIES) return;
      if (dirent.name === ".git") continue;
      const childNative = nativeRel === "" ? dirent.name : `${nativeRel}${path.sep}${dirent.name}`;
      const childPosix = childNative.split(path.sep).join("/");
      if (dirent.isDirectory()) {
        if (ignoredByGitignore(gitignore, childPosix, true)) continue;
        if (!policy.checkPath(canonicalRoot, childPosix, { namesFromDirectoryListing: true }).allowed) continue;
        walk(childNative, depth + 1);
        continue;
      }
      if (!dirent.isFile() || !isSourcePath(childPosix)) continue;
      if (trackedKeys.has(trackedKey(childPosix))) continue;
      if (ignoredByGitignore(gitignore, childPosix, false)) continue;
      if (!policy.checkFile(canonicalRoot, childPosix, undefined, { namesFromDirectoryListing: true }).allowed) continue;
      untracked += 1;
    }
  };

  walk("", 0);
  return untracked;
}

export function buildCommittedScope(input: {
  readonly canonicalRoot: string;
  readonly policy: WorkspaceAccessPolicy;
  readonly analysed: readonly InventoryEntry[];
  readonly untracked: number;
  readonly tree: readonly GitTreeEntry[];
  readonly base?: readonly GitTreeEntry[];
}): CommittedScope {
  const summary = classifyTrackedFiles({
    entries: input.tree,
    analysed: input.analysed.map((entry) => entry.relativePath),
    decide: decideUnread(input.policy, input.canonicalRoot),
    ...(input.base === undefined ? {} : { base: input.base }),
  });
  const notifications = [
    trackedFilesNotification(summary),
    changedNotAnalysedNotification(summary.changedIgnored),
    collisionNotification(summary.collided),
    untrackedNotification(input.untracked),
  ].filter((note): note is CheckNotification => note !== undefined);
  return { analysed: input.analysed, summary, notifications };
}

export interface CommittedScopeInput {
  readonly canonicalRoot: string;
  readonly policy: WorkspaceAccessPolicy;
  /** Everything the walk of the working tree read. */
  readonly walked: readonly InventoryEntry[];
  /** `--base`: when given, its tree is compared with `HEAD`'s to find files the change added or modified. */
  readonly baseRef?: string;
}

export interface CommittedScope {
  /** The files to analyse: the tracked ones, or everything walked when the trees cannot be listed. */
  readonly analysed: readonly InventoryEntry[];
  /** `undefined` when the tracked files could not be listed. */
  readonly summary: TrackedFilesSummary | undefined;
  readonly notifications: readonly CheckNotification[];
}

/**
 * Narrows the walked files to the committed set and compares the tracked tree with what was read.
 * Both trees come from the allowlisted `readGitTree` (same entry caps, blob ids only, no content
 * reads); when either cannot be listed nothing is compared and a strict run exits 2.
 */
export async function scopeToCommitted(input: CommittedScopeInput): Promise<CommittedScope> {
  const trees = await resolveCommittedTrees(input.canonicalRoot, input.baseRef);
  if (trees === undefined) {
    return { analysed: input.walked, summary: undefined, notifications: [NOT_COMPARED] };
  }
  const { analysed, untracked } = restrictToTracked(input.walked, trees.head);
  return buildCommittedScope({
    canonicalRoot: input.canonicalRoot,
    policy: input.policy,
    analysed,
    untracked,
    tree: trees.head,
    ...(trees.base === undefined ? {} : { base: trees.base }),
  });
}
