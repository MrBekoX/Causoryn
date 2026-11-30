import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import Database from "better-sqlite3";

import { createPrivateDatabaseFile, hardenSqliteConnection, SCHEMA_VERSION } from "./schema.js";

/**
 * One-time migration from the legacy per-client workspace databases
 * (`graph-<client>.sqlite`, used up to v0.2.4) into the shared
 * `graph.sqlite` (Task 1.7).
 *
 * - Runs only when the target does not exist yet.
 * - Candidates are regular files (never symlinks) in the target's directory
 *   whose name matches `graph-<client>.sqlite`. Each is opened READ-ONLY and
 *   must pass `PRAGMA quick_check` and have `1 <= user_version <= SCHEMA_VERSION`.
 * - The newest valid candidate (max mtime of the file and its `-wal`) is
 *   copied with better-sqlite3's online `backup()` into a temp file next to
 *   the target, then published atomically without clobbering: `link()` (fails
 *   with EEXIST if another process won the race) or, where hard links are not
 *   supported, `rename()` when the target is still absent.
 * - Legacy files are left in place (doctor lists them). Schema migrations run
 *   later, when `SqliteGraphRepository` opens the new target.
 */

/** Legacy per-client DB name: `graph-${client.toLowerCase()}.sqlite`. */
export const LEGACY_WORKSPACE_DB_PATTERN = /^graph-[a-z0-9][a-z0-9._-]{0,63}\.sqlite$/;

export interface LegacyDbCandidateReport {
  readonly path: string;
  readonly valid: boolean;
  readonly reason?: string;
  readonly userVersion?: number;
  readonly mtimeMs?: number;
}

export type LegacyMigrationResult =
  | {
      readonly migrated: true;
      readonly source: string;
      readonly target: string;
      readonly sourceSchemaVersion: number;
      readonly candidates: readonly LegacyDbCandidateReport[];
    }
  | {
      readonly migrated: false;
      readonly reason:
        | "target-exists"
        | "no-legacy-files"
        | "no-valid-legacy-file"
        | "lost-race";
      readonly target: string;
      readonly candidates: readonly LegacyDbCandidateReport[];
    };

/** Lists legacy `graph-<client>.sqlite` files in `dataDir` (sorted by name). */
export function listLegacyWorkspaceDatabases(dataDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dataDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => LEGACY_WORKSPACE_DB_PATTERN.test(name))
    .sort()
    .map((name) => path.join(dataDir, name));
}

function mtimeOf(filePath: string): number {
  let newest = statSync(filePath).mtimeMs;
  const walPath = `${filePath}-wal`;
  try {
    newest = Math.max(newest, statSync(walPath).mtimeMs);
  } catch {
    // No WAL side file.
  }
  return newest;
}

