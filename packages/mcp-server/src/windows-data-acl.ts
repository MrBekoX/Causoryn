import { lstatSync } from "node:fs";
import path from "node:path";

import { resolveWindowsSystemExecutable } from "@causoryn/graph";

import { CausorynConfigError } from "./config.js";
import { inspectWindowsAcls, WINDOWS_POWERSHELL_RELATIVE_PATH, type WindowsAclInspection } from "./windows-acl.js";

/**
 * F41 / F48 on Windows: the server's use of the ACL check in windows-acl.ts.
 *
 * The paths of one start are collected first and their security descriptors
 * read in ONE PowerShell run: `prepareWorkspaceDataDir` checks the base data
 * directory, `workspaces`, the workspace directory, `exports` and the
 * existing database files before any database is read or written, and
 * `createCausorynContext` checks the declared `storage.dataDbPath` /
 * `wiki.dataDbPath` (parent directory and existing side files) before it
 * opens them, skipping what the first check already verified for the same
 * configuration (same path and same file identity), so an automatic data
 * directory costs one run per start or roots rebind.
 *
 * Links are refused with lstat before anything is read (a junction or
 * symbolic link is never inspected), and every path's device and file id
 * are recorded before the run and compared after it (the Windows form of the
 * POSIX dev/ino binding): an entry replaced during the check is refused.
 *
 * Coverage rule: a path verified private stays trusted while it keeps its
 * identity, since only the accounts allowed to write it (the current user,
 * SYSTEM, Administrators) can change its ACL; a side file that did not exist
 * when its directory was verified and appeared since was created by one of
 * those accounts (nobody else may create entries there).
 */

type PathIdentity =
  | { readonly kind: "absent" }
  | { readonly kind: "link" }
  | { readonly kind: "present"; readonly dev: bigint; readonly ino: bigint };

/** Identity of each checked path (by comparable path) when its ACL was verified, or that it was absent then. */
export type VerifiedWindowsDataPaths = ReadonlyMap<string, PathIdentity>;

export interface WindowsDataPathTarget {
  readonly path: string;
  /** What the path is, for the refusal ("the data directory", "storage.dataDbPath target/side file"). */
  readonly subject: string;
  /**
   * An absent entry is fine (SQLite side files), also one that disappears
   * during the check (SQLite of another host removing its -wal / -shm /
   * -journal); a required one must exist. Another entry or a link appearing
   * in its place is refused either way.
   */
  readonly optional: boolean;
}

const verifiedByConfig = new WeakMap<object, VerifiedWindowsDataPaths>();

/** Binds what `prepareWorkspaceDataDir` verified to the configuration object built from it. */
export function rememberVerifiedWindowsDataPaths(config: object, verified: VerifiedWindowsDataPaths): void {
  verifiedByConfig.set(config, verified);
}

/** What was verified for this configuration object (the object `buildWorkspaceAutoConfig` returned), if anything. */
export function verifiedWindowsDataPathsOf(config: unknown): VerifiedWindowsDataPaths | undefined {
  return typeof config === "object" && config !== null ? verifiedByConfig.get(config) : undefined;
}

function comparable(target: string): string {
  return path.resolve(target).toLowerCase();
}

