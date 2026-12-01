/**
 * Low-level local path walking, link scope scanning, and descriptor-verified
 * bounded metadata reads for git repository layout validation.
 */
import { constants as fsConstants, type Dirent } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { GraphRepositoryError } from "@causoryn/domain/ports";

const MAX_LINK_HOPS = 32;
/**
 * Upper bound on the file system operations (lstat, readlink, realpath, open,
 * readdir) of one validateRepositoryLayout call. A checkout, linked worktree
 * or submodule with a few config includes and alternates needs well under a
 * hundred, plus one directory listing per ref directory and per loose object
 * directory (at most 256 of those); 64 scanned files whose paths are each
 * walked both ways stay in the low thousands. Metadata that would need more
 * (thousands of include or alternates entries or ref directories, a path text
 * with thousands of components) is refused: this check runs before git
 * starts, so the git timeout does not bound it.
 */
export const MAX_LAYOUT_FS_OPERATIONS = 10_000;
const READ_CHUNK_BYTES = 64 * 1024;

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * `bytes` as text when they are valid UTF-8, undefined otherwise. Only then
 * is the name checked here byte for byte the name git opens: git on POSIX
 * opens the bytes as they are, and Git for Windows maps bytes that are not
 * valid UTF-8 to other characters (0xFF to U+00FF), while a lossy decode
 * would check a U+FFFD name that exists for neither. A BOM is kept.
 */
export function exactUtf8(bytes: Uint8Array): string | undefined {
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

const NETWORK_OR_DEVICE_PREFIX = /^(?:[\\/]{2}|[\\/]\?\?[\\/])/;

/**
 * True for network (UNC) and device path forms: `\\host\share`,
 * `//host/share`, mixed separators, `\\?\...`, `\\.\...` and the NT object
 * prefix `\??\...` (also with forward slashes). Checked on every platform:
 * the text comes from repository metadata, and Git for Windows treats these
 * forms as remote or device paths.
 */
export function isNetworkOrDevicePath(value: string): boolean {
  return NETWORK_OR_DEVICE_PREFIX.test(value);
}

/** Windows drive-relative form (`C:foo`): resolved against a per-drive cwd. */
export function isDriveRelative(value: string): boolean {
  return process.platform === "win32" && /^[A-Za-z]:(?![\\/])/.test(value);
}

export function refusal(root: string, reason: string): GraphRepositoryError {
  return new GraphRepositoryError(
    "compare/repository-refused",
    `Refusing to read the git repository at ${root}: ${reason}. ` +
      "Only the repository at the analyzed root is read: a .git directory, a .git file pointing inside the root, " +
      "or a linked worktree or submodule git directory that points back to the root.",
  );
}

/** `value` is shown only when it is metadata text or a link inside the analyzed root. */
export function networkRefusal(root: string, where: string, value?: string): GraphRepositoryError {
  const shown = value === undefined ? "" : ` (${JSON.stringify(value)})`;
  return refusal(root, `${where} names a network or device path${shown}; such paths are never accessed`);
}

/** A path text that is not valid UTF-8 (see exactUtf8). */
export function notUtf8Refusal(root: string, where: string): GraphRepositoryError {
  return refusal(
    root,
    `${where} is not valid UTF-8, so git would open a different name than the one that can be checked`,
  );
}

/** " (<path>)" for a path inside the analyzed root; nothing for one outside it. */
export function located(root: string, file: string): string {
  return isSameOrInside(file, root) ? ` (${file})` : "";
}

export function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "unknown error";
}

