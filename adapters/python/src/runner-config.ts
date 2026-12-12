/**
 * The pytest / Python project configuration files of a workspace, for the
 * worker's test runner and source-root model (native/python-worker/PROTOCOL.md,
 * `runnerConfig`).
 *
 * Security & resource bounds (A-04 / PY-15, CWE-59, CWE-367):
 * - Top-down `lstat` ancestor verification below the canonical workspace root
 *   runs BEFORE any deeper lookup or `open()`, so a symlink or Windows junction
 *   (including one targeting a UNC/SMB share) is never followed or opened.
 * - `open()` uses `O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY` where defined
 *   so POSIX FIFOs never hang the host process and symlinks fail closed.
 * - Reads are chunk-bounded to `MAX_CONFIG_BYTES + 1` bytes per file and
 *   `MAX_CONFIG_TOTAL_BYTES` total across the request, with pre/post `lstat`
 *   `(dev, ino)` identity checks.
 * - Emitted `files` and `unreadable` arrays are strictly capped at the worker
 *   ceiling `MAX_CONFIG_FILES` (1,000) with an explicit truncation warning.
 */
import { Buffer } from "node:buffer";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { join, parse, resolve, sep } from "node:path";
import type { PythonBuildInputFile } from "./types.js";

const OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0) |
  (fsConstants.O_NOCTTY ?? 0);

const UNC_OR_DEVICE_PREFIX = /^(?:\\\\|\/\/|\/\\|\\\/|\\\?\?\\)/;
const EXTENDED_LOCAL_DRIVE_PREFIX = /^(?:\\\\\?\\|\/\/\?\/|\\\?\?\\)(?=[A-Za-z]:[\\/])/;
const MAX_ROOT_LINK_HOPS = 32;
const READ_CHUNK_BYTES = 64 * 1024;

/** The names pytest and Python packaging look for, in pytest precedence order. */
export const PYTEST_CONFIG_NAMES: readonly string[] = [
  "pytest.toml",
  ".pytest.toml",
  "pytest.ini",
  ".pytest.ini",
  "pyproject.toml",
  "tox.ini",
  "setup.cfg",
];

const PYTEST_CONFIG_NAME_SET = new Set<string>(PYTEST_CONFIG_NAMES);

export const MAX_CONFIG_BYTES = 1_000_000;
export const MAX_CONFIG_FILES = 1_000;
export const MAX_CONFIG_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_CONFIG_DIRECTORIES = 2_000;

export interface RunnerConfigRequest {
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly unreadable: readonly string[];
}

export interface RunnerConfigResult {
  readonly request: RunnerConfigRequest;
  readonly warnings: readonly string[];
}

function isUncOrDevicePath(raw: string): boolean {
  return raw.length >= 2 && UNC_OR_DEVICE_PREFIX.test(raw);
}

function isFullyQualifiedLocalPath(raw: string): boolean {
  if (raw.length === 0 || raw.includes("\0") || isUncOrDevicePath(raw)) return false;
  return process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(raw) : raw.startsWith("/");
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function directoriesOf(sourcePaths: readonly string[]): string[] {
  const directories = new Set<string>([""]);
  for (const sourcePath of sourcePaths) {
    const normalized = sourcePath.replace(/\\/g, "/");
    const segments = normalized.split("/");
    let valid = true;
    for (let end = 1; end < segments.length; end += 1) {
      const seg = segments[end - 1] ?? "";
      if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("\0")) {
        valid = false;
        break;
      }
      if (valid) directories.add(segments.slice(0, end).join("/"));
    }
  }

  const depth = (directory: string): number => (directory === "" ? 0 : directory.split("/").length);
  return [...directories].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Walks an absolute workspace root component-by-component with `lstat`/`readlink`
 * before calling `realpath`, rejecting UNC/device/drive-relative link targets.
 */
async function resolveSafeWorkspaceRoot(workspaceRoot: string): Promise<string | null> {
  if (!isFullyQualifiedLocalPath(workspaceRoot)) return null;
  let pending = resolve(workspaceRoot);
  let hops = 0;
  for (;;) {
    const root = parse(pending).root;
    if (root.length === 0 || isUncOrDevicePath(root)) return null;
    const segments = pending.slice(root.length).split(sep).filter((segment) => segment.length > 0);
    let current = root;
    let restartFrom: string | null = null;
    for (let index = 0; index < segments.length; index += 1) {
      const next = join(current, segments[index]!);
      let stat;
      try {
        stat = await lstat(next);
      } catch {
        return null;
      }
      if (stat.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_ROOT_LINK_HOPS) return null;
        let target: string;
        try {
          target = await readlink(next);
        } catch {
          return null;
        }
        const local = target.replace(EXTENDED_LOCAL_DRIVE_PREFIX, "");
        if (local.length === 0 || local.includes("\0") || isUncOrDevicePath(local)) return null;
        if (process.platform === "win32" && /^[A-Za-z]:(?![\\/])/.test(local)) return null;
        restartFrom = join(resolve(current, local), ...segments.slice(index + 1));
        break;
      }
      if (!stat.isDirectory()) return null;
      current = next;
    }
    if (restartFrom === null) break;
    pending = restartFrom;
  }
  try {
    const real = await realpath(pending);
    if (isUncOrDevicePath(real)) return null;
    const realStat = await lstat(real);
    return realStat.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

type DirState = "ok" | "missing" | "unsafe";

/**
 * Top-down `lstat` verification of every directory component below `realRoot`.
 * Memoised per relative directory so shared ancestors are inspected once.
 */
async function verifyDirectoryBelowRoot(
  realRoot: string,
  directory: string,
  cache: Map<string, DirState>,
): Promise<DirState> {
  if (directory === "") return "ok";
  const cached = cache.get(directory);
  if (cached !== undefined) return cached;

  const segments = directory.split("/");
  let currentRel = "";
  let currentAbs = realRoot;
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.includes("\0")) {
      cache.set(directory, "unsafe");
      return "unsafe";
    }
    currentRel = currentRel === "" ? segment : `${currentRel}/${segment}`;
    currentAbs = join(currentAbs, segment);
    const stepCached = cache.get(currentRel);
    if (stepCached !== undefined) {
      if (stepCached !== "ok") {
        cache.set(directory, stepCached);
        return stepCached;
      }
      continue;
    }
    try {
      const stat = await lstat(currentAbs);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        cache.set(currentRel, "unsafe");
        cache.set(directory, "unsafe");
        return "unsafe";
      }
      cache.set(currentRel, "ok");
    } catch (error) {
      const state: DirState = isMissing(error) ? "missing" : "unsafe";
      cache.set(currentRel, state);
      cache.set(directory, state);
      return state;
    }
  }

  cache.set(directory, "ok");
  return "ok";
}

