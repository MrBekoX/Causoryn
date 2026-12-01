import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { compileIgnorePattern, DEFAULT_IGNORE_PATTERNS } from "@causoryn/workspace";

import {
  DiscoveryBudget,
  MAX_DISCOVERED_IGNORE_PATTERNS,
  MAX_IGNORE_FILE_BYTES,
  type WorkspaceIgnoreDiscoveryOptions,
  type WorkspaceIgnoreDiscoveryResult,
} from "./ignore/budget.js";
import { readGitInfoExclude, readRepositoryIgnoreCase } from "./ignore/git-metadata.js";
import { parseSafeIgnoreFileContent } from "./ignore/pattern-parser.js";
import {
  appendCappedUnique,
  readSafeRegularFileText,
  stripWin32DevicePrefix,
} from "./ignore/safe-fs.js";
import {
  buildRefinedDefaultIgnore,
  collectNestedGitignorePatterns,
  scanDotnetProjectDirs,
} from "./ignore/walks.js";

// Modular, read-only, deterministic workspace ignore discovery and smart `bin/`
// refinement.
//
// Sources (deterministic merge order):
//   1. Root `.gitignore` (negation-safe, no symlinks, <= 256 KB)
//   2. `.git/info/exclude` (only when `.git` is a real non-symlink directory)
//   3. Nested `.gitignore` files (bounded BFS walk: depth <= 6, at most 64
//      files, at most 4,000 directories; patterns scoped to their subdirectory,
//      dirOnly `/` preserved, negation-safe per file)
//   4. Smart `bin/` refinement (only when the caller passes no explicit
//      `ignore`): replaces broad `**/bin/**` with targeted build subdirectories
//      and `<dir>/bin/**` rules for `.csproj`/`.fsproj`/`.vbproj` directories
//      found in a bounded scan (depth <= 4, at most 128 patterns) so Node and
//      Rust `bin/` sources are not hidden.
//   5. Repository `core.ignorecase` from `.git/config` (and `config.worktree`
//      when `extensions.worktreeConfig` is enabled).

export {
  MAX_CSPROJ_BIN_PATTERNS,
  MAX_CSPROJ_SCAN_DEPTH,
  MAX_CSPROJ_SCAN_DIRS,
  MAX_DISCOVERED_IGNORE_PATTERNS,
  MAX_DISCOVERY_DIRECTORY_ENTRIES,
  MAX_DISCOVERY_MATCH_WORK,
  MAX_DISCOVERY_NEGATION_WORK,
  MAX_IGNORE_FILE_BYTES,
  MAX_LINES_PER_IGNORE_FILE,
  MAX_NEGATED_ANCESTOR_DEPTH,
  MAX_NESTED_GITIGNORE_DEPTH,
  MAX_NESTED_GITIGNORE_FILES,
  MAX_NESTED_WALK_DIRS,
  MAX_WILDCARDS_PER_PATTERN,
} from "./ignore/budget.js";
export type {
  IgnoreDiscoveryBudgets,
  IgnoreDiscoveryLimit,
  WorkspaceIgnoreDiscoveryOptions,
  WorkspaceIgnoreDiscoveryResult,
} from "./ignore/budget.js";
export { isSafeIgnoreDirSegment } from "./ignore/safe-fs.js";

/**
 * Discovers a deterministic, read-only, symlink-safe ignore configuration from
 * an authorized workspace root (root `.gitignore`, `.git/info/exclude`,
 * bounded nested `.gitignore` walk, optional smart `bin/` refinement, and
 * repository `core.ignorecase`).
 */
export function discoverWorkspaceIgnoreConfig(
  rootDir: string,
  options: WorkspaceIgnoreDiscoveryOptions = {},
): WorkspaceIgnoreDiscoveryResult {
  let canonicalRoot: string;
  try {
    canonicalRoot = stripWin32DevicePrefix(realpathSync(path.resolve(rootDir)));
    if (!statSync(canonicalRoot).isDirectory()) {
      return { extraIgnore: [] };
    }
  } catch {
    return { extraIgnore: [] };
  }

  const extraIgnore: string[] = [];
  const seenExtra = new Set<string>();
  const budget = new DiscoveryBudget(options.budgets);

  // Source 1: root .gitignore
  const rootGitignoreRaw = readSafeRegularFileText(
    path.join(canonicalRoot, ".gitignore"),
    canonicalRoot,
    MAX_IGNORE_FILE_BYTES,
  );
  if (rootGitignoreRaw !== null) {
    appendCappedUnique(
      extraIgnore,
      seenExtra,
      parseSafeIgnoreFileContent(rootGitignoreRaw, "", MAX_DISCOVERED_IGNORE_PATTERNS, budget),
      MAX_DISCOVERED_IGNORE_PATTERNS,
    );
  }

  // Source 2: .git/info/exclude (only when .git is a real non-symlink directory)
  if (extraIgnore.length < MAX_DISCOVERED_IGNORE_PATTERNS) {
    appendCappedUnique(
      extraIgnore,
      seenExtra,
      readGitInfoExclude(canonicalRoot, MAX_DISCOVERED_IGNORE_PATTERNS - extraIgnore.length, budget),
      MAX_DISCOVERED_IGNORE_PATTERNS,
    );
  }

  // Source 4: smart bin/ refinement (only when no explicit ignore was given).
  // The refinement replaces `**/bin/**` as a whole, so it is applied only when
  // the scan completed within the budgets; otherwise the defaults stay.
  let refinedDefaultIgnore: readonly string[] | undefined;
  if (options.hasExplicitIgnore !== true) {
    const csprojPrunePatterns = [...DEFAULT_IGNORE_PATTERNS, ...extraIgnore].map(compileIgnorePattern);
    const dotnetProjectDirs = scanDotnetProjectDirs(canonicalRoot, csprojPrunePatterns, budget);
    if (!budget.walkStopped) {
      refinedDefaultIgnore = buildRefinedDefaultIgnore(dotnetProjectDirs);
    }
  }

  // Source 3: bounded nested .gitignore walk
  if (!budget.walkStopped) {
    const nestedPruneBase = refinedDefaultIgnore ?? DEFAULT_IGNORE_PATTERNS;
    collectNestedGitignorePatterns(
      canonicalRoot,
      extraIgnore,
      seenExtra,
      [...nestedPruneBase, ...extraIgnore],
      budget,
    );
  }

  return {
    extraIgnore,
    ...(refinedDefaultIgnore !== undefined ? { refinedDefaultIgnore } : {}),
    ...(budget.limitReached !== undefined ? { limitReached: budget.limitReached } : {}),
    ...(readRepositoryIgnoreCase(canonicalRoot) === true ? { gitignoreIgnoreCase: true as const } : {}),
  };
}
