import { lstatSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import path from "node:path";

import { legacyMigrationTempPrefix } from "@causoryn/storage-sqlite";
import {
  describeLinkInspectionFailure,
  describeWindowsPathSegmentIssue,
  findWindowsUnsafePathSegment,
  inspectLinkTargets,
  isUncOrDevicePath,
  LINK_TARGET_INSPECTION_ENABLED,
} from "@causoryn/workspace";

import { CausorynConfigError, type CausorynServerConfig } from "../config.js";
import {
  assertWindowsDataPathsPrivate,
  assertWindowsDataPathsUnchanged,
  verifiedWindowsDataPathsOf,
  type VerifiedWindowsDataPaths,
  type WindowsDataPathTarget,
} from "../windows-data-acl.js";
import type { ContextOverrides } from "./types.js";

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function stripWin32DevicePrefix(value: string): string {
  if (process.platform !== "win32") return value;
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

/**
 * On Windows, before any database is opened: the declared `storage.dataDbPath`
 * and `wiki.dataDbPath` (their parent directories and the database and side
 * files that exist) are validated as everywhere (links, hard links, roots),
 * then their Windows ACLs are read in one PowerShell run; what
 * `buildWorkspaceAutoConfig` already verified for this configuration object is
 * not read again (windows-data-acl.ts). A declared path is the user's, so it
 * keeps the no-write rule, as `validateDataDbPath` applies on POSIX (owner and
 * no group/other write; nothing is narrowed).
 */
export function assertWindowsDataFilesPrivate(
  rawConfig: unknown,
  config: CausorynServerConfig,
  overrides: ContextOverrides,
): { readonly assertOpenedUnchanged: () => void; readonly verified: VerifiedWindowsDataPaths } | undefined {
  const declared: Array<["storage.dataDbPath" | "wiki.dataDbPath", string]> = [];
  if (overrides.repository === undefined && config.storage.dataDbPath !== undefined) {
    declared.push(["storage.dataDbPath", config.storage.dataDbPath]);
  }
  if (config.wiki.dataDbPath !== undefined) declared.push(["wiki.dataDbPath", config.wiki.dataDbPath]);
  if (declared.length === 0) return undefined;
  const targets: WindowsDataPathTarget[] = [];
  /** The directories and database files re-checked once the databases are open (not their side files). */
  const bound: string[] = [];
  for (const [fieldName, value] of declared) {
    const resolved = validateDataDbPath(fieldName, value, config.allowRoots);
    bound.push(path.dirname(resolved), resolved);
    targets.push({
      path: path.dirname(resolved),
      subject: `${fieldName} parent directory`,
      optional: false,
      rule: "no-write",
    });
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      targets.push({
        path: `${resolved}${suffix}`,
        subject: `${fieldName} target/side file`,
        optional: true,
        rule: "no-write",
      });
    }
  }
  const verified = assertWindowsDataPathsPrivate(targets, { preverified: verifiedWindowsDataPathsOf(rawConfig) });
  // After the databases are opened: the directory and the database file still name what was
  // verified (stat after open). The -wal / -shm / -journal side files are left out: SQLite of
  // another host may delete and recreate them meanwhile, inside that same verified directory.
  return {
    assertOpenedUnchanged: () => {
      assertWindowsDataPathsUnchanged(verified, bound, "a database file or its directory");
    },
    verified,
  };
}

/**
 * The legacy migration's temp file (`.<name>.migrating-…`, a sibling) that is
 * the same file as `artifactPath`, if any: a migration whose temp file could
 * not be removed leaves the database with that second hard link.
 */
function leftoverMigrationTempOf(artifactPath: string): string | undefined {
  const dir = path.dirname(artifactPath);
  const prefix = legacyMigrationTempPrefix(path.basename(artifactPath));
  try {
    const artifact = lstatSync(artifactPath, { bigint: true });
    for (const name of readdirSync(dir).sort()) {
      if (!name.startsWith(prefix)) continue;
      const candidate = path.join(dir, name);
      const st = lstatSync(candidate, { bigint: true });
      if (st.isFile() && st.dev === artifact.dev && st.ino === artifact.ino) return candidate;
    }
  } catch {
    // Only a hint for the refusal message.
  }
  return undefined;
}

/**
 * Why a data directory or database file is not trusted on POSIX (another
 * owner, or group/other write permission), or undefined. Without a uid
 * (Windows) nothing is checked here: the Windows ACLs are read by
 * `assertWindowsDataFilesPrivate`.
 */
function dataFileOwnershipProblem(stat: Stats): string | undefined {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid === undefined) return undefined;
  if (stat.uid !== uid) return `owned by uid ${String(stat.uid)}, not the server's uid ${String(uid)}`;
  if ((stat.mode & 0o022) !== 0) {
    return `writable by group or others (mode ${(stat.mode & 0o777).toString(8).padStart(3, "0")})`;
  }
  return undefined;
}

