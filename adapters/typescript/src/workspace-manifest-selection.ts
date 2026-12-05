import {
  canonicalRelKey,
  isPlainRecord,
  isWorkspacePackageJsonPath,
  MAX_WORKSPACE_MANIFESTS,
  MAX_WORKSPACE_SCAN_DEPTH,
  relativeDirPrefix,
  segmentDepth,
  validateRelativeConfigPath,
} from "./tsconfig-paths.js";
import {
  collectSourceDirs,
  expandWorkspacePatternDirs,
  extractRootWorkspacePatterns,
  isExcludedByWorkspacePatterns,
} from "./tsconfig-workspace-packages.js";

/** Which package.json manifests of a source tree the analysis uses. */
export interface WorkspaceManifestSelection {
  /**
   * Manifest paths to use, in priority order: the root manifest, the
   * directories the root's `workspaces` patterns name, the ancestors of the
   * analyzed sources, then the rest by depth and path. At most
   * {@link MAX_WORKSPACE_MANIFESTS}.
   */
  readonly selected: readonly string[];
  /** Usable manifests left out by that limit, in the same priority order. */
  readonly omitted: readonly string[];
}

function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function depthThenPath(a: string, b: string): number {
  return segmentDepth(a) - segmentDepth(b) || ordinal(a, b);
}

/**
 * Chooses, among the `package.json` files of a source tree (for example the
 * tree of a git commit, where nothing can be listed on disk), the manifests
 * the workspace package and module-format analysis uses, in the order the
 * disk loader (`loadWorkspacePackages`) takes its candidates: the root
 * manifest, the directories the root's `workspaces` patterns match, the
 * ancestor directories of the analyzed sources, then every other directory by
 * depth and path, within the loader's depth limit. A manifest the loader would
 * never use (a `node_modules` path, an invalid path, deeper than the depth
 * limit and no ancestor of a source, or excluded by a negated workspaces
 * pattern and no ancestor of a source) is neither selected nor counted as
 * omitted. Ancestors of analyzed sources are kept at any depth and whatever
 * the exclude patterns say, because the module format (`"type"`) of every file
 * below them depends on the nearest manifest.
 *
 * The result is deterministic: it depends on the paths and on the root
 * manifest's content only, never on the order of `manifestPaths`.
 */
export function selectWorkspaceManifestPaths(input: {
  /** Paths of the source tree's package.json files. */
  readonly manifestPaths: readonly string[];
  /** Paths of the analyzed TypeScript/JavaScript sources. */
  readonly sourceRelativePaths: readonly string[];
  /** Content of the root `package.json`, when the tree has one (its `workspaces` patterns). */
  readonly rootManifestContent?: string;
}): WorkspaceManifestSelection {
  // One manifest per directory, keyed by the canonical directory.
  const manifestOfDir = new Map<string, string>();
  const dirOfKey = new Map<string, string>();
  for (const raw of [...input.manifestPaths].sort(ordinal)) {
    const manifestPath = validateRelativeConfigPath(raw);
    if (manifestPath === undefined || !isWorkspacePackageJsonPath(manifestPath)) continue;
    const dir = relativeDirPrefix(manifestPath);
    const key = canonicalRelKey(dir);
    if (manifestOfDir.has(key)) continue;
    manifestOfDir.set(key, manifestPath);
    dirOfKey.set(key, dir);
  }

  const ordered: string[] = [];
  const taken = new Set<string>();
  const take = (dir: string): void => {
    const key = canonicalRelKey(dir);
    const manifestPath = manifestOfDir.get(key);
    if (manifestPath === undefined || taken.has(key)) return;
    taken.add(key);
    ordered.push(manifestPath);
  };

  take("");

  // A virtual directory scanner over the directories that hold a manifest (or lead to one).
  const childDirs = new Map<string, Set<string>>();
  for (const dir of dirOfKey.values()) {
    let current = dir;
    while (current.length > 0) {
      const parent = relativeDirPrefix(current);
      const name = current.slice(parent.length === 0 ? 0 : parent.length + 1);
      const key = canonicalRelKey(parent);
      const children = childDirs.get(key) ?? new Set<string>();
      children.add(name);
      childDirs.set(key, children);
      current = parent;
    }
  }
  const scanner = {
    listSafeChildDirs: (dirRel: string): readonly string[] => [...(childDirs.get(canonicalRelKey(dirRel)) ?? [])].sort(ordinal),
  };

  let excludes: readonly string[] = [];
  const rootContent = input.rootManifestContent;
  if (rootContent !== undefined && manifestOfDir.has(canonicalRelKey(""))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rootContent);
    } catch {
      parsed = undefined;
    }
    if (isPlainRecord(parsed)) {
      const patterns = extractRootWorkspacePatterns(parsed, () => undefined);
      excludes = patterns.excludes;
      for (const pattern of patterns.includes) {
        for (const dir of expandWorkspacePatternDirs(pattern, scanner, excludes).sort(depthThenPath)) take(dir);
      }
    }
  }

  const { ancestorDirs } = collectSourceDirs(input.sourceRelativePaths);
  for (const dir of [...ancestorDirs].sort(depthThenPath)) take(dir);

  const rest = [...dirOfKey.values()]
    .filter((dir) => segmentDepth(dir) <= MAX_WORKSPACE_SCAN_DEPTH && !isExcludedByWorkspacePatterns(dir, excludes))
    .sort(depthThenPath);
  for (const dir of rest) take(dir);

  return {
    selected: ordered.slice(0, MAX_WORKSPACE_MANIFESTS),
    omitted: ordered.slice(MAX_WORKSPACE_MANIFESTS),
  };
}