function inspectCandidate(filePath: string): LegacyDbCandidateReport {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { path: filePath, valid: false, reason: "not a regular file" };
    }
  } catch (error) {
    return { path: filePath, valid: false, reason: `stat failed: ${errorText(error)}` };
  }
  let db: Database.Database | undefined;
  try {
    db = new Database(filePath, { readonly: true, fileMustExist: true });
    hardenSqliteConnection(db);
    const version = db.pragma("user_version", { simple: true });
    if (typeof version !== "number" || !Number.isInteger(version)) {
      return { path: filePath, valid: false, reason: "unreadable user_version" };
    }
    if (version < 1) {
      return { path: filePath, valid: false, reason: "not a Causoryn database (user_version 0)", userVersion: version };
    }
    if (version > SCHEMA_VERSION) {
      return {
        path: filePath,
        valid: false,
        reason: `schema v${String(version)} is newer than supported v${String(SCHEMA_VERSION)}`,
        userVersion: version,
      };
    }
    const check = db.pragma("quick_check", { simple: true });
    if (check !== "ok") {
      return { path: filePath, valid: false, reason: `quick_check failed: ${String(check)}`, userVersion: version };
    }
    return { path: filePath, valid: true, userVersion: version, mtimeMs: mtimeOf(filePath) };
  } catch (error) {
    return { path: filePath, valid: false, reason: `open failed: ${errorText(error)}` };
  } finally {
    db?.close();
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoOf(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Prefix of the migration's temp file next to the target
 * (`.<target name>.migrating-<pid>-<uuid>`); the server names such a file
 * when it refuses a database that has a second hard link.
 */
export function legacyMigrationTempPrefix(targetFileName: string): string {
  return `.${targetFileName}.migrating-`;
}

export interface LeftoverMigrationTempCleanup {
  /** The temp files removed (each was a second hard link of the target). */
  readonly removed: readonly string[];
  /** Those that could not be removed, with the error code. */
  readonly failed: ReadonlyArray<{ readonly path: string; readonly code: string }>;
}

/**
 * Removes the temp files (`.<target name>.migrating-…`) a legacy migration
 * left next to `targetPath` that are the same file as it (same device and
 * inode, regular files, not links): a migration whose temp file could not be
 * removed (on Windows a sharing lock holds every name of the file, so the
 * target usually could not be withdrawn either) leaves the target with that
 * second hard link, which the server refuses. Any other entry is left alone;
 * a removal that fails is reported, not thrown (the hard-link refusal then
 * names the file). Call it only for a directory whose privacy the caller
 * verified (Causoryn's own workspace directory), before the database is
 * opened.
 */
export function removeLeftoverMigrationTemps(
  targetPath: string,
  options: { readonly removeFile?: ((filePath: string) => void) | undefined } = {},
): LeftoverMigrationTempCleanup {
  const removeFile = options.removeFile ?? ((filePath: string): void => unlinkSync(filePath));
  const target = path.resolve(targetPath);
  const removed: string[] = [];
  const failed: Array<{ readonly path: string; readonly code: string }> = [];
  let targetStat;
  let names: string[];
  try {
    targetStat = lstatSync(target, { bigint: true });
    if (!targetStat.isFile() || targetStat.nlink < 2n) return { removed, failed };
    names = readdirSync(path.dirname(target));
  } catch {
    return { removed, failed };
  }
  const prefix = legacyMigrationTempPrefix(path.basename(target));
  for (const name of names.sort()) {
    if (!name.startsWith(prefix)) continue;
    const candidate = path.join(path.dirname(target), name);
    try {
      const st = lstatSync(candidate, { bigint: true });
      if (!st.isFile() || st.dev !== targetStat.dev || st.ino !== targetStat.ino) continue;
    } catch {
      continue;
    }
    try {
      removeFile(candidate);
      removed.push(candidate);
    } catch (error) {
      failed.push({ path: candidate, code: errorCodeText(error) });
    }
  }
  return { removed, failed };
}

export interface LegacyMigrationOptions {
  /** Removes one file; a missing file is fine (default: rmSync with force). Injectable for tests. */
  readonly removeFile?: ((filePath: string) => void) | undefined;
  /** Delay before the second removal attempt, doubled for each later one (default 50 ms). */
  readonly retryDelayMs?: number | undefined;
}

/** Removal attempts of the temp file (and of a withdrawn target): EBUSY / EPERM from a scanner holding the file pass. */
const REMOVE_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 50;

const removeFileDefault = (filePath: string): void => {
  rmSync(filePath, { force: true });
};

/** Removes `filePath`, retrying with a doubling delay; returns the last error when every attempt failed. */
async function removeWithRetries(
  filePath: string,
  removeFile: (filePath: string) => void,
  retryDelayMs: number,
): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 0; attempt < REMOVE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await delay(retryDelayMs * 2 ** (attempt - 1));
    try {
      removeFile(filePath);
      return undefined;
    } catch (error) {
      lastError = error ?? new Error("unknown error");
    }
  }
  return lastError;
}