/** Lexical containment (both sides absolute; case-insensitive on win32 via path.relative). */
export function isSameOrInside(candidate: string, base: string): boolean {
  const relative = path.relative(base, candidate);
  if (relative === "") return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

export function sameLocation(a: string, b: string): boolean {
  return path.relative(a, b) === "";
}

export function assertLocalPathText(root: string, where: string, value: string): void {
  if (value.includes("\0")) throw refusal(root, `${where} contains a NUL character`);
  if (isNetworkOrDevicePath(value)) throw networkRefusal(root, where, value);
  if (isDriveRelative(value)) {
    throw refusal(root, `${where} uses a drive-relative path (${JSON.stringify(value)})`);
  }
}

/** Path separators as git splits them on this platform. */
const SEPARATORS = process.platform === "win32" ? /[\\/]+/ : /\/+/;
/** A path text that ends with one of those separators. */
const TRAILING_SEPARATOR = process.platform === "win32" ? /[\\/]$/ : /\/$/;

/** Components of a path text, split as git splits them; empty and "." parts dropped, ".." kept. */
function components(text: string): string[] {
  return text.split(SEPARATORS).filter((part) => part.length > 0 && part !== ".");
}

interface SplitPath {
  /** Filesystem root ("/", "C:\"). */
  readonly root: string;
  readonly parts: string[];
}

/** Splits an absolute, already normalised path. */
function splitAbsolute(value: string): SplitPath {
  const root = path.parse(value).root;
  return { root, parts: components(value.slice(root.length)) };
}

/**
 * Splits an absolute path text without normalising it, so its ".." parts stay
 * where they are. Only the filesystem root comes from path.resolve: on Windows
 * a rooted text without a drive (`\x`) takes the drive of `driveOf`.
 */
function splitRaw(driveOf: string, text: string): SplitPath {
  return {
    root: path.parse(path.resolve(driveOf, text)).root,
    parts: components(text.slice(path.parse(text).root.length)),
  };
}

/**
 * Joins metadata text onto the directory git resolves it against, as git
 * does: `<base>/<text>` without normalisation, an absolute text as is.
 */
export function joinRaw(base: string, text: string): string {
  if (path.isAbsolute(text)) return text;
  return TRAILING_SEPARATOR.test(base) ? `${base}${text}` : `${base}${path.sep}${text}`;
}

/** The directory part of a path as git spelled it (config.c: up to the last separator). */
export function spelledDirectory(spelled: string): string {
  const index =
    process.platform === "win32"
      ? Math.max(spelled.lastIndexOf("/"), spelled.lastIndexOf("\\"))
      : spelled.lastIndexOf("/");
  return index < 0 ? spelled : spelled.slice(0, index + 1);
}

/**
 * Where a walk over `split` may start: the longest base whose components are
 * a leading run of `split.parts` (a run without ".." parts). Bases are
 * canonical directories without links, so walking that run would end in the
 * base itself.
 */
function startingPoint(split: SplitPath, bases: readonly string[]): { current: string; queue: string[] } {
  let current = split.root;
  let skipped = 0;
  for (const base of bases) {
    const own = splitAbsolute(base);
    if (own.root !== split.root || own.parts.length <= skipped || own.parts.length > split.parts.length) continue;
    if (own.parts.every((part, index) => part === split.parts[index])) {
      current = base;
      skipped = own.parts.length;
    }
  }
  return { current, queue: split.parts.slice(skipped) };
}

export interface LocalResolution {
  readonly path: string;
  readonly exists: boolean;
  /** A symbolic link was followed on the way (path may then not be canonical). */
  readonly linked: boolean;
}

/** State of one validateRepositoryLayout call. */
export interface LayoutCheck {
  /** Canonical analyzed root (named in refusals). */
  readonly root: string;
  /** File system operations made so far (see MAX_LAYOUT_FS_OPERATIONS). */
  fsOperations: number;
  /** Config include and alternates files checked so far (see MAX_SCANNED_FILES). */
  scannedFiles: number;
  /** Resolutions by spelled path: an identically spelled path is walked once. */
  readonly resolved: Map<string, LocalResolution>;
  /**
   * Canonical directories whose links were scanned (scanLinks), with whether
   * the scan went down the whole tree: each is listed once per depth, so a
   * directory first listed one level deep is still scanned recursively when a
   * recursive scan (such as a ref-tree link back to the git directory) reaches it.
   */
  readonly scannedDirs: Map<string, boolean>;
}

/**
 * Counts one lstat, readlink, realpath or open against the call's budget,
 * before it is made: past the budget the check fails closed instead of going on.
 */
export function spend(check: LayoutCheck): void {
  check.fsOperations += 1;
  if (check.fsOperations > MAX_LAYOUT_FS_OPERATIONS) {
    throw refusal(
      check.root,
      `checking its metadata paths would take more than ${String(MAX_LAYOUT_FS_OPERATIONS)} file system operations`,
    );
  }
}

type Reading = "physical" | "lexical";

interface Walk extends LocalResolution {
  readonly linksFollowed: number;
  /** The walk stopped at a missing component with a ".." still ahead of it. */
  readonly parentAfterMissing: boolean;
}

function isMissingEntryError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function walkPath(
  check: LayoutCheck,
  where: string,
  spelled: string,
  bases: readonly string[],
  reading: Reading,
): Promise<Walk> {
  const { root } = check;
  const start = reading === "physical" ? splitRaw(root, spelled) : splitAbsolute(path.resolve(root, spelled));
  let { current, queue } = startingPoint(start, bases);
  if (current === start.root && isNetworkOrDevicePath(current)) throw networkRefusal(root, where);
  let hops = 0;
  while (queue.length > 0) {
    const part = queue.shift()!;
    if (part === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    let entry;
    spend(check);
    try {
      entry = await lstat(next);
    } catch (error) {
      if (!isMissingEntryError(error)) {
        throw refusal(root, `${where} could not be checked (${errorCode(error)})`);
      }
      return {
        path: path.join(next, ...queue),
        exists: false,
        linked: hops > 0,
        linksFollowed: hops,
        parentAfterMissing: queue.includes(".."),
      };
    }
    if (!entry.isSymbolicLink()) {
      current = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) {
      throw refusal(root, `${where} passes through too many symbolic links`);
    }
    const linkWhere = `a symbolic link on the way to ${where}${located(root, next)}`;
    let linkText: string;
    spend(check);
    try {
      linkText = await readlink(next);
    } catch (error) {
      throw refusal(root, `${linkWhere} could not be read (${errorCode(error)})`);
    }
    const shownText = isSameOrInside(next, root) ? linkText : undefined;
    if (isNetworkOrDevicePath(linkText)) throw networkRefusal(root, linkWhere, shownText);
    if (isDriveRelative(linkText)) throw refusal(root, `${linkWhere} has a drive-relative target`);
    let target: SplitPath;
    if (reading === "lexical") {
      target = splitAbsolute(path.resolve(current, linkText));
    } else if (path.isAbsolute(linkText)) {
      target = splitRaw(current, linkText);
    } else {
      target = { root: current, parts: components(linkText) };
    }
    if (target.root !== current && isNetworkOrDevicePath(target.root)) {
      throw networkRefusal(root, linkWhere, shownText);
    }
    current = target.root;
    queue = [...target.parts, ...queue];
  }
  return { path: current, exists: true, linked: hops > 0, linksFollowed: hops, parentAfterMissing: false };
}

async function sameResolution(check: LayoutCheck, a: LocalResolution, b: LocalResolution): Promise<boolean> {
  if (a.exists !== b.exists) return false;
  if (sameLocation(a.path, b.path)) return true;
  if (!a.exists) return false;
  spend(check);
  spend(check);
  const [realA, realB] = await Promise.all([realpath(a.path).catch(() => a.path), realpath(b.path).catch(() => b.path)]);
  return sameLocation(realA, realB);
}

/**
 * Resolves `spelled` (an absolute path text, see joinRaw) both ways git
 * reads it and refuses it when the two readings name different locations.
 */
export async function resolveLocal(
  check: LayoutCheck,
  where: string,
  spelled: string,
  bases: readonly string[],
): Promise<LocalResolution> {
  const known = check.resolved.get(spelled);
  if (known !== undefined) return known;
  const physical = await walkPath(check, where, spelled, bases, "physical");
  if (physical.parentAfterMissing) {
    throw refusal(
      check.root,
      `${where} has a ".." after a part that does not exist, which git would apply to whatever is created there`,
    );
  }
  if (physical.linksFollowed > 0) {
    const lexical = await walkPath(check, where, spelled, bases, "lexical");
    if (!(await sameResolution(check, physical, lexical))) {
      throw refusal(
        check.root,
        `${where} names a different location depending on whether ".." is applied after symbolic links ` +
          "(git on POSIX) or before them (Git for Windows)",
      );
    }
  }
  const resolution: LocalResolution = { path: physical.path, exists: physical.exists, linked: physical.linked };
  check.resolved.set(spelled, resolution);
  return resolution;
}

export async function realLocation(check: LayoutCheck, where: string, file: string): Promise<string | undefined> {
  spend(check);
  try {
    return await realpath(file);
  } catch (error) {
    if (isMissingEntryError(error)) return undefined;
    throw refusal(check.root, `${where} could not be resolved (${errorCode(error)})`);
  }
}

export async function canonical(
  check: LayoutCheck,
  where: string,
  target: string,
  bases: readonly string[],
): Promise<string | undefined> {
  const resolved = await resolveLocal(check, where, target, bases);
  if (!resolved.exists) return undefined;
  return realLocation(check, where, resolved.path);
}

async function linkWithinScope(
  check: LayoutCheck,
  where: string,
  spelled: string,
  bases: readonly string[],
  scope: readonly string[],
): Promise<string | undefined> {
  const resolved = await resolveLocal(check, where, spelled, bases);
  const location =
    resolved.exists && resolved.linked ? ((await realLocation(check, where, resolved.path)) ?? resolved.path) : resolved.path;
  if (!scope.some((dir) => isSameOrInside(location, dir))) {
    throw refusal(
      check.root,
      `${where} is a symbolic link that leads outside the repository; git follows it, so links in the git ` +
        "metadata must stay inside the analyzed root, its git directory or its common directory",
    );
  }
  return resolved.exists ? location : undefined;
}

/**
 * Lists `dir` once per call (by its canonical location `canonicalDir`) and
 * applies linkWithinScope to every entry that is a symbolic link, or whose
 * type the listing does not report.
 */
export async function scanLinks(
  check: LayoutCheck,
  dir: string,
  canonicalDir: string,
  label: string,
  recursive: boolean,
  bases: readonly string[],
  scope: readonly string[],
): Promise<void> {
  const scannedRecursively = check.scannedDirs.get(canonicalDir);
  if (scannedRecursively === true || (scannedRecursively === false && !recursive)) return;
  check.scannedDirs.set(canonicalDir, recursive);
  let entries: Array<Dirent<Buffer>>;
  spend(check);
  try {
    entries = await readdir(dir, { withFileTypes: true, encoding: "buffer" });
  } catch (error) {
    if (isMissingEntryError(error)) return;
    throw refusal(check.root, `${JSON.stringify(label)} in the git metadata could not be listed (${errorCode(error)})`);
  }
  for (const entry of entries) {
    const descend = entry.isDirectory();
    const knownType =
      descend ||
      entry.isFile() ||
      entry.isFIFO() ||
      entry.isSocket() ||
      entry.isBlockDevice() ||
      entry.isCharacterDevice();
    if (knownType && !(descend && recursive)) continue;
    const name = exactUtf8(entry.name);
    if (name === undefined) {
      throw notUtf8Refusal(check.root, `the name of an entry in ${JSON.stringify(label)} in the git metadata`);
    }
    const file = path.join(dir, name);
    const named = label === "." ? name : `${label}/${name}`;
    if (descend) {
      await scanLinks(check, file, path.join(canonicalDir, name), named, true, bases, scope);
      continue;
    }
    const location = await linkWithinScope(check, `${JSON.stringify(named)} in the git metadata`, file, bases, scope);
    if (recursive && location !== undefined) {
      await scanLinks(check, file, location, named, true, bases, scope);
    }
  }
}

const METADATA_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0) |
  (fsConstants.O_NOCTTY ?? 0);

/**
 * Bounded read of a small metadata file at an already link-checked path.
 * Opens with O_NONBLOCK/O_NOFOLLOW/O_NOCTTY and verifies file type and
 * post-open lstat identity before reading up to `maxBytes`.
 */
export async function readBounded(
  check: LayoutCheck,
  file: string,
  label: string,
  maxBytes: number,
): Promise<Buffer | undefined> {
  const { root } = check;
  const shown = `${label}${located(root, file)}`;
  let handle;
  spend(check);
  try {
    handle = await open(file, METADATA_OPEN_FLAGS);
  } catch (error) {
    const code = errorCode(error);
    if (isMissingEntryError(error) || code === "EISDIR") return undefined;
    if (code === "ELOOP") throw refusal(root, `${shown} is not a regular file`);
    throw refusal(root, `${shown} could not be opened as a regular file (${code})`);
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (info.isDirectory()) return undefined;
    if (!info.isFile()) {
      throw refusal(root, `${shown} is not a regular file`);
    }
    let after;
    spend(check);
    try {
      after = await lstat(file, { bigint: true });
    } catch (error) {
      if (isMissingEntryError(error)) throw refusal(root, `${shown} changed while it was read`);
      throw refusal(root, `${shown} could not be checked (${errorCode(error)})`);
    }
    const sameInode = info.ino === 0n || after.ino === 0n || info.ino === after.ino;
    if (after.isSymbolicLink() || !after.isFile() || after.dev !== info.dev || !sameInode) {
      throw refusal(root, `${shown} changed while it was read`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const hardCap = maxBytes + 1;
    while (total < hardCap) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, hardCap - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) {
      throw refusal(root, `${label} is larger than the ${String(maxBytes)}-byte limit`);
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Reads a metadata file after resolving its path without network links. */
export async function readMetadata(
  check: LayoutCheck,
  file: string,
  label: string,
  maxBytes: number,
  bases: readonly string[],
): Promise<Buffer | undefined> {
  const resolved = await resolveLocal(check, label, file, bases);
  if (!resolved.exists) return undefined;
  return readBounded(check, resolved.path, label, maxBytes);
}
