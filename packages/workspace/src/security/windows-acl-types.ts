/**
 * Shared public and internal types and policy bitmask constants for
 * `@causoryn/workspace/security`.
 */

/** `%SystemRoot%\System32\` + this = Windows PowerShell 5.1 (present on every supported Windows). */
export const WINDOWS_POWERSHELL_RELATIVE_PATH = "WindowsPowerShell\\v1.0\\powershell.exe";

/** Environment variable that carries the JSON array of paths to the script. */
export const PATHS_ENV_VAR = "CAUSORYN_ACL_PATHS";

/** Environment variable that carries the JSON array of the (0-based) indexes of the directories to narrow. */
export const NARROW_ENV_VAR = "CAUSORYN_ACL_NARROW";

/** Environment variable that carries the JSON array of the indexes of the directories to create (top down). */
export const CREATE_ENV_VAR = "CAUSORYN_ACL_CREATE";

/** Environment variable that carries the JSON array of the indexes of the paths judged by the `parent` rule. */
export const PARENT_ENV_VAR = "CAUSORYN_ACL_PARENT";

/** Environment variable that carries the JSON array of the indexes of the volume roots judged by the `parent` rule. */
export const PARENT_ROOT_ENV_VAR = "CAUSORYN_ACL_PARENT_ROOT";

/** Environment variable that carries the index files inside owned directories, as `[{ "i": file, "p": directory }]`. */
export const INSIDE_ENV_VAR = "CAUSORYN_ACL_INSIDE";

/** Upper bound of one PowerShell run (startup is about 0.3-0.5 s). */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** Extra time per directory a run may narrow, and the cap of a run that narrows. */
export const NARROW_TIMEOUT_PER_DIRECTORY_MS = 10_000;
export const MAX_NARROWING_TIMEOUT_MS = 60_000;

/** Upper bound of the script's stdout. */
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Longest JSON path list passed in one run (a Windows environment variable holds at most 32,767 characters). */
export const MAX_PATHS_JSON_LENGTH = 30_000;

export const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-NoLogo",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
] as const;

export const SYSTEM_SID = "S-1-5-18";
export const ADMINISTRATORS_SID = "S-1-5-32-544";
export const CREATOR_OWNER_SID = "S-1-3-0";
export const OWNER_RIGHTS_SID = "S-1-3-4";

/**
 * NT SERVICE\TrustedInstaller (the same SID on every machine): it owns `C:\`
 * and other operating-system directories, so the `parent` rule trusts it.
 */
export const TRUSTED_INSTALLER_SID =
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

export const SID_PATTERN = /^S-1-\d{1,15}(?:-\d{1,10})+$/;

/** Rights that let a principal change the entry, its contents, name, owner or permissions. */
export const WRITE_CAPABLE_RIGHTS = 0x530d0156;

/** Every right a file or directory ACE can carry; bits outside this mask fail closed. */
export const KNOWN_FILE_RIGHTS = 0xf31f01ff;

/** Rights that let a principal read an entry's data or list a directory's contents. */
export const READ_CAPABLE_RIGHTS = 0x92000001;

/** Bits the PowerShell pre-check refuses for another SID under the no-write rule. */
export const NO_WRITE_REFUSED_BITS = (WRITE_CAPABLE_RIGHTS | ~KNOWN_FILE_RIGHTS) >>> 0;

/** Bits the PowerShell check refuses for another SID under the owner-only rule. */
export const OWNER_ONLY_REFUSED_BITS = (NO_WRITE_REFUSED_BITS | READ_CAPABLE_RIGHTS) >>> 0;

/** Rights refused for another SID by the `parent` rule. */
export const PARENT_REFUSED_RIGHTS = 0x130d0040;

/** The `parent` rule for the root directory of a volume (`D:\`), which cannot be deleted or renamed. */
export const PARENT_ROOT_REFUSED_RIGHTS = (PARENT_REFUSED_RIGHTS & ~0x10000) >>> 0;

/** Cloud Files reparse tag mask/value (`IO_REPARSE_TAG_CLOUD`..`IO_REPARSE_TAG_CLOUD_F`). */
export const CLOUD_FILES_TAG_MASK = 0xffff0fff;
export const CLOUD_FILES_TAG_VALUE = 0x9000001a;

/** Bits the PowerShell check refuses for another SID under the `parent` rule. */
export const PARENT_REFUSED_BITS = (PARENT_REFUSED_RIGHTS | ~KNOWN_FILE_RIGHTS) >>> 0;

/** The same for a volume root. */
export const PARENT_ROOT_REFUSED_BITS = (PARENT_ROOT_REFUSED_RIGHTS | ~KNOWN_FILE_RIGHTS) >>> 0;

