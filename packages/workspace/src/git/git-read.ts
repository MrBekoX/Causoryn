/**
 * Read-only hardened Git facade (`@causoryn/workspace/git`): validates
 * repository layout, allowlisted read-only git subcommands, working-tree
 * reads, and exposes the Ring 0 `GitReader` port adapter.
 */
import path from "node:path";

import {
  GraphRepositoryError,
  type GitReader,
  type GitTreeEntry,
  type GitTreeEntryType,
  type ReadGitTreeOptions,
  type RunGitOptions,
} from "@causoryn/domain/ports";
import {
  assertPartialCloneSupported,
  defaultGitProcessRunner,
  getGitProcessRunner,
  gitEnvFor,
  mapGitSpawnError,
  processOptions,
  readProtectedSafeDirectories,
  resetGitRuntimeCachesForTesting,
  resolveGitRuntime,
  safeDirectoryFlags,
  setGitProcessRunnerForTesting,
  type GitProcessOptions,
  type GitProcessRunner,
} from "./git-process-runtime.js";
import { validateRepositoryLayout } from "./git-repository-layout.js";
import {
  assertReadOnlyArguments,
  assertRepoRoot,
  assertValidBlobPath,
  assertValidGitRef,
  buildGitEnv,
  COMMIT_SHA_PATTERN,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_TREE_ENTRIES,
  GIT_ALLOWED_SUBCOMMANDS,
  GIT_DEV_NULL,
  GIT_MIN_VERSION_FOR_PARTIAL_CLONE,
  parseGitVersion,
  repositoryGlobalOptions,
  WORKING_TREE_REF,
  type GitVersion,
} from "./git-validation.js";
import {
  compareByPath,
  listWorkingTree,
  readWorkingTreeBlob,
} from "./git-working-tree.js";

export {
  assertValidBlobPath,
  assertValidGitRef,
  buildGitEnv,
  defaultGitProcessRunner,
  GIT_DEV_NULL,
  GIT_MIN_VERSION_FOR_PARTIAL_CLONE,
  parseGitVersion,
  resetGitRuntimeCachesForTesting,
  setGitProcessRunnerForTesting,
  WORKING_TREE_REF,
};
export type {
  GitProcessOptions,
  GitProcessRunner,
  GitReader,
  GitTreeEntry,
  GitTreeEntryType,
  GitVersion,
  ReadGitTreeOptions,
  RunGitOptions,
};

/**
 * Runs an allowlisted read-only git command with hardened `-c` overrides,
 * repository layout pre-validation, absolute executable resolution, and no shell.
 */
export async function runGit(
  repoRoot: string,
  args: readonly string[],
  options?: RunGitOptions,
): Promise<string> {
  if (!path.isAbsolute(repoRoot)) {
    throw new GraphRepositoryError(
      "compare/invalid-repo-root",
      `repoRoot must be an absolute path: ${repoRoot}`,
    );
  }
  const subcommand = args[0];
  if (subcommand === undefined || !GIT_ALLOWED_SUBCOMMANDS.has(subcommand)) {
    throw new GraphRepositoryError(
      "compare/git-command-not-allowed",
      `Only read-only git commands are allowed ` +
        `(${[...GIT_ALLOWED_SUBCOMMANDS].join(", ")}); rejected: ` +
        `${subcommand === undefined ? "<none>" : subcommand}`,
    );
  }
  assertReadOnlyArguments(subcommand, args);
  const layout = await validateRepositoryLayout(repoRoot, subcommand);
  const runtime = resolveGitRuntime(repoRoot);
  const env = gitEnvFor(runtime, layout);
  const safeFlags = safeDirectoryFlags(await readProtectedSafeDirectories(runtime));
  await assertPartialCloneSupported(runtime, layout.root, env, safeFlags);
  try {
    const result = await getGitProcessRunner()(
      runtime.gitPath,
      [...repositoryGlobalOptions(layout.root), ...safeFlags, ...args],
      processOptions(runtime, env, options),
    );
    return result.stdout;
  } catch (error) {
    throw mapGitSpawnError(error, subcommand);
  }
}

/**
 * Resolves a validated Git ref (including relative ancestry like `HEAD~1`) to
 * its canonical commit SHA via read-only `git rev-parse --verify --end-of-options`.
 */
