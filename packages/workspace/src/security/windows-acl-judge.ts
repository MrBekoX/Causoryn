/**
 * Tier-1 FullLanguage PowerShell runner and unified target-judging logic
 * shared across all Windows ACL inspection tiers.
 */
import path from "node:path";

import {
  describeRunFailure,
  parseScriptOutput,
  restrictedLanguageModeOf,
  selectWindowsAclFallback,
} from "./windows-acl-parsers.js";
import { buildWindowsAclEnvironment, chunkPaths, defaultRunner } from "./windows-acl-profile.js";
import { WINDOWS_ACL_SCRIPT } from "./windows-acl-scripts.js";
import { evaluateWindowsDataPathSddl, isVolumeRoot } from "./windows-acl-sddl.js";
import {
  CREATE_ENV_VAR,
  DEFAULT_TIMEOUT_MS,
  INSIDE_ENV_VAR,
  MAX_NARROWING_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  NARROW_ENV_VAR,
  NARROW_TIMEOUT_PER_DIRECTORY_MS,
  PARENT_ENV_VAR,
  PARENT_ROOT_ENV_VAR,
  PATHS_ENV_VAR,
  POWERSHELL_ARGS,
  type FullLanguageOutcome,
  type InspectWindowsAclsOptions,
  type NormalizedTarget,
  type RawEntry,
  type ReadItem,
  type WindowsAclFallback,
  type WindowsAclPathResult,
  type WindowsAclPrincipal,
  type WindowsAclTarget,
} from "./windows-acl-types.js";

export function normalizeTarget(target: string | WindowsAclTarget, apply: boolean): NormalizedTarget {
  if (typeof target === "string") return { path: target, rule: "no-write", narrow: false, create: false };
  const create = apply && target.create === true;
  const narrow = target.narrow === true || create;
  return { path: target.path, rule: narrow ? "owner-only" : (target.rule ?? "no-write"), narrow, create };
}

function comparableWindowsPath(target: string): string {
  return path.win32.resolve(target).toLowerCase();
}

/** The index of the `narrow` target that is the directory `file` lies in, if any. */
export function indexOfOwnedDirectory(targets: readonly NormalizedTarget[], file: string): number | undefined {
  const directory = comparableWindowsPath(path.win32.dirname(file));
  const index = targets.findIndex((target) => target.narrow && comparableWindowsPath(target.path) === directory);
  return index === -1 ? undefined : index;
}

/** Whether a `narrow` target's first read passes the no-write rule but not the owner-only rule. */
function needsNarrowing(entry: RawEntry, principal: WindowsAclPrincipal): boolean {
  if (!("sddl" in entry.before)) return false;
  return (
    evaluateWindowsDataPathSddl(entry.before.sddl, principal, "no-write").ok &&
    !evaluateWindowsDataPathSddl(entry.before.sddl, principal, "owner-only").ok
  );
}

/**
 * Whether an owner-only file fails the owner-only rule only through entries
 * it inherited (left over from an interrupted narrowing of its directory).
 */
export function keptInheritedEntries(entry: RawEntry, principal: WindowsAclPrincipal): boolean {
  if (!("sddl" in entry.before)) return false;
  return (
    !evaluateWindowsDataPathSddl(entry.before.sddl, principal, "owner-only").ok &&
    evaluateWindowsDataPathSddl(entry.before.sddl, principal, "owner-only", { ignoreInherited: true }).ok
  );
}

function judgeCreated(target: NormalizedTarget, entry: RawEntry, principal: WindowsAclPrincipal): WindowsAclPathResult {
  if (entry.createError !== undefined) {
    return { state: "refused", reason: `it could not be created (${entry.createError}; fail closed)`, createFailed: true };
  }
  if (!entry.created) {
    return {
      state: "refused",
      reason: "it was not created, because another data path was refused or could not be checked (fail closed)",
    };
  }
  const final = entry.after;
  if (final === undefined || !("sddl" in final)) {
    const type = final !== undefined && "error" in final && final.error === "error" ? final.type : "missing";
    return { state: "refused", reason: `its ACL could not be read after it was created (${type}; fail closed)` };
  }
  for (const rule of ["no-write", target.rule] as const) {
    const verdict = evaluateWindowsDataPathSddl(final.sddl, principal, rule);
    if (!verdict.ok) return { state: "refused", reason: verdict.reason };
  }
  return { state: "private", created: true };
}