type BoundedReadOutcome =
  | { readonly status: "ok"; readonly content: string; readonly bytes: number }
  | { readonly status: "missing" }
  | { readonly status: "unreadable" };

async function readBoundedConfigFile(
  absolute: string,
  decoder: TextDecoder,
): Promise<BoundedReadOutcome> {
  let preStat;
  try {
    preStat = await lstat(absolute, { bigint: true });
  } catch (error) {
    return isMissing(error) ? { status: "missing" } : { status: "unreadable" };
  }
  if (preStat.isSymbolicLink() || !preStat.isFile() || preStat.size > BigInt(MAX_CONFIG_BYTES)) {
    return { status: "unreadable" };
  }

  let handle;
  try {
    handle = await open(absolute, OPEN_FLAGS);
  } catch (error) {
    return isMissing(error) ? { status: "missing" } : { status: "unreadable" };
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    if (
      !fdStat.isFile() ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino ||
      fdStat.size > BigInt(MAX_CONFIG_BYTES)
    ) {
      return { status: "unreadable" };
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const readCap = MAX_CONFIG_BYTES + 1;
    while (totalRead < readCap) {
      const toRead = Math.min(READ_CHUNK_BYTES, readCap - totalRead);
      const buffer = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead));
      totalRead += bytesRead;
    }
    if (totalRead > MAX_CONFIG_BYTES) {
      return { status: "unreadable" };
    }

    const postStat = await lstat(absolute, { bigint: true });
    if (postStat.isSymbolicLink() || !postStat.isFile() || postStat.dev !== fdStat.dev || postStat.ino !== fdStat.ino) {
      return { status: "unreadable" };
    }

    const raw = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
    const content = decoder.decode(raw);
    return { status: "ok", content, bytes: totalRead };
  } catch {
    return { status: "unreadable" };
  } finally {
    await handle.close();
  }
}

function normalizeConfigPath(raw: string): string | null {
  const posix = raw.replace(/\\/g, "/");
  if (posix.startsWith("/") || /^[A-Za-z]:/.test(posix) || posix.includes("\0")) return null;
  for (const segment of posix.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") return null;
  }
  return posix;
}

/**
 * Builds `RunnerConfigResult` purely from in-memory `buildInputs` (history
 * commit analysis, A-06(1)): never accesses the working tree on disk.
 */
