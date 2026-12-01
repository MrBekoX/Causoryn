/**
 * `@causoryn/workspace/git` — read-only hardened git execution, repository
 * layout validation, and Ring 0 `GitReader` port adapter.
 */
export {
  assertValidBlobPath,
  assertValidGitRef,
  buildGitEnv,
  createGitReader,
  defaultGitProcessRunner,
  GIT_DEV_NULL,
  GIT_MIN_VERSION_FOR_PARTIAL_CLONE,
  parseGitVersion,
  readGitBlob,
  readGitTree,
  resetGitRuntimeCachesForTesting,
  resolveGitCommitRef,
  runGit,
  setGitProcessRunnerForTesting,
  WORKING_TREE_REF,
} from "./git-read.js";
export type {
  GitProcessOptions,
  GitProcessRunner,
  GitReader,
  GitTreeEntry,
  GitTreeEntryType,
  GitVersion,
  ReadGitTreeOptions,
  RunGitOptions,
} from "./git-read.js";

export {
  isNetworkOrDevicePath,
  isSameOrInside,
  MAX_LAYOUT_FS_OPERATIONS,
  parseGitConfig,
  validateRepositoryLayout,
} from "./git-repository-layout.js";
export type {
  GitConfigEntry,
  RepositoryLayout,
  RepositoryLayoutKind,
} from "./git-repository-layout.js";
