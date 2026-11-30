import { lstatSync } from "node:fs";
import path from "node:path";

import { resolveWindowsSystemExecutable } from "@causoryn/graph";

import { CausorynConfigError } from "./config.js";
import {
  inspectWindowsAcls,
  WINDOWS_POWERSHELL_RELATIVE_PATH,
  type WindowsAclInspection,
  type WindowsAclRule,
  type WindowsAclTarget,
} from "./windows-acl.js";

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
 * directory costs one run per start or roots rebind (two when a directory
 * has to be created inside a base that already existed: the base is checked
 * before anything is created inside it, as on POSIX).
 *
 * A directory this start created is narrowed even when it inherits an entry
 * that lets another account write it (a folder at the root of a data drive),
 * as long as it holds only the directories this start created inside it
 * (windows-acl.ts, WindowsAclTarget.created); an existing directory keeps the
 * no-write rule.
 *
 * Rules (windows-acl.ts): the directories Causoryn owns (those POSIX makes
 * 0700) are `owner-only` and narrowed in that run when another account can
 * still read them; the index files inside them are `owner-only`; paths it
 * does not own (a data directory the user supplied, a declared database and
 * its directory) keep the `no-write` rule, as on POSIX.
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
  /** Default `no-write`; see windows-acl.ts. */
  readonly rule?: WindowsAclRule | undefined;
  /** A directory Causoryn owns: narrowed to owner-only in the check's run when needed (implies `owner-only`). */
  readonly narrow?: boolean | undefined;
  /**
   * A directory this start created (implies `narrow`), with the names of the
   * directories it created inside it: narrowed also when only inherited
   * entries let another account write it, while it holds nothing else (see
   * WindowsAclTarget.created).
   */
  readonly created?: { readonly entries: readonly string[] } | undefined;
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
    /**
     * Reads, narrows and evaluates the ACLs (default: one Windows PowerShell
     * run that narrows the `narrow` targets; injectable for tests).
     */
    readonly inspect?:
      | ((paths: readonly string[], targets: readonly Required<WindowsAclTarget>[]) => WindowsAclInspection)
      | undefined;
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
    const aclTargets = toInspect.map((target): Required<WindowsAclTarget> => {
      const narrow = target.narrow === true || target.created !== undefined;
      return {
        path: target.path,
        rule: narrow ? "owner-only" : (target.rule ?? "no-write"),
        narrow,
        created: target.created,
      };
    });
    const inspection =
      options.inspect !== undefined
        ? options.inspect(paths, aclTargets)
        : inspectWindowsAcls(aclTargets, {
            powershellPath: resolveWindowsSystemExecutable(WINDOWS_POWERSHELL_RELATIVE_PATH),
            narrowing: "apply",
          });
    if (!inspection.ok) {
      throw new CausorynConfigError([
        `the Windows ACL of the data directory could not be checked (${inspection.failure}); refusing a data directory other local users might write (fail closed): ${toInspect[0]?.path ?? ""}`,
      ]);
    }
    const issues: string[] = [];
    inspection.results.forEach((result, index) => {
      const target = toInspect[index] as WindowsDataPathTarget;
      const rule = aclTargets[index]?.rule ?? "no-write";
      if (result.state === "refused") {
        const advice =
          rule === "owner-only"
            ? "Remove the entries that give other accounts access, so that only your account, SYSTEM and Administrators can read or write it (Causoryn makes its own directories private itself only when no data path lets another account write it, except a directory it has just created that inherits such an entry; it never removes an entry set on a file or directory itself)"
            : "Allow only your account, SYSTEM and Administrators to write it, or choose a data directory inside your user profile";
        issues.push(
          `${target.subject} is not private on Windows: ${result.reason}; another local user could read or replace the index. ${advice}: ${target.path}`,
        );
      } else if (result.state === "needs-narrowing") {
        // Only a read-only check reports this; the server narrows in the same run.
        issues.push(`${target.subject} was not made private on Windows (fail closed): ${target.path}`);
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
