/**
 * Repository layout validation for git-read: decides, BEFORE git is started,
 * which git directory a read at the analyzed root may use.
 *
 * Accepted layouts:
 * - `<root>/.git` is a directory (a regular checkout).
 * - `<root>/.git` is a gitdir pointer file whose target lies inside the root.
 * - `<root>/.git` points outside the root to a linked worktree git directory
 *   whose `gitdir` back-pointer names this `<root>/.git` and whose `commondir`
 *   resolves to `<common>`.
 * - `<root>/.git` points outside the root to a submodule git directory whose
 *   `core.worktree` resolves to this root.
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  alternatesEntries,
  configPathText,
  CR,
  isCoreWorktree,
  isIncludePath,
  LF,
  parseGitConfig,
  parseGitfile,
  pointerText,
  PREFIX_INCLUDE,
  shownConfigText,
  UTF8_BOM,
  type GitConfigEntry,
} from "./git-config-parser.js";
import {
  assertLocalPathText,
  canonical,
  exactUtf8,
  isNetworkOrDevicePath,
  isSameOrInside,
  joinRaw,
  located,
  MAX_LAYOUT_FS_OPERATIONS,
  notUtf8Refusal,
  readBounded,
  readMetadata,
  realLocation,
  refusal,
  resolveLocal,
  sameLocation,
  scanLinks,
  spelledDirectory,
  spend,
  type LayoutCheck,
} from "./git-layout-walk.js";

export {
  isNetworkOrDevicePath,
  isSameOrInside,
  MAX_LAYOUT_FS_OPERATIONS,
  parseGitConfig,
};
export type { GitConfigEntry };

export type RepositoryLayoutKind =
  | "git-directory"
  | "gitfile-within-root"
  | "linked-worktree"
  | "submodule";

export interface RepositoryLayout {
  readonly kind: RepositoryLayoutKind;
  /** Canonical analyzed root. */
  readonly root: string;
  /** Canonical git directory git will use for the root. */
  readonly gitDir: string;
  /** Canonical common directory (objects, refs, config). */
  readonly commonDir: string;
}

const MAX_POINTER_BYTES = 16 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_ALTERNATES_BYTES = 1024 * 1024;
/** git follows at most 5 levels of alternates (sha1-file.c / odb.c). */
const MAX_ALTERNATE_DEPTH = 5;
/** git's include depth limit is 10 (config.c MAX_INCLUDE_DEPTH). */
const MAX_INCLUDE_DEPTH = 10;
const MAX_SCANNED_FILES = 64;

/** Git directory entries whose links are checked (relative to gitDir / commonDir). */
const GIT_DIR_ENTRIES = ["HEAD", "commondir", "config.worktree", "gitdir"] as const;
const COMMON_DIR_ENTRIES = [
  "config",
  "packed-refs",
  "shallow",
  "refs",
  "refs/heads",
  "refs/tags",
  "refs/remotes",
  "reftable",
  "objects",
  "objects/info",
  "objects/info/alternates",
  "objects/pack",
  "info",
  "info/grafts",
] as const;

/** Directories below gitDir / commonDir whose whole tree is scanned for out-of-scope links. */
const LINK_SCANNED_TREES = ["refs", "info", "reftable", "worktrees", "logs"] as const;

/** Fails closed when include/alternates files form an unusually large graph. */
function countScannedFile(check: LayoutCheck): void {
  check.scannedFiles += 1;
  if (check.scannedFiles > MAX_SCANNED_FILES) {
    throw refusal(
      check.root,
      `more than ${String(MAX_SCANNED_FILES)} config include or alternates files would have to be checked`,
    );
  }
}

/**
 * Checks objects/info/alternates (nested alternates included). Every alternate
 * object directory must resolve inside `scope` (CAU-06).
 */
