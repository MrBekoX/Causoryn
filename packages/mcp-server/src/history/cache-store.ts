import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

import { fingerprintWorkspaceRestoreState } from "../composition/index.js";
import type { ServiceDeps } from "../tools/shared/service-deps.js";
import { resolveHistoryCacheQuota } from "./budgets.js";
import {
  comparable,
  defaultGetuid,
  defaultPrivateProfileDirs,
  HISTORY_CACHE_FORMAT,
  HISTORY_CACHE_FORMAT_VERSION,
  HISTORY_DIR_NAME,
  historyCacheKey,
  historySourceIdentity,
  isSameOrInside,
  MAX_HISTORY_CACHE_ENTRY_BYTES,
  ownershipProblem,
  parseHistoryCacheEntry,
  readVerifiedCacheEntry,
  toHistoryCacheStat,
  windowsTrustProblem,
  type DirIdentity,
  type HistoryCacheEntry,
  type HistoryCacheFileSystem,
  type HistoryCacheStat,
} from "./cache-trust.js";
import {
  COMMIT_SHA_PATTERN,
  HISTORY_CACHE_MAX_BYTES_ENV,
  HISTORY_CACHE_MAX_ENTRIES_ENV,
  workerStatesOf,
  type CommitContentAnalysis,
  type HistoryCacheQuota,
} from "./types.js";

const HISTORY_ENTRY_FILE_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})-[0-9a-f]{16}\.json$/;
/** Temporary file of a store (`.<entry>.<pid>.<random>.tmp`). */
const HISTORY_TEMPORARY_FILE_PATTERN = /^\.(?:[0-9a-f]{40}|[0-9a-f]{64})-[0-9a-f]{16}\.json\.[0-9]+\.[0-9a-f]{16}\.tmp$/;
/** A temporary file older than this was left by a write that never finished. */
const ORPHANED_TEMPORARY_FILE_AGE_MS = 60 * 60 * 1000;

export interface HistoryCacheOptions {
  /** Retention; default resolveHistoryCacheQuota (environment over the defaults). */
  readonly quota?: HistoryCacheQuota;
  readonly fileSystem?: HistoryCacheFileSystem;
  /**
   * Digest of the working tree's restore state for the cache key, read at the
   * first lookup or store (before the first analysis); default
   * fingerprintWorkspaceRestoreState. A throw means the state is unknown: no
   * entry is read or written then.
   */
  readonly restoreFingerprint?: (canonicalRoot: string) => string;
}

/** A cache hit; `stale` marks an analysis the current toolchain could improve. */
export interface CachedCommitAnalysis {
  readonly analysis: CommitContentAnalysis;
  /**
   * True when the analysis ran without a worker that the latest published
   * index ran: analyze again when the budget allows, otherwise use it as is.
   */
  readonly stale: boolean;
}

export interface HistoryCache {
  /** Cached analysis of `commitSha`, or undefined (a corrupt entry is removed). */
  readonly lookup: (commitSha: string) => Promise<CachedCommitAnalysis | undefined>;
  /** Stores an analysis; returns false when it could not be written (logged). */
  readonly store: (commitSha: string, analysis: CommitContentAnalysis) => Promise<boolean>;
  /**
   * Why this cache reads and writes nothing in this call (the working tree's
   * restore state is unknown, so no entry could be keyed), or undefined.
   */
  readonly unavailableReason: () => string | undefined;
}

/**
 * History cache of this workspace, or null without a data root
 * (`storage.dataDbPath`): then commits are analyzed without caching.
 */
