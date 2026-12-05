import {
  MAX_PACKAGE_JSON_BYTES,
  MAX_WORKSPACE_MANIFESTS,
  selectWorkspaceManifestPaths,
  type WorkspaceManifestSelection,
} from "@causoryn/adapter-typescript";

/**
 * Which `package.json` files of a git commit the TypeScript analysis can use,
 * chosen the way its disk loader chooses them in a working tree (root,
 * workspace patterns, ancestors of the analyzed sources, then by depth and
 * path), so a commit is analyzed from the same manifests a checkout would be
 * and no manifest the analysis ignores is read from git. Lives in the
 * composition root because history modules reach language adapters only
 * through it (ADR-014).
 */
export function selectCommitPackageManifests(input: {
  readonly manifestPaths: readonly string[];
  readonly sourceRelativePaths: readonly string[];
  readonly rootManifestContent?: string;
}): WorkspaceManifestSelection {
  return selectWorkspaceManifestPaths(input);
}

/** Manifests one analysis uses at most, and the size above which the analysis ignores a manifest. */
export const COMMIT_PACKAGE_MANIFEST_LIMITS = {
  maxManifests: MAX_WORKSPACE_MANIFESTS,
  maxManifestBytes: MAX_PACKAGE_JSON_BYTES,
} as const;