function judge(
  target: NormalizedTarget,
  entry: RawEntry,
  principal: WindowsAclPrincipal,
  predict: boolean,
  parentNeedsNarrowing: boolean,
): WindowsAclPathResult {
  const refused = (reason: string): WindowsAclPathResult => ({ state: "refused", reason });
  const { before } = entry;
  if ("error" in before && before.error === "error") {
    return refused(`its ACL could not be read (${before.type}; fail closed)`);
  }
  if (target.create && "error" in before) return judgeCreated(target, entry, principal);
  const gateRule = target.rule === "parent" ? "parent" : "no-write";
  const ruleOptions = { volumeRoot: target.rule === "parent" && isVolumeRoot(target.path) };
  if ("sddl" in before) {
    const verdict = evaluateWindowsDataPathSddl(before.sddl, principal, gateRule, ruleOptions);
    if (!verdict.ok) return refused(verdict.reason);
  }
  if (entry.narrowError !== undefined) {
    return refused(
      `it could not be made private to the current user, SYSTEM and Administrators (${entry.narrowError}; fail closed)`,
    );
  }
  const final = entry.after ?? before;
  if ("error" in final) {
    return final.error === "missing"
      ? { state: "missing" }
      : refused(`its ACL could not be read again after narrowing (${final.type}; fail closed)`);
  }
  if (!("sddl" in before)) {
    const verdict = evaluateWindowsDataPathSddl(final.sddl, principal, gateRule, ruleOptions);
    if (!verdict.ok) return refused(verdict.reason);
  }
  if (predict && target.narrow && needsNarrowing(entry, principal)) return { state: "needs-narrowing" };
  const verdict = evaluateWindowsDataPathSddl(final.sddl, principal, target.rule, {
    ...ruleOptions,
    ignoreInherited: predict && parentNeedsNarrowing,
  });
  if (!verdict.ok) {
    const leftAsItWas = !predict && target.narrow && !entry.narrowed && needsNarrowing(entry, principal);
    return refused(
      leftAsItWas ? `${verdict.reason}; Causoryn makes it private itself once no other data path is refused` : verdict.reason,
    );
  }
  return entry.narrowed ? { state: "private", narrowed: true } : { state: "private" };
}

