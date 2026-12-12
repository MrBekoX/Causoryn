/**
 * Strictly read-only, bounded, symlink-, junction-, UNC- and FIFO-safe reader
 * for Go workspace (`go.work`) files.
 *
 * Every disk read stays inside the canonical real path of `workspaceRoot`:
 * intermediate directories and the leaf are checked top-down with `lstatSync`
 * BEFORE opening, symlinks and junctions are never followed, `O_NOFOLLOW |
 * O_NONBLOCK | O_NOCTTY` are passed where supported, inode identity is verified
 * via `fstatSync`, and read bytes are strictly bounded.
 *
 * History isolation: when `buildInputs` is provided (even empty), disk is NEVER
 * consulted; only `go.work` entries present in `buildInputs` are returned.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { GoModuleFile } from "./types.js";

/** Maximum byte size of one `go.work` file read from disk or `buildInputs`. */
export const MAX_GO_WORK_BYTES = 256 * 1024;
/** Maximum candidate directories probed for `go.work` under `workspaceRoot`. */
const MAX_GO_WORK_DIRS = 1_000;
/** Maximum `go.work` files attached to one worker request. */
const MAX_GO_WORK_FILES = 64;
/** Worker-side hard cap on `moduleFiles` (`native/go-worker` `MaxFileCount`). */
const MAX_WORKER_MODULE_FILES = 5_000;
/** Maximum symlink hops allowed while verifying `workspaceRoot` ancestors. */
const MAX_LINK_HOPS = 32;

const UNC_OR_DEVICE_PREFIX = /^(?:\\\\|\/\/|\/\\|\\\/|\\\?\?\\)/;
const EXTENDED_LOCAL_DRIVE_PREFIX = /^(?:\\\\\?\\|\/\/\?\/|\\\?\?\\)(?=[A-Za-z]:[\\/])/;

function isUncOrDevicePath(raw: string): boolean {
  return raw.length >= 2 && UNC_OR_DEVICE_PREFIX.test(raw);
}

function isFullyQualifiedLocalPath(raw: string): boolean {
  if (raw.length === 0 || raw.includes("\0") || isUncOrDevicePath(raw)) {
    return false;
  }
  return process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(raw) : raw.startsWith("/");
}

function stripTrailingSeparators(p: string): string {
  let end = p.length;
  while (end > 1 && (p.charCodeAt(end - 1) === 47 || p.charCodeAt(end - 1) === 92)) {
    if (end === 3 && p.charCodeAt(1) === 58) break;
    end -= 1;
  }
  return end === p.length ? p : p.slice(0, end);
}

function comparablePath(p: string): string {
  const normalized = resolve(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isInsideRealDir(realParent: string, realCandidate: string): boolean {
  const parentCmp = comparablePath(realParent);
  const candidateCmp = comparablePath(realCandidate);
  const prefix = parentCmp.endsWith(sep) ? parentCmp : `${parentCmp}${sep}`;
  return candidateCmp === parentCmp || candidateCmp.startsWith(prefix);
}

/**
 * Walks an absolute local path top-down with `lstatSync` so any symlink pointing
 * to a UNC/device/NT path is rejected before `realpathSync` ever touches it.
 */
function walkLocalPath(absolute: string): string | null {
  if (!isFullyQualifiedLocalPath(absolute)) return null;
  let pending = resolve(absolute);
  let hops = 0;
  for (;;) {
    const root = parse(pending).root;
    if (root.length === 0 || isUncOrDevicePath(root)) return null;
    const segments = pending
      .slice(root.length)
      .split(sep)
      .filter((segment) => segment.length > 0);
    let current = root;
    let restartFrom: string | null = null;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      if (segment === undefined) return null;
      const next = join(current, segment);
      let stat;
      try {
        stat = lstatSync(next, { throwIfNoEntry: false });
      } catch {
        return null;
      }
      if (stat === undefined) return null;
      if (stat.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_LINK_HOPS) return null;
        let target: string;
        try {
          target = readlinkSync(next);
        } catch {
          return null;
        }
        const local = target.replace(EXTENDED_LOCAL_DRIVE_PREFIX, "");
        if (local.length === 0 || local.includes("\0") || isUncOrDevicePath(local)) {
          return null;
        }
        if (process.platform === "win32" && /^[A-Za-z]:(?![\\/])/.test(local)) {
          return null;
        }
        restartFrom = join(resolve(current, local), ...segments.slice(index + 1));
        break;
      }
      if (index < segments.length - 1 && !stat.isDirectory()) return null;
      current = next;
    }
    if (restartFrom === null) return current;
    pending = restartFrom;
  }
}

