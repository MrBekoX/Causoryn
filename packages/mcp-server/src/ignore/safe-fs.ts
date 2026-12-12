import { Buffer } from "node:buffer";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readlinkSync,
  readSync,
  realpathSync,
  type Dir,
  type Dirent,
} from "node:fs";
import path from "node:path";

import type { DiscoveryBudget } from "./budget.js";

const IS_WIN = process.platform === "win32";

/**
 * O_NOFOLLOW refuses a final-component symlink, O_NONBLOCK keeps open(2) on a
 * FIFO swapped in after the lstat from waiting for a writer, O_NOCTTY keeps a
 * terminal from becoming the controlling tty. All three are POSIX-only
 * (undefined on Windows).
 */
const OPEN_READ_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY |
  (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
  (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0) |
  (typeof fsConstants.O_NOCTTY === "number" ? fsConstants.O_NOCTTY : 0);

/** Linux procfs directory of this process's open descriptors. */
const PROC_SELF_FD = "/proc/self/fd";

export interface WalkQueueItem {
  readonly absDir: string;
  readonly relPosix: string;
  readonly depth: number;
}

export function stripWin32DevicePrefix(p: string): string {
  if (!IS_WIN) return p;
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

function comparablePath(p: string): string {
  const stripped = stripWin32DevicePrefix(p);
  return IS_WIN ? stripped.toLowerCase() : stripped;
}

export function comparableToken(token: string): string {
  return IS_WIN ? token.toLowerCase() : token;
}

export function isStrictlyInside(canonicalRoot: string, target: string): boolean {
  const rootCmp = comparablePath(canonicalRoot);
  const targetCmp = comparablePath(target);
  const boundary = rootCmp.endsWith(path.sep) ? rootCmp : rootCmp + path.sep;
  return targetCmp.startsWith(boundary);
}

export function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isGitignoreFileName(name: string): boolean {
  return IS_WIN ? name.toLowerCase() === ".gitignore" : name === ".gitignore";
}

/**
 * Verifies that a directory segment contains no glob injection characters
 * (`*`, `?`) or path escape / control characters (`..`, `/`, `\`, `\0`)
 * before embedding it into a scoped ignore rule or `<dir>/bin/**` pattern.
 */
export function isSafeIgnoreDirSegment(name: string): boolean {
  if (name.length === 0 || name === "." || name === "..") {
    return false;
  }
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i];
    if (ch === "*" || ch === "?" || ch === "\0" || ch === "/" || ch === "\\") {
      return false;
    }
  }
  return true;
}

export function isSafeRelativeDirPosix(dirPosix: string): boolean {
  if (dirPosix === "") return true;
  return dirPosix.split("/").every((seg) => isSafeIgnoreDirSegment(seg));
}