function identityOf(target: string, subject: string): PathIdentity {
  let st;
  try {
    st = lstatSync(target, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    throw new CausorynConfigError([`${subject} status could not be verified: ${target} (${code ?? "unknown error"})`]);
  }
  if (st.isSymbolicLink()) return { kind: "link" };
  return { kind: "present", dev: st.dev, ino: st.ino };
}

function sameIdentity(a: PathIdentity | undefined, b: PathIdentity | undefined): boolean {
  if (a === undefined || b === undefined || a.kind !== b.kind) return false;
  return a.kind !== "present" || (b.kind === "present" && a.dev === b.dev && a.ino === b.ino);
}

/**
 * Whether `target` (now `current`) needs no new ACL read: it is absent, or it
 * keeps the identity it had when verified, or it appeared inside a directory
 * that was verified and keeps its identity.
 */
function isCovered(verified: VerifiedWindowsDataPaths, target: string, current: PathIdentity): boolean {
  if (current.kind === "absent") return true;
  const entry = verified.get(comparable(target));
  if (entry === undefined || current.kind === "link") return false;
  if (entry.kind === "present") return sameIdentity(entry, current);
  if (entry.kind !== "absent") return false;
  const parent = path.dirname(target);
  const parentEntry = verified.get(comparable(parent));
  return parentEntry?.kind === "present" && sameIdentity(parentEntry, identityOf(parent, "the parent directory"));
}

/**
 * Refuses any target that is a link, is required but missing, is not
 * private by its Windows ACL, or changes identity during the check, with
 * CausorynConfigError (fail closed also when PowerShell cannot run). Returns
 * what was verified (merged with `preverified`) for later coverage.
 */
export function assertWindowsDataPathsPrivate(
  targets: readonly WindowsDataPathTarget[],
  options: {
    readonly preverified?: VerifiedWindowsDataPaths | undefined;
    /** Reads and evaluates the ACLs (default: one Windows PowerShell run; injectable for tests). */
    readonly inspect?: ((paths: readonly string[]) => WindowsAclInspection) | undefined;
  } = {},
): VerifiedWindowsDataPaths {
  const unique = new Map<string, WindowsDataPathTarget>();
  for (const target of targets) {
    const key = comparable(target.path);
    if (!unique.has(key)) unique.set(key, target);
  }
  const preverified: VerifiedWindowsDataPaths = options.preverified ?? new Map();
  const before = new Map<string, PathIdentity>();
  const toInspect: WindowsDataPathTarget[] = [];
  /** Optional targets the ACL reader reported missing (accepted only if still absent afterwards). */
  const reportedMissing = new Set<string>();
  for (const [key, target] of unique) {
    const identity = identityOf(target.path, target.subject);
    if (identity.kind === "link") {
      throw new CausorynConfigError([`${target.subject} must not be a symbolic link or junction (CWE-59): ${target.path}`]);
    }
    if (identity.kind === "absent" && !target.optional) {
      throw new CausorynConfigError([`${target.subject} does not exist, so its Windows ACL cannot be checked: ${target.path}`]);
    }
    before.set(key, identity);
    if (!isCovered(preverified, target.path, identity)) toInspect.push(target);
  }

  if (toInspect.length > 0) {
    const paths = toInspect.map((target) => target.path);
    const inspection =
      options.inspect !== undefined
        ? options.inspect(paths)
        : inspectWindowsAcls(paths, { powershellPath: resolveWindowsSystemExecutable(WINDOWS_POWERSHELL_RELATIVE_PATH) });
    if (!inspection.ok) {
      throw new CausorynConfigError([
        `the Windows ACL of the data directory could not be checked (${inspection.failure}); refusing a data directory other local users might write (fail closed): ${toInspect[0]?.path ?? ""}`,
      ]);
    }
    const issues: string[] = [];
    inspection.results.forEach((result, index) => {
      const target = toInspect[index] as WindowsDataPathTarget;
      if (result.state === "refused") {
        issues.push(
          `${target.subject} is not private on Windows: ${result.reason}; another local user could read or replace the index. Allow only your account, SYSTEM and Administrators to write it, or choose a data directory inside your user profile: ${target.path}`,
        );
      } else if (result.state === "missing") {
        // Only entries lstat found are read. An optional SQLite side file that another
        // process (SQLite of another host) removed meanwhile is fine if it is still
        // absent at the identity re-check below; anything else stays unevaluated.
        if (target.optional) reportedMissing.add(comparable(target.path));
        else issues.push(missingIssue(target));
      }
    });
    if (issues.length > 0) throw new CausorynConfigError(issues);
  }

  // Identity re-check: the ACLs read belong to the entries validated before the run.
  const verified = new Map<string, PathIdentity>(preverified);
  for (const [key, identity] of before) verified.set(key, identity);
  for (const [key, target] of unique) {
    const prior = before.get(key);
    const after = identityOf(target.path, target.subject);
    if (target.optional && after.kind === "absent") {
      // An optional side file removed during the check (reported missing or read
      // before it went): nothing is left to protect, and it is recorded as absent.
      verified.set(key, after);
      continue;
    }
    if (reportedMissing.has(key)) {
      // Reported missing but there now: its ACL was never read (fail closed).
      throw new CausorynConfigError([missingIssue(target)]);
    }
    if (sameIdentity(prior, after)) continue;
    if (prior?.kind === "absent" && after.kind === "present" && isCovered(verified, target.path, after)) continue;
    throw new CausorynConfigError([
      `${target.subject} changed while its Windows ACL was checked (another entry or a link); refusing it: ${target.path}`,
    ]);
  }
  return verified;
}

function missingIssue(target: WindowsDataPathTarget): string {
  return `${target.subject} exists but its Windows ACL could not be read (reported missing; fail closed): ${target.path}`;
}
