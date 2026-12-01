import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  realpathSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import path from "node:path";

import { CausorynConfigError } from "../config.js";
import {
  enumeratePathPrefixes,
  isSameOrInsideComparable,
  resolveRealOrLexical,
  stripWin32DevicePrefix,
} from "./path-utils.js";

/**
 * A data directory that exists as a non-directory or cannot be created or
 * written. Unlike symlink / inside-workspace violations (security errors that
 * always stop startup), this one lets startup move on to a fallback base.
 */
export class DataDirUnusableError extends CausorynConfigError {
  readonly reason: string;

  constructor(issue: string, reason: string) {
    super([issue]);
    this.name = "DataDirUnusableError";
    this.reason = reason;
  }
}

export function assertStrictlyOutsideWorkspaceRoots(
  targetPaths: readonly string[],
  roots: readonly string[],
  canonicalRoots: readonly string[],
): void {
  for (const target of targetPaths) {
    const lexicalTarget = path.resolve(target);
    const realTarget = resolveRealOrLexical(lexicalTarget);
    for (let i = 0; i < roots.length; i += 1) {
      const lexicalRoot = path.resolve(roots[i] as string);
      const canonicalRoot = canonicalRoots[i] as string;
      if (
        isSameOrInsideComparable(lexicalTarget, lexicalRoot) ||
        isSameOrInsideComparable(lexicalTarget, canonicalRoot) ||
        isSameOrInsideComparable(realTarget, lexicalRoot) ||
        isSameOrInsideComparable(realTarget, canonicalRoot)
      ) {
        throw new CausorynConfigError([
          `the automatic data directory must not be inside an authorized workspace root: ${target}`,
        ]);
      }
    }
  }
}

export function assertNotSymlinkDirectory(targetDir: string): void {
  try {
    const st = lstatSync(targetDir);
    if (st.isSymbolicLink()) {
      throw new CausorynConfigError([
        `the data directory must not be a symbolic link (CWE-59): ${targetDir}`,
      ]);
    }
    if (!st.isDirectory()) {
      throw new DataDirUnusableError(
        `the data directory path is not a directory: ${targetDir}`,
        `${targetDir} is not a directory`,
      );
    }
  } catch (error) {
    if (error instanceof CausorynConfigError) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw new CausorynConfigError([
        `the data directory status could not be verified: ${targetDir}`,
      ]);
    }
  }
}

/** The server's uid where the platform has one (POSIX); read at call time. */
export function serverUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

const GROUP_OR_OTHER_WRITE = 0o022;
const GROUP_OR_OTHER_ANY = 0o077;

function permissionText(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(3, "0");
}

/**
 * Verifies an existing data directory (just created or reused): must be a real
 * directory, not a link, and on POSIX owned by the server's uid. A base
 * directory the user supplied (it existed before this run) is refused when
 * group or others can write it (it is never chmod'ed); every directory this
 * run created and Causoryn's own `workspaces`, workspace, and `exports`
 * directories are made owner-only (0700). A chmod failure or unchanged mode
 * stops startup. Windows has no uid; there ACLs are verified by
 * `prepareWorkspaceDataDir` via `windows-data-acl.ts`.
 */
