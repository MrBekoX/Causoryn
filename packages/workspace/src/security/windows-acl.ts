/**
 * Windows ACL check of Causoryn's data paths (F41 / F48 on Windows).
 *
 * Single-source facade (`@causoryn/workspace/security`) shared by the MCP
 * server startup check and the bundled CLI (`causoryn doctor`).
 */
import path from "node:path";

import {
  narrowWithIcacls,
  openIcaclsScratch,
  readCurrentUser,
  readWithConstrainedPowerShell,
  readWithIcacls,
  refuseOpenAncestors,
  removeScratch,
  runFallbackCheck,
  scratchStillPrivate,
} from "./windows-acl-fallback.js";
import { judgeReads, normalizeTarget, runFullLanguageCheck } from "./windows-acl-judge.js";
import {
  parseConstrainedAclOutput,
  parseIcaclsSavedDacl,
  parseWhoamiUserSid,
  selectWindowsAclFallback,
  windowsAclMethodNotice,
} from "./windows-acl-parsers.js";
import {
  buildWindowsAclEnvironment,
  defaultRunner,
  defaultWindowsProfileDir,
  system32Of,
  windowsProfileAncestors,
  windowsProfileLocationProblem,
} from "./windows-acl-profile.js";
import { WINDOWS_ACL_CONSTRAINED_SCRIPT, WINDOWS_ACL_SCRIPT } from "./windows-acl-scripts.js";
import { describeWindowsSid, evaluateWindowsDataPathSddl } from "./windows-acl-sddl.js";
import {
  WINDOWS_POWERSHELL_RELATIVE_PATH,
  type FallbackContext,
  type InspectWindowsAclsOptions,
  type InspectWindowsAclsTieredOptions,
  type WindowsAclEvaluationOptions,
  type WindowsAclInspection,
  type WindowsAclMethod,
  type WindowsAclPathResult,
  type WindowsAclPrincipal,
  type WindowsAclRead,
  type WindowsAclRule,
  type WindowsAclRunOptions,
  type WindowsAclRunResult,
  type WindowsAclRunner,
  type WindowsAclTarget,
  type WindowsAclVerdict,
  type WindowsProfileFileSystem,
} from "./windows-acl-types.js";

export {
  buildWindowsAclEnvironment,
  defaultWindowsProfileDir,
  describeWindowsSid,
  evaluateWindowsDataPathSddl,
  parseConstrainedAclOutput,
  parseIcaclsSavedDacl,
  parseWhoamiUserSid,
  selectWindowsAclFallback,
  WINDOWS_ACL_CONSTRAINED_SCRIPT,
  WINDOWS_ACL_SCRIPT,
  WINDOWS_POWERSHELL_RELATIVE_PATH,
  windowsAclMethodNotice,
  windowsProfileAncestors,
  windowsProfileLocationProblem,
};
export type {
  InspectWindowsAclsOptions,
  InspectWindowsAclsTieredOptions,
  WindowsAclEvaluationOptions,
  WindowsAclInspection,
  WindowsAclMethod,
  WindowsAclPathResult,
  WindowsAclPrincipal,
  WindowsAclRead,
  WindowsAclRule,
  WindowsAclRunner,
  WindowsAclRunOptions,
  WindowsAclRunResult,
  WindowsAclTarget,
  WindowsAclVerdict,
  WindowsProfileFileSystem,
};

/**
 * Reads the security descriptor of every target with Windows PowerShell
 * (tier 1) and judges it with `evaluateWindowsDataPathSddl` under its rule.
 */
export function inspectWindowsAcls(
  targets: readonly (string | WindowsAclTarget)[],
  options: InspectWindowsAclsOptions,
): WindowsAclInspection {
  if (targets.length === 0) return { ok: true, results: [] };
  const apply = options.narrowing === "apply";
  const normalized = targets.map((target) => normalizeTarget(target, apply));
  const outcome = runFullLanguageCheck(normalized, options, apply);
  if (!outcome.ok) return { ok: false, failure: outcome.failure };
  return { ok: true, results: judgeReads(normalized, outcome.read, apply) };
}

/**
 * Tiered Windows data-path ACL check: tries tier 1 (FullLanguage .NET), falls
 * back to tier 2 (ConstrainedLanguage `Get-Acl`) and tier 3 (`whoami.exe` +
 * `icacls.exe` inside the user profile) on locked-down machines.
 */
