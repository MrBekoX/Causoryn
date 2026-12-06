import { constants as fsConstants, type BigIntStats } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { BUILD_INPUT_NOTE_PREFIX, canonicalJson, sha256Hex, utf8Encode, type JsonValue } from "@causoryn/domain";
import { describeManifestShapeError, type CompareContentSet } from "@causoryn/graph";
import {
  ANALYZER_FINGERPRINT_SCHEMA_VERSION,
  INDEXING_VERSION,
  MAX_BUILD_INPUT_NOTE_CHARS,
  MAX_BUILD_INPUT_NOTES,
} from "@causoryn/indexing";
import { isUncOrDevicePath } from "@causoryn/workspace";

import type { ServiceDeps } from "../tools/shared/service-deps.js";
import { SERVER_VERSION } from "../version.js";
import { WORKER_LANGUAGES, type CommitContentAnalysis } from "./types.js";

export const HISTORY_CACHE_FORMAT = "causoryn-history-commit-analysis";
/**
 * 2: entries carry `sourceIdentity`; the key covers the workspace root.
 * 3: entries carry `buildInputNotes`; the key covers the restore state of the
 * working tree (an analysis reads project files from the commit and uses the
 * restore outputs only where they match it).
 */
export const HISTORY_CACHE_FORMAT_VERSION = 3;
export const HISTORY_DIR_NAME = "history";
/** Upper bound for one cache entry (read and write). */
export const MAX_HISTORY_CACHE_ENTRY_BYTES = 256 * 1024 * 1024;

/** Read-only open that refuses a final symlink and never blocks on a FIFO (POSIX flags). */
const ENTRY_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const ENTRY_READ_CHUNK_BYTES = 64 * 1024;
/** Permission bits for group and others write. */
const GROUP_OR_OTHER_WRITE = 0o022;

export interface HistoryCacheEntry {
  readonly format: typeof HISTORY_CACHE_FORMAT;
  readonly formatVersion: typeof HISTORY_CACHE_FORMAT_VERSION;
  readonly commitSha: string;
  readonly cacheKey: string;
  /** The workspace the commit was analyzed in (historySourceIdentity). */
  readonly sourceIdentity: string;
  readonly state: "ready" | "partial";
  readonly fileCount: number;
  readonly skippedFiles: number;
  readonly degradedWorkers: readonly string[];
  readonly buildInputNotes: readonly string[];
  readonly contentSet: CompareContentSet;
}

/**
 * What the cache needs to know about a file system entry (a subset of
 * fs.Stats). The identity (`dev`, `ino`) is a bigint: a 64-bit NTFS file ID
 * does not survive a double, so adjacent IDs would compare equal.
 */