export async function resolveGitCommitRef(
  repoRoot: string,
  ref: string,
  options?: RunGitOptions,
): Promise<string> {
  assertValidGitRef(ref);
  if (ref === WORKING_TREE_REF) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `working-tree is not a Git commit ref: ${ref}`,
    );
  }
  assertRepoRoot(repoRoot);
  let output: string;
  try {
    output = await runGit(
      repoRoot,
      ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
      options,
    );
  } catch (error) {
    if (error instanceof GraphRepositoryError && error.code === "compare/git-command-failed") {
      throw new GraphRepositoryError(
        "compare/ref-not-found",
        `Ref could not be resolved: ${ref} — ${error.message}`,
      );
    }
    throw error;
  }
  const sha = output.trim();
  if (!COMMIT_SHA_PATTERN.test(sha)) {
    throw new GraphRepositoryError(
      "compare/git-unexpected-output",
      `rev-parse did not return a valid commit SHA (${ref}): ${sha}`,
    );
  }
  return sha;
}

/** Lists the full tree of a ref (or `"working-tree"`) in canonical path order. */
export async function readGitTree(
  repoRoot: string,
  ref: string,
  options?: ReadGitTreeOptions,
): Promise<GitTreeEntry[]> {
  assertValidGitRef(ref);
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_TREE_ENTRIES;
  if (ref === WORKING_TREE_REF) {
    return listWorkingTree(repoRoot, maxEntries);
  }
  assertRepoRoot(repoRoot);
  let output: string;
  try {
    output = await runGit(
      repoRoot,
      ["ls-tree", "-r", "--full-tree", "-z", ref],
      options,
    );
  } catch (error) {
    if (error instanceof GraphRepositoryError) {
      if (
        error.code === "compare/git-command-failed" &&
        /maxBuffer/i.test(error.message)
      ) {
        throw new GraphRepositoryError(
          "compare/tree-too-large",
          `Tree listing incomplete: ls-tree output exceeded the buffer limit (tree too large) — ${error.message}`,
        );
      }
      if (error.code === "compare/git-command-failed") {
        throw new GraphRepositoryError(
          "compare/ref-not-found",
          `Ref could not be resolved: ${ref} — ${error.message}`,
        );
      }
    }
    throw error;
  }

  const entries: GitTreeEntry[] = [];
  for (const line of output.split("\0")) {
    if (line.length === 0) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) {
      throw new GraphRepositoryError(
        "compare/git-unexpected-output",
        `ls-tree line has no metadata/path separator: ${line}`,
      );
    }
    const meta = line.slice(0, tab).split(" ");
    const mode = meta[0];
    const type = meta[1];
    const sha = meta[2];
    if (mode === undefined || type === undefined || sha === undefined) {
      throw new GraphRepositoryError(
        "compare/git-unexpected-output",
        `ls-tree line has an unexpected format: ${line}`,
      );
    }
    if (type !== "blob" && type !== "tree" && type !== "commit") {
      throw new GraphRepositoryError(
        "compare/git-unexpected-output",
        `Unknown ls-tree entry type: ${type}`,
      );
    }
    entries.push({ mode, type, sha, path: line.slice(tab + 1) });
  }
  if (entries.length > maxEntries) {
    throw new GraphRepositoryError(
      "compare/tree-too-large",
      `Tree entry limit exceeded: ${entries.length} > ${maxEntries}`,
    );
  }
  entries.sort(compareByPath);
  return entries;
}

/** Reads a single blob from a git ref or from the checked-out working tree. */
export async function readGitBlob(
  repoRoot: string,
  ref: string,
  blobPath: string,
  options?: RunGitOptions,
): Promise<string> {
  assertValidGitRef(ref);
  assertValidBlobPath(blobPath);
  assertRepoRoot(repoRoot);
  if (ref === WORKING_TREE_REF) {
    const effectiveMaxBytes =
      options?.maxBufferBytes !== undefined && Number.isFinite(options.maxBufferBytes)
        ? Math.max(0, Math.floor(options.maxBufferBytes))
        : DEFAULT_MAX_BUFFER_BYTES;
    return readWorkingTreeBlob(repoRoot, blobPath, effectiveMaxBytes);
  }
  try {
    return await runGit(
      repoRoot,
      ["cat-file", "blob", `${ref}:${blobPath}`],
      options,
    );
  } catch (error) {
    if (error instanceof GraphRepositoryError && error.code === "compare/git-command-failed") {
      throw new GraphRepositoryError(
        "compare/blob-not-found",
        `Blob could not be read: ${ref}:${blobPath} — ${error.message}`,
      );
    }
    throw error;
  }
}

/**
 * Creates a read-only {@link GitReader} port adapter backed by hardened
 * repository layout validation and allowlisted read-only git commands.
 */
export function createGitReader(): GitReader {
  return {
    readGitTree,
    readGitBlob,
    resolveGitCommitRef,
    runGit,
  };
}
