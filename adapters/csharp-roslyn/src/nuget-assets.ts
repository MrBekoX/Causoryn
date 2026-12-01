/**
 * Read-only parsing, package-folder confinement, probe budgeting, and compile
 * DLL directory extraction for a single NuGet `obj/project.assets.json` file.
 */
import { lstatSync, realpathSync } from "node:fs";
import { join, posix as pathPosix, resolve, sep } from "node:path";
import type { TrustedNugetRoot } from "./nuget-roots.js";
import {
  canonicalLocalPath,
  isFullyQualifiedLocalPath,
  isInsideRealDir,
  resolveLocalRealDirectory,
  stripTrailingSeparators,
} from "./safe-fs.js";
import { MAX_NUGET_REFERENCE_DIRS } from "./types.js";

/**
 * Total file system probes (lstat / realpath / readlink) of one NuGet
 * discovery, across every assets file (security finding F45). The entries of
 * an untrusted `project.assets.json` would otherwise cost package folders x
 * packages x compile entries x path depth probes. Same budget as the project
 * model's MAX_DIRECTORY_PROBES; discovery stops with a warning when it is spent.
 */
export const MAX_NUGET_PROBES = 20_000;

/**
 * Upper bound of one assets file's share of MAX_NUGET_PROBES (half of it). The
 * share itself is fair (nugetProbeShare): what is left of the global budget
 * divided by the assets files still to be read, so crafted files that sort
 * first cannot spend the probes of the files after them. A legitimate file
 * needs far fewer: discovery stops at MAX_NUGET_REFERENCE_DIRS directories,
 * each a few probes deep.
 */
export const MAX_NUGET_PROBES_PER_ASSETS_FILE = 10_000;

/**
 * Probe share of the next assets file: the remaining global probes split
 * evenly over the files still to be read, at most
 * MAX_NUGET_PROBES_PER_ASSETS_FILE. A file never spends more than its share,
 * so the remaining probes per remaining file never drop below
 * MAX_NUGET_PROBES / MAX_ASSETS_FILES (625): every later file keeps at least
 * the share it had at the start, whatever the files before it contain.
 */
export function nugetProbeShare(remaining: number, filesLeft: number): number
{
  return Math.min(MAX_NUGET_PROBES_PER_ASSETS_FILE, Math.floor(remaining / Math.max(1, filesLeft)));
}

/**
 * A `packageFolders` entry with more path components than this is ignored
 * before any probe (real package folders are a handful of components deep), so
 * one absurd entry can never ask for more probes than a file has.
 */
export const MAX_PACKAGE_FOLDER_COMPONENTS = 256;

/** Usable `packageFolders` entries per assets file (NuGet writes the global packages folder plus fallback folders). */
export const MAX_NUGET_PACKAGE_FOLDERS = 8;

/**
 * Probe budget of one discovery (global) and of the assets file being read,
 * plus the directories already resolved (each pair is probed once).
 */
export interface NugetProbeBudget {
  remaining: number;
  exhausted: boolean;
  fileRemaining: number;
  fileExhausted: boolean;
  readonly resolvedDirs: Map<string, string | null>;
}