export function isRegularNonSymlinkDirectory(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

export function isVerifiedChildDirectory(absDir: string, canonicalRoot: string): boolean {
  if (!isRegularNonSymlinkDirectory(absDir)) {
    return false;
  }
  try {
    const realDir = stripWin32DevicePrefix(realpathSync(absDir));
    return isStrictlyInside(canonicalRoot, realDir);
  } catch {
    return false;
  }
}

export function isRegularNonSymlinkFile(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/**
 * Linux only: whether the opened descriptor is somewhere other than the
 * canonical path that was just verified. The kernel's own path of the
 * descriptor (readlink of `/proc/self/fd/<fd>`) cannot be spoofed by a
 * directory that is toggled between a link and a real directory around the
 * realpath call, which defeats every path-based check (lstat and open then both
 * see the outside file, realpath the inside one). A readlink failure while
 * procfs is mounted counts as a mismatch, and a file deleted after the open
 * reads back with a suffix, so it mismatches too. Without a descriptor path
 * (macOS, Windows) or without procfs the path-based checks decide alone.
 */
function descriptorIsElsewhere(fd: number, expectedPath: string): boolean {
  if (process.platform !== "linux") return false;
  try {
    return readlinkSync(`${PROC_SELF_FD}/${String(fd)}`) !== expectedPath;
  } catch {
    return isRegularNonSymlinkDirectory(PROC_SELF_FD);
  }
}

/**
 * Reads a single regular (non-symlink) file contained strictly inside
 * `canonicalRoot` using `O_NOFOLLOW` and `(dev, ino)` verification, bounded
 * to `maxBytes`. Returns `null` without throwing when any check fails.
 * `encoding`: `latin1` keeps one character per byte (for git config).
 *
 * The size bound is enforced on the descriptor: the read stops at
 * `maxBytes + 1` bytes whatever the earlier lstat said. Node has no
 * openat/O_RESOLVE_BENEATH, so open(2) itself still resolves whatever the path
 * names at that instant. On Linux with procfs the descriptor's own path is
 * compared with the verified canonical path, so a file outside the root is
 * never returned even to an attacker who toggles a directory between a link and
 * a real directory. Elsewhere the path-based checks reject a swap that
 * persists across the open (a final component or a directory replaced), but not
 * a toggle timed to win every check.
 */
export function readSafeRegularFileText(
  filePath: string,
  canonicalRoot: string,
  maxBytes: number,
  encoding: BufferEncoding = "utf8",
): string | null {
  try {
    // bigint stats: a 64-bit NTFS file ID does not survive a double.
    const st = lstatSync(filePath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
      return null;
    }
    const realFile = stripWin32DevicePrefix(realpathSync(filePath));
    if (!isStrictlyInside(canonicalRoot, realFile)) {
      return null;
    }

    const fd = openSync(filePath, OPEN_READ_NOFOLLOW_FLAGS);
    try {
      const fdStat = fstatSync(fd, { bigint: true });
      if (!fdStat.isFile() || fdStat.size > maxBytes) {
        return null;
      }
      if (st.ino !== 0n && (fdStat.dev !== st.dev || fdStat.ino !== st.ino)) {
        return null;
      }
      if (descriptorIsElsewhere(fd, realFile)) {
        return null;
      }
      const buf = Buffer.allocUnsafe(maxBytes + 1);
      let totalRead = 0;
      while (totalRead <= maxBytes) {
        const chunk = readSync(fd, buf, totalRead, maxBytes + 1 - totalRead, totalRead);
        if (chunk === 0) break;
        totalRead += chunk;
      }
      if (totalRead > maxBytes) {
        return null;
      }
      return buf.subarray(0, totalRead).toString(encoding);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Entries of `dirPath` sorted by name, each one charged to the directory-entry
 * budget as it is read; undefined once the budget runs out (the partial
 * listing is dropped, so the outcome does not depend on the directory order).
 * An unreadable directory has no entries.
 */
export function readSortedDirents(dirPath: string, budget: DiscoveryBudget): Dirent[] | undefined {
  const entries: Dirent[] = [];
  let dir: Dir;
  try {
    dir = opendirSync(dirPath);
  } catch {
    return entries;
  }
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (!budget.chargeDirectoryEntry()) return undefined;
      entries.push(entry);
    }
  } catch {
    return [];
  } finally {
    try {
      dir.closeSync();
    } catch {
      // A close failure of a read-only directory handle is not actionable.
    }
  }
  return entries.sort((a, b) => compareLex(a.name, b.name));
}

export function appendCappedUnique(
  target: string[],
  seen: Set<string>,
  incoming: readonly string[],
  cap: number,
): void {
  for (const pattern of incoming) {
    if (target.length >= cap) break;
    if (pattern.startsWith("!")) {
      // A negation resets deduplication for subsequent positive re-assertions.
      seen.clear();
      target.push(pattern);
      continue;
    }
    if (!seen.has(pattern)) {
      seen.add(pattern);
      target.push(pattern);
    }
  }
}