function resolveSafeRealRoot(rootDir: string): string | null {
  if (
    rootDir.length === 0 ||
    rootDir.includes("\0") ||
    isUncOrDevicePath(rootDir) ||
    !isAbsolute(rootDir)
  ) {
    return null;
  }
  const normalizedRoot = stripTrailingSeparators(rootDir);
  try {
    const rootStat = lstatSync(normalizedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    if (walkLocalPath(normalizedRoot) === null) return null;
    const realRoot = realpathSync(normalizedRoot);
    return isUncOrDevicePath(realRoot) ? null : realRoot;
  } catch {
    return null;
  }
}

/**
 * Verifies every path segment below `realBase` top-down with `lstatSync`: no
 * symlinks/junctions anywhere in the chain, directories for intermediates, and
 * a regular file at the leaf.
 */
function isLinkFreeFileBelow(realBase: string, candidate: string): boolean {
  if (candidate.includes("\0") || isUncOrDevicePath(candidate)) return false;
  const base = resolve(realBase);
  const rel = relative(base, resolve(candidate));
  if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return false;
  }
  let current = base;
  const segments = rel.split(sep);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined || segment.length === 0) return false;
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current, { throwIfNoEntry: false });
    } catch {
      return false;
    }
    if (stat === undefined || stat.isSymbolicLink()) return false;
    const isLast = index === segments.length - 1;
    if (!isLast && !stat.isDirectory()) return false;
    if (isLast && !stat.isFile()) return false;
  }
  return true;
}

/** Reads a regular file inside `realRoot` without following symlinks/junctions or blocking on FIFOs. */
export function readBoundedGoWorkNoFollow(
  filePath: string,
  realRoot: string,
  maxBytes: number = MAX_GO_WORK_BYTES,
): string | null {
  if (!isLinkFreeFileBelow(realRoot, filePath)) return null;
  let leafStat;
  try {
    leafStat = lstatSync(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) return null;
  if (leafStat.size > BigInt(maxBytes)) return null;

  let realFile: string;
  try {
    realFile = realpathSync(filePath);
  } catch {
    return null;
  }
  if (!isInsideRealDir(realRoot, realFile)) return null;

  const flags =
    (fsConstants.O_RDONLY ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0) |
    (fsConstants.O_NOCTTY ?? 0);
  let fd: number;
  try {
    fd = openSync(realFile, flags, 0o600);
  } catch {
    return null;
  }

  try {
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) return null;
    if (fdStat.size > BigInt(maxBytes)) return null;
    if (
      leafStat.ino !== 0n &&
      (fdStat.ino !== leafStat.ino || fdStat.dev !== leafStat.dev)
    ) {
      return null;
    }

    const buffer = Buffer.allocUnsafe(Math.min(Number(fdStat.size) + 1, maxBytes + 1));
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const bytesRead = readSync(fd, buffer, totalRead, buffer.length - totalRead, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > maxBytes) return null;
    return buffer.subarray(0, totalRead).toString("utf8");
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}

function isGoWorkRelativePath(relativePath: string): boolean {
  return relativePath === "go.work" || relativePath.endsWith("/go.work");
}

function ancestorDirs(paths: Iterable<string>): string[] {
  const dirs = new Set<string>([""]);
  for (const relPath of paths) {
    let slash = relPath.lastIndexOf("/");
    while (slash > 0) {
      const dir = relPath.slice(0, slash);
      if (dirs.has(dir)) break;
      dirs.add(dir);
      slash = dir.lastIndexOf("/");
    }
  }
  return [...dirs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_GO_WORK_DIRS);
}

export interface CollectGoWorkFilesInput {
  readonly workspaceRoot: string | undefined;
  readonly buildInputs: readonly GoModuleFile[] | undefined;
  readonly sourcePaths: readonly string[];
  readonly existingModulePaths: ReadonlySet<string>;
  readonly normalizePath: (raw: string) => string;
}

/**
 * Discovers `go.work` files for a Go analysis request:
 * - When `buildInputs !== undefined`, reads ONLY from `buildInputs` (never live disk).
 * - Otherwise, when `workspaceRoot !== undefined`, safely reads `go.work` from
 *   `workspaceRoot` and ancestor directories of analyzed sources/`go.mod` files.
 */
export function collectGoWorkFiles(input: CollectGoWorkFilesInput): GoModuleFile[] {
  const remaining = Math.max(0, MAX_WORKER_MODULE_FILES - input.existingModulePaths.size);
  const limit = Math.min(MAX_GO_WORK_FILES, remaining);
  if (limit === 0) return [];

  if (input.buildInputs !== undefined) {
    const collected: GoModuleFile[] = [];
    const seen = new Set<string>(input.existingModulePaths);
    for (const item of input.buildInputs) {
      const normalized = input.normalizePath(item.relativePath);
      if (!isGoWorkRelativePath(normalized) || seen.has(normalized)) continue;
      if (Buffer.byteLength(item.content, "utf8") > MAX_GO_WORK_BYTES) continue;
      seen.add(normalized);
      collected.push({ relativePath: normalized, content: item.content });
    }
    collected.sort((a, b) =>
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
    );
    return collected.slice(0, limit);
  }

  if (input.workspaceRoot === undefined) return [];
  const realRoot = resolveSafeRealRoot(input.workspaceRoot);
  if (realRoot === null) return [];

  const dirs = ancestorDirs([...input.sourcePaths, ...input.existingModulePaths]);
  const found: GoModuleFile[] = [];
  for (const dir of dirs) {
    if (found.length >= limit) break;
    const relPath = dir.length === 0 ? "go.work" : `${dir}/go.work`;
    if (input.existingModulePaths.has(relPath)) continue;
    const absPath =
      dir.length === 0 ? join(realRoot, "go.work") : join(realRoot, ...dir.split("/"), "go.work");
    const content = readBoundedGoWorkNoFollow(absPath, realRoot, MAX_GO_WORK_BYTES);
    if (content !== null) {
      found.push({ relativePath: relPath, content });
    }
  }
  found.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  return found;
}