export function runnerConfigFromBuildInputs(
  buildInputs: readonly PythonBuildInputFile[],
  sourcePaths: readonly string[],
): RunnerConfigResult {
  const files: { path: string; content: string }[] = [];
  const unreadable: string[] = [];
  const warnings: string[] = [];
  const allowedDirs = new Set(directoriesOf(sourcePaths));

  const candidates = new Map<string, string>();
  for (const item of buildInputs) {
    const normalized = normalizeConfigPath(item.relativePath);
    if (normalized === null) continue;
    const slash = normalized.lastIndexOf("/");
    const dir = slash === -1 ? "" : normalized.slice(0, slash);
    const name = slash === -1 ? normalized : normalized.slice(slash + 1);
    if (!PYTEST_CONFIG_NAME_SET.has(name) || !allowedDirs.has(dir)) continue;
    if (!candidates.has(normalized)) {
      candidates.set(normalized, item.content);
    }
  }

  const depth = (p: string): number => (p.includes("/") ? p.split("/").length - 1 : 0);
  const sortedPaths = [...candidates.keys()].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));

  let totalBytes = 0;
  let truncatedByCount = false;
  let truncatedByBytes = false;
  for (const relativePath of sortedPaths) {
    const content = candidates.get(relativePath)!;
    const byteLength = Buffer.byteLength(content, "utf8");
    if (byteLength > MAX_CONFIG_BYTES) {
      if (unreadable.length < MAX_CONFIG_FILES) unreadable.push(relativePath);
      warnings.push(`pytest configuration file ${relativePath} exceeded ${MAX_CONFIG_BYTES} bytes; its tests are not certain`);
      continue;
    }
    if (files.length >= MAX_CONFIG_FILES) {
      truncatedByCount = true;
      break;
    }
    if (totalBytes + byteLength > MAX_CONFIG_TOTAL_BYTES) {
      truncatedByBytes = true;
      break;
    }
    files.push({ path: relativePath, content });
    totalBytes += byteLength;
  }

  if (truncatedByCount) {
    warnings.push(
      `pytest configuration file count exceeded the worker limit (${MAX_CONFIG_FILES}); remaining configuration files were omitted`,
    );
  }
  if (truncatedByBytes) {
    warnings.push(
      `pytest configuration total byte budget (${MAX_CONFIG_TOTAL_BYTES} bytes) was reached; remaining configuration files were omitted`,
    );
  }
  return { request: { files, unreadable }, warnings };
}

export async function readRunnerConfig(
  workspaceRoot: string | undefined,
  sourcePaths: readonly string[],
): Promise<RunnerConfigResult> {
  const files: { path: string; content: string }[] = [];
  const unreadable: string[] = [];
  const warnings: string[] = [];
  if (workspaceRoot === undefined) {
    return { request: { files, unreadable }, warnings };
  }

  const realRoot = await resolveSafeWorkspaceRoot(workspaceRoot);
  if (realRoot === null) {
    warnings.push("pytest configuration files were skipped: workspace root is not a safe local directory");
    return { request: { files, unreadable }, warnings };
  }

  let directories = directoriesOf(sourcePaths);
  if (directories.length > MAX_CONFIG_DIRECTORIES) {
    warnings.push(
      `pytest configuration files were searched in the first ${MAX_CONFIG_DIRECTORIES} of ${directories.length} directories`,
    );
    directories = directories.slice(0, MAX_CONFIG_DIRECTORIES);
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const dirCache = new Map<string, DirState>();
  let totalBytes = 0;
  let truncatedByCount = false;
  let truncatedByBytes = false;

  outer: for (const directory of directories) {
    const dirState = await verifyDirectoryBelowRoot(realRoot, directory, dirCache);
    if (dirState === "missing") continue;
    if (dirState === "unsafe") {
      warnings.push(
        `pytest configuration directory ${directory} traverses a symbolic link or junction and was skipped`,
      );
      continue;
    }

    const dirAbs = directory === "" ? realRoot : join(realRoot, ...directory.split("/"));
    let entriesSet: Set<string> | null = null;
    try {
      const names = await readdir(dirAbs);
      entriesSet = new Set(names);
    } catch (error) {
      if (isMissing(error)) continue;
      // Fall back to direct per-name lstat checks if readdir fails (e.g. restricted dir listing).
      entriesSet = null;
    }

    for (const name of PYTEST_CONFIG_NAMES) {
      if (entriesSet !== null && !entriesSet.has(name)) continue;
      const relativePath = directory === "" ? name : `${directory}/${name}`;
      const absolute = join(dirAbs, name);
      const outcome = await readBoundedConfigFile(absolute, decoder);
      if (outcome.status === "missing") continue;
      if (outcome.status === "unreadable") {
        if (unreadable.length < MAX_CONFIG_FILES) unreadable.push(relativePath);
        warnings.push(`pytest configuration file ${relativePath} could not be read; its tests are not certain`);
        continue;
      }
      if (files.length >= MAX_CONFIG_FILES) {
        truncatedByCount = true;
        break outer;
      }
      if (totalBytes + outcome.bytes > MAX_CONFIG_TOTAL_BYTES) {
        truncatedByBytes = true;
        break outer;
      }
      files.push({ path: relativePath, content: outcome.content });
      totalBytes += outcome.bytes;
    }
  }

  if (truncatedByCount) {
    warnings.push(
      `pytest configuration file count exceeded the worker limit (${MAX_CONFIG_FILES}); remaining configuration files were omitted`,
    );
  }
  if (truncatedByBytes) {
    warnings.push(
      `pytest configuration total byte budget (${MAX_CONFIG_TOTAL_BYTES} bytes) was reached; remaining configuration files were omitted`,
    );
  }

  return { request: { files, unreadable }, warnings };
}