export interface HistoryCacheStat {
  readonly uid: number;
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly dev: bigint;
  readonly ino: bigint;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Device and inode of the cache directory as its trust check saw it. */
export interface DirIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** The cache's view of a bigint stat: exact identity, the other fields as numbers. */
export function toHistoryCacheStat(stat: BigIntStats): HistoryCacheStat {
  return {
    uid: Number(stat.uid),
    mode: Number(stat.mode),
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1e6,
    dev: stat.dev,
    ino: stat.ino,
    isFile: () => stat.isFile(),
    isDirectory: () => stat.isDirectory(),
    isSymbolicLink: () => stat.isSymbolicLink(),
  };
}

/** File system view of the cache (injectable, e.g. to emulate POSIX owners on Windows). */
export interface HistoryCacheFileSystem {
  /** The server's uid; undefined where there is none (Windows): owner and mode are not checked. */
  readonly getuid?: () => number | undefined;
  /** Platform whose trust rules apply (default process.platform). */
  readonly platform?: NodeJS.Platform;
  /**
   * Windows: the per-user directories whose default ACL is private to the
   * server's user (default: the profile, os.homedir(), and %LOCALAPPDATA%).
   */
  readonly privateProfileDirs?: () => readonly string[];
  /** lstat (never follows a final link). */
  readonly lstat?: (target: string) => Promise<HistoryCacheStat>;
  /** Stat of an opened entry (`target` is the path it was opened by). */
  readonly fstat?: (handle: FileHandle, target: string) => Promise<HistoryCacheStat>;
}

export type CacheEntryReadResult =
  | { readonly status: "ok"; readonly text: string }
  | { readonly status: "missing" }
  | { readonly status: "untrusted"; readonly problem: string }
  | { readonly status: "too-large" };

export function comparable(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function isSameOrInside(target: string, root: string): boolean {
  const relative = path.relative(comparable(root), comparable(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Identity of the analyzed source: the workspace id and its canonical root.
 * Recorded in every entry and part of the key, so an entry is only used for
 * the repository it was analyzed from.
 */
export function historySourceIdentity(workspaceId: string, canonicalRoot: string): string {
  const input: JsonValue = {
    format: HISTORY_CACHE_FORMAT,
    workspaceId,
    root: comparable(path.resolve(canonicalRoot)),
  };
  return sha256Hex(utf8Encode(canonicalJson(input)));
}

/**
 * Cache key: versions, analyzer fingerprint schema, source identity, the rules
 * that shape the inventory and the restore state of the working tree (the
 * NuGet restore outputs a C# analysis may use; see fingerprintRestoreOutputs).
 */
export function historyCacheKey(
  deps: ServiceDeps,
  workspaceId: string,
  sourceIdentity: string,
  restoreFingerprint: string,
): string {
  const policy = deps.policy.config;
  const input: JsonValue = {
    format: HISTORY_CACHE_FORMAT,
    formatVersion: HISTORY_CACHE_FORMAT_VERSION,
    causorynVersion: SERVER_VERSION,
    indexingVersion: INDEXING_VERSION,
    analyzerFingerprintSchema: ANALYZER_FINGERPRINT_SCHEMA_VERSION,
    workspaceId,
    sourceIdentity,
    restoreFingerprint,
    maxFiles: deps.config.index.maxFiles,
    ignore: [...policy.ignore],
    extraIgnore: [...policy.extraIgnore],
    ...(policy.gitignoreIgnoreCase ? { gitignoreIgnoreCase: true } : {}),
    binaryExtensions: [...policy.binaryExtensions],
    extensionFilterMode: policy.extensionFilterMode,
    allowedExtensions: [...policy.allowedExtensions],
    maxFileBytes: policy.maxFileBytes,
  };
  return sha256Hex(utf8Encode(canonicalJson(input))).slice(0, 16);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Validated cache entry, or a description of what is wrong with it. */
export function parseHistoryCacheEntry(
  text: string,
  commitSha: string,
  cacheKey: string,
  sourceIdentity: string,
): CommitContentAnalysis | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "not valid JSON";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "not a JSON object";
  }
  const entry = parsed as Record<string, unknown>;
  if (entry.format !== HISTORY_CACHE_FORMAT || entry.formatVersion !== HISTORY_CACHE_FORMAT_VERSION) {
    return "unknown format";
  }
  if (entry.commitSha !== commitSha || entry.cacheKey !== cacheKey) {
    return "commit or cache key mismatch";
  }
  if (entry.sourceIdentity !== sourceIdentity) {
    return "source identity mismatch: not analyzed from this workspace root";
  }
  if (entry.state !== "ready" && entry.state !== "partial") return "invalid state";
  if (!isNonNegativeInteger(entry.fileCount) || !isNonNegativeInteger(entry.skippedFiles)) {
    return "invalid file counts";
  }
  const degradedWorkers = entry.degradedWorkers;
  if (
    !Array.isArray(degradedWorkers) ||
    !degradedWorkers.every((language) => typeof language === "string" && WORKER_LANGUAGES.has(language))
  ) {
    return "invalid degraded worker list";
  }
  const buildInputNotes = entry.buildInputNotes;
  if (
    !Array.isArray(buildInputNotes) ||
    buildInputNotes.length > MAX_BUILD_INPUT_NOTES ||
    !buildInputNotes.every(
      (note) =>
        typeof note === "string" && note.startsWith(BUILD_INPUT_NOTE_PREFIX) && note.length <= MAX_BUILD_INPUT_NOTE_CHARS,
    )
  ) {
    return "invalid build input notes";
  }
  const shapeError = describeManifestShapeError(entry.contentSet);
  if (shapeError !== null) return `invalid content set: ${shapeError}`;
  return {
    contentSet: entry.contentSet as CompareContentSet,
    state: entry.state,
    fileCount: entry.fileCount,
    skippedFiles: entry.skippedFiles,
    degradedWorkers: degradedWorkers as string[],
    buildInputNotes: buildInputNotes as string[],
  };
}

export function defaultGetuid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/** The user's profile and %LOCALAPPDATA% (absolute, never a UNC/device path). */
export function defaultPrivateProfileDirs(): readonly string[] {
  const candidates = [os.homedir(), process.env["LOCALAPPDATA"] ?? ""];
  return candidates.filter((dir) => dir.trim().length > 0 && path.isAbsolute(dir) && !isUncOrDevicePath(dir));
}

/** Every prefix of an absolute path below its root, shortest first. */
function pathPrefixes(target: string): string[] {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  const prefixes: string[] = [];
  let current = root;
  for (const segment of resolved.slice(root.length).split(/[\\/]/)) {
    if (segment.length === 0) continue;
    current = path.join(current, segment);
    prefixes.push(current);
  }
  return prefixes;
}

/**
 * Why a cache directory is not trusted on Windows, or undefined. Node cannot
 * read a DACL without native code and the server never spawns icacls, so
 * ownership cannot be checked there. The cache is trusted only inside a
 * per-user directory whose default ACL grants access to the user (and
 * SYSTEM/Administrators) alone: its native real path must lie inside one of
 * them, and no component of the path it is used by may be a link or junction
 * (one could be retargeted after the check), except the private directory
 * itself or a directory above it (a relocated profile). Anywhere else, such as
 * a --data-dir in a new folder at a drive root (which inherits write access
 * for every authenticated user), every commit is analyzed fresh instead.
 */
export async function windowsTrustProblem(
  target: string,
  realTarget: string,
  privateDirs: readonly string[],
  lstatFn: (target: string) => Promise<HistoryCacheStat>,
): Promise<string | undefined> {
  const lexicalPrivate = privateDirs.map((dir) => path.resolve(dir));
  for (const prefix of pathPrefixes(target)) {
    const stat = await lstatFn(prefix);
    if (!stat.isSymbolicLink()) continue;
    if (lexicalPrivate.some((dir) => isSameOrInside(dir, prefix))) continue;
    return `reached through a link or junction (${prefix}); Windows ACLs are not inspected, so only a path of real directories inside the user's profile is trusted`;
  }
  for (const dir of lexicalPrivate) {
    const realPrivate = await realpath(dir).catch(() => undefined);
    if (realPrivate !== undefined && isSameOrInside(realTarget, realPrivate)) return undefined;
  }
  return "outside the user's profile; Windows ACLs are not inspected, so only a data root inside the profile (the default ~/.causoryn) is trusted and every commit is analyzed fresh";
}

/**
 * Why a cache directory or entry is not trusted on POSIX (another owner, or
 * group/other write permission), or undefined. Without a uid (Windows)
 * nothing is checked.
 */
export function ownershipProblem(stat: HistoryCacheStat, uid: number | undefined): string | undefined {
  if (uid === undefined) return undefined;
  if (stat.uid !== uid) return `owned by uid ${String(stat.uid)}, not the server's uid ${String(uid)}`;
  if ((stat.mode & GROUP_OR_OTHER_WRITE) !== 0) {
    return `writable by group or others (mode ${(stat.mode & 0o777).toString(8).padStart(3, "0")})`;
  }
  return undefined;
}

/**
 * Reads an entry through one descriptor: the opened file must be the one
 * `checked` describes (same device and inode, so a link or a swapped file
 * is refused) and pass the owner and mode checks itself, so a swap of the
 * entry or of a directory above it after the path checks is never read.
 */
export async function readVerifiedCacheEntry(
  file: string,
  checked: HistoryCacheStat,
  fstatFn: (handle: FileHandle, target: string) => Promise<HistoryCacheStat>,
  getuid: () => number | undefined,
): Promise<CacheEntryReadResult> {
  let handle: FileHandle;
  try {
    handle = await open(file, ENTRY_OPEN_FLAGS);
  } catch {
    return { status: "missing" };
  }
  try {
    const opened = await fstatFn(handle, file);
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) {
      return { status: "untrusted", problem: "the opened file is not the checked entry" };
    }
    const problem = ownershipProblem(opened, getuid());
    if (problem !== undefined) return { status: "untrusted", problem };
    if (opened.size > MAX_HISTORY_CACHE_ENTRY_BYTES) return { status: "too-large" };
    const limit = MAX_HISTORY_CACHE_ENTRY_BYTES + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < limit) {
      const buffer = Buffer.allocUnsafe(Math.min(ENTRY_READ_CHUNK_BYTES, limit - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > MAX_HISTORY_CACHE_ENTRY_BYTES) return { status: "too-large" };
    return { status: "ok", text: Buffer.concat(chunks, total).toString("utf8") };
  } catch {
    return { status: "missing" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