export function inspectWindowsAclsTiered(
  targets: readonly (string | WindowsAclTarget)[],
  options: InspectWindowsAclsTieredOptions,
): WindowsAclInspection {
  if (targets.length === 0) return { ok: true, method: "powershell", results: [] };
  const apply = options.narrowing === "apply";
  const normalized = targets.map((target) => normalizeTarget(target, apply));
  const full = runFullLanguageCheck(normalized, options, apply);
  if (full.ok) return { ok: true, method: "powershell", results: judgeReads(normalized, full.read, apply) };
  if (full.fallback === undefined) return { ok: false, failure: full.failure };
  const system32 = system32Of(options.powershellPath);
  const context: FallbackContext = {
    run: options.run ?? defaultRunner,
    env: buildWindowsAclEnvironment(options.powershellPath, options.env ?? process.env),
    icaclsPath: options.icaclsPath ?? (system32 === undefined ? undefined : path.win32.join(system32, "icacls.exe")),
    whoamiPath: options.whoamiPath ?? (system32 === undefined ? undefined : path.win32.join(system32, "whoami.exe")),
  };
  const user = readCurrentUser(context);
  if (!user.ok) return { ok: false, failure: `${full.reason}; ${user.failure}` };
  const { principal } = user;
  const narrow = narrowWithIcacls(context, principal);
  let reasons = full.reason;
  if (full.fallback === "constrained-powershell") {
    const constrained = runFallbackCheck(
      normalized,
      apply,
      principal,
      readWithConstrainedPowerShell(options, context),
      narrow,
    );
    if (constrained.ok) {
      return { ok: true, method: "constrained-powershell", results: judgeReads(normalized, constrained.read, apply) };
    }
    reasons = `${reasons}; ${constrained.failure}`;
    if (constrained.fallback !== "icacls") return { ok: false, failure: reasons };
  }
  const ownerUnknown: WindowsAclPrincipal = { ...principal, ownerUnknown: true };
  const profileDir = options.profileDir ?? defaultWindowsProfileDir();
  const refusedFirst = new Map<number, { readonly reason: string; readonly outsideProfile: boolean }>();
  normalized.forEach((target, index) => {
    const problem = windowsProfileLocationProblem(target.path, profileDir);
    if (problem !== undefined) refusedFirst.set(index, { reason: problem, outsideProfile: true });
  });
  let scratch: string | undefined;
  let scratchIdentity: { readonly dev: number | bigint; readonly ino: number | bigint } | undefined;
  if (refusedFirst.size < normalized.length && profileDir !== undefined) {
    if (options.icaclsScratch === false) {
      return {
        ok: false,
        method: "icacls",
        failure: `${reasons}; the check without PowerShell saves each ACL with icacls.exe into a temporary private folder in your user profile, and this read-only check creates nothing, so it read no ACL (the MCP server runs that check when it starts)`,
      };
    }
    const opened = openIcaclsScratch(profileDir, context, ownerUnknown, narrow);
    if (!opened.ok) return { ok: false, failure: `${reasons}; ${opened.failure}` };
    scratch = opened.dir;
    scratchIdentity = opened.identity;
  }
  try {
    if (scratch !== undefined) {
      const ancestors = refuseOpenAncestors(normalized, profileDir, context, ownerUnknown, scratch, refusedFirst);
      if (ancestors !== undefined) return { ok: false, failure: `${reasons}; ${ancestors}` };
    }
    const outcome = runFallbackCheck(normalized, apply, ownerUnknown, readWithIcacls(context, scratch, refusedFirst), narrow);
    if (!outcome.ok) return { ok: false, failure: `${reasons}; ${outcome.failure}` };
    if (scratch !== undefined && scratchIdentity !== undefined) {
      const swapped = scratchStillPrivate(scratch, scratchIdentity, context, ownerUnknown);
      if (swapped !== undefined) return { ok: false, failure: `${reasons}; ${swapped}` };
    }
    const results = judgeReads(normalized, outcome.read, apply).map((result, index): WindowsAclPathResult => {
      const refused = refusedFirst.get(index);
      if (refused === undefined) return result;
      return refused.outsideProfile
        ? { state: "refused", reason: refused.reason, outsideProfile: true }
        : { state: "refused", reason: refused.reason };
    });
    return { ok: true, method: "icacls", results };
  } finally {
    if (scratch !== undefined) removeScratch(scratch);
  }
}