export type WindowsAclRule = "no-write" | "owner-only" | "parent";

/** One path to check. */
export interface WindowsAclTarget {
  readonly path: string;
  /** Default `no-write`; a `narrow` target is always `owner-only`. */
  readonly rule?: WindowsAclRule | undefined;
  readonly narrow?: boolean | undefined;
  readonly create?: boolean | undefined;
}

/** The current user, as the SID and as the SDDL token Windows writes for it. */
export interface WindowsAclPrincipal {
  readonly userSid: string;
  readonly userToken?: string | undefined;
  readonly ownerUnknown?: boolean | undefined;
}

export type WindowsAclVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface WindowsAclEvaluationOptions {
  readonly ignoreInherited?: boolean | undefined;
  readonly volumeRoot?: boolean | undefined;
  readonly inheritedByNewEntries?: boolean | undefined;
}

export type WindowsAclPathResult =
  | { readonly state: "private"; readonly narrowed?: true; readonly created?: true }
  | { readonly state: "missing" }
  | {
      readonly state: "refused";
      readonly reason: string;
      readonly createFailed?: true;
      readonly outsideProfile?: true;
    }
  | { readonly state: "needs-narrowing" };

export type WindowsAclMethod = "powershell" | "constrained-powershell" | "icacls";

export type WindowsAclInspection =
  | {
      readonly ok: true;
      readonly results: readonly WindowsAclPathResult[];
      readonly method?: WindowsAclMethod;
    }
  | {
      readonly ok: false;
      readonly failure: string;
      readonly method?: WindowsAclMethod;
    };

export interface WindowsAclRunOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface WindowsAclRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly error?: Error | undefined;
  readonly signal?: NodeJS.Signals | null | undefined;
}

/** Starts one process and waits for it (injectable for tests; the default is spawnSync without a shell). */
export type WindowsAclRunner = (
  executable: string,
  args: readonly string[],
  options: WindowsAclRunOptions,
) => WindowsAclRunResult;

export interface InspectWindowsAclsOptions {
  readonly powershellPath: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  readonly run?: WindowsAclRunner | undefined;
  readonly narrowing?: "predict" | "apply" | undefined;
}

/** One read of a path by a check: its SDDL, missing, or why it could not be read. */
export type RawRead =
  | { readonly sddl: string }
  | { readonly error: "missing" }
  | { readonly error: "error"; readonly type: string };

export type WindowsAclRead = RawRead;

export interface RawEntry {
  readonly before: RawRead;
  readonly narrowed: boolean;
  readonly narrowError?: string | undefined;
  readonly created: boolean;
  readonly createError?: string | undefined;
  readonly after?: RawRead | undefined;
}

export interface NormalizedTarget {
  readonly path: string;
  readonly rule: WindowsAclRule;
  readonly narrow: boolean;
  readonly create: boolean;
}

export interface ReadItem {
  readonly principal: WindowsAclPrincipal;
  readonly entry: RawEntry;
}

export type WindowsAclFallback = "constrained-powershell" | "icacls";

export type FullLanguageOutcome =
  | { readonly ok: true; readonly read: readonly ReadItem[] }
  | {
      readonly ok: false;
      readonly failure: string;
      readonly reason: string;
      readonly fallback?: WindowsAclFallback | undefined;
    };

/** File-system reads of the profile rule (injectable for tests). */
export interface WindowsProfileFileSystem {
  readonly lstat: (target: string) => { readonly isSymbolicLink: () => boolean } | undefined;
  readonly realpath: (target: string) => string;
}

export interface InspectWindowsAclsTieredOptions extends InspectWindowsAclsOptions {
  readonly icaclsPath?: string | undefined;
  readonly whoamiPath?: string | undefined;
  readonly profileDir?: string | undefined;
  readonly icaclsScratch?: boolean | undefined;
}

/** What the fallback checks start their tools with. */
export interface FallbackContext {
  readonly run: WindowsAclRunner;
  readonly env: Record<string, string>;
  readonly icaclsPath: string | undefined;
  readonly whoamiPath: string | undefined;
}

export type NarrowDirectory = (target: string, foreignSids: readonly string[]) => string | undefined;

export type ReadAll = (
  paths: readonly string[],
) =>
  | { readonly ok: true; readonly reads: readonly WindowsAclRead[] }
  | { readonly ok: false; readonly failure: string; readonly fallback?: "icacls" | undefined };

export type FallbackOutcome =
  | { readonly ok: true; readonly read: readonly ReadItem[] }
  | { readonly ok: false; readonly failure: string; readonly fallback?: "icacls" | undefined };