function isRecord(value: unknown): value is Record<string, unknown>
{
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the current assets file may not probe any further (its own or the global budget is spent). */
function probesExhausted(budget: NugetProbeBudget): boolean
{
  return budget.exhausted || budget.fileExhausted;
}

/**
 * Spends `count` probes of both budgets. When the file's share cannot cover
 * them just the current assets file stops. The share never exceeds what is
 * left globally (nugetProbeShare), so the global check is a safety net that
 * stops the whole discovery only if that ever stopped holding.
 */
function spendProbes(budget: NugetProbeBudget, count: number): boolean
{
  if (probesExhausted(budget)) return false;
  if (budget.fileRemaining < count)
  {
    budget.fileExhausted = true;
    return false;
  }
  if (budget.remaining < count)
  {
    budget.exhausted = true;
    return false;
  }
  budget.remaining -= count;
  budget.fileRemaining -= count;
  return true;
}

const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function validateSafeRelativeSegments(rawPath: string): string[] | null
{
  if (rawPath.length === 0 || rawPath.includes("\0")) return null;
  const posixPath = rawPath.replace(/\\/g, "/");
  if (posixPath.startsWith("/") || /^[a-zA-Z]:/.test(posixPath)) return null;
  const segments = posixPath.split("/");
  for (const segment of segments)
  {
    if (segment.length === 0 || segment === "." || segment === "..")
    {
      return null;
    }
  }
  return segments;
}

function scoreTargetFrameworkKey(tfmKey: string): readonly [number, number, number]
{
  const slashIdx = tfmKey.indexOf("/");
  const baseTfm = (slashIdx >= 0 ? tfmKey.slice(0, slashIdx) : tfmKey).toLowerCase();
  const ridPenalty = slashIdx >= 0 ? 0 : 1;

  const netMatch = /^net(\d+)\.(\d+)$/.exec(baseTfm);
  if (netMatch !== null)
  {
    return [3, Number(netMatch[1]) * 100 + Number(netMatch[2]), ridPenalty];
  }
  const netCoreMatch = /^netcoreapp(\d+)\.(\d+)$/.exec(baseTfm);
  if (netCoreMatch !== null)
  {
    return [2, Number(netCoreMatch[1]) * 100 + Number(netCoreMatch[2]), ridPenalty];
  }
  const netStdMatch = /^netstandard(\d+)\.(\d+)$/.exec(baseTfm);
  if (netStdMatch !== null)
  {
    return [1, Number(netStdMatch[1]) * 100 + Number(netStdMatch[2]), ridPenalty];
  }
  return [0, 0, ridPenalty];
}

function selectPreferredTargetKey(targetKeys: readonly string[]): string | undefined
{
  if (targetKeys.length === 0) return undefined;
  const sorted = [...targetKeys].sort((a, b) => {
    const scoreA = scoreTargetFrameworkKey(a);
    const scoreB = scoreTargetFrameworkKey(b);
    if (scoreB[0] !== scoreA[0]) return scoreB[0] - scoreA[0];
    if (scoreB[1] !== scoreA[1]) return scoreB[1] - scoreA[1];
    if (scoreB[2] !== scoreA[2]) return scoreB[2] - scoreA[2];
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return sorted[0];
}

function resolveNonSymlinkDirWithinBase(
  baseRealDir: string,
  segments: readonly string[],
  budget: NugetProbeBudget,
): string | null
{
  const memoKey = `${baseRealDir}\u0000${segments.join("/")}`;
  const memo = budget.resolvedDirs.get(memoKey);
  if (memo !== undefined) return memo;
  const resolved = resolveNonSymlinkDirWithinBaseUncached(baseRealDir, segments, budget);
  // An exhausted budget is no answer: the pair stays unresolved and is not recorded.
  if (!probesExhausted(budget)) budget.resolvedDirs.set(memoKey, resolved);
  return resolved;
}

function resolveNonSymlinkDirWithinBaseUncached(
  baseRealDir: string,
  segments: readonly string[],
  budget: NugetProbeBudget,
): string | null
{
  let current = baseRealDir;
  for (const seg of segments)
  {
    current = join(current, seg);
    if (!spendProbes(budget, 1)) return null;
    let stat;
    try
    {
      stat = lstatSync(current);
    }
    catch
    {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  }

  if (!spendProbes(budget, 1)) return null;
  let realTarget: string;
  try
  {
    realTarget = realpathSync(current);
  }
  catch
  {
    return null;
  }
  if (!isInsideRealDir(baseRealDir, realTarget)) return null;
  return realTarget;
}

export function validateSafeLocalDirectory(rawDir: string): string | null
{
  if (rawDir.length === 0 || rawDir.includes("\0")) return null;
  const trimmed = rawDir.trim();
  if (trimmed.length === 0 || !isFullyQualifiedLocalPath(trimmed))
  {
    return null;
  }
  const normalized = stripTrailingSeparators(trimmed);
  // The ancestors are walked first (links resolved manually, remote targets
  // refused), so the leaf lstat below never traverses a link to a remote host.
  const real = resolveLocalRealDirectory(normalized);
  if (real === null) return null;
  let stat;
  try
  {
    stat = lstatSync(normalized);
  }
  catch
  {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  return real;
}

/** Outcome of confining one `packageFolders` entry. */
type ConfinedPackageFolder =
  | { readonly kind: "usable"; readonly real: string }
  | { readonly kind: "ignored" }
  | { readonly kind: "too-deep" };

const IGNORED_PACKAGE_FOLDER: ConfinedPackageFolder = { kind: "ignored" };

/**
 * Real path of a `packageFolders` entry when it lies inside a trusted NuGet
 * root or the workspace (checked lexically before any file system access and
 * again on the real path); "ignored" otherwise, "too-deep" (no probe spent)
 * for more than MAX_PACKAGE_FOLDER_COMPONENTS path components.
 */
function confinePackageFolder(
  rawKey: string,
  trustedRoots: readonly TrustedNugetRoot[],
  budget: NugetProbeBudget,
): ConfinedPackageFolder
{
  if (rawKey.length === 0 || rawKey.includes("\0")) return IGNORED_PACKAGE_FOLDER;
  const trimmed = rawKey.trim();
  if (!isFullyQualifiedLocalPath(trimmed)) return IGNORED_PACKAGE_FOLDER;
  const candidate = resolve(stripTrailingSeparators(trimmed));
  const owners = trustedRoots.filter(
    (root) =>
      isInsideRealDir(root.lexical, candidate) ||
      isInsideRealDir(root.real, candidate) ||
      isInsideRealDir(root.canonical, candidate),
  );
  if (owners.length === 0) return IGNORED_PACKAGE_FOLDER;
  const components = candidate.split(sep).length;
  if (components > MAX_PACKAGE_FOLDER_COMPONENTS) return { kind: "too-deep" };
  // validateSafeLocalDirectory + canonicalLocalPath: one lstat per path
  // component plus realpath, lstat and the canonical realpath.
  if (!spendProbes(budget, components + 4)) return IGNORED_PACKAGE_FOLDER;
  const real = validateSafeLocalDirectory(candidate);
  if (real === null) return IGNORED_PACKAGE_FOLDER;
  const canonical = canonicalLocalPath(real);
  if (canonical === null) return IGNORED_PACKAGE_FOLDER;
  return owners.some((root) => isInsideRealDir(root.canonical, canonical))
    ? { kind: "usable", real }
    : IGNORED_PACKAGE_FOLDER;
}

export function extractNugetDirsFromAssetsContent(
  content: string,
  discovered: Set<string>,
  trustedRoots: readonly TrustedNugetRoot[],
  budget: NugetProbeBudget,
  onIgnoredPackageFolders: (count: number) => void,
  onSkippedPackageFolders: (count: number) => void,
  onTooDeepPackageFolders: (count: number) => void,
): void
{
  let parsed: unknown;
  try
  {
    parsed = JSON.parse(content);
  }
  catch
  {
    return;
  }
  if (!isRecord(parsed)) return;

  // 1) packageFolders confined to the trusted NuGet roots and the workspace
  //    (UNC/device, relative, linked and outside entries are ignored).
  const rawPackageFolders = parsed["packageFolders"];
  if (!isRecord(rawPackageFolders)) return;
  const packageFolders: string[] = [];
  let ignoredFolders = 0;
  const folderKeys = Object.getOwnPropertyNames(rawPackageFolders)
    .sort()
    .filter((key) => !FORBIDDEN_JSON_KEYS.has(key) && Object.prototype.hasOwnProperty.call(rawPackageFolders, key));
  let inspectedKeys = 0;
  let tooDeepFolders = 0;
  for (const key of folderKeys)
  {
    if (packageFolders.length >= MAX_NUGET_PACKAGE_FOLDERS || probesExhausted(budget)) break;
    inspectedKeys += 1;
    const confined = confinePackageFolder(key, trustedRoots, budget);
    if (confined.kind === "too-deep")
    {
      tooDeepFolders += 1;
      continue;
    }
    if (confined.kind === "ignored")
    {
      if (!probesExhausted(budget)) ignoredFolders += 1;
      continue;
    }
    if (!packageFolders.includes(confined.real))
    {
      packageFolders.push(confined.real);
    }
  }
  if (ignoredFolders > 0) onIgnoredPackageFolders(ignoredFolders);
  if (tooDeepFolders > 0) onTooDeepPackageFolders(tooDeepFolders);
  if (packageFolders.length >= MAX_NUGET_PACKAGE_FOLDERS && inspectedKeys < folderKeys.length)
  {
    onSkippedPackageFolders(folderKeys.length - inspectedKeys);
  }
  if (packageFolders.length === 0) return;

  // 2) Map library keys -> safe relative package paths.
  const libraryPathByKey = new Map<string, readonly string[]>();
  const rawLibraries = parsed["libraries"];
  if (isRecord(rawLibraries))
  {
    for (const key of Object.getOwnPropertyNames(rawLibraries))
    {
      if (FORBIDDEN_JSON_KEYS.has(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(rawLibraries, key)) continue;
      const lib = rawLibraries[key];
      if (!isRecord(lib)) continue;
      if (lib["type"] !== undefined && lib["type"] !== "package") continue;
      const rawPath = lib["path"];
      if (typeof rawPath === "string")
      {
        const segments = validateSafeRelativeSegments(rawPath);
        if (segments !== null)
        {
          libraryPathByKey.set(key, segments);
        }
      }
    }
  }

  // 3) Extract compile-time DLL directories from the preferred TFM target.
  const rawTargets = parsed["targets"];
  if (!isRecord(rawTargets)) return;
  const targetKeys = Object.getOwnPropertyNames(rawTargets).filter(
    (key) => !FORBIDDEN_JSON_KEYS.has(key) && Object.prototype.hasOwnProperty.call(rawTargets, key),
  );
  const preferredTargetKey = selectPreferredTargetKey(targetKeys);
  if (preferredTargetKey === undefined) return;

  const targetPackages = rawTargets[preferredTargetKey];
  if (!isRecord(targetPackages)) return;

  const sortedPkgKeys = Object.getOwnPropertyNames(targetPackages)
    .filter((key) => !FORBIDDEN_JSON_KEYS.has(key) && Object.prototype.hasOwnProperty.call(targetPackages, key))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const pkgKey of sortedPkgKeys)
  {
    if (discovered.size >= MAX_NUGET_REFERENCE_DIRS || probesExhausted(budget)) break;
    const pkgInfo = targetPackages[pkgKey];
    if (!isRecord(pkgInfo)) continue;
    if (pkgInfo["type"] !== undefined && pkgInfo["type"] !== "package") continue;

    const compileObj = pkgInfo["compile"];
    if (!isRecord(compileObj)) continue;

    const libSegments =
      libraryPathByKey.get(pkgKey) ??
      validateSafeRelativeSegments(pkgKey.toLowerCase());
    if (libSegments === null) continue;

    const compileEntries = Object.getOwnPropertyNames(compileObj)
      .filter((k) => !FORBIDDEN_JSON_KEYS.has(k) && Object.prototype.hasOwnProperty.call(compileObj, k))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const compileKey of compileEntries)
    {
      if (discovered.size >= MAX_NUGET_REFERENCE_DIRS || probesExhausted(budget)) break;
      if (!compileKey.toLowerCase().endsWith(".dll")) continue;
      const compileSegments = validateSafeRelativeSegments(compileKey);
      if (compileSegments === null || compileSegments.length === 0) continue;

      const dllFileName = compileSegments[compileSegments.length - 1]!;
      const compileDirPosix = pathPosix.dirname(compileSegments.join("/"));
      const compileDirSegments =
        compileDirPosix === "." ? [] : compileDirPosix.split("/");
      const fullDirSegments = [...libSegments, ...compileDirSegments];

      for (const pkgFolder of packageFolders)
      {
        const resolvedDir = resolveNonSymlinkDirWithinBase(pkgFolder, fullDirSegments, budget);
        if (resolvedDir === null) continue;
        if (!spendProbes(budget, 1)) break;
        const dllPath = join(resolvedDir, dllFileName);
        let dllStat;
        try
        {
          dllStat = lstatSync(dllPath);
        }
        catch
        {
          continue;
        }
        if (dllStat.isSymbolicLink() || !dllStat.isFile()) continue;

        discovered.add(resolvedDir);
        break;
      }
    }
  }
}
