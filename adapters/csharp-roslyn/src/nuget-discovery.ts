/**
 * Read-only workspace traversal for NuGet `obj/project.assets.json` reference
 * directory discovery.
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  MAX_NUGET_PACKAGE_FOLDERS,
  MAX_NUGET_PROBES,
  MAX_NUGET_PROBES_PER_ASSETS_FILE,
  MAX_PACKAGE_FOLDER_COMPONENTS,
  extractNugetDirsFromAssetsContent,
  nugetProbeShare,
  type NugetProbeBudget,
} from "./nuget-assets.js";
import {
  trustedNugetPackageRoots,
  type NugetTrustOptions,
  type TrustedNugetRoot,
} from "./nuget-roots.js";
import {
  canonicalLocalPath,
  isInsideRealDir,
  readBoundedFileNoFollow,
  resolveSafeRealRoot,
  stripTrailingSeparators,
} from "./safe-fs.js";
import {
  MAX_NUGET_REFERENCE_DIRS,
  MAX_PROJECT_ASSETS_BYTES,
  type NugetReferenceDiscoveryResult,
} from "./types.js";

const MAX_ASSETS_SCAN_DEPTH = 4;
const MAX_ASSETS_FILES = 32;
const MAX_ASSETS_DIR_VISITS = 512;

const ASSETS_SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".vs",
  ".vscode",
  ".idea",
  "bin",
  "obj",
  "dist",
  "build",
  "out",
  "target",
]);

/**
 * Strictly read-only, bounded, symlink- and UNC-safe discovery of local NuGet
 * compile-time DLL directories from `obj/project.assets.json` inside `rootDir`.
 * Degrades silently with zero crashes if absent, malformed, or oversized (> 8 MB).
 */
export function discoverNugetReferenceDirs(
  rootDir: string,
  trustOptions: NugetTrustOptions = {},
): NugetReferenceDiscoveryResult
{
  const warnings: string[] = [];
  const realRoot = resolveSafeRealRoot(rootDir);
  if (realRoot === null)
  {
    return { referenceDirs: [], warnings };
  }
  const canonicalRoot = canonicalLocalPath(realRoot);
  const trustedRoots: TrustedNugetRoot[] = [
    ...trustedNugetPackageRoots(trustOptions),
    ...(canonicalRoot === null
      ? []
      : [{ lexical: resolve(stripTrailingSeparators(rootDir)), real: realRoot, canonical: canonicalRoot }]),
  ];

  const assetsFiles: string[] = [];
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: realRoot, depth: 0 },
  ];
  let visitedDirs = 0;

  while (
    queue.length > 0 &&
    visitedDirs < MAX_ASSETS_DIR_VISITS &&
    assetsFiles.length < MAX_ASSETS_FILES
  )
  {
    const current = queue.shift()!;
    visitedDirs += 1;

    // Check `<current>/obj/project.assets.json` strictly without following symlinks.
    const objDir = join(current.dir, "obj");
    try
    {
      const objStat = lstatSync(objDir);
      if (!objStat.isSymbolicLink() && objStat.isDirectory())
      {
        const realObj = realpathSync(objDir);
        if (isInsideRealDir(realRoot, realObj))
        {
          // lstat, not exists(): a linked assets file is never followed.
          const assetsPath = join(realObj, "project.assets.json");
          const assetsStat = lstatSync(assetsPath, { throwIfNoEntry: false });
          if (assetsStat !== undefined && !assetsStat.isSymbolicLink() && assetsStat.isFile())
          {
            assetsFiles.push(assetsPath);
          }
        }
      }
    }
    catch
    {
      // Absent obj/ directory — normal case, degrade silently.
    }

    if (current.depth >= MAX_ASSETS_SCAN_DEPTH) continue;

    let names: string[];
    try
    {
      names = readdirSync(current.dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    catch
    {
      continue;
    }

    for (const name of names)
    {
      if (name.length === 0 || name.startsWith(".") || ASSETS_SKIP_DIRS.has(name.toLowerCase()))
      {
        continue;
      }
      const childDir = join(current.dir, name);
      try
      {
        const childStat = lstatSync(childDir);
        if (childStat.isSymbolicLink() || !childStat.isDirectory()) continue;
        const realChild = realpathSync(childDir);
        if (!isInsideRealDir(realRoot, realChild)) continue;
        queue.push({ dir: realChild, depth: current.depth + 1 });
      }
      catch
      {
        continue;
      }
    }
  }

  const discovered = new Set<string>();
  const budget: NugetProbeBudget = {
    remaining: MAX_NUGET_PROBES,
    exhausted: false,
    fileRemaining: MAX_NUGET_PROBES_PER_ASSETS_FILE,
    fileExhausted: false,
    resolvedDirs: new Map(),
  };
  const orderedAssetsFiles = [...assetsFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [index, assetsPath] of orderedAssetsFiles.entries())
  {
    if (discovered.size >= MAX_NUGET_REFERENCE_DIRS || budget.exhausted) break;
    const content = readBoundedFileNoFollow(assetsPath, realRoot, MAX_PROJECT_ASSETS_BYTES);
    if (content === null) continue;
    const displayPath = relative(realRoot, assetsPath).split(sep).join("/");
    // Each assets file gets a fair share, so crafted files cannot starve the rest.
    const share = nugetProbeShare(budget.remaining, orderedAssetsFiles.length - index);
    budget.fileRemaining = share;
    budget.fileExhausted = false;
    extractNugetDirsFromAssetsContent(
      content,
      discovered,
      trustedRoots,
      budget,
      (count) => {
        warnings.push(
          `${displayPath}: ignored ${String(count)} NuGet packageFolders ${count === 1 ? "entry" : "entries"} outside the trusted NuGet package roots and the workspace`,
        );
      },
      (count) => {
        warnings.push(
          `${displayPath}: only the first ${String(MAX_NUGET_PACKAGE_FOLDERS)} usable NuGet packageFolders entries were inspected; ${String(count)} further ${count === 1 ? "entry was" : "entries were"} skipped`,
        );
      },
      (count) => {
        warnings.push(
          `${displayPath}: ignored ${String(count)} NuGet packageFolders ${count === 1 ? "entry" : "entries"} with more than ${String(MAX_PACKAGE_FOLDER_COMPONENTS)} path components`,
        );
      },
    );
    if (budget.fileExhausted && !budget.exhausted)
    {
      warnings.push(
        `${displayPath}: NuGet reference discovery stopped after ${String(share)} file system probes for this assets file; its remaining entries were not inspected`,
      );
    }
  }
  if (budget.exhausted)
  {
    warnings.push(
      `NuGet reference discovery stopped after ${String(MAX_NUGET_PROBES)} file system probes; the remaining project.assets.json entries were not inspected`,
    );
  }

  const referenceDirs = [...discovered]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_NUGET_REFERENCE_DIRS);

  return { referenceDirs, warnings };
}
