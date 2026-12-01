/**
 * Locked-down fallback runners: tier-2 ConstrainedLanguage PowerShell
 * (`Get-Acl`) and tier-3 `whoami.exe` + `icacls.exe` (with private scratch
 * folder and profile ancestor checks).
 */
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";

import { indexOfOwnedDirectory, keptInheritedEntries } from "./windows-acl-judge.js";
import {
  constrainedRunPrintedNothing,
  describeRunFailure,
  describeToolFailure,
  parseConstrainedAclOutput,
  parseIcaclsSavedDacl,
  parseWhoamiUserSid,
  sddlTokenOfUser,
} from "./windows-acl-parsers.js";
import {
  chunkPaths,
  comparableDrivePath,
  runTool,
  windowsProfileAncestors,
} from "./windows-acl-profile.js";
import { WINDOWS_ACL_CONSTRAINED_SCRIPT } from "./windows-acl-scripts.js";
import { evaluateWindowsDataPathSddl, foreignExplicitSids, isVolumeRoot } from "./windows-acl-sddl.js";
import {
  ADMINISTRATORS_SID,
  DEFAULT_TIMEOUT_MS,
  MAX_NARROWING_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  PATHS_ENV_VAR,
  POWERSHELL_ARGS,
  SYSTEM_SID,
  type FallbackContext,
  type FallbackOutcome,
  type InspectWindowsAclsOptions,
  type NarrowDirectory,
  type NormalizedTarget,
  type RawRead,
  type ReadAll,
  type WindowsAclPrincipal,
  type WindowsAclRead,
} from "./windows-acl-types.js";

/** Upper bound of a file icacls.exe saved for one entry. */
const MAX_SAVED_DACL_BYTES = 1024 * 1024;

const REPARSE_POINT_REFUSAL =
  "it is a reparse point (such as a OneDrive folder), whose reparse tag cannot be read without full Windows PowerShell";

/** The current user from whoami.exe (no shell, absolute path). */
export function readCurrentUser(
  context: FallbackContext,
): { readonly ok: true; readonly principal: WindowsAclPrincipal } | { readonly ok: false; readonly failure: string } {
  if (context.whoamiPath === undefined) return { ok: false, failure: "whoami.exe was not found next to Windows PowerShell" };
  const result = runTool(context, context.whoamiPath, ["/user", "/fo", "csv", "/nh"], DEFAULT_TIMEOUT_MS);
  const failure = describeToolFailure("whoami.exe", result, DEFAULT_TIMEOUT_MS);
  if (failure !== undefined) return { ok: false, failure };
  const sid = parseWhoamiUserSid(result.stdout);
  if (sid === undefined) return { ok: false, failure: "whoami.exe printed an unexpected result" };
  return { ok: true, principal: { userSid: sid, userToken: sddlTokenOfUser(sid) } };
}

/** Narrows a directory with icacls.exe by SID only (no account names). */
export function narrowWithIcacls(context: FallbackContext, principal: WindowsAclPrincipal): NarrowDirectory {
  return (target, foreignSids) => {
    if (context.icaclsPath === undefined) return "icacls.exe was not found next to Windows PowerShell";
    const namespaced = path.win32.toNamespacedPath(target);
    const grants = [principal.userSid, SYSTEM_SID, ADMINISTRATORS_SID].map((sid) => `*${sid}:(OI)(CI)F`);
    const narrowed = runTool(
      context,
      context.icaclsPath,
      [namespaced, "/inheritance:r", "/grant:r", ...grants, "/q"],
      MAX_NARROWING_TIMEOUT_MS,
    );
    const failure = describeToolFailure("icacls.exe", narrowed, MAX_NARROWING_TIMEOUT_MS);
    if (failure !== undefined || foreignSids.length === 0) return failure;
    const removed = runTool(
      context,
      context.icaclsPath,
      [namespaced, "/remove:g", ...foreignSids.map((sid) => `*${sid}`), "/q"],
      MAX_NARROWING_TIMEOUT_MS,
    );
    return describeToolFailure("icacls.exe", removed, MAX_NARROWING_TIMEOUT_MS);
  };
}

