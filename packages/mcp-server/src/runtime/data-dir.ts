import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  LEGACY_WORKSPACE_DB_PATTERN,
  migrateLegacyWorkspaceDatabase,
  readSqliteUserVersion,
  removeLeftoverMigrationTemps,
  SCHEMA_VERSION as STORAGE_SCHEMA_VERSION,
  type LegacyMigrationOptions,
} from "@causoryn/storage-sqlite";
import {
  describeWindowsPathSegmentIssue,
  findWindowsUnsafePathSegment,
  isUncOrDevicePath,
} from "@causoryn/workspace";

import { CausorynConfigError, type CausorynServerConfig } from "../config.js";
import {
  assertWindowsDataPathsPrivate,
  assertWindowsDataPathsUnchanged,
  verifiedWindowsDataPathsOf,
  WindowsDataDirCreateError,
  type VerifiedWindowsDataPaths,
  type WindowsDataPathTarget,
} from "../windows-data-acl.js";
import {
  assertDataDirAncestorsSafe,
  assertNotSymlinkDirectory,
  assertStrictlyOutsideWorkspaceRoots,
  DataDirUnusableError,
  ensurePrivateDataDirectory,
  missingPathPrefixes,
  serverUid,
} from "./data-dir-security.js";
import { isSameComparablePath, stripWin32DevicePrefix } from "./path-utils.js";

/** Where a base data directory candidate came from. */
export type DataDirSource = "--data-dir" | "home" | "ZCODE_PLUGIN_DATA";

export interface DataDirCandidate {
  readonly dir: string;
  readonly source: DataDirSource;
}

export interface DataDirCandidates {
  /** The base data directory every host resolves the same way. */
  readonly primary: DataDirCandidate;
  /** Used only when `primary` cannot hold the workspace data directory. */
  readonly fallback?: DataDirCandidate;
}