/** The full-language .NET script (tier 1): one run for any realistic list. */
export function runFullLanguageCheck(
  normalized: readonly NormalizedTarget[],
  options: InspectWindowsAclsOptions,
  apply: boolean,
): FullLanguageOutcome {
  const stop = (failure: string, fallback?: WindowsAclFallback, reason: string = failure): FullLanguageOutcome => ({
    ok: false,
    failure,
    reason,
    ...(fallback === undefined ? {} : { fallback }),
  });
  const chunks = chunkPaths(normalized.map((target) => path.win32.toNamespacedPath(target.path)));
  if (chunks === undefined) return stop("a path is too long to pass to Windows PowerShell");
  if (apply && chunks.length > 1 && normalized.some((target) => target.narrow)) {
    return stop("too many paths to check and narrow in one Windows PowerShell run");
  }
  const narrowCount = apply ? normalized.filter((target) => target.narrow).length : 0;
  const timeoutMs =
    options.timeoutMs ??
    (narrowCount === 0
      ? DEFAULT_TIMEOUT_MS
      : Math.min(DEFAULT_TIMEOUT_MS + NARROW_TIMEOUT_PER_DIRECTORY_MS * narrowCount, MAX_NARROWING_TIMEOUT_MS));
  const run = options.run ?? defaultRunner;
  const baseEnv = buildWindowsAclEnvironment(options.powershellPath, options.env ?? process.env);
  const read: ReadItem[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const narrowIndexes = new Set<number>();
    const createIndexes = new Set<number>();
    const parentIndexes: number[] = [];
    const parentRootIndexes: number[] = [];
    const inside: Array<{ readonly i: number; readonly p: number }> = [];
    const chunkTargets = normalized.slice(offset, offset + chunk.length);
    chunkTargets.forEach((target, index) => {
      if (target.rule === "parent") (isVolumeRoot(target.path) ? parentRootIndexes : parentIndexes).push(index);
      if (!apply) return;
      if (target.narrow) narrowIndexes.add(index);
      if (target.create) createIndexes.add(index);
      if (!target.narrow && target.rule === "owner-only") {
        const directory = indexOfOwnedDirectory(chunkTargets, target.path);
        if (directory !== undefined) inside.push({ i: index, p: directory });
      }
    });
    const result = run(options.powershellPath, [...POWERSHELL_ARGS, WINDOWS_ACL_SCRIPT], {
      cwd: path.win32.dirname(options.powershellPath),
      env: {
        ...baseEnv,
        [PATHS_ENV_VAR]: JSON.stringify(chunk),
        [NARROW_ENV_VAR]: JSON.stringify([...narrowIndexes]),
        [CREATE_ENV_VAR]: JSON.stringify([...createIndexes]),
        [PARENT_ENV_VAR]: JSON.stringify(parentIndexes),
        [PARENT_ROOT_ENV_VAR]: JSON.stringify(parentRootIndexes),
        [INSIDE_ENV_VAR]: JSON.stringify(inside),
      },
      timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });
    const failure = describeRunFailure(result, timeoutMs, narrowIndexes.size > 0);
    if (failure !== undefined) return stop(failure, selectWindowsAclFallback(result));
    const languageMode = restrictedLanguageModeOf(result.stdout);
    if (languageMode !== undefined) {
      const reason = `Windows PowerShell runs in ${languageMode} mode (AppLocker or WDAC script enforcement)`;
      return stop(`${reason}, so Causoryn cannot check the data directory ACL on this machine`, "constrained-powershell", reason);
    }
    const parsed = parseScriptOutput(result.stdout, chunk.length, narrowIndexes, createIndexes);
    if (parsed === undefined) return stop("Windows PowerShell printed an unexpected result");
    for (const entry of parsed.entries) read.push({ principal: parsed.principal, entry });
    offset += chunk.length;
  }
  return { ok: true, read };
}

/** Judges what a check read (any tier) under each target's rule and narrowing mode. */
export function judgeReads(
  normalized: readonly NormalizedTarget[],
  read: readonly ReadItem[],
  apply: boolean,
): WindowsAclPathResult[] {
  const toNarrow = new Set<string>();
  const narrowAgain = new Set<number>();
  if (!apply) {
    normalized.forEach((target, index) => {
      const item = read[index];
      if (target.narrow && item !== undefined && needsNarrowing(item.entry, item.principal)) {
        toNarrow.add(comparableWindowsPath(target.path));
      }
    });
    normalized.forEach((target, index) => {
      const item = read[index];
      if (target.narrow || target.rule !== "owner-only" || item === undefined || !keptInheritedEntries(item.entry, item.principal)) {
        return;
      }
      const directory = indexOfOwnedDirectory(normalized, target.path);
      if (directory === undefined || toNarrow.has(comparableWindowsPath(normalized[directory]?.path ?? ""))) return;
      const owner = read[directory];
      if (owner === undefined || !("sddl" in owner.entry.before)) return;
      if (!evaluateWindowsDataPathSddl(owner.entry.before.sddl, owner.principal, "owner-only").ok) return;
      narrowAgain.add(directory);
    });
    for (const directory of narrowAgain) toNarrow.add(comparableWindowsPath(normalized[directory]?.path ?? ""));
  }
  return normalized.map((target, index): WindowsAclPathResult => {
    const item = read[index] as ReadItem;
    if (narrowAgain.has(index)) return { state: "needs-narrowing" };
    const parentNeedsNarrowing = toNarrow.has(comparableWindowsPath(path.win32.dirname(target.path)));
    return judge(target, item.entry, item.principal, !apply, parentNeedsNarrowing);
  });
}
