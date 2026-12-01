import { lstatSync } from "node:fs";
import path from "node:path";

import { resolveWindowsSystemExecutable } from "@causoryn/workspace/exec";
import {
  inspectWindowsAclsTiered,
  windowsAclMethodNotice,
  WINDOWS_POWERSHELL_RELATIVE_PATH,
  type WindowsAclInspection,
  type WindowsAclMethod,
  type WindowsAclRule,
  type WindowsAclTarget,
} from "@causoryn/workspace/security";

import { CausorynConfigError } from "./config.js";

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
 * The data directories that do not exist yet are created by that run, after
 * every existing one passed its rule (as POSIX checks the base before it
 * creates anything inside it), with the owner-only DACL from the start (tier 1;
 * tiers 2 and 3 create them with mkdirSync and narrow them right after, and
 * refuse a folder that would pass write access on to them)
 * (windows-acl.ts, WindowsAclTarget.create): whatever the folder they are
 * created in passes on (a data drive's root gives Authenticated Users Modify
 * on new folders) never reaches them, and nobody else can act on them in
 * between. When the base itself is created, the existing folder it is
 * created in must pass the `parent` rule (nobody else may delete or rename
 * what is inside it, or re-permission it). An existing directory keeps the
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
 *
 * Locked-down machines: the run is windows-acl.ts' inspectWindowsAclsTiered,
 * so a Windows PowerShell in ConstrainedLanguage mode (AppLocker / WDAC) or
 * one that cannot run leads to the fallback checks instead of a refusal. The
 * method a run used is recorded with what it verified (windowsAclMethodsOf):
 * createCausorynContext turns a fallback method into a startup warning, which
 * causoryn_status reports, and a stderr line.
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
   * A required directory that may not exist yet (implies `narrow`): the
   * check's run creates it owner-only from the start (tiers 2 and 3: created,
   * then narrowed right after), once every existing
   * path passed its rule (see WindowsAclTarget.create). List such targets top
   * down.
   */
  readonly create?: boolean | undefined;
}

/**
 * The check's run could not create a directory (no other path was refused):
 * the location cannot hold the index, like a failed mkdir on POSIX.
 */
export class WindowsDataDirCreateError extends CausorynConfigError {
  readonly reason: string;

  constructor(issues: readonly string[], reason: string) {
    super([...issues]);
    this.name = "WindowsDataDirCreateError";
    this.reason = reason;
  }
}

const verifiedByConfig = new WeakMap<object, VerifiedWindowsDataPaths>();

/** The methods of the runs that verified the paths of a VerifiedWindowsDataPaths (see windowsAclMethodsOf). */
const methodsByVerified = new WeakMap<VerifiedWindowsDataPaths, ReadonlySet<WindowsAclMethod>>();

/**
 * How the paths of `verified` had their ACL read: the method of the run that
 * returned it and of the runs that verified what it was built on (empty when
 * no run read anything). Sorted.
 */
export function windowsAclMethodsOf(verified: VerifiedWindowsDataPaths | undefined): readonly WindowsAclMethod[] {
  return verified === undefined ? [] : [...(methodsByVerified.get(verified) ?? [])].sort();
}

/**
 * The startup warnings for `verified`: one per fallback method that read its
 * paths (windows-acl.ts' windowsAclMethodNotice), none for the full check.
 */
