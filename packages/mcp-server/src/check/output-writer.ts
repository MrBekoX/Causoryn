import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";

import { rejectsUncOrDevice } from "./path-guard.js";

/**
 * `--output <file>` writer (Ring 3). The report goes to a file only when the user names
 * one; there is no default output file. The target must be a regular file (never a
 * directory or a link), its directory must already exist (nothing is created), its name
 * must not be a Windows device name or carry a colon, and it may not sit inside (or be)
 * the `.git` or `.causoryn` of the analysed workspace - decided by file identity, so a
 * link, a gitfile or an 8.3 short name cannot reach the same directory under another
 * spelling. The file is written to a sibling temp file with exclusive create and renamed
 * over the target, so a reader never sees a half-written report and a planted link is
 * replaced, never written through.
 */

export class CheckOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckOutputError";
  }
}

export interface OutputTargetInput {
  readonly target: string;
  readonly cwd: string;
  readonly workspaceRoot: string;
}

export interface WriteReportFileInput extends OutputTargetInput {
  readonly content: string;
}

const PROTECTED_DIRS = [".git", ".causoryn"] as const;
const MAX_GITFILE_BYTES = 4096;
const DEVICE_STEM = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i;

function comparable(value: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
}

/** A Windows device name (with or without extension, trailing dots and spaces) or a colon in the name. */
function isReservedOutputName(name: string): boolean {
  if (name.includes(":")) return true;
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end -= 1;
  const stem = name.slice(0, end).split(".")[0] ?? "";
  return DEVICE_STEM.test(stem.trimEnd());
}

interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly real: string;
}

function identityOf(candidate: string): Identity | undefined {
  try {
    const real = realpathSync.native(candidate);
    const stat = statSync(real, { bigint: true });
    return { dev: stat.dev, ino: stat.ino, real };
  } catch {
    return undefined;
  }
}

function sameFile(identity: Identity, real: string, stat: BigIntStats): boolean {
  // ino 0 means the file system gives no usable identity (some network or FAT volumes): compare the real paths then.
  const byIdentity = identity.ino !== 0n && identity.dev === stat.dev && identity.ino === stat.ino;
  return byIdentity || comparable(identity.real) === comparable(real);
}

/**
 * Reads a small regular file through ONE descriptor: the type and size are checked on the
 * descriptor, not on the path, and at most MAX_GITFILE_BYTES are read, so the file cannot
 * be swapped between the check and the read. Links are followed (a `.git` that is a link
 * to a gitfile is still honoured), so no O_NOFOLLOW. The open is O_NONBLOCK (where the
 * platform has it) so a FIFO planted as `.git` returns at once instead of blocking forever;
 * regular files ignore the flag and the descriptor check then refuses the FIFO. No path-based
 * pre-check is made, as that would bring back the check-then-use race. Returns undefined on
 * any problem.
 */
function readSmallFile(file: string): string | undefined {
  const fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_GITFILE_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_GITFILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length > MAX_GITFILE_BYTES ? undefined : buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

/** The git directory a `.git` file ("gitdir: <path>", written for worktrees and submodules) points to. */
function gitdirOfGitfile(gitfile: string, workspace: string): string | undefined {
  try {
    const text = readSmallFile(gitfile);
    if (text === undefined) return undefined;
    const match = text.match(/^gitdir:[ \t]*(.+?)[ \t]*$/m);
    const pointer = match?.[1];
    if (pointer === undefined) return undefined;
    const resolved = path.resolve(workspace, pointer);
    return rejectsUncOrDevice(pointer, resolved) ? undefined : resolved;
  } catch {
    return undefined;
  }
}

/** Identities of the workspace's `.git` (a directory, a link or a gitfile, plus the gitdir it names) and `.causoryn`. */
function protectedIdentities(workspaceRoot: string): Identity[] {
  const workspace = path.resolve(workspaceRoot);
  // A UNC workspace is refused later by the runner; here it is never touched.
  if (rejectsUncOrDevice(workspaceRoot, workspace)) return [];
  const found: Identity[] = [];
  for (const name of PROTECTED_DIRS) {
    const candidate = path.join(workspace, name);
    const identity = identityOf(candidate);
    if (identity !== undefined) found.push(identity);
    if (name === ".git") {
      const gitdir = gitdirOfGitfile(candidate, workspace);
      const target = gitdir === undefined ? undefined : identityOf(gitdir);
      if (target !== undefined) found.push(target);
    }
  }
  return found;
}

/** True when `start` or one of its ancestors is one of the protected files or directories. */
function isInsideProtected(start: string, protectedList: readonly Identity[]): boolean {
  if (protectedList.length === 0) return false;
  let dir = start;
  for (;;) {
    let stat: BigIntStats | undefined;
    try {
      stat = statSync(dir, { bigint: true });
    } catch {
      stat = undefined;
    }
    if (stat !== undefined && protectedList.some((identity) => sameFile(identity, dir, stat))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Validates `--output` before the analysis starts and returns the final path to write.
 * Throws `CheckOutputError` with a message that is safe to print.
 */
export function resolveOutputTarget(input: OutputTargetInput): string {
  if (input.target.trim().length === 0) {
    throw new CheckOutputError("output path must not be empty");
  }
  if (input.target.includes("\0")) {
    throw new CheckOutputError("output path must not contain a NUL byte");
  }
  const absolute = path.resolve(input.cwd, input.target);
  if (rejectsUncOrDevice(input.target, absolute)) {
    throw new CheckOutputError("output path must not be a UNC or Win32 device path");
  }
  if (isReservedOutputName(path.basename(absolute))) {
    throw new CheckOutputError("output file name must not be a DOS device name or contain a colon");
  }
  let realParent: string;
  try {
    realParent = realpathSync.native(path.dirname(absolute));
  } catch {
    throw new CheckOutputError("output directory does not exist (it is not created)");
  }
  const finalPath = path.join(realParent, path.basename(absolute));

  let stat;
  try {
    stat = lstatSync(finalPath);
  } catch {
    stat = undefined;
  }
  // An existing target is checked as well: a gitfile is a regular file, and replacing it would break the checkout.
  const start = stat === undefined ? realParent : finalPath;
  if (isInsideProtected(start, protectedIdentities(input.workspaceRoot))) {
    throw new CheckOutputError(
      "output path must not be inside the .git or .causoryn directory of the analysed workspace",
    );
  }
  if (stat !== undefined && !stat.isFile()) {
    throw new CheckOutputError("output path must be a regular file (not a directory or a link)");
  }
  return finalPath;
}

/** Writes `content` to the validated target atomically. Throws `CheckOutputError`. */
export function writeReportFile(input: WriteReportFileInput): void {
  const finalPath = resolveOutputTarget(input);
  const temp = path.join(
    path.dirname(finalPath),
    `.${path.basename(finalPath)}.${String(process.pid)}.${Math.random().toString(36).slice(2, 10)}.tmp`,
  );
  try {
    writeFileSync(temp, input.content, { flag: "wx", mode: 0o644 });
    renameSync(temp, finalPath);
  } catch {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file was never created, or is already gone.
    }
    throw new CheckOutputError("the output file could not be written");
  }
}
