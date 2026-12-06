/**
 * Read-only workspace traversal for NuGet `obj/project.assets.json` reference
 * directory discovery.
 */
import { lstatSync, readdirSync, realpathSync, type Dirent } from "node:fs";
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

/** The workspace root an assets discovery works in, plus the NuGet roots a package folder may name. */
export interface NugetDiscoveryRoot {
  readonly realRoot: string;
  readonly trustedRoots: readonly TrustedNugetRoot[];
}

/** Null when the root is unusable (empty, relative, UNC/device, a link, not a directory). */
export function openNugetDiscoveryRoot(
  rootDir: string,
  trustOptions: NugetTrustOptions = {},
): NugetDiscoveryRoot | null
{
  const realRoot = resolveSafeRealRoot(rootDir);
  if (realRoot === null) return null;
  const canonicalRoot = canonicalLocalPath(realRoot);
  const trustedRoots: TrustedNugetRoot[] = [
    ...trustedNugetPackageRoots(trustOptions),
    ...(canonicalRoot === null
      ? []
      : [{ lexical: resolve(stripTrailingSeparators(rootDir)), real: realRoot, canonical: canonicalRoot }]),
  ];
  return { realRoot, trustedRoots };
}

/** Result of {@link scanProjectAssetsFiles}. */
export interface ProjectAssetsScan
{
  /** Absolute paths of the assets files found, sorted (ordinal). */
  readonly files: string[];
  /** True when the scan stopped at its directory-entry budget: files may be missing. */
  readonly exhausted: boolean;
}

/**
 * Bounded breadth-first search (depth, directory and file limits) for regular
 * `obj/project.assets.json` files strictly inside the root; links are never
 * followed. A directory is listed once; its children are examined from the
 * listing's own entry types (no stat per name), and only as many are queued as
 * the directory visit limit can still reach. With `maxEntries` the scan stops,
 * `exhausted`, once it has listed more entries than that in total.
 */
export function scanProjectAssetsFiles(root: NugetDiscoveryRoot, maxEntries?: number): ProjectAssetsScan
{
  const { realRoot } = root;
  const assetsFiles: string[] = [];
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: realRoot, depth: 0 },
  ];
  let visitedDirs = 0;
  let listedEntries = 0;
  let exhausted = false;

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

    let children: Dirent[];
    try
    {
      children = readdirSync(current.dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    }
    catch
    {
      continue;
    }
    listedEntries += children.length;
    if (maxEntries !== undefined && listedEntries > maxEntries)
    {
      exhausted = true;
      break;
    }

    for (const child of children)
    {
      // A directory the visit limit cannot reach is not examined (no stat, no realpath).
      if (visitedDirs + queue.length >= MAX_ASSETS_DIR_VISITS) break;
      const name = child.name;
      if (name.length === 0 || name.startsWith(".") || ASSETS_SKIP_DIRS.has(name.toLowerCase()))
      {
        continue;
      }
      if (child.isSymbolicLink() || !child.isDirectory()) continue;
      try
      {
        const realChild = realpathSync(join(current.dir, name));
        if (!isInsideRealDir(realRoot, realChild)) continue;
        queue.push({ dir: realChild, depth: current.depth + 1 });
      }
      catch
      {
        continue;
      }
    }
  }
  return { files: assetsFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), exhausted };
}

/**
 * Bounded breadth-first search (depth, directory and file limits) for regular
 * `obj/project.assets.json` files strictly inside the root; links are never
 * followed. Returned absolute paths are sorted (ordinal).
 */
export function findProjectAssetsFiles(root: NugetDiscoveryRoot): string[]
{
  return scanProjectAssetsFiles(root).files;
}

/** Workspace-relative POSIX path of an assets file (for messages and project matching). */
export function assetsDisplayPath(root: NugetDiscoveryRoot, assetsPath: string): string
{
  return relative(root.realRoot, assetsPath).split(sep).join("/");
}

/** Bounded, link-free read of an assets file (null when absent, oversized or unsafe). */
export function readAssetsContent(root: NugetDiscoveryRoot, assetsPath: string): string | null
{
  return readBoundedFileNoFollow(assetsPath, root.realRoot, MAX_PROJECT_ASSETS_BYTES);
}

/** A fresh file system probe budget for one discovery run (shared by all its assets files). */
export function createNugetProbeBudget(): NugetProbeBudget
{
  return {
    remaining: MAX_NUGET_PROBES,
    exhausted: false,
    fileRemaining: MAX_NUGET_PROBES_PER_ASSETS_FILE,
    fileExhausted: false,
    resolvedDirs: new Map(),
  };
}

/**
 * Adds the compile-time DLL directories of one assets file's `content` to
 * `discovered`, within `budget`; `filesLeft` assets files (this one included)
 * share what is left of the budget, so crafted files cannot starve the rest.
 * Its warnings are appended to `warnings`.
 */
export function extractAssetsFileDirs(
  root: NugetDiscoveryRoot,
  displayPath: string,
  content: string,
  filesLeft: number,
  discovered: Set<string>,
  budget: NugetProbeBudget,
  warnings: string[],
): void
{
  const share = nugetProbeShare(budget.remaining, filesLeft);
  budget.fileRemaining = share;
  budget.fileExhausted = false;
  extractNugetDirsFromAssetsContent(
    content,
    discovered,
    root.trustedRoots,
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

/** The warning a discovery run ends with when it used up its whole probe budget. */
export function probeBudgetExhaustedWarning(): string
{
  return `NuGet reference discovery stopped after ${String(MAX_NUGET_PROBES)} file system probes; the remaining project.assets.json entries were not inspected`;
}

/** The directories (sorted, bounded) of a discovery run. */
export function finishReferenceDirs(discovered: ReadonlySet<string>): string[]
{
  return [...discovered].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_NUGET_REFERENCE_DIRS);
}

/**
 * Compile-time DLL directories of the given assets files (sorted absolute
 * paths found by {@link findProjectAssetsFiles}), within the shared probe
 * budget. Files that cannot be read are skipped silently.
 */
export function collectReferenceDirs(
  root: NugetDiscoveryRoot,
  orderedAssetsFiles: readonly string[],
): NugetReferenceDiscoveryResult
{
  const warnings: string[] = [];
  const discovered = new Set<string>();
  const budget = createNugetProbeBudget();
  for (const [index, assetsPath] of orderedAssetsFiles.entries())
  {
    if (discovered.size >= MAX_NUGET_REFERENCE_DIRS || budget.exhausted) break;
    const content = readAssetsContent(root, assetsPath);
    if (content === null) continue;
    extractAssetsFileDirs(
      root,
      assetsDisplayPath(root, assetsPath),
      content,
      orderedAssetsFiles.length - index,
      discovered,
      budget,
      warnings,
    );
  }
  if (budget.exhausted) warnings.push(probeBudgetExhaustedWarning());

  return { referenceDirs: finishReferenceDirs(discovered), warnings };
}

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
  const root = openNugetDiscoveryRoot(rootDir, trustOptions);
  if (root === null)
  {
    return { referenceDirs: [], warnings: [] };
  }
  return collectReferenceDirs(root, findProjectAssetsFiles(root));
}