async function checkAlternates(
  check: LayoutCheck,
  objectsDir: string,
  depth: number,
  bases: readonly string[],
  scope: readonly string[],
): Promise<void> {
  const { root } = check;
  if (depth > MAX_ALTERNATE_DEPTH) return;
  countScannedFile(check);
  const file = path.join(objectsDir, "info", "alternates");
  const bytes = await readMetadata(check, file, "objects/info/alternates", MAX_ALTERNATES_BYTES, bases);
  if (bytes === undefined) return;
  for (const raw of alternatesEntries(root, bytes)) {
    const where = "an objects/info/alternates entry";
    if (raw.includes(CR) || raw.includes(LF)) {
      throw refusal(root, `${where} contains a CR or LF character, which git keeps as part of the path`);
    }
    const entry = exactUtf8(raw);
    if (entry === undefined) throw notUtf8Refusal(root, where);
    assertLocalPathText(root, where, entry);
    const named = `${where} (${JSON.stringify(entry)})`;
    const resolved = await resolveLocal(check, named, joinRaw(objectsDir, entry), bases);
    const location = (resolved.exists ? await realLocation(check, named, resolved.path) : undefined) ?? resolved.path;
    if (!scope.some((dir) => isSameOrInside(location, dir))) {
      throw refusal(
        root,
        `${named} points outside the repository; only object directories inside the analyzed ` +
          "root, its git directory or its common directory are used",
      );
    }
    if (resolved.exists) {
      await scanLinks(check, location, location, entry, true, bases, scope);
      await checkAlternates(check, location, depth + 1, bases, scope);
    }
  }
}

/** Reads the config file at `spelled` (a path as git spells it, see joinRaw). */
async function readConfigEntries(
  check: LayoutCheck,
  spelled: string,
  label: string,
  bases: readonly string[],
): Promise<GitConfigEntry[] | undefined> {
  const resolved = await resolveLocal(check, label, spelled, bases);
  if (!resolved.exists) return undefined;
  const bytes = await readBounded(check, resolved.path, label, MAX_CONFIG_BYTES);
  if (bytes === undefined) return undefined;
  const body = bytes.subarray(0, 3).equals(UTF8_BOM) ? bytes.subarray(3) : bytes;
  const entries = parseGitConfig(body.toString("latin1"));
  if (entries === null) {
    throw refusal(check.root, `${label}${located(check.root, resolved.path)} could not be parsed as git config`);
  }
  return entries;
}

/** Checks include paths (recursively) and core.worktree in one config file. */
async function checkConfigFile(
  check: LayoutCheck,
  spelled: string,
  label: string,
  gitDir: string,
  depth: number,
  bases: readonly string[],
): Promise<void> {
  const { root } = check;
  if (depth > MAX_INCLUDE_DEPTH) return;
  countScannedFile(check);
  const entries = await readConfigEntries(check, spelled, label, bases);
  if (entries === undefined) return;
  for (const entry of entries) {
    if (isCoreWorktree(entry) && entry.value !== null) {
      const where = `core.worktree in ${label}`;
      const worktree = configPathText(root, where, entry.value);
      assertLocalPathText(root, where, worktree);
      await resolveLocal(check, `${where} (${JSON.stringify(worktree)})`, joinRaw(gitDir, worktree), bases);
      continue;
    }
    if (!isIncludePath(entry)) continue;
    const subsection = entry.subsection === null ? "" : `.${shownConfigText(entry.subsection)}`;
    const where = `${entry.section}${subsection}.path in ${label}`;
    const value = configPathText(root, where, entry.value!);
    assertLocalPathText(root, where, value);
    if (value.startsWith("~")) continue;
    let include: string;
    if (value.startsWith(PREFIX_INCLUDE)) {
      const rest = value.slice(PREFIX_INCLUDE.length);
      assertLocalPathText(root, where, rest);
      if (!path.isAbsolute(rest)) {
        throw refusal(
          root,
          `${where} (${JSON.stringify(value)}) names a file relative to git's installation prefix (%(prefix)/), ` +
            "which cannot be checked",
        );
      }
      include = rest;
    } else {
      include = joinRaw(spelledDirectory(spelled), value);
    }
    const resolved = await resolveLocal(check, `${where} (${JSON.stringify(value)})`, include, bases);
    if (resolved.exists) {
      await checkConfigFile(check, include, `included config ${JSON.stringify(value)}`, gitDir, depth + 1, bases);
    }
  }
}