export interface BaseDataDirOptions {
  readonly dataDir?: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** Validates `ZCODE_PLUGIN_DATA` when set (fail-closed even when unused). */
function readZcodePluginDataDir(env: NodeJS.ProcessEnv): string | undefined {
  const zcodeDataDir = env["ZCODE_PLUGIN_DATA"]?.trim();
  if (zcodeDataDir === undefined || zcodeDataDir.length === 0) {
    return undefined;
  }
  if (zcodeDataDir.includes("\0")) {
    throw new CausorynConfigError(["ZCODE_PLUGIN_DATA must not contain a NUL byte"]);
  }
  if (isUncOrDevicePath(zcodeDataDir)) {
    throw new CausorynConfigError([
      `ZCODE_PLUGIN_DATA must not be a UNC or Win32 device path: ${zcodeDataDir}`,
    ]);
  }
  if (!path.isAbsolute(zcodeDataDir)) {
    throw new CausorynConfigError([
      `ZCODE_PLUGIN_DATA must be an absolute path: ${zcodeDataDir}`,
    ]);
  }
  return path.resolve(zcodeDataDir);
}

/**
 * Resolves the base data directory candidates. Precedence: `--data-dir`
 * (explicit; no fallback) > `~/.causoryn`. `~/.causoryn` is the base for
 * every host, so Claude Code, Codex, Antigravity and ZCode share one
 * `workspaces/<slug>-<hash12>/graph.sqlite` per workspace. `ZCODE_PLUGIN_DATA`
 * (the ZCode plugin's persistent data directory) is only a fallback for when
 * `~/.causoryn` cannot be created or written; nothing documents a ZCode
 * restriction on writing to `~/.causoryn` (the plugin's MCP server is an
 * ordinary user process).
 */
export function resolveDataDirCandidates(options: BaseDataDirOptions): DataDirCandidates {
  const explicitDataDir = options.dataDir?.trim();
  if (explicitDataDir !== undefined && explicitDataDir.length > 0) {
    if (explicitDataDir.includes("\0")) {
      throw new CausorynConfigError(["--data-dir must not contain a NUL byte"]);
    }
    if (isUncOrDevicePath(explicitDataDir)) {
      throw new CausorynConfigError([
        `--data-dir must not be a UNC or Win32 device path: ${explicitDataDir}`,
      ]);
    }
    if (!path.isAbsolute(explicitDataDir)) {
      throw new CausorynConfigError([`--data-dir must be an absolute path: ${explicitDataDir}`]);
    }
    return { primary: { dir: path.resolve(explicitDataDir), source: "--data-dir" } };
  }

  const env = options.env ?? process.env;
  const zcodeDataDir = readZcodePluginDataDir(env);
  const homeDir = options.homeDir ?? os.homedir();
  if (isUncOrDevicePath(homeDir)) {
    if (zcodeDataDir !== undefined) {
      return { primary: { dir: zcodeDataDir, source: "ZCODE_PLUGIN_DATA" } };
    }
    throw new CausorynConfigError([
      `homeDir must not be a UNC or Win32 device path: ${homeDir}`,
    ]);
  }
  const homeDataDir = path.resolve(homeDir, ".causoryn");
  return {
    primary: { dir: homeDataDir, source: "home" },
    ...(zcodeDataDir !== undefined && !isSameComparablePath(zcodeDataDir, homeDataDir)
      ? { fallback: { dir: zcodeDataDir, source: "ZCODE_PLUGIN_DATA" as const } }
      : {}),
  };
}

/** The primary base data directory (`--data-dir` > `~/.causoryn`). */
export function resolveBaseDataDir(options: BaseDataDirOptions): string {
  return resolveDataDirCandidates(options).primary.dir;
}

function isSlugTrimChar(code: number): boolean {
  return code === 46 /* '.' */ || code === 95 /* '_' */ || code === 45 /* '-' */;
}

function trimSlugEdges(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isSlugTrimChar(value.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isSlugTrimChar(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return value.slice(start, end);
}

export function deriveWorkspaceSlug(canonicalRoot: string): string {
  const base = path.basename(canonicalRoot).toLowerCase();
  const normalized = base.replace(/[^a-z0-9._-]+/g, "-");
  const cleaned = trimSlugEdges(normalized).slice(0, 48);
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") {
    return "workspace";
  }
  return cleaned;
}

/** Shared per-workspace database file used by every MCP host client. */
export const SHARED_WORKSPACE_DB_FILE = "graph.sqlite";

/**
 * Version-specific fallback database file name. Used when the shared
 * `graph.sqlite` was stamped by a NEWER schema than this build supports, so
 * two different schema versions never write the same file.
 */
export function versionedWorkspaceDbFileName(
  schemaVersion: number = STORAGE_SCHEMA_VERSION,
): string {
  return `graph.schema-${String(schemaVersion)}.sqlite`;
}

/**
 * Picks the database file inside an (already validated) workspace data dir:
 * the shared `graph.sqlite`, unless its `user_version` is newer than this
 * build's schema, in which case `graph.schema-<N>.sqlite` (N = this build's
 * schema version) is used and one stderr warning is logged. The probe opens
 * the file read-only and never creates, migrates or writes it.
 */
export function selectWorkspaceDbPath(
  workspaceDataDir: string,
  logger: (message: string) => void = (message) => {
    console.error(message);
  },
): string {
  const shared = path.join(workspaceDataDir, SHARED_WORKSPACE_DB_FILE);
  try {
    const st = lstatSync(shared);
    if (!st.isFile()) {
      // Symlinks / non-files are rejected later by validateDataDbPath.
      return shared;
    }
  } catch {
    return shared;
  }
  let version: number | undefined;
  try {
    version = readSqliteUserVersion(shared);
  } catch {
    // Unreadable/corrupt: keep the shared path; opening it fails loudly later.
    return shared;
  }
  if (version !== undefined && version > STORAGE_SCHEMA_VERSION) {
    const fallback = path.join(workspaceDataDir, versionedWorkspaceDbFileName());
    logger(
      `[causoryn] ${shared} uses schema v${String(version)}, newer than this Causoryn build supports (v${String(STORAGE_SCHEMA_VERSION)}); using ${fallback} instead so different schema versions never write the same file`,
    );
    return fallback;
  }
  return shared;
}

/** What a start finds after a failed legacy migration, for its log line. */
function describeDatabaseAfterFailedMigration(dbPath: string): string {
  let st: Stats;
  try {
    st = lstatSync(dbPath);
  } catch {
    return `starting with a fresh ${SHARED_WORKSPACE_DB_FILE}`;
  }
  if (st.isFile() && st.nlink > 1) {
    return `${SHARED_WORKSPACE_DB_FILE} keeps a second hard link (that temp file), which the server refuses: this start stops, and the next start removes the temp file when ${SHARED_WORKSPACE_DB_FILE} is in Causoryn's own workspace directory and no other program holds it (otherwise delete it)`;
  }
  return `continuing with the existing ${SHARED_WORKSPACE_DB_FILE}`;
}

/**
 * One-time migration of legacy per-client databases (`graph-<client>.sqlite`,
 * used up to v0.2.4) into the shared `graph.sqlite` before any connection is
 * opened. Only applies when the configured storage DB is the shared file and
 * it does not exist yet. Never throws: failures are logged and startup
 * continues with a fresh shared database. Legacy files are left in place.
 */
export async function prepareWorkspaceDatabase(
  config: CausorynServerConfig,
  options: {
    readonly logger?: (message: string) => void;
    /** Passed to the migration (its file remover and retry delay; injectable for tests). */
    readonly migration?: LegacyMigrationOptions | undefined;
  } = {},
): Promise<void> {
  const log =
    options.logger ??
    ((message: string): void => {
      console.error(message);
    });
  const dbPath = config.storage.dataDbPath;
  if (dbPath === undefined || path.basename(dbPath) !== SHARED_WORKSPACE_DB_FILE) {
    return;
  }
  try {
    // Windows: the workspace directory must still be the one whose ACL was checked
    // (identity only; nothing else may write it) before the migration reads it.
    const verified = verifiedWindowsDataPathsOf(config);
    if (verified !== undefined) {
      assertWindowsDataPathsUnchanged(verified, [path.dirname(dbPath)], "the workspace data directory");
    }
    const result = await migrateLegacyWorkspaceDatabase(dbPath, options.migration);
    if (result.migrated) {
      log(
        `[causoryn] migrated legacy database ${path.basename(result.source)} (schema v${String(result.sourceSchemaVersion)}) into ${result.target}; legacy files were left in place`,
      );
    } else if (result.reason === "no-valid-legacy-file") {
      const rejected = result.candidates
        .map((candidate) => `${path.basename(candidate.path)}: ${candidate.reason ?? "invalid"}`)
        .join("; ");
      log(
        `[causoryn] legacy per-client databases found but none could be migrated (${rejected}); starting with a fresh ${SHARED_WORKSPACE_DB_FILE}`,
      );
    }
  } catch (error) {
    log(
      `[causoryn] legacy database migration failed: ${error instanceof Error ? error.message : String(error)}; ${describeDatabaseAfterFailedMigration(dbPath)}`,
    );
  }
}

export interface PreparedWorkspaceDataDir {
  readonly exportsDir: string;
  readonly dbPath: string;
  /** Windows: the paths whose ACL was verified (createCausorynContext does not read them again). */
  readonly verifiedWindowsPaths?: VerifiedWindowsDataPaths;
}

/**
 * The legacy per-client database names (`graph-<client>.sqlite`) present in
 * `workspaceDataDir`, also when only a side file of one is left, sorted.
 */
function legacyWorkspaceDatabaseNames(workspaceDataDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(workspaceDataDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    throw new CausorynConfigError([`the workspace data directory could not be listed: ${workspaceDataDir} (${code})`]);
  }
  const databases = new Set<string>();
  for (const name of names) {
    const database = name.replace(/-(?:wal|shm|journal)$/, "");
    if (LEGACY_WORKSPACE_DB_PATTERN.test(database)) databases.add(database);
  }
  return [...databases].sort();
}

/**
 * Runs the single Windows ACL check and missing-directory creation pass for an
 * automatic data directory: checks the base, `workspaces`, workspace directory,
 * `exports`, and existing shared/versioned/legacy database and side files before
 * any database is read or opened. A creation failure throws
 * `DataDirUnusableError` so callers may fall back to another base.
 */
function assertWindowsWorkspaceDataDirPrivate(
  dirs: {
    readonly base: string;
    /** `workspaces`, the workspace directory and `exports`, top down. */
    readonly owned: readonly string[];
    /** The directories that do not exist yet (the base, missing parents of it and of `exports`), top down. */
    readonly missing: readonly string[];
  },
  workspaceDataDir: string,
): VerifiedWindowsDataPaths {
  const same = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b);
  const toCreate = new Set(dirs.missing.map((dir) => path.resolve(dir)));
  const ownedDir = (dir: string, subject: string): WindowsDataPathTarget => ({
    path: dir,
    subject,
    optional: false,
    rule: "owner-only",
    narrow: true,
    ...(toCreate.has(path.resolve(dir)) ? { create: true } : {}),
  });
  const ownedSet = new Set(dirs.owned.map((dir) => path.resolve(dir)));
  const forBase = dirs.missing.filter((dir) => !ownedSet.has(path.resolve(dir)));
  const baseMissing = toCreate.has(path.resolve(dirs.base));
  const targets: WindowsDataPathTarget[] = [];
  const top = dirs.missing[0];
  if (baseMissing && top !== undefined) {
    targets.push({
      path: path.dirname(top),
      subject: "the folder the data directory is created in",
      optional: false,
      rule: "parent",
    });
  }
  for (const dir of forBase) {
    targets.push(ownedDir(dir, same(dir, dirs.base) ? "the data directory" : "a directory created for the data directory"));
  }
  if (!baseMissing) targets.push({ path: dirs.base, subject: "the data directory", optional: false, rule: "no-write" });
  for (const dir of dirs.owned) targets.push(ownedDir(dir, "the data directory"));
  if (!toCreate.has(path.resolve(workspaceDataDir))) {
    const databases: Array<[string, string]> = [
      [path.join(workspaceDataDir, SHARED_WORKSPACE_DB_FILE), "the workspace database file"],
      [path.join(workspaceDataDir, versionedWorkspaceDbFileName()), "the workspace database file"],
      ...legacyWorkspaceDatabaseNames(workspaceDataDir).map((name): [string, string] => [
        path.join(workspaceDataDir, name),
        "the legacy per-client database file",
      ]),
    ];
    for (const [database, subject] of databases) {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        targets.push({ path: `${database}${suffix}`, subject, optional: true, rule: "owner-only" });
      }
    }
  }
  try {
    return assertWindowsDataPathsPrivate(targets);
  } catch (error) {
    if (error instanceof WindowsDataDirCreateError) throw new DataDirUnusableError(error.reason, error.reason);
    throw error;
  }
}

