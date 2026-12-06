/**
 * Read-only working-tree tree listing and TOCTOU-verified bounded blob reads
 * for the `working-tree` revision in `@causoryn/workspace/git`.
 */
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { GraphRepositoryError, type GitTreeEntry } from "@causoryn/domain/ports";
import { assertRepoRoot } from "./git-validation.js";

/** Linux procfs directory of this process's open descriptors. */
const PROC_SELF_FD = "/proc/self/fd";

export function compareByPath(a: GitTreeEntry, b: GitTreeEntry): number {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

function assertResolvedWithinRepoRoot(repoRoot: string, blobPath: string): string {
  const rootResolved = path.resolve(repoRoot);
  const resolved = path.resolve(repoRoot, blobPath);
  if (resolved === rootResolved || !resolved.startsWith(rootResolved + path.sep)) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path could not be confined to the repository root: ${blobPath}`,
    );
  }
  return resolved;
}

function isStrictlyWithinRealRoot(realRoot: string, realTarget: string): boolean {
  const boundary = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (process.platform === "win32") {
    const rootLower = realRoot.toLowerCase();
    const targetLower = realTarget.toLowerCase();
    const boundaryLower = boundary.toLowerCase();
    return targetLower !== rootLower && targetLower.startsWith(boundaryLower);
  }
  return realTarget !== realRoot && realTarget.startsWith(boundary);
}

/** Lists files in the working tree excluding `.git` and skipping symbolic links. */
export async function listWorkingTree(
  repoRoot: string,
  maxEntries: number,
): Promise<GitTreeEntry[]> {
  assertRepoRoot(repoRoot);
  const rootStat = await stat(repoRoot).catch(() => undefined);
  if (rootStat === undefined || !rootStat.isDirectory()) {
    throw new GraphRepositoryError(
      "compare/invalid-repo-root",
      `repoRoot is not a directory: ${repoRoot}`,
    );
  }
  const rootResolved = path.resolve(repoRoot);
  const entries: GitTreeEntry[] = [];
  const walk = async (dir: string): Promise<void> => {
    const dirents = await readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (entries.length > maxEntries) return;
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        if (dirent.name === ".git") continue;
        await walk(path.join(dir, dirent.name));
        continue;
      }
      if (!dirent.isFile()) continue;
      const relative = path
        .relative(rootResolved, path.join(dir, dirent.name))
        .split(path.sep)
        .join("/");
      entries.push({ mode: "100644", type: "blob", path: relative });
    }
  };
  await walk(rootResolved);
  if (entries.length > maxEntries) {
    throw new GraphRepositoryError(
      "compare/tree-too-large",
      `Tree entry limit exceeded: ${entries.length} > ${maxEntries}`,
    );
  }
  entries.sort(compareByPath);
  return entries;
}

/**
 * Linux only: whether the opened handle is somewhere other than the canonical
 * path that was verified before the open. The kernel's own path of the handle
 * (readlink of `/proc/self/fd/<fd>`) cannot be spoofed by a directory that is
 * toggled between a link and a real directory around the path checks, which
 * defeats every one of them (the open and the post-open lstat then both see the
 * outside file, the realpath calls the inside one). A readlink failure while
 * procfs is mounted counts as a mismatch, and a file deleted after the open
 * reads back with a suffix, so it mismatches too. Without a handle path (macOS,
 * Windows) or without procfs the path-based checks decide alone. The platform
 * is read at call time so tests can present a Linux host.
 */
async function handleIsElsewhere(fd: number, expectedPath: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    return (await readlink(`${PROC_SELF_FD}/${String(fd)}`)) !== expectedPath;
  } catch {
    const procfs = await lstat(PROC_SELF_FD).catch(() => undefined);
    return procfs?.isDirectory() === true;
  }
}

/**
 * Reads a single working-tree file with no-follow open flags and post-open
 * TOCTOU verification. The size bound is enforced on the handle (its fstat
 * size and the read loop), not on the earlier lstat.
 *
 * Node has no openat/O_RESOLVE_BENEATH, so open(2) itself still resolves
 * whatever the path names at that instant:
 * - Linux with procfs: the handle's own path (readlink of
 *   `/proc/self/fd/<fd>`) must be exactly the canonical path verified before
 *   the open, so a file outside the root is never returned, even to an attacker
 *   who toggles a directory between a link and a real directory and wins every
 *   path-based check.
 * - macOS, other POSIX systems and Windows: no handle path is available to
 *   Node, so the checks are path-based. They reject a swap that persists across
 *   the open (a final component or a directory replaced, a file replaced around
 *   the open), but an attacker who can toggle a directory between a link and a
 *   real directory fast enough to win every check's timing can still have a
 *   file outside the root read. On Windows such an open can also contact a
 *   network share named by a junction before any rejection.
 * The identity check assumes the filesystem reports real inodes; where it
 * reports 0 the (device, inode) comparison is skipped.
 */
export async function readWorkingTreeBlob(
  repoRoot: string,
  blobPath: string,
  maxBytes: number,
): Promise<string> {
  const resolved = assertResolvedWithinRepoRoot(repoRoot, blobPath);
  const preLstat = await lstat(resolved).catch(() => undefined);
  if (preLstat === undefined) {
    throw new GraphRepositoryError(
      "compare/blob-not-found",
      `Working-tree file not found: ${blobPath}`,
    );
  }
  if (preLstat.isSymbolicLink()) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path is a symbolic link (links are not followed): ${blobPath}`,
    );
  }
  if (!preLstat.isFile()) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path is not a regular file: ${blobPath}`,
    );
  }

  const [realRoot, realResolved] = await Promise.all([
    realpath(repoRoot),
    realpath(resolved).catch(() => undefined),
  ]);
  if (
    realResolved === undefined ||
    !isStrictlyWithinRealRoot(realRoot, realResolved)
  ) {
    throw new GraphRepositoryError(
      "compare/invalid-blob-path",
      `Blob path escapes the repository root through a symbolic link: ${blobPath}`,
    );
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0) |
    (fsConstants.O_NOCTTY ?? 0);

  let handle;
  try {
    handle = await open(resolved, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new GraphRepositoryError(
        "compare/blob-not-found",
        `Working-tree file not found: ${blobPath}`,
      );
    }
    if (code === "ELOOP" || code === "EISDIR") {
      throw new GraphRepositoryError(
        "compare/invalid-blob-path",
        `Blob path could not be opened as a regular file: ${blobPath}`,
      );
    }
    throw error;
  }

  try {
    // bigint stats: a 64-bit NTFS file ID does not survive a double.
    const openStat = await handle.stat({ bigint: true });
    if (!openStat.isFile()) {
      throw new GraphRepositoryError(
        "compare/invalid-blob-path",
        `Opened blob handle is not a regular file: ${blobPath}`,
      );
    }
    // Located before the size is reported or any byte is read.
    if (await handleIsElsewhere(handle.fd, realResolved)) {
      throw new GraphRepositoryError(
        "compare/invalid-blob-path",
        `Blob path failed post-open verification (opened file is not at the verified path): ${blobPath}`,
      );
    }
    if (openStat.size > maxBytes) {
      throw new GraphRepositoryError(
        "compare/blob-too-large",
        `Working-tree file exceeds the size limit (${String(openStat.size)} > ${maxBytes} bytes): ${blobPath}`,
      );
    }

    const [postLstat, postReal] = await Promise.all([
      lstat(resolved, { bigint: true }).catch(() => undefined),
      realpath(resolved).catch(() => undefined),
    ]);
    if (
      postLstat === undefined ||
      postLstat.isSymbolicLink() ||
      !postLstat.isFile() ||
      postReal === undefined ||
      !isStrictlyWithinRealRoot(realRoot, postReal) ||
      (openStat.ino !== 0n &&
        postLstat.ino !== 0n &&
        (postLstat.dev !== openStat.dev || postLstat.ino !== openStat.ino))
    ) {
      throw new GraphRepositoryError(
        "compare/invalid-blob-path",
        `Blob path failed post-open verification (TOCTOU / link change): ${blobPath}`,
      );
    }

    const chunkSize = Math.min(Math.max(maxBytes, 1), 64 * 1024);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const remainingAllowance = maxBytes - totalBytes + 1;
      const toRead = Math.min(chunkSize, remainingAllowance);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new GraphRepositoryError(
          "compare/blob-too-large",
          `Working-tree file exceeded the size limit while reading (> ${maxBytes} bytes): ${blobPath}`,
        );
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  } finally {
    await handle.close();
  }
}