function errorCodeText(error: unknown): string {
  return errnoOf(error) ?? errorText(error);
}

/**
 * Migrates the newest valid legacy per-client DB into `targetPath` once.
 * Never throws for an invalid/absent legacy file; I/O failures while
 * publishing the copy propagate after the temp file is removed.
 *
 * The copy is published as a hard link of the temp file, which is removed
 * right after (with retries). If it cannot be removed, the target would keep
 * a second hard link, which the server refuses (CWE-62), and the migration
 * would never run again because the target exists: the target is withdrawn
 * instead (with retries) and an error is thrown, so this start continues
 * with a fresh database. If the target cannot be withdrawn either, the error
 * names the temp file to delete.
 */
export async function migrateLegacyWorkspaceDatabase(
  targetPath: string,
  options: LegacyMigrationOptions = {},
): Promise<LegacyMigrationResult> {
  const removeFile = options.removeFile ?? removeFileDefault;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const target = path.resolve(targetPath);
  if (existsSync(target)) {
    return { migrated: false, reason: "target-exists", target, candidates: [] };
  }
  const dataDir = path.dirname(target);
  const files = listLegacyWorkspaceDatabases(dataDir);
  if (files.length === 0) {
    return { migrated: false, reason: "no-legacy-files", target, candidates: [] };
  }
  const candidates = files.map(inspectCandidate);
  const valid = candidates
    .filter((candidate) => candidate.valid)
    .sort((a, b) => {
      const byTime = (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
      return byTime !== 0 ? byTime : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
  const chosen = valid[0];
  if (chosen === undefined) {
    return { migrated: false, reason: "no-valid-legacy-file", target, candidates };
  }

  const tempPath = path.join(
    dataDir,
    `${legacyMigrationTempPrefix(path.basename(target))}${String(process.pid)}-${randomUUID()}`,
  );
  const source = new Database(chosen.path, { readonly: true, fileMustExist: true });
  try {
    hardenSqliteConnection(source);
    // The copy (and therefore the published target) is owner-only (0o600).
    createPrivateDatabaseFile(tempPath);
    await source.backup(tempPath);
  } catch (error) {
    await removeWithRetries(tempPath, removeFile, retryDelayMs);
    throw error;
  } finally {
    source.close();
  }

  let published: boolean;
  /** The target is a hard link of the temp file until the temp file is removed. */
  let linked = false;
  try {
    if (existsSync(target)) {
      published = false;
    } else {
      try {
        linkSync(tempPath, target);
        linked = true;
        published = true;
      } catch (error) {
        const code = errnoOf(error);
        if (code === "EEXIST" || existsSync(target)) {
          published = false;
        } else {
          // Filesystems without hard links: rename, still refusing to clobber.
          renameSync(tempPath, target);
          published = true;
        }
      }
    }
  } catch (error) {
    await removeWithRetries(tempPath, removeFile, retryDelayMs);
    throw error;
  }

  const tempError = await removeWithRetries(tempPath, removeFile, retryDelayMs);
  if (tempError !== undefined) {
    const reason = `the migration temp file ${tempPath} could not be removed (${errorCodeText(tempError)})`;
    if (!linked) throw new Error(`${reason}; delete it`);
    const targetError = await removeWithRetries(target, removeFile, retryDelayMs);
    if (targetError === undefined) {
      throw new Error(
        `${reason}; the migrated ${path.basename(target)} was withdrawn so that it does not keep a second hard link; delete the temp file`,
      );
    }
    throw new Error(
      `${reason} and it is a second hard link of ${target}, which the server refuses; delete ${tempPath} before the next start`,
    );
  }

  if (!published) {
    return { migrated: false, reason: "lost-race", target, candidates };
  }
  return {
    migrated: true,
    source: chosen.path,
    target,
    sourceSchemaVersion: chosen.userVersion ?? 0,
    candidates,
  };
}
