/**
 * `@causoryn/workspace/security` — Windows data-directory ACL evaluation,
 * SDDL policy enforcement, and tiered fallback inspection.
 */
export {
  buildWindowsAclEnvironment,
  defaultWindowsProfileDir,
  describeWindowsSid,
  evaluateWindowsDataPathSddl,
  inspectWindowsAcls,
  inspectWindowsAclsTiered,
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
} from "./windows-acl.js";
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
} from "./windows-acl.js";