export function openHistoryCache(
  deps: ServiceDeps,
  workspaceId: string,
  canonicalRoot: string,
  options: HistoryCacheOptions = {},
): HistoryCache | null {
  const dataDbPath = deps.config.storage.dataDbPath;
  if (dataDbPath === undefined) return null;
  // Identity needs exact 64-bit file IDs: bigint stats, never doubles.
  const fileSystemLstat =
    options.fileSystem?.lstat ?? (async (target: string) => toHistoryCacheStat(await lstat(target, { bigint: true })));
  const fileSystemFstat =
    options.fileSystem?.fstat ?? (async (handle: FileHandle) => toHistoryCacheStat(await handle.stat({ bigint: true })));
  const getuid = options.fileSystem?.getuid ?? defaultGetuid;
  const platform = options.fileSystem?.platform ?? process.platform;
  const privateProfileDirs = options.fileSystem?.privateProfileDirs ?? defaultPrivateProfileDirs;
  const quota = options.quota ?? resolveHistoryCacheQuota(deps.logger);
  const dataDir = path.dirname(path.resolve(dataDbPath));
  const dir = path.join(dataDir, HISTORY_DIR_NAME);
  const sourceIdentity = historySourceIdentity(workspaceId, canonicalRoot);
  const restoreFingerprintOf = options.restoreFingerprint ?? fingerprintWorkspaceRestoreState;
  const fileFor = (commitSha: string, cacheKey: string): string => path.join(dir, `${commitSha}-${cacheKey}.json`);

  // One line per distinct problem and cache handle (a call looks up several points).
  const logged = new Set<string>();
  const logOnce = (message: string): void => {
    if (logged.has(message)) return;
    logged.add(message);
    deps.logger(message);
  };

  // The key covers the restore state; it is read once per handle, at the first use, so an
  // analysis is stored under the state it started in (a later restore changes the key).
  let memoizedKey: string | null | undefined;
  let unavailable: string | undefined;
  const currentCacheKey = (): string | undefined => {
    if (memoizedKey === undefined) {
      try {
        memoizedKey = historyCacheKey(deps, workspaceId, sourceIdentity, restoreFingerprintOf(canonicalRoot));
      } catch (error) {
        logOnce(
          `history: the restore state of the workspace could not be read, so the history cache is not used: ${error instanceof Error ? error.message : String(error)}`,
        );
        unavailable =
          "the working tree's restore state could not be read within its limits, so analyzed commits are not cached (see the server log)";
        memoizedKey = null;
      }
    }
    return memoizedKey ?? undefined;
  };

  /**
   * `target` must be a real directory (not a link) whose lexical and real
   * paths are outside every authorized workspace root. For the cache
   * directory itself (`trusted`) it must also be the `history` directory of
   * the real data directory and pass the POSIX owner and mode checks.
   * Returns the identity (device and inode) it checked, or undefined.
   */
  const usableDirIdentity = async (target: string, trusted: boolean): Promise<DirIdentity | undefined> => {
    try {
      const stat = await fileSystemLstat(target);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        logOnce(`history: the history cache path is a link or not a directory and is not used: ${target}`);
        return undefined;
      }
      const realTarget = await realpath(target);
      for (const root of [canonicalRoot, ...deps.config.allowRoots]) {
        const realRoot = await realpath(root).catch(() => path.resolve(root));
        if (isSameOrInside(realTarget, realRoot) || isSameOrInside(target, path.resolve(root))) {
          logOnce(`history: the history cache directory is inside a workspace root and is not used: ${target}`);
          return undefined;
        }
      }
      const identity: DirIdentity = { dev: stat.dev, ino: stat.ino };
      if (!trusted) return identity;
      const expected = path.join(await realpath(dataDir), HISTORY_DIR_NAME);
      if (comparable(realTarget) !== comparable(expected)) {
        logOnce(`history: the history cache directory does not resolve inside the data directory and is not used: ${target}`);
        return undefined;
      }
      if (platform === "win32") {
        const windowsProblem = await windowsTrustProblem(target, realTarget, privateProfileDirs(), fileSystemLstat);
        if (windowsProblem !== undefined) {
          logOnce(`history: the history cache directory is ${windowsProblem}; it is not trusted: ${target}`);
          return undefined;
        }
      }
      const problem = ownershipProblem(stat, getuid());
      if (problem !== undefined) {
        logOnce(`history: the history cache directory is ${problem} and is not trusted: ${target}`);
        return undefined;
      }
      return identity;
    } catch {
      return undefined;
    }
  };
  /** Trust check of the cache directory; its identity binds every later write, rename and unlink. */
  const verifyDir = (): Promise<DirIdentity | undefined> => usableDirIdentity(dir, true);

  /**
   * True when the cache directory is still the one `verified` describes: not
   * a link, a directory, same device and inode. Checked with lstat right
   * before each temporary file create, rename and unlink, so a directory
   * swapped for a link or another directory after its trust check is never
   * written through (the operations are path-based; this narrows the window
   * to the single file system call).
   */
  const dirUnchanged = async (verified: DirIdentity, operation: string): Promise<boolean> => {
    let current: HistoryCacheStat;
    try {
      current = await fileSystemLstat(dir);
    } catch {
      logOnce(`history: the history cache directory disappeared after its trust check; skipping ${operation}: ${dir}`);
      return false;
    }
    if (
      current.isSymbolicLink() ||
      !current.isDirectory() ||
      current.dev !== verified.dev ||
      current.ino !== verified.ino
    ) {
      logOnce(`history: the history cache directory changed after its trust check (a link or another directory); skipping ${operation}: ${dir}`);
      return false;
    }
    return true;
  };

  /** Worker run states of the latest published index (read once per cache handle). */
  let indexWorkerStates: Map<string, boolean> | undefined;
  const indexWorkers = (): Map<string, boolean> => {
    if (indexWorkerStates === undefined) {
      let fingerprint: string | undefined;
      try {
        fingerprint =
          typeof deps.repository.getLatestSnapshotMeta === "function"
            ? deps.repository.getLatestSnapshotMeta(workspaceId)?.analyzerFingerprint
            : deps.repository.getLatestPublished(workspaceId)?.snapshot.meta.analyzerFingerprint;
      } catch {
        fingerprint = undefined;
      }
      indexWorkerStates = fingerprint === undefined ? new Map() : workerStatesOf(fingerprint);
    }
    return indexWorkerStates;
  };

  /** Unlinks `file`; true when it is gone afterwards. Callers check the directory first. */
  const unlinkFile = async (file: string): Promise<boolean> => {
    try {
      await unlink(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return true;
      deps.logger(`history: could not remove ${file}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  /**
   * Removes `file` of the cache directory checked as `verified`; true when it
   * is gone afterwards. Nothing is removed once the directory has changed.
   */
  const remove = async (file: string, verified: DirIdentity): Promise<boolean> =>
    (await dirUnchanged(verified, "a removal")) && (await unlinkFile(file));

  /**
   * Evicts entries (every entry file of the directory, whatever its key),
   * oldest modification time first and ties by name, until at most
   * `maxEntries` entries and `maxTotalBytes` bytes remain; `keep` (the entry
   * just written) is never evicted. Temporary files older than an hour (a
   * write that never finished) are removed as well. Every removal requires
   * the directory to still be the one checked as `verified`.
   */
  const enforceQuota = async (keep: string, verified: DirIdentity): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    const entries: Array<{ readonly name: string; readonly size: number; readonly mtimeMs: number }> = [];
    for (const name of names) {
      const isEntry = HISTORY_ENTRY_FILE_PATTERN.test(name);
      if (!isEntry && !HISTORY_TEMPORARY_FILE_PATTERN.test(name)) continue;
      try {
        const stat = await fileSystemLstat(path.join(dir, name));
        if (!stat.isFile()) continue;
        if (isEntry) {
          entries.push({ name, size: stat.size, mtimeMs: stat.mtimeMs });
        } else if (Date.now() - stat.mtimeMs > ORPHANED_TEMPORARY_FILE_AGE_MS) {
          await remove(path.join(dir, name), verified);
        }
      } catch {
        // Gone in the meantime.
      }
    }
    let count = entries.length;
    let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    const withinQuota = (): boolean => count <= quota.maxEntries && totalBytes <= quota.maxTotalBytes;
    if (withinQuota()) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let evicted = 0;
    for (const entry of entries) {
      if (withinQuota()) break;
      if (entry.name === keep) continue;
      if (!(await dirUnchanged(verified, "eviction"))) break;
      if (await unlinkFile(path.join(dir, entry.name))) {
        count -= 1;
        totalBytes -= entry.size;
        evicted += 1;
      }
    }
    deps.logger(
      `history: evicted ${String(evicted)} history cache entr${evicted === 1 ? "y" : "ies"} (oldest first) to keep at most ${String(quota.maxEntries)} entries (${HISTORY_CACHE_MAX_ENTRIES_ENV}) and ${String(quota.maxTotalBytes)} bytes (${HISTORY_CACHE_MAX_BYTES_ENV})`,
    );
  };

  const lookup = async (commitSha: string): Promise<CachedCommitAnalysis | undefined> => {
    // The SHA becomes a file name: only canonical commit SHAs are looked up.
    if (!COMMIT_SHA_PATTERN.test(commitSha)) return undefined;
    const verified = await verifyDir();
    if (verified === undefined) return undefined;
    const cacheKey = currentCacheKey();
    if (cacheKey === undefined) return undefined;
    const file = fileFor(commitSha, cacheKey);
    let entryStat: HistoryCacheStat;
    try {
      entryStat = await fileSystemLstat(file);
    } catch {
      return undefined;
    }
    if (!entryStat.isFile()) {
      logOnce(`history: ignoring a history cache entry that is not a regular file: ${file}`);
      return undefined;
    }
    const problem = ownershipProblem(entryStat, getuid());
    if (problem !== undefined) {
      logOnce(`history: ignoring an untrusted history cache entry (${problem}): ${file}`);
      return undefined;
    }
    const read = await readVerifiedCacheEntry(file, entryStat, fileSystemFstat, getuid);
    if (read.status === "missing") return undefined;
    if (read.status === "untrusted") {
      logOnce(`history: ignoring an untrusted history cache entry (${read.problem}): ${file}`);
      return undefined;
    }
    if (read.status === "too-large") {
      deps.logger(`history: ignoring and removing an oversized history cache entry: ${file}`);
      await remove(file, verified);
      return undefined;
    }
    const parsed = parseHistoryCacheEntry(read.text, commitSha, cacheKey, sourceIdentity);
    if (typeof parsed === "string") {
      deps.logger(`history: ignoring and removing a corrupt or foreign history cache entry (${parsed}): ${file}`);
      await remove(file, verified);
      return undefined;
    }
    // An entry analyzed without a worker is stale once an index build ran that
    // worker; a fresh analysis (when the budget allows) then replaces it.
    const nowAvailable = parsed.degradedWorkers.filter((language) => indexWorkers().get(language) === true);
    if (nowAvailable.length > 0) {
      deps.logger(
        `history: the cached analysis of commit ${commitSha} ran without the ${nowAvailable.join(", ")} worker, which the current index ran; it is analyzed again when the budget allows`,
      );
      return { analysis: parsed, stale: true };
    }
    return { analysis: parsed, stale: false };
  };

  const store = async (commitSha: string, analysis: CommitContentAnalysis): Promise<boolean> => {
    // The SHA becomes a file name: anything but a canonical commit SHA is never written.
    if (!COMMIT_SHA_PATTERN.test(commitSha)) {
      deps.logger(`history: refusing to cache an entry for a value that is not a commit SHA: ${JSON.stringify(commitSha.slice(0, 80))}`);
      return false;
    }
    const cacheKey = currentCacheKey();
    if (cacheKey === undefined) return false;
    // The data directory is checked before anything is created in it.
    if ((await usableDirIdentity(dataDir, false)) === undefined) {
      deps.logger(`history: the data directory is not usable for the history cache: ${dataDir}`);
      return false;
    }
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
        deps.logger(`history: could not create ${dir}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    }
    const verified = await verifyDir();
    if (verified === undefined) {
      deps.logger(`history: the history cache directory is not usable: ${dir}`);
      return false;
    }
    const entry: HistoryCacheEntry = {
      format: HISTORY_CACHE_FORMAT,
      formatVersion: HISTORY_CACHE_FORMAT_VERSION,
      commitSha,
      cacheKey,
      sourceIdentity,
      state: analysis.state,
      fileCount: analysis.fileCount,
      skippedFiles: analysis.skippedFiles,
      degradedWorkers: analysis.degradedWorkers,
      buildInputNotes: analysis.buildInputNotes,
      contentSet: analysis.contentSet,
    };
    const json = JSON.stringify(entry);
    const entryBytes = Buffer.byteLength(json, "utf8");
    if (entryBytes > MAX_HISTORY_CACHE_ENTRY_BYTES || entryBytes > quota.maxTotalBytes) {
      deps.logger(
        `history: the analysis of commit ${commitSha} is too large to cache (${String(entryBytes)} bytes; ${HISTORY_CACHE_MAX_BYTES_ENV} is ${String(quota.maxTotalBytes)})`,
      );
      return false;
    }
    const file = fileFor(commitSha, cacheKey);
    const temporary = path.join(
      dir,
      `.${path.basename(file)}.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const writeFailed = async (error: unknown): Promise<false> => {
      await remove(temporary, verified);
      deps.logger(
        `history: could not write the history cache entry ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    };
    // The temporary file and the rename go into the directory the trust check saw, or nowhere.
    if (!(await dirUnchanged(verified, "the entry write"))) return false;
    try {
      await writeFile(temporary, json, { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) {
      return writeFailed(error);
    }
    // After a change the temporary file is left where it is: it is neither
    // renamed nor removed through the changed path.
    if (!(await dirUnchanged(verified, "the entry rename"))) return false;
    try {
      await rename(temporary, file);
    } catch (error) {
      return writeFailed(error);
    }
    await enforceQuota(path.basename(file), verified);
    return true;
  };

  return { lookup, store, unavailableReason: () => unavailable };
}