/** Reads a pointer file (commondir, a worktree gitdir file); see pointerText. */
async function readPointer(
  check: LayoutCheck,
  file: string,
  label: string,
  bases: readonly string[],
): Promise<string | undefined> {
  const bytes = await readMetadata(check, file, label, MAX_POINTER_BYTES, bases);
  if (bytes === undefined) return undefined;
  return pointerText(check.root, label, bytes);
}

/** Linked worktree: <common>/worktrees/<name> whose gitdir file names <root>/.git. */
async function isLinkedWorktreeOf(
  check: LayoutCheck,
  gitDir: string,
  dotGit: string,
  bases: readonly string[],
): Promise<boolean> {
  const parentName = path.basename(path.dirname(gitDir));
  const matches =
    process.platform === "win32" ? parentName.toLowerCase() === "worktrees" : parentName === "worktrees";
  if (!matches) return false;
  const backPointer = await readPointer(check, path.join(gitDir, "gitdir"), "the worktree gitdir file", bases);
  if (backPointer === undefined) return false;
  assertLocalPathText(check.root, "the worktree gitdir file", backPointer);
  const named = `the worktree gitdir file (${JSON.stringify(backPointer)})`;
  const target = await canonical(check, named, joinRaw(gitDir, backPointer), bases);
  return target !== undefined && sameLocation(target, dotGit);
}

/** Submodule: a git dir whose core.worktree resolves to the root. */
async function isSubmoduleOf(
  check: LayoutCheck,
  gitDir: string,
  bases: readonly string[],
): Promise<boolean> {
  const entries = await readConfigEntries(check, path.join(gitDir, "config"), "the submodule config", bases);
  if (entries === undefined) return false;
  let value: string | null | undefined;
  for (const entry of entries) {
    if (isCoreWorktree(entry)) value = entry.value;
  }
  if (value === undefined || value === null) return false;
  const where = "core.worktree in the submodule config";
  const worktree = configPathText(check.root, where, value);
  assertLocalPathText(check.root, where, worktree);
  const target = await canonical(check, `${where} (${JSON.stringify(worktree)})`, joinRaw(gitDir, worktree), bases);
  return target !== undefined && sameLocation(target, check.root);
}

/**
 * Validates the repository layout at `repoRoot` and returns the canonical
 * root, git directory, and common directory.
 */