function assertPrivateDataDirectory(dir: string, access: "user-supplied" | "owner-only"): void {
  const inspect = (): Stats => {
    let st: Stats;
    try {
      st = lstatSync(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
      throw new CausorynConfigError([`the data directory status could not be verified: ${dir} (${code})`]);
    }
    if (st.isSymbolicLink()) {
      throw new CausorynConfigError([`the data directory must not be a symbolic link (CWE-59): ${dir}`]);
    }
    if (!st.isDirectory()) {
      throw new DataDirUnusableError(`the data directory path is not a directory: ${dir}`, `${dir} is not a directory`);
    }
    return st;
  };
  const st = inspect();
  const uid = serverUid();
  if (uid === undefined) return;
  const ownerProblem = (owner: number): string | undefined =>
    owner === uid
      ? undefined
      : `the data directory is owned by uid ${String(owner)}, not the server's uid ${String(uid)} (another local user could read or replace the index): ${dir}`;
  const initialOwner = ownerProblem(st.uid);
  if (initialOwner !== undefined) throw new CausorynConfigError([initialOwner]);
  const mode = st.mode;
  if (access === "user-supplied") {
    if ((mode & GROUP_OR_OTHER_WRITE) === 0) return;
    throw new CausorynConfigError([
      `the data directory is writable by group or others (mode ${permissionText(mode)}; another local user could replace the index). Restrict it with \`chmod go-w ${dir}\` or choose another --data-dir: ${dir}`,
    ]);
  }
  if ((mode & GROUP_OR_OTHER_ANY) === 0) return;
  try {
    chmodSync(dir, 0o700);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    throw new CausorynConfigError([
      `the data directory permissions could not be restricted (mode ${permissionText(mode)}, ${code}); refusing a data directory other local users can access: ${dir}`,
    ]);
  }
  const after = inspect();
  const afterOwner = ownerProblem(after.uid);
  if (afterOwner !== undefined) throw new CausorynConfigError([afterOwner]);
  if ((after.mode & GROUP_OR_OTHER_ANY) !== 0) {
    throw new CausorynConfigError([
      `the data directory permissions did not change (mode ${permissionText(after.mode)}; the file system may ignore chmod); refusing a data directory other local users can access: ${dir}`,
    ]);
  }
}

/**
 * Sets a directory this run just created to 0700 (POSIX) and verifies it the
 * same way as the data directories; a chmod failure stops startup.
 */
function makeCreatedDirectoryPrivate(dir: string, created: BigIntStats): void {
  const uid = serverUid();
  if (uid === undefined) return;
  // chmod follows links: the entry is lstat'd first and must still be the
  // directory this run created (not a link, owned by the server's uid, the
  // device and inode recorded right after mkdir) before anything is changed.
  assertSameCreatedDirectory(dir, created, uid);
  try {
    chmodSync(dir, 0o700);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    throw new CausorynConfigError([
      `the data directory permissions could not be restricted (${code}); refusing a data directory other local users can access: ${dir}`,
    ]);
  }
  assertSameCreatedDirectory(dir, created, uid);
  assertPrivateDataDirectory(dir, "owner-only");
}

/**
 * lstat of a directory created by this run, right after its mkdir: a real
 * directory, not a link, owned by the server's uid (POSIX). Its device and
 * inode then bind every later chmod to it.
 */
function recordCreatedDirectory(dir: string): BigIntStats {
  let st: BigIntStats;
  try {
    st = lstatSync(dir, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    throw new CausorynConfigError([`the data directory status could not be verified: ${dir} (${code})`]);
  }
  const uid = serverUid();
  if (st.isSymbolicLink()) {
    throw new CausorynConfigError([`the data directory must not be a symbolic link (CWE-59): ${dir}`]);
  }
  if (!st.isDirectory() || (uid !== undefined && st.uid !== BigInt(uid))) {
    throw new CausorynConfigError([
      `the data directory changed after it was created (not a directory of the server's user); refusing it: ${dir}`,
    ]);
  }
  return st;
}

/** The path still names the directory recorded after mkdir (lstat: not a link, same owner, device and inode). */
function assertSameCreatedDirectory(dir: string, created: BigIntStats, uid: number): void {
  let st: BigIntStats;
  try {
    st = lstatSync(dir, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    throw new CausorynConfigError([`the data directory status could not be verified: ${dir} (${code})`]);
  }
  if (st.isSymbolicLink()) {
    throw new CausorynConfigError([`the data directory must not be a symbolic link (CWE-59): ${dir}`]);
  }
  if (!st.isDirectory() || st.uid !== BigInt(uid) || st.dev !== created.dev || st.ino !== created.ino) {
    throw new CausorynConfigError([
      `the data directory changed after it was created (another directory or owner); refusing it: ${dir}`,
    ]);
  }
}

/** The components of `dir` that do not exist yet (what a recursive mkdir creates), shortest first. */
export function missingPathPrefixes(dir: string): string[] {
  const missing: string[] = [];
  for (const prefix of enumeratePathPrefixes(dir)) {
    if (missing.length > 0) {
      missing.push(prefix);
      continue;
    }
    try {
      lstatSync(prefix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") missing.push(prefix);
    }
  }
  return missing;
}

/**
 * Creates `dir` when missing (recursively for the base, whose ancestors may
 * not exist yet) and verifies it with assertPrivateDataDirectory. Every
 * directory created here is chmod'ed to 0700 explicitly (POSIX): mkdir's mode
 * is reduced by the umask and shaped by a default ACL of the parent, and is
 * not relied on, so neither leaves a directory Causoryn made itself open or
 * makes such a startup fatal. A directory that cannot be created or written
 * is DataDirUnusableError (fallback allowed). Returns the directories this
 * run created, shortest first (on Windows prepareWorkspaceDataDir's ACL run
 * has created them owner-only before this is called, so it creates none).
 */
export function ensurePrivateDataDirectory(
  dir: string,
  access: "user-supplied" | "owner-only",
  options: { readonly recursive: boolean; readonly writable: boolean },
): readonly string[] {
  const unusable = (error: unknown): DataDirUnusableError => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    return new DataDirUnusableError(
      `the data directory could not be created or is not writable: ${dir} (${code})`,
      `${code} while creating ${dir}`,
    );
  };
  const created = options.recursive ? missingPathPrefixes(dir) : missingPathPrefixes(dir).slice(-1);
  try {
    mkdirSync(dir, { recursive: options.recursive, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw unusable(error);
  }
  // Identities first, recorded right after mkdir (shortest first), then each is narrowed.
  const recorded = created.map((createdDir) => ({ dir: createdDir, stat: recordCreatedDirectory(createdDir) }));
  for (const entry of recorded) {
    makeCreatedDirectoryPrivate(entry.dir, entry.stat);
  }
  const createdNow = created.some((createdDir) => path.resolve(createdDir) === path.resolve(dir));
  assertPrivateDataDirectory(dir, createdNow ? "owner-only" : access);
  if (!options.writable) return created;
  try {
    accessSync(dir, fsConstants.W_OK);
  } catch (error) {
    throw unusable(error);
  }
  return created;
}

function isMacOsSystemFirmlinkPrefix(prefix: string): boolean {
  return (
    process.platform === "darwin" &&
    (prefix === "/var" || prefix === "/tmp" || prefix === "/etc")
  );
}

/**
 * Walks every prefix/ancestor of `targetDir` before `mkdirSync` is called and
 * rejects symbolic links (CWE-59), dangling links, non-directory entries, and
 * real paths that fall inside any authorized workspace root.
 */
export function assertDataDirAncestorsSafe(
  targetDir: string,
  roots: readonly string[],
  canonicalRoots: readonly string[],
): void {
  for (const prefix of enumeratePathPrefixes(targetDir)) {
    let st;
    try {
      st = lstatSync(prefix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        continue;
      }
      throw new CausorynConfigError([
        `a data directory ancestor could not be verified: ${prefix}`,
      ]);
    }

    if (st.isSymbolicLink() && !isMacOsSystemFirmlinkPrefix(prefix)) {
      throw new CausorynConfigError([
        `the data directory or an ancestor must not be a symbolic link (CWE-59): ${prefix}`,
      ]);
    }
    if (!st.isSymbolicLink() && !st.isDirectory()) {
      throw new CausorynConfigError([
        `the data directory or an ancestor path is not a directory: ${prefix}`,
      ]);
    }

    let realPrefix: string;
    try {
      realPrefix = stripWin32DevicePrefix(realpathSync(prefix));
    } catch {
      throw new CausorynConfigError([
        `the real location of a data directory ancestor could not be resolved (dangling symlink / CWE-59): ${prefix}`,
      ]);
    }

    for (let i = 0; i < roots.length; i += 1) {
      const lexicalRoot = path.resolve(roots[i] as string);
      const canonicalRoot = canonicalRoots[i] as string;
      if (
        isSameOrInsideComparable(realPrefix, lexicalRoot) ||
        isSameOrInsideComparable(realPrefix, canonicalRoot)
      ) {
        throw new CausorynConfigError([
          `the automatic data directory must not be inside an authorized workspace root: ${targetDir}`,
        ]);
      }
    }
  }
}