function reparsePointRefusal(target: string, strict: boolean): string | undefined {
  const doubt = (reason: string): string | undefined => (strict ? reason : undefined);
  let entry;
  try {
    entry = lstatSync(target);
  } catch (error) {
    return doubt(`it could not be examined (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
  if (entry.isSymbolicLink()) return "it is a link or junction";
  if (!entry.isDirectory()) return doubt("not a directory");
  const parent = path.win32.dirname(target);
  const name = path.win32.basename(target);
  if (parent === target || name.length === 0) return doubt("it is the root of a volume");
  let listing;
  try {
    listing = readdirSync(parent, { withFileTypes: true });
  } catch (error) {
    return doubt(
      `its folder could not be listed to rule out a reparse point (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`,
    );
  }
  const exact = listing.filter((candidate) => candidate.name === name);
  const matches = exact.length > 0 ? exact : listing.filter((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
  if (matches.length !== 1) return doubt("it could not be found in its folder's listing to rule out a reparse point");
  return matches[0]?.isSymbolicLink() === true ? REPARSE_POINT_REFUSAL : undefined;
}

function directoryIdentity(target: string): { readonly dev: bigint; readonly ino: bigint } | undefined {
  try {
    const entry = lstatSync(target, { bigint: true });
    return entry.isDirectory() && !entry.isSymbolicLink() ? { dev: entry.dev, ino: entry.ino } : undefined;
  } catch {
    return undefined;
  }
}

function createNarrowedDirectory(target: string, narrow: NarrowDirectory): string | undefined {
  try {
    mkdirSync(target);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unknown error";
  }
  const identity = directoryIdentity(target);
  if (identity === undefined) return "it was replaced right after it was created";
  const narrowFailure = narrow(target, []);
  if (narrowFailure !== undefined) return narrowFailure;
  let names: string[];
  try {
    names = readdirSync(target);
  } catch (error) {
    return `it could not be listed after it was made private (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`;
  }
  if (names.length > 0) return "entries appeared inside it before it was made private";
  const after = directoryIdentity(target);
  if (after === undefined || after.dev !== identity.dev || after.ino !== identity.ino) {
    return "it was replaced while it was made private";
  }
  return undefined;
}

/** The ConstrainedLanguage reads (tier 2): one run of the fixed script per chunk of paths. */
export function readWithConstrainedPowerShell(options: InspectWindowsAclsOptions, context: FallbackContext): ReadAll {
  return (paths) => {
    if (paths.some((target) => /[\r\n\0]/.test(target))) {
      return { ok: false, failure: "a path holds a line break, which the ConstrainedLanguage check cannot pass on" };
    }
    const chunks = chunkPaths(paths.map((target) => path.win32.toNamespacedPath(target)));
    if (chunks === undefined) return { ok: false, failure: "a path is too long to pass to Windows PowerShell" };
    const reads: WindowsAclRead[] = [];
    for (const chunk of chunks) {
      const result = context.run(options.powershellPath, [...POWERSHELL_ARGS, WINDOWS_ACL_CONSTRAINED_SCRIPT], {
        cwd: path.win32.dirname(options.powershellPath),
        env: { ...context.env, [PATHS_ENV_VAR]: chunk.join("\n") },
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
      });
      const failure = describeRunFailure(result, DEFAULT_TIMEOUT_MS, false);
      const parsed = failure === undefined ? parseConstrainedAclOutput(result.stdout, chunk.length) : undefined;
      if (parsed === undefined) {
        const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
        const fallback =
          failure !== undefined &&
          code !== "ETIMEDOUT" &&
          code !== "ENOBUFS" &&
          (result.signal === undefined || result.signal === null) &&
          constrainedRunPrintedNothing(result.stdout);
        return {
          ok: false,
          failure: `the ConstrainedLanguage check failed: ${failure ?? "Windows PowerShell printed an unexpected result"}`,
          ...(fallback ? { fallback: "icacls" as const } : {}),
        };
      }
      reads.push(...parsed);
    }
    return { ok: true, reads };
  };
}

export function removeScratch(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // A leftover empty-or-not scratch folder is private to the user; nothing more to do.
  }
}

function takeSavedFile(file: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r", 0o600);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.size > BigInt(MAX_SAVED_DACL_BYTES)) return undefined;
    const entry = lstatSync(file, { bigint: true });
    if (entry.isSymbolicLink() || entry.dev !== opened.dev || entry.ino !== opened.ino) return undefined;
    return readFileSync(fd);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
    try {
      rmSync(file, { force: true });
    } catch {
      // Removed with the scratch folder.
    }
  }
}

function entryPresence(target: string): "missing" | "present" | { readonly code: string } {
  try {
    lstatSync(target);
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : { code: code ?? "unknown error" };
  }
}

function readOneWithIcacls(
  target: string,
  context: FallbackContext,
  file: string,
): WindowsAclRead | { readonly failure: string } {
  if (context.icaclsPath === undefined) return { failure: "icacls.exe was not found next to Windows PowerShell" };
  const presence = entryPresence(target);
  if (presence === "missing") return { error: "missing" };
  if (presence !== "present") return { error: "error", type: presence.code };
  const result = runTool(
    context,
    context.icaclsPath,
    [path.win32.toNamespacedPath(target), "/save", file, "/q"],
    DEFAULT_TIMEOUT_MS,
  );
  if (result.error !== undefined || (result.signal !== undefined && result.signal !== null)) {
    return { failure: describeToolFailure("icacls.exe", result, DEFAULT_TIMEOUT_MS) ?? "icacls.exe failed" };
  }
  if (result.status !== 0) {
    takeSavedFile(file);
    return entryPresence(target) === "missing"
      ? { error: "missing" }
      : { error: "error", type: `icacls.exe exit code ${String(result.status)}` };
  }
  const content = takeSavedFile(file);
  if (content === undefined) return { error: "error", type: "the output of icacls.exe could not be read" };
  const dacl = parseIcaclsSavedDacl(content);
  if (dacl === undefined) return { error: "error", type: "icacls.exe saved an unexpected result" };
  return { sddl: dacl };
}

/** Opens and hardens the temporary scratch directory for icacls.exe saved DACLs. */
export function openIcaclsScratch(
  profileDir: string,
  context: FallbackContext,
  principal: WindowsAclPrincipal,
  narrow: NarrowDirectory,
):
  | { readonly ok: true; readonly dir: string; readonly identity: { readonly dev: number | bigint; readonly ino: number | bigint } }
  | { readonly ok: false; readonly failure: string } {
  let dir: string;
  try {
    dir = mkdtempSync(path.win32.join(profileDir, ".causoryn-acl-"));
  } catch (error) {
    return {
      ok: false,
      failure: `a private folder for the output of icacls.exe could not be created in your user profile (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`,
    };
  }
  const fail = (reason: string): { readonly ok: false; readonly failure: string } => {
    removeScratch(dir);
    return { ok: false, failure: `the private folder for the output of icacls.exe ${reason}` };
  };
  const identity = directoryIdentity(dir);
  if (identity === undefined) return fail("was replaced right after it was created");
  const narrowFailure = narrow(dir, []);
  if (narrowFailure !== undefined) return fail(`could not be made private (${narrowFailure})`);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    names = ["?"];
  }
  if (names.length > 0) return fail("held entries before it was made private");
  const after = directoryIdentity(dir);
  if (after === undefined || after.dev !== identity.dev || after.ino !== identity.ino) {
    return fail("was replaced while it was made private");
  }
  const own = readOneWithIcacls(dir, context, path.win32.join(dir, "self.acl"));
  if ("failure" in own) return fail(`could not be checked (${own.failure})`);
  if (!("sddl" in own) || !evaluateWindowsDataPathSddl(own.sddl, principal, "owner-only").ok) {
    return fail("is not private after narrowing");
  }
  return { ok: true, dir, identity };
}

/** Verifies after reading all ACLs that the scratch folder was neither swapped nor re-permissioned. */
export function scratchStillPrivate(
  dir: string,
  identity: { readonly dev: number | bigint; readonly ino: number | bigint },
  context: FallbackContext,
  principal: WindowsAclPrincipal,
): string | undefined {
  const now = directoryIdentity(dir);
  if (now === undefined || now.dev !== identity.dev || now.ino !== identity.ino) {
    return "the private folder for the output of icacls.exe was replaced while the ACLs were read (fail closed)";
  }
  const own = readOneWithIcacls(dir, context, path.win32.join(dir, "self-after.acl"));
  if ("failure" in own || !("sddl" in own) || !evaluateWindowsDataPathSddl(own.sddl, principal, "owner-only").ok) {
    return "the private folder for the output of icacls.exe was not private any more after the ACLs were read (fail closed)";
  }
  return undefined;
}

/** The reads without PowerShell (tier 3); paths already refused before reading are skipped. */
export function readWithIcacls(
  context: FallbackContext,
  scratch: string | undefined,
  refusedFirst: ReadonlyMap<number, unknown>,
): ReadAll {
  let counter = 0;
  return (paths) => {
    const reads: WindowsAclRead[] = [];
    for (const [index, target] of paths.entries()) {
      if (refusedFirst.has(index) || scratch === undefined) {
        reads.push({ error: "error", type: "refused before its ACL was read" });
        continue;
      }
      counter += 1;
      const read = readOneWithIcacls(target, context, path.win32.join(scratch, `${String(counter)}.acl`));
      if ("failure" in read) return { ok: false, failure: read.failure };
      reads.push(read);
    }
    return { ok: true, reads };
  };
}

function passesGate(target: NormalizedTarget, read: WindowsAclRead, principal: WindowsAclPrincipal): boolean {
  if ("error" in read) return read.error === "missing" && target.rule !== "parent";
  const rule = target.rule === "parent" ? "parent" : "no-write";
  return evaluateWindowsDataPathSddl(read.sddl, principal, rule, {
    volumeRoot: target.rule === "parent" && isVolumeRoot(target.path),
    inheritedByNewEntries: target.rule === "parent",
  }).ok;
}

interface MutableEntry {
  before: RawRead;
  narrowed: boolean;
  narrowError?: string | undefined;
  created: boolean;
  createError?: string | undefined;
  after?: RawRead | undefined;
}

/** Executes tier-2 or tier-3 check flow (gate -> create -> narrow -> re-read). */
export function runFallbackCheck(
  normalized: readonly NormalizedTarget[],
  apply: boolean,
  principal: WindowsAclPrincipal,
  readAll: ReadAll,
  narrow: NarrowDirectory,
): FallbackOutcome {
  const paths = normalized.map((target) => target.path);
  const first = readAll(paths);
  if (!first.ok) return first;
  const reads = first.reads;
  const gate = normalized.every((target, index) => passesGate(target, reads[index] as WindowsAclRead, principal));
  const entries: MutableEntry[] = reads.map((before) => ({ before, narrowed: false, created: false }));
  const holdsStaleFile = (directory: number): boolean =>
    normalized.some((target, index) => {
      if (target.narrow || target.rule !== "owner-only" || indexOfOwnedDirectory(normalized, target.path) !== directory) {
        return false;
      }
      return keptInheritedEntries({ before: reads[index] as RawRead, narrowed: false, created: false }, principal);
    });
  let changed = false;
  let stopped = false;
  if (gate && apply) {
    for (const [index, target] of normalized.entries()) {
      const before = reads[index] as RawRead;
      if (!target.create || !("error" in before) || before.error !== "missing") continue;
      const failure = createNarrowedDirectory(target.path, narrow);
      changed = true;
      const entry = entries[index] as MutableEntry;
      if (failure !== undefined) {
        entry.createError = failure;
        stopped = true;
        break;
      }
      entry.created = true;
    }
  }
  if (gate && !stopped) {
    for (const [index, target] of normalized.entries()) {
      const before = reads[index] as RawRead;
      if (!target.narrow || !("sddl" in before)) continue;
      const ownerOnly = evaluateWindowsDataPathSddl(before.sddl, principal, "owner-only").ok;
      if (ownerOnly && !holdsStaleFile(index)) continue;
      const entry = entries[index] as MutableEntry;
      if (!apply) {
        if (!ownerOnly) entry.narrowError = reparsePointRefusal(target.path, false);
        continue;
      }
      const refusal = reparsePointRefusal(target.path, true);
      if (refusal !== undefined) {
        entry.narrowError = refusal;
        break;
      }
      const failure = narrow(target.path, foreignExplicitSids(before.sddl, principal));
      changed = true;
      if (failure !== undefined) {
        entry.narrowError = failure;
        break;
      }
      entry.narrowed = true;
    }
  }
  if (changed) {
    const second = readAll(paths);
    if (!second.ok) return { ok: false, failure: second.failure };
    second.reads.forEach((read, index) => {
      (entries[index] as MutableEntry).after = read;
    });
  }
  return { ok: true, read: entries.map((entry) => ({ principal, entry })) };
}

/** Refuses any path whose ancestor folder inside the user profile fails the no-write rule. */
export function refuseOpenAncestors(
  normalized: readonly NormalizedTarget[],
  profileDir: string | undefined,
  context: FallbackContext,
  ownerUnknown: WindowsAclPrincipal,
  scratch: string,
  refusedFirst: Map<number, { readonly reason: string; readonly outsideProfile: boolean }>,
): string | undefined {
  const verdicts = new Map<string, string | null>();
  let counter = 0;
  for (const [index, target] of normalized.entries()) {
    if (refusedFirst.has(index)) continue;
    const ancestors = windowsProfileAncestors(target.path, profileDir);
    if (ancestors === undefined) {
      refusedFirst.set(index, {
        reason: "the folders above it inside your user profile could not be listed (fail closed)",
        outsideProfile: false,
      });
      continue;
    }
    for (const ancestor of ancestors) {
      const key = comparableDrivePath(ancestor);
      let verdict = verdicts.get(key);
      if (verdict === undefined) {
        counter += 1;
        const read = readOneWithIcacls(ancestor, context, path.win32.join(scratch, `ancestor-${String(counter)}.acl`));
        if ("failure" in read) return read.failure;
        if ("sddl" in read) {
          const judged = evaluateWindowsDataPathSddl(read.sddl, ownerUnknown, "no-write");
          verdict = judged.ok ? null : judged.reason;
        } else {
          verdict = read.error === "missing" ? "it disappeared during the check" : `its ACL could not be read (${read.type})`;
        }
        verdicts.set(key, verdict);
      }
      if (verdict !== null) {
        refusedFirst.set(index, {
          reason: `the folder ${ancestor} above it is not protected: ${verdict}; without Windows PowerShell the owner of a path cannot be read, so every folder from your user profile down to a data path must keep other accounts from writing it (fail closed)`,
          outsideProfile: false,
        });
        break;
      }
    }
  }
  return undefined;
}