export async function validateRepositoryLayout(
  repoRoot: string,
  subcommand: string,
): Promise<RepositoryLayout> {
  let root: string;
  try {
    root = await realpath(repoRoot);
  } catch {
    throw new GraphRepositoryError(
      "compare/git-command-failed",
      `git ${subcommand} failed: the analyzed root does not exist or cannot be read: ${repoRoot}`,
    );
  }
  const check: LayoutCheck = { root, fsOperations: 1, scannedFiles: 0, resolved: new Map(), scannedDirs: new Map() };
  const dotGit = path.join(root, ".git");
  let entry;
  spend(check);
  try {
    entry = await lstat(dotGit);
  } catch {
    throw new GraphRepositoryError(
      "compare/git-command-failed",
      `git ${subcommand} failed: not a git repository: the analyzed root has no .git entry (${root}); ` +
        "repositories above the analyzed root are not used",
    );
  }

  let kind: RepositoryLayoutKind;
  let gitDir: string;
  if (entry.isSymbolicLink()) {
    throw refusal(root, "the .git entry is a symbolic link or junction and is not followed");
  } else if (entry.isDirectory()) {
    kind = "git-directory";
    gitDir = dotGit;
  } else if (entry.isFile()) {
    const content = await readBounded(check, dotGit, "the .git file", MAX_POINTER_BYTES);
    const pointer = content === undefined ? undefined : parseGitfile(root, content);
    if (pointer === undefined) {
      throw refusal(root, "the .git file is not a valid 'gitdir: <path>' pointer");
    }
    assertLocalPathText(root, "the gitdir pointer in the .git file", pointer);
    const named = `the gitdir pointer in the .git file (${JSON.stringify(pointer)})`;
    const target = await canonical(check, named, joinRaw(root, pointer), [root]);
    if (target === undefined) {
      throw refusal(root, `the .git file points to a directory that does not exist (${JSON.stringify(pointer)})`);
    }
    gitDir = target;
    if (isSameOrInside(target, root)) {
      kind = "gitfile-within-root";
    } else if (await isLinkedWorktreeOf(check, target, dotGit, [root])) {
      kind = "linked-worktree";
    } else if (await isSubmoduleOf(check, target, [root])) {
      kind = "submodule";
    } else {
      throw refusal(
        root,
        `the .git file points to a git directory outside the analyzed root (${JSON.stringify(pointer)}) that is ` +
          "not a linked worktree or submodule git directory of this root",
      );
    }
  } else {
    throw refusal(root, "the .git entry is neither a directory nor a regular file");
  }

  const bases = [root, gitDir];
  let commonDir = gitDir;
  const commonPointer = await readPointer(check, path.join(gitDir, "commondir"), "the commondir file", bases);
  if (commonPointer !== undefined) {
    assertLocalPathText(root, "the commondir file", commonPointer);
    const named = `the commondir file (${JSON.stringify(commonPointer)})`;
    const resolved = await canonical(check, named, joinRaw(gitDir, commonPointer), bases);
    if (resolved === undefined) {
      throw refusal(root, "the commondir file points to a directory that does not exist");
    }
    let expectedCommon: string | undefined;
    if (kind === "linked-worktree") {
      spend(check);
      expectedCommon = await realpath(path.dirname(path.dirname(gitDir))).catch(() => undefined);
    }
    const accepted =
      kind === "linked-worktree"
        ? expectedCommon !== undefined && sameLocation(resolved, expectedCommon)
        : isSameOrInside(resolved, root);
    if (!accepted) {
      throw refusal(root, `${named} points outside the repository layout`);
    }
    commonDir = resolved;
  } else if (kind === "linked-worktree") {
    throw refusal(root, "the linked worktree git directory has no commondir file");
  }
  const allBases = commonDir === gitDir ? bases : [...bases, commonDir];

  for (const name of GIT_DIR_ENTRIES) {
    await resolveLocal(check, `${name} in the git directory`, path.join(gitDir, name), allBases);
  }
  for (const name of COMMON_DIR_ENTRIES) {
    await resolveLocal(check, `${name} in the git directory`, path.join(commonDir, name), allBases);
  }

  await checkConfigFile(check, path.join(commonDir, "config"), "the repository config", gitDir, 0, allBases);
  await checkConfigFile(check, path.join(gitDir, "config.worktree"), "the worktree config", gitDir, 0, allBases);
  const objectsDir = await canonical(check, "the objects directory", path.join(commonDir, "objects"), allBases);
  if (objectsDir !== undefined) {
    if (!allBases.some((dir) => isSameOrInside(objectsDir, dir))) {
      throw refusal(
        root,
        "the objects directory points outside the repository; only object directories inside the " +
          "analyzed root, its git directory or its common directory are used",
      );
    }
    await checkAlternates(check, objectsDir, 0, allBases, allBases);
    await scanLinks(check, objectsDir, objectsDir, "objects", true, allBases, allBases);
  }
  await checkMetadataLinks(check, commonDir === gitDir ? [gitDir] : [gitDir, commonDir], allBases);

  return { kind, root, gitDir, commonDir };
}

async function checkMetadataLinks(check: LayoutCheck, gitDirs: readonly string[], scope: readonly string[]): Promise<void> {
  for (const dir of gitDirs) {
    await scanLinks(check, dir, dir, ".", false, scope, scope);
  }
  for (const dir of gitDirs) {
    for (const tree of LINK_SCANNED_TREES) {
      const spelled = path.join(dir, tree);
      const where = `${tree} in the git directory`;
      const resolved = await resolveLocal(check, where, spelled, scope);
      if (!resolved.exists) continue;
      const location = resolved.linked ? await realLocation(check, where, resolved.path) : resolved.path;
      if (location !== undefined) await scanLinks(check, spelled, location, tree, true, scope, scope);
    }
  }
}