/**
 * Shared fail-closed security validator for `storage.dataDbPath` and
 * `wiki.dataDbPath`:
 * - must be an absolute path without NUL bytes or UNC/Win32 device prefixes,
 * - `allowRoots` must be non-empty,
 * - lexically outside every authorized root,
 * - parent directory must already exist as a directory on disk,
 * - realpath of parent directory (and of existing database/side files) must be
 *   strictly outside every `allowRoots` realpath,
 * - the database and its -wal/-shm/-journal side files must not be symbolic
 *   links or have a second hard link, and on POSIX they and the parent
 *   directory must be owned by the server's uid and not writable by group or
 *   others (on Windows their ACLs are checked by `assertWindowsDataFilesPrivate`).
 */
export function validateDataDbPath(
  fieldName: "storage.dataDbPath" | "wiki.dataDbPath",
  declared: string,
  allowRoots: readonly string[],
): string {
  // UNC / Win32 device declarations are rejected before any filesystem call
  // (resolving them on Windows would open an outbound SMB session).
  if (isUncOrDevicePath(declared)) {
    throw new CausorynConfigError([
      `${fieldName} must not be a UNC or Win32 device path (rejected before filesystem access): ${declared}`,
    ]);
  }
  const issues: string[] = [];
  if (!path.isAbsolute(declared)) {
    issues.push(`${fieldName} must be an absolute path: ${declared}`);
  }
  if (declared.includes("\0")) {
    issues.push(`${fieldName} must not contain a NUL byte`);
  }
  if (process.platform === "win32") {
    const finding = findWindowsUnsafePathSegment(declared);
    if (finding !== undefined) {
      issues.push(`${fieldName} is not usable: ${describeWindowsPathSegmentIssue(finding)}`);
    }
  }
  const declaredResolved = path.resolve(declared);
  const normalizeComparable = (value: string): string => {
    const stripped = stripWin32DevicePrefix(value);
    return process.platform === "win32" ? stripped.toLowerCase() : stripped;
  };
  const isSameOrInside = (targetComparable: string, rootComparable: string): boolean => {
    if (targetComparable === rootComparable) return true;
    const boundary = rootComparable.endsWith(path.sep)
      ? rootComparable
      : rootComparable + path.sep;
    return targetComparable.startsWith(boundary);
  };
  const declaredComparable = normalizeComparable(declaredResolved);
  for (const root of allowRoots) {
    const rootComparable = normalizeComparable(path.resolve(root));
    if (isSameOrInside(declaredComparable, rootComparable)) {
      issues.push(
        `${fieldName} must not be inside an authorized workspace root (writing to source files is forbidden): ${declared}`,
      );
      break;
    }
  }
  if (issues.length > 0) {
    throw new CausorynConfigError(issues);
  }
  if (allowRoots.length === 0) {
    throw new CausorynConfigError([
      `${fieldName} is declared but no workspace root is authorized (allowRoots is empty): ${declared}`,
    ]);
  }
  const parentDir = path.dirname(declaredResolved);
  const sqliteArtifacts = [
    declaredResolved,
    `${declaredResolved}-wal`,
    `${declaredResolved}-shm`,
    `${declaredResolved}-journal`,
  ];
  // Links on the way to the database (or a side file that is itself a link) whose
  // target is a UNC/device path are rejected from lstat/readlink alone, before the
  // stat/realpath calls below follow them.
  if (LINK_TARGET_INSPECTION_ENABLED) {
    for (const artifactPath of sqliteArtifacts) {
      const inspection = inspectLinkTargets(artifactPath);
      if (!inspection.ok) {
        throw new CausorynConfigError([
          `${fieldName} is not usable: ${describeLinkInspectionFailure(inspection)}`,
        ]);
      }
    }
  }
  let parentStat: Stats;
  try {
    parentStat = statSync(parentDir);
  } catch {
    throw new CausorynConfigError([
      `${fieldName} parent directory does not exist: ${parentDir} (declared directories must already exist on disk)`,
    ]);
  }
  if (!parentStat.isDirectory()) {
    throw new CausorynConfigError([
      `${fieldName} parent path is not a directory: ${parentDir}`,
    ]);
  }
  const parentProblem = dataFileOwnershipProblem(parentStat);
  if (parentProblem !== undefined) {
    throw new CausorynConfigError([
      `${fieldName} parent directory is ${parentProblem} (another local user could read or replace the database): ${parentDir}`,
    ]);
  }

  const realTargets: string[] = [];
  try {
    realTargets.push(realpathSync(parentDir));
  } catch (error) {
    throw new CausorynConfigError([
      `${fieldName} parent directory real path could not be resolved (refusing to continue): ${parentDir} — ${errorText(error)}`,
    ]);
  }
  // Defense against CWE-59: lstatSync and fail-closed realpathSync checks for
  // the primary SQLite database file and WAL/SHM/journal side files.
  for (const artifactPath of sqliteArtifacts) {
    let artifactLstat: Stats | undefined;
    try {
      artifactLstat = lstatSync(artifactPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw new CausorynConfigError([
          `${fieldName} target/side file status could not be verified: ${artifactPath} — ${errorText(error)}`,
        ]);
      }
    }
    if (artifactLstat !== undefined) {
      if (artifactLstat.isDirectory()) {
        throw new CausorynConfigError([
          `${fieldName} target/side path must not be a directory: ${artifactPath}`,
        ]);
      }
      // SQLite would follow a link and write the index into its target.
      if (artifactLstat.isSymbolicLink()) {
        throw new CausorynConfigError([
          `${fieldName} target/side file must not be a symbolic link (CWE-59): ${artifactPath}`,
        ]);
      }
      // A second name (hard link) elsewhere would reach the same index.
      if (artifactLstat.nlink > 1) {
        const leftover = leftoverMigrationTempOf(artifactPath);
        const hint =
          leftover === undefined
            ? ""
            : `; the other name is the leftover legacy-migration temp file ${leftover}: delete it and start again`;
        throw new CausorynConfigError([
          `${fieldName} target/side file has ${String(artifactLstat.nlink)} hard links (another path could read or replace the database; CWE-62): ${artifactPath}${hint}`,
        ]);
      }
      const artifactProblem = dataFileOwnershipProblem(artifactLstat);
      if (artifactProblem !== undefined) {
        throw new CausorynConfigError([
          `${fieldName} target/side file is ${artifactProblem} (another local user could read or replace the database): ${artifactPath}`,
        ]);
      }
      try {
        const realArtifact = realpathSync(artifactPath);
        realTargets.push(realArtifact);
        realTargets.push(realpathSync(path.dirname(realArtifact)));
      } catch (error) {
        throw new CausorynConfigError([
          `${fieldName} real path could not be resolved (dangling/broken symlink rejected): ${artifactPath} — ${errorText(error)}`,
        ]);
      }
    }
  }
  for (const root of allowRoots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(path.resolve(root));
    } catch (error) {
      throw new CausorynConfigError([
        `${fieldName} could not be verified: the allowRoot real path could not be resolved (refusing to continue): ${root} — ${errorText(error)}`,
      ]);
    }
    const realRootComparable = normalizeComparable(realRoot);
    for (const realTarget of realTargets) {
      const realTargetComparable = normalizeComparable(realTarget);
      if (isSameOrInside(realTargetComparable, realRootComparable)) {
        throw new CausorynConfigError([
          `${fieldName} real path is inside a workspace root (symlink escape rejected): ${declared}`,
        ]);
      }
    }
  }
  return declaredResolved;
}