/**
 * Validates and creates `<baseDataDir>/workspaces/<workspaceDirName>` and its
 * `exports/` directory, then picks the database file. Every path is checked
 * to lie outside the authorized roots and to contain no symlinked component
 * BEFORE anything is created (CWE-59), and re-checked by real path afterwards
 * (TOCTOU). A base that cannot be created or written throws
 * `DataDirUnusableError`; security violations throw `CausorynConfigError`.
 */
export function prepareWorkspaceDataDir(
  baseDataDir: string,
  workspaceDirName: string,
  effectiveRoots: readonly string[],
  canonicalRoots: readonly string[],
  logger: ((message: string) => void) | undefined,
): PreparedWorkspaceDataDir {
  const workspacesDir = path.join(baseDataDir, "workspaces");
  const workspaceDataDir = path.join(workspacesDir, workspaceDirName);
  const exportsDir = path.join(workspaceDataDir, "exports");
  // Single shared workspace SQLite database across all MCP host clients;
  // the host client id is preserved strictly as a diagnostic/host label.
  const sharedDbPath = path.join(workspaceDataDir, SHARED_WORKSPACE_DB_FILE);

  // Windows: a component that ends with a dot or a space (or names a device or
  // a stream) is refused before anything is created: Node creates such a name
  // as it is, while Win32 name normalization (and so any other tool) reaches
  // another entry under it.
  if (process.platform === "win32") {
    const finding = findWindowsUnsafePathSegment(baseDataDir);
    if (finding !== undefined) {
      throw new CausorynConfigError([
        `the data directory is not usable on Windows: ${describeWindowsPathSegmentIssue(finding)}: ${baseDataDir}`,
      ]);
    }
  }

  // Verify before creating anything that both lexical and real ancestor paths
  // stay outside workspace roots and no ancestor is a symbolic or dangling link.
  assertStrictlyOutsideWorkspaceRoots(
    [baseDataDir, workspacesDir, workspaceDataDir, exportsDir, sharedDbPath],
    effectiveRoots,
    canonicalRoots,
  );
  assertNotSymlinkDirectory(baseDataDir);
  assertNotSymlinkDirectory(workspacesDir);
  assertNotSymlinkDirectory(workspaceDataDir);
  assertNotSymlinkDirectory(exportsDir);
  assertDataDirAncestorsSafe(exportsDir, effectiveRoots, canonicalRoots);

  // Create or reuse top down, verifying each directory before creating inside it.
  const owned = [workspacesDir, workspaceDataDir, exportsDir];
  // Where the process has a uid (POSIX), Node creates and chmods them below. A
  // Windows process has none: there the ACL run creates the missing ones.
  const createInAclRun = process.platform === "win32" && serverUid() === undefined;
  const checkedBeforeCreation = createInAclRun
    ? assertWindowsWorkspaceDataDirPrivate(
        { base: baseDataDir, owned, missing: missingPathPrefixes(exportsDir) },
        workspaceDataDir,
      )
    : undefined;
  ensurePrivateDataDirectory(baseDataDir, "user-supplied", { recursive: true, writable: false });
  ensurePrivateDataDirectory(workspacesDir, "owner-only", { recursive: false, writable: false });
  ensurePrivateDataDirectory(workspaceDataDir, "owner-only", { recursive: false, writable: true });
  ensurePrivateDataDirectory(exportsDir, "owner-only", { recursive: false, writable: true });
  const verifiedWindowsPaths =
    checkedBeforeCreation ??
    (process.platform === "win32"
      ? assertWindowsWorkspaceDataDirPrivate({ base: baseDataDir, owned, missing: [] }, workspaceDataDir)
      : undefined);

  // Post-creation realpath validation (TOCTOU defense).
  const realWorkspaceDataDir = stripWin32DevicePrefix(realpathSync(workspaceDataDir));
  const realExportsDir = stripWin32DevicePrefix(realpathSync(exportsDir));
  assertStrictlyOutsideWorkspaceRoots(
    [realWorkspaceDataDir, realExportsDir],
    effectiveRoots,
    canonicalRoots,
  );

  // A legacy migration whose temp file could not be removed leaves graph.sqlite
  // with that second hard link, which the server refuses on every start. In this
  // verified, private workspace directory such a temp file is Causoryn's own leftover.
  const log =
    logger ??
    ((message: string): void => {
      console.error(message);
    });
  const cleanup = removeLeftoverMigrationTemps(sharedDbPath);
  for (const removed of cleanup.removed) {
    log(`[causoryn] removed the leftover legacy-migration temp file ${removed} (a second hard link of ${SHARED_WORKSPACE_DB_FILE})`);
  }
  for (const failed of cleanup.failed) {
    log(
      `[causoryn] the leftover legacy-migration temp file ${failed.path} could not be removed (${failed.code}); ${SHARED_WORKSPACE_DB_FILE} keeps a second hard link, which the server refuses: close the program that holds it, or delete the file`,
    );
  }

  // Schema forward guard: never share a file with a newer schema version;
  // fall back to graph.schema-<N>.sqlite instead.
  const dbPath = selectWorkspaceDbPath(workspaceDataDir, logger);
  return {
    exportsDir,
    dbPath,
    ...(verifiedWindowsPaths === undefined ? {} : { verifiedWindowsPaths }),
  };
}