export function windowsAclMethodWarnings(verified: VerifiedWindowsDataPaths | undefined): readonly string[] {
  return windowsAclMethodsOf(verified).flatMap((method) => {
    const notice = windowsAclMethodNotice(method);
    return notice === undefined ? [] : [notice];
  });
}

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
    if (identity.kind === "absent" && !target.optional && target.create !== true) {
      throw new CausorynConfigError([`${target.subject} does not exist, so its Windows ACL cannot be checked: ${target.path}`]);
    }
    before.set(key, identity);
    if (target.create === true || !isCovered(preverified, target.path, identity)) toInspect.push(target);
  }
  /** The directories the run created (absent before, owner-only after). */
  const createdNow = new Set<string>();
  /** How the paths were read: this run's method and those of the runs `preverified` came from. */
  const methods = new Set<WindowsAclMethod>(windowsAclMethodsOf(preverified));

  if (toInspect.length > 0) {
    const paths = toInspect.map((target) => target.path);
    const aclTargets = toInspect.map((target): Required<WindowsAclTarget> => {
      const create = target.create === true;
      const narrow = target.narrow === true || create;
      return {
        path: target.path,
        rule: narrow ? "owner-only" : (target.rule ?? "no-write"),
        narrow,
        create: create ? true : undefined,
      };
    });
    const inspection =
      options.inspect !== undefined
        ? options.inspect(paths, aclTargets)
        : inspectWindowsAclsTiered(aclTargets, {
            powershellPath: resolveWindowsSystemExecutable(WINDOWS_POWERSHELL_RELATIVE_PATH),
            icaclsPath: resolveWindowsSystemExecutable("icacls.exe"),
            whoamiPath: resolveWindowsSystemExecutable("whoami.exe"),
            narrowing: "apply",
          });
    if (!inspection.ok) {
      throw new CausorynConfigError([
        `the Windows ACL of the data directory could not be checked (${inspection.failure}); refusing a data directory other local users might write (fail closed): ${toInspect[0]?.path ?? ""}`,
      ]);
    }
    methods.add(inspection.method ?? "powershell");
    const issues: string[] = [];
    const createIssues: string[] = [];
    inspection.results.forEach((result, index) => {
      const target = toInspect[index] as WindowsDataPathTarget;
      const rule = aclTargets[index]?.rule ?? "no-write";
      if (result.state === "refused" && result.outsideProfile === true) {
        issues.push(`${target.subject} cannot be trusted on Windows: ${result.reason}. ${OUTSIDE_PROFILE_ADVICE}: ${target.path}`);
      } else if (result.state === "refused" && result.createFailed === true) {
        createIssues.push(`${target.subject} could not be created: ${result.reason}: ${target.path}`);
      } else if (result.state === "refused") {
        issues.push(
          `${target.subject} is not private on Windows: ${result.reason}; another local user could read or replace the index. ${REFUSAL_ADVICE[rule]}: ${target.path}`,
        );
      } else if (result.state === "private" && result.created === true) {
        createdNow.add(comparable(target.path));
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
    if (issues.length > 0) throw new CausorynConfigError([...issues, ...createIssues]);
    if (createIssues.length > 0) throw new WindowsDataDirCreateError(createIssues, createIssues[0] as string);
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
    if (prior?.kind === "absent" && after.kind === "present" && createdNow.has(key)) {
      // Created by the run (owner-only from the start): it is bound to the entry there now.
      verified.set(key, after);
      continue;
    }
    // A directory to create that appeared without the run creating it is not covered by its parent.
    const coverable = target.create !== true;
    if (coverable && prior?.kind === "absent" && after.kind === "present" && isCovered(verified, target.path, after)) continue;
    throw new CausorynConfigError([
      `${target.subject} changed while its Windows ACL was checked (another entry or a link); refusing it: ${target.path}`,
    ]);
  }
  methodsByVerified.set(verified, methods);
  return verified;
}

/**
 * Re-checks, without reading any ACL, that each path still names what was
 * verified: the same device and file id, or (absent then) still absent or
 * created since inside a verified directory that kept its identity. Used
 * right before the legacy migration reads the workspace directory and right
 * after the databases are opened (Node cannot fstat the SQLite handle, so
 * the paths are stat'ed after the open and compared with what was verified):
 * another tree put at the path in between is refused.
 */
export function assertWindowsDataPathsUnchanged(
  verified: VerifiedWindowsDataPaths,
  paths: readonly string[],
  subject: string,
): void {
  for (const target of paths) {
    if (!isCovered(verified, target, identityOf(target, subject)) || !verified.has(comparable(target))) {
      throw new CausorynConfigError([
        `${subject} changed after its Windows ACL was checked (another entry, a link, or a path that was not checked); refusing it: ${target}`,
      ]);
    }
  }
}

/** What to do about a path the check without PowerShell refused because it lies outside the profile. */
const OUTSIDE_PROFILE_ADVICE =
  "Choose a data directory inside your user profile (such as the default ~/.causoryn) with --data-dir, or let Windows PowerShell run so that Causoryn can read the owner";

/** What to do about a refused path, by its rule. */
const REFUSAL_ADVICE: Readonly<Record<WindowsAclRule, string>> = {
  "owner-only":
    "Remove the entries that give other accounts access, so that only your account, SYSTEM and Administrators can read or write it (Causoryn makes its own directories private itself, and creates new ones private, only when no data path lets another account write it; it never removes an entry set on a file or directory itself)",
  "no-write": "Allow only your account, SYSTEM and Administrators to write it, or choose a data directory inside your user profile",
  parent: "Choose a data directory in a folder where other accounts cannot delete, rename or re-permission what you create",
};

function missingIssue(target: WindowsDataPathTarget): string {
  return `${target.subject} exists but its Windows ACL could not be read (reported missing; fail closed): ${target.path}`;
}
