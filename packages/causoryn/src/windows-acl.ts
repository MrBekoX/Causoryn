/**
 * Windows ACL check of Causoryn's data paths (F41 / F48 on Windows).
 *
 * On POSIX the data directories and database files are refused when another
 * uid owns them or group/others can write them. Windows has no uid: Node's
 * `fs.stat` reports uid 0 and synthetic modes, and `chmod` changes nothing.
 * This module reads each path's security descriptor once per check with
 * Windows PowerShell (one process for every path; the paths travel as JSON in
 * an environment variable, never in the script or the command line; the
 * process gets a minimal environment, see buildWindowsAclEnvironment) and
 * applies the same rules:
 * - `no-write` (POSIX: owned by the uid, no group/other write): the owner
 *   must be the current user, SYSTEM or Administrators, and no allow entry
 *   may give any other SID a right that writes, deletes, renames or
 *   re-permissions the entry; read-only access by others is allowed. Used for
 *   paths Causoryn does not own (a data directory the user supplied, a
 *   declared database and its directory).
 * - `owner-only` (POSIX: a 0700 directory and what is inside it): also no
 *   allow entry may give another SID a right that reads the data or lists the
 *   directory (READ_CAPABLE_RIGHTS). Used for the directories Causoryn owns
 *   and the index files inside them.
 * - `parent` (the existing directory a new data directory is created in):
 *   owned by the current user, SYSTEM, Administrators or TrustedInstaller,
 *   and no allow entry may give another SID a right that deletes or renames
 *   it (unless it is a volume root, which cannot be) or the entries inside
 *   it, or re-permissions or takes over the directory
 *   (PARENT_REFUSED_RIGHTS); creating entries in it stays allowed (a drive's
 *   root lets Authenticated Users do that).
 * The directories Causoryn owns are narrowed like POSIX chmod 0700 when they
 * are not owner-only yet, in the same run and only after every path passed
 * its rule (no-write, or parent): a protected DACL (nothing inherited from
 * the parent) that gives full control, inherited by everything inside, to
 * the current user, SYSTEM and Administrators only; the owner is kept.
 * Windows passes the new inheritable entries on to the entries inside that
 * inherit (an entry set on a file itself stays, and such a file is refused).
 * The directories that do not exist yet (`create`) are created in that run,
 * after that check, with the same protected DACL from the start (POSIX
 * creates them 0700), so whatever the folder they are created in passes on
 * (a data drive's root gives Authenticated Users Modify on new folders) never
 * reaches them. Then every path is read again and judged by its rule.
 * `causoryn doctor` never creates or narrows: it reports what the server
 * would narrow.
 * Anything it cannot evaluate fails closed: a NULL or missing DACL, a
 * descriptor it cannot parse, an ACE type it does not fully parse
 * (conditional, callback, object, resource attribute ...), an access mask
 * with unknown bits, a directory it could not narrow, and a PowerShell that
 * times out or prints something unexpected.
 *
 * Locked-down machines (inspectWindowsAclsTiered): when the script reports
 * a restricted language mode (AppLocker / WDAC script enforcement runs
 * `-Command` in ConstrainedLanguage, which blocks the .NET calls), a second
 * fixed script reads each path with Get-Acl only (tier 2); when Windows
 * PowerShell cannot run at all (it cannot start, or exits non-zero with
 * nothing recognisable), icacls.exe reads the DACLs (tier 3). icacls cannot
 * read the owner, so tier 3 judges each DACL with the owner unknown (nothing
 * is allowed because of it), and every path must lie inside the user's
 * profile with every folder from the profile down to it keeping other
 * accounts from writing it. Both take the current user from whoami.exe, judge with the same
 * parser and rules, create missing directories with Node and narrow with
 * icacls.exe (SIDs only), and refuse to narrow a reparse point (they cannot
 * read its tag). If they cannot run either, the check fails closed.
 *
 * The SDDL parser and the policy are pure (tested on every platform).
 *
 * NOTE: this file is a self-contained copy shared by
 * `packages/mcp-server/src/windows-acl.ts` (the server's startup check) and
 * `packages/causoryn/src/windows-acl.ts` (`causoryn doctor`; the published
 * CLI package has no runtime dependencies, so it cannot import the server).
 * Keep the copies in sync; `tests/windows-acl.test.ts` runs one suite against
 * both and checks that their code below this header is identical.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

/** `%SystemRoot%\System32\` + this = Windows PowerShell 5.1 (present on every supported Windows). */
export const WINDOWS_POWERSHELL_RELATIVE_PATH = "WindowsPowerShell\\v1.0\\powershell.exe";

/** Environment variable that carries the JSON array of paths to the script. */
const PATHS_ENV_VAR = "CAUSORYN_ACL_PATHS";

/** Environment variable that carries the JSON array of the (0-based) indexes of the directories to narrow. */
const NARROW_ENV_VAR = "CAUSORYN_ACL_NARROW";

/** Environment variable that carries the JSON array of the indexes of the directories to create (top down). */
const CREATE_ENV_VAR = "CAUSORYN_ACL_CREATE";

/** Environment variable that carries the JSON array of the indexes of the paths judged by the `parent` rule. */
const PARENT_ENV_VAR = "CAUSORYN_ACL_PARENT";

/** Upper bound of one PowerShell run (startup is about 0.3-0.5 s). */
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Extra time per directory a run may narrow (Windows passes a new DACL on to
 * every entry inside, which takes long in a large tree), and the bound of a
 * run that narrows.
 */
const NARROW_TIMEOUT_PER_DIRECTORY_MS = 10_000;
const MAX_NARROWING_TIMEOUT_MS = 60_000;

/** Environment variable that carries the index files inside owned directories, as `[{ "i": file, "p": directory }]`. */
const INSIDE_ENV_VAR = "CAUSORYN_ACL_INSIDE";

/** Upper bound of the script's stdout. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Longest JSON path list passed in one run (a Windows environment variable holds at most 32,767 characters). */
const MAX_PATHS_JSON_LENGTH = 30_000;

const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-NoLogo", "-ExecutionPolicy", "Bypass", "-Command"] as const;

const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
const CREATOR_OWNER_SID = "S-1-3-0";
const OWNER_RIGHTS_SID = "S-1-3-4";

/**
 * NT SERVICE\TrustedInstaller (the same SID on every machine): it owns `C:\`
 * and other operating-system directories, so the `parent` rule trusts it.
 */
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

/** SDDL SID aliases that name the same SID on every machine. */
const SDDL_SID_ALIASES: Readonly<Record<string, string>> = {
  AA: "S-1-5-32-579",
  AC: "S-1-15-2-1",
  AN: "S-1-5-7",
  AO: "S-1-5-32-548",
  AS: "S-1-18-1",
  AU: "S-1-5-11",
  BA: "S-1-5-32-544",
  BG: "S-1-5-32-546",
  BO: "S-1-5-32-551",
  BU: "S-1-5-32-545",
  CD: "S-1-5-32-574",
  CG: "S-1-3-1",
  CO: "S-1-3-0",
  CY: "S-1-5-32-569",
  ED: "S-1-5-9",
  ER: "S-1-5-32-573",
  ES: "S-1-5-32-576",
  HA: "S-1-5-32-578",
  HI: "S-1-16-12288",
  IS: "S-1-5-32-568",
  IU: "S-1-5-4",
  LS: "S-1-5-19",
  LU: "S-1-5-32-559",
  LW: "S-1-16-4096",
  ME: "S-1-16-8192",
  MP: "S-1-16-8448",
  MS: "S-1-5-32-577",
  MU: "S-1-5-32-558",
  NO: "S-1-5-32-556",
  NS: "S-1-5-20",
  NU: "S-1-5-2",
  OW: "S-1-3-4",
  PO: "S-1-5-32-550",
  PS: "S-1-5-10",
  PU: "S-1-5-32-547",
  RA: "S-1-5-32-575",
  RC: "S-1-5-12",
  RD: "S-1-5-32-555",
  RE: "S-1-5-32-552",
  RM: "S-1-5-32-580",
  RU: "S-1-5-32-554",
  SI: "S-1-16-16384",
  SO: "S-1-5-32-549",
  SS: "S-1-18-2",
  SU: "S-1-5-6",
  SY: "S-1-5-18",
  UD: "S-1-5-84-0-0-0-0-0",
  WD: "S-1-1-0",
  WR: "S-1-5-33",
};

/**
 * SDDL aliases relative to the machine or domain (their SID depends on it).
 * They stay aliases: such a principal is never SYSTEM or Administrators, and
 * the current user is recognised through the alias the script reports.
 */
const SDDL_DOMAIN_RELATIVE_ALIASES: Readonly<Record<string, string>> = {
  AP: "Protected Users",
  CA: "Cert Publishers",
  CN: "Cloneable Domain Controllers",
  DA: "Domain Admins",
  DC: "Domain Computers",
  DD: "Domain Controllers",
  DG: "Domain Guests",
  DU: "Domain Users",
  EA: "Enterprise Admins",
  EK: "Enterprise Key Admins",
  KA: "Key Admins",
  LA: "local Administrator account",
  LG: "local Guest account",
  PA: "Group Policy Creator Owners",
  RO: "Enterprise Read-only Domain Controllers",
  RS: "RAS and IAS Servers",
  SA: "Schema Admins",
};

/** English names of well-known SIDs, used in refusal reasons. */
const WELL_KNOWN_SID_NAMES: Readonly<Record<string, string>> = {
  "S-1-1-0": "Everyone",
  "S-1-2-0": "LOCAL",
  "S-1-2-1": "CONSOLE LOGON",
  "S-1-3-0": "CREATOR OWNER",
  "S-1-3-1": "CREATOR GROUP",
  "S-1-3-4": "OWNER RIGHTS",
  "S-1-5-1": "DIALUP",
  "S-1-5-2": "NETWORK",
  "S-1-5-3": "BATCH",
  "S-1-5-4": "INTERACTIVE",
  "S-1-5-6": "SERVICE",
  "S-1-5-7": "ANONYMOUS LOGON",
  "S-1-5-9": "ENTERPRISE DOMAIN CONTROLLERS",
  "S-1-5-10": "SELF",
  "S-1-5-11": "Authenticated Users",
  "S-1-5-12": "RESTRICTED",
  "S-1-5-13": "TERMINAL SERVER USER",
  "S-1-5-14": "REMOTE INTERACTIVE LOGON",
  "S-1-5-15": "This Organization",
  "S-1-5-18": "SYSTEM",
  "S-1-5-19": "LOCAL SERVICE",
  "S-1-5-20": "NETWORK SERVICE",
  "S-1-5-32-544": "Administrators",
  "S-1-5-32-545": "Users",
  "S-1-5-32-546": "Guests",
  "S-1-5-32-547": "Power Users",
  "S-1-5-32-548": "Account Operators",
  "S-1-5-32-549": "Server Operators",
  "S-1-5-32-550": "Print Operators",
  "S-1-5-32-551": "Backup Operators",
  "S-1-5-32-552": "Replicator",
  "S-1-5-32-554": "Pre-Windows 2000 Compatible Access",
  "S-1-5-32-555": "Remote Desktop Users",
  "S-1-5-32-556": "Network Configuration Operators",
  "S-1-5-32-558": "Performance Monitor Users",
  "S-1-5-32-559": "Performance Log Users",
  "S-1-5-32-562": "Distributed COM Users",
  "S-1-5-32-568": "IIS_IUSRS",
  "S-1-5-32-569": "Cryptographic Operators",
  "S-1-5-32-573": "Event Log Readers",
  "S-1-5-32-574": "Certificate Service DCOM Access",
  "S-1-5-32-575": "RDS Remote Access Servers",
  "S-1-5-32-576": "RDS Endpoint Servers",
  "S-1-5-32-577": "RDS Management Servers",
  "S-1-5-32-578": "Hyper-V Administrators",
  "S-1-5-32-579": "Access Control Assistance Operators",
  "S-1-5-32-580": "Remote Management Users",
  "S-1-5-33": "WRITE RESTRICTED",
  "S-1-5-80-0": "ALL SERVICES",
  "S-1-5-84-0-0-0-0-0": "USER MODE DRIVERS",
  "S-1-5-113": "Local account",
  "S-1-5-114": "Local account and member of Administrators group",
  "S-1-15-2-1": "ALL APPLICATION PACKAGES",
  "S-1-15-2-2": "ALL RESTRICTED APPLICATION PACKAGES",
  "S-1-16-4096": "Low Mandatory Level",
  "S-1-16-8192": "Medium Mandatory Level",
  "S-1-16-8448": "Medium Plus Mandatory Level",
  "S-1-16-12288": "High Mandatory Level",
  "S-1-16-16384": "System Mandatory Level",
  "S-1-18-1": "Authentication authority asserted identity",
  "S-1-18-2": "Service asserted identity",
};

/** SDDL access-right strings and their masks (generic, standard, directory-service-named and file/key composites). */
const ACCESS_RIGHT_CODES: Readonly<Record<string, number>> = {
  GA: 0x10000000,
  GR: 0x80000000,
  GW: 0x40000000,
  GX: 0x20000000,
  RC: 0x00020000,
  SD: 0x00010000,
  WD: 0x00040000,
  WO: 0x00080000,
  CC: 0x00000001,
  DC: 0x00000002,
  LC: 0x00000004,
  SW: 0x00000008,
  RP: 0x00000010,
  WP: 0x00000020,
  DT: 0x00000040,
  LO: 0x00000080,
  CR: 0x00000100,
  FA: 0x001f01ff,
  FR: 0x00120089,
  FW: 0x00120116,
  FX: 0x001200a0,
  KA: 0x000f003f,
  KR: 0x00020019,
  KW: 0x00020006,
  KX: 0x00020019,
};

/**
 * Rights that let a principal change the entry, its contents, name, owner or
 * permissions: FILE_WRITE_DATA / ADD_FILE (0x2), FILE_APPEND_DATA /
 * ADD_SUBDIRECTORY (0x4), FILE_WRITE_EA (0x10), FILE_DELETE_CHILD (0x40),
 * FILE_WRITE_ATTRIBUTES (0x100), DELETE, WRITE_DAC, WRITE_OWNER,
 * ACCESS_SYSTEM_SECURITY, MAXIMUM_ALLOWED, GENERIC_ALL and GENERIC_WRITE.
 */
const WRITE_CAPABLE_RIGHTS = 0x530d0156;

/**
 * Every right a file or directory ACE can carry: the nine specific rights
 * (0x1FF), DELETE / READ_CONTROL / WRITE_DAC / WRITE_OWNER / SYNCHRONIZE,
 * ACCESS_SYSTEM_SECURITY, MAXIMUM_ALLOWED and the four generic rights. A bit
 * outside this set is refused (fail closed).
 */
const KNOWN_FILE_RIGHTS = 0xf31f01ff;

/**
 * Rights that let a principal read an entry's data or list a directory's
 * contents, refused for other SIDs by the `owner-only` rule:
 * FILE_READ_DATA / FILE_LIST_DIRECTORY (0x1), MAXIMUM_ALLOWED (0x2000000),
 * GENERIC_ALL (0x10000000) and GENERIC_READ (0x80000000). Every SDDL right
 * that reads contents carries one of them: FR (0x120089), FA (0x1f01ff), GR,
 * GA and CC (0x1, its directory-service name). Reading attributes (0x80),
 * extended attributes (0x8) or the security descriptor (READ_CONTROL),
 * SYNCHRONIZE and FILE_EXECUTE / FILE_TRAVERSE (0x20, also GX / FX) are not
 * refused: they do not reveal the index, as POSIX lets others stat a path.
 */
const READ_CAPABLE_RIGHTS = 0x92000001;

/** Bits the PowerShell pre-check refuses for another SID: the no-write rule (write-capable or unknown rights). */
const NO_WRITE_REFUSED_BITS = (WRITE_CAPABLE_RIGHTS | ~KNOWN_FILE_RIGHTS) >>> 0;

/** Bits the PowerShell check refuses for another SID under the owner-only rule (no-write plus read-capable). */
const OWNER_ONLY_REFUSED_BITS = (NO_WRITE_REFUSED_BITS | READ_CAPABLE_RIGHTS) >>> 0;

/**
 * Rights refused for another SID by the `parent` rule (the existing directory
 * a new data directory is created in): FILE_DELETE_CHILD (0x40: delete or
 * rename any entry inside it, whatever that entry's own DACL), DELETE (rename
 * the directory itself, and so put another tree at its path), WRITE_DAC,
 * WRITE_OWNER, ACCESS_SYSTEM_SECURITY, MAXIMUM_ALLOWED and GENERIC_ALL (they
 * re-permission it or take it over, and so lead to the others). Creating
 * entries in it or writing its attributes stay allowed (the root of the
 * system drive lets Authenticated Users create folders).
 */
const PARENT_REFUSED_RIGHTS = 0x130d0040;

/**
 * The `parent` rule for the root directory of a volume (`D:\`), which cannot
 * be deleted or renamed: DELETE on it is harmless, and the root of a data
 * drive gives Authenticated Users Modify (0x1301bf, DELETE included) on
 * itself.
 */
const PARENT_ROOT_REFUSED_RIGHTS = (PARENT_REFUSED_RIGHTS & ~0x10000) >>> 0;

/**
 * The Cloud Files reparse tags, IO_REPARSE_TAG_CLOUD .. IO_REPARSE_TAG_CLOUD_F
 * (0x9000x01A; Microsoft Learn, [MS-FSCC] 2.1.2.1 "Reparse Tags"): OneDrive
 * and other sync engines mark the directories they manage with one of them,
 * while they stay real directories (Node's lstat reports a plain directory),
 * so such a directory is narrowed like any other. Every other tag met while
 * narrowing is refused: a symbolic link (0xA000000C), a mount point or
 * junction (0xA0000003) and any tag not classified here.
 */
const CLOUD_FILES_TAG_MASK = 0xffff0fff;
const CLOUD_FILES_TAG_VALUE = 0x9000001a;

/** Bits the PowerShell check refuses for another SID under the `parent` rule (the rights above or unknown ones). */
const PARENT_REFUSED_BITS = (PARENT_REFUSED_RIGHTS | ~KNOWN_FILE_RIGHTS) >>> 0;

/** The same for a volume root. */
const PARENT_ROOT_REFUSED_BITS = (PARENT_ROOT_REFUSED_RIGHTS | ~KNOWN_FILE_RIGHTS) >>> 0;

/** Environment variable that carries the JSON array of the indexes of the volume roots judged by the `parent` rule. */
const PARENT_ROOT_ENV_VAR = "CAUSORYN_ACL_PARENT_ROOT";

/**
 * `no-write`: trusted owner, no other SID may write (POSIX: owned by the uid,
 * no group/other write). `owner-only`: also no other SID may read or list it
 * (POSIX: a 0700 directory, a file inside one). `parent`: the existing
 * directory a new data directory is created in (see PARENT_REFUSED_RIGHTS).
 */
export type WindowsAclRule = "no-write" | "owner-only" | "parent";

/** One path to check. */
export interface WindowsAclTarget {
  readonly path: string;
  /** Default `no-write`; a `narrow` target is always `owner-only`. */
  readonly rule?: WindowsAclRule | undefined;
  /**
   * A directory Causoryn owns (POSIX makes it 0700): when it passes the
   * no-write rule but not the owner-only rule, the server narrows it
   * (`narrowing: "apply"`) and doctor reports it (`"predict"`).
   */
  readonly narrow?: boolean | undefined;
  /**
   * A directory that does not exist yet (implies `narrow`; only with
   * `narrowing: "apply"`, ignored otherwise): the run creates it once every
   * existing path passed its rule, with the owner-only DACL from the start,
   * and judges it by the owner-only rule. List such targets top down (a
   * parent before what is created inside it). One that exists when the run
   * reads it is judged as it is (no-write, then narrowed if needed).
   */
  readonly create?: boolean | undefined;
}

/**
 * The fixed script. It reads the paths from $env:CAUSORYN_ACL_PATHS (in their
 * `\\?\` form, which the .NET file APIs of Windows PowerShell 5.1 take as
 * they are: no trailing dot or space dropped, no MAX_PATH limit), the indexes
 * of the directories to narrow from $env:CAUSORYN_ACL_NARROW, of those to
 * create from $env:CAUSORYN_ACL_CREATE and of the paths judged by the
 * `parent` rule from $env:CAUSORYN_ACL_PARENT (volume roots, judged
 * without DELETE: $env:CAUSORYN_ACL_PARENT_ROOT) (all JSON), then, in this
 * order:
 * 1. reads each security descriptor through .NET (owner, group and DACL; no
 *    module load, so it is faster than Get-Acl);
 * 2. checks every descriptor with the no-write rule, or the parent rule (the
 *    same rules as evaluateWindowsDataPathSddl, on the binary descriptor:
 *    owner, DACL present, only allow/deny entries, no refused or unknown
 *    right for another SID); a parent must exist; `g` = 1 when every path
 *    passed and none was unreadable;
 * 3. only then creates each listed directory that did not exist, top down,
 *    with Directory.CreateDirectory and a new DACL, protected, that gives
 *    full control (object and container inherit) to the current user, SYSTEM
 *    and Administrators by SID; it stops at the first failure;
 * 4. then narrows each listed directory that is not owner-only yet to that
 *    same DACL, and an owner-only one again when an index file inside it
 *    ($env:CAUSORYN_ACL_INSIDE) fails the owner-only rule only through
 *    inherited entries (a narrowing stopped before Windows passed the new
 *    DACL on to every entry) (refusing a reparse point unless its tag is a Cloud Files one,
 *    see CLOUD_FILES_TAG_MASK; the tag is read only then, by a small helper
 *    compiled with Add-Type); the owner and group are not written. It stops
 *    at the first failure;
 * 5. when it changed anything, reads every path again.
 * Before anything else it reports a language mode other than FullLanguage
 * (`{ v: 1, lm }`: AppLocker or WDAC script enforcement runs `-Command` in
 * ConstrainedLanguage, which blocks the .NET calls) and stops; the caller
 * fails closed with that reason. Otherwise it writes one JSON document: the
 * current user's SID, that SID's SDDL form
 * (an alias such as `LA` for the built-in Administrator account), `g` and,
 * per path in order, the SDDL text (`s`) or an error kind (`e`: missing /
 * error, `t`: the .NET exception type), `c` = 1 when it was created or `ce`
 * (the .NET exception type that stopped it), `n` = 1 when it was narrowed or
 * `ne` (why it could not be), and after a change the second read (`r`, or
 * `re` / `rt`). Output is ASCII (SIDs, SDDL, type names); no path is printed
 * back.
 */
export const WINDOWS_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  // No module auto-loading: with the minimal environment Windows PowerShell rebuilds its module analysis
  // cache on every run (measured 17-26 s per cmdlet such as New-Object or ConvertTo-Json on a GitHub
  // windows runner), so the script uses .NET only and a cmdlet that needs a module fails at once.
  "$PSModuleAutoLoadingPreference = 'None'",
  // Under AppLocker / WDAC script enforcement `-Command` runs in ConstrainedLanguage, where the .NET calls
  // below are blocked: say so first, with a plain string that mode allows (no opt-out; fail closed).
  "$mode = [string]$ExecutionContext.SessionState.LanguageMode",
  // The quote comes from [char]34: the script never holds a double quote (it travels on the command line).
  "if ($mode -ne 'FullLanguage') { $dq = [string][char]34; '{' + $dq + 'v' + $dq + ':1,' + $dq + 'lm' + $dq + ':' + $dq + $mode + $dq + '}'; exit 0 }",
  "$sections = [System.Security.AccessControl.AccessControlSections]'Owner, Group, Access'",
  "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$token = [System.Security.AccessControl.RawSecurityDescriptor]::new('O:' + $sid).GetSddlForm([System.Security.AccessControl.AccessControlSections]::Owner)",
  "$trusted = @($sid, 'S-1-5-18', 'S-1-5-32-544')",
  `$trustedParent = @($sid, 'S-1-5-18', 'S-1-5-32-544', '${TRUSTED_INSTALLER_SID}')`,
  `$noWriteBits = [int64]${String(NO_WRITE_REFUSED_BITS)}`,
  `$ownerOnlyBits = [int64]${String(OWNER_ONLY_REFUSED_BITS)}`,
  `$parentBits = [int64]${String(PARENT_REFUSED_BITS)}`,
  `$parentRootBits = [int64]${String(PARENT_ROOT_REFUSED_BITS)}`,
  "function Get-Inner($x) {",
  "  while ($x -is [System.Management.Automation.MethodInvocationException] -and $null -ne $x.InnerException) { $x = $x.InnerException }",
  "  return $x",
  "}",
  "function Read-Entry([string]$p) {",
  "  try {",
  "    $attributes = [System.IO.File]::GetAttributes($p)",
  "    if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { $acl = [System.IO.Directory]::GetAccessControl($p, $sections) } else { $acl = [System.IO.File]::GetAccessControl($p, $sections) }",
  "    $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)",
  "    return @{ out = @{ s = $acl.GetSecurityDescriptorSddlForm($sections) }; raw = $raw }",
  "  } catch {",
  "    $x = Get-Inner $_.Exception",
  "    if ($x -is [System.IO.FileNotFoundException] -or $x -is [System.IO.DirectoryNotFoundException]) { return @{ out = @{ e = 'missing' }; raw = $null } }",
  "    return @{ out = @{ e = 'error'; t = $x.GetType().FullName }; raw = $null }",
  "  }",
  "}",
  "function Test-Rule($raw, [int64]$bits, [string[]]$allowed, [bool]$ownEntriesOnly, [bool]$skipInherited) {",
  "  if ($null -eq $raw.Owner -or $allowed -notcontains $raw.Owner.Value) { return $false }",
  "  if (($raw.ControlFlags -band [System.Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -eq 0 -or $null -eq $raw.DiscretionaryAcl) { return $false }",
  "  foreach ($ace in $raw.DiscretionaryAcl) {",
  "    if (-not ($ace -is [System.Security.AccessControl.CommonAce]) -or $ace.IsCallback) { return $false }",
  "    if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessDenied) { continue }",
  "    if ($ace.AceQualifier -ne [System.Security.AccessControl.AceQualifier]::AccessAllowed) { return $false }",
  "    $who = $ace.SecurityIdentifier.Value",
  "    if ($allowed -contains $who -or $who -eq 'S-1-3-4') { continue }",
  // AceFlags is a byte enum: Windows PowerShell 5.1 throws InvalidCastException on -band with it, so both sides are cast to int.
  "    if ($who -eq 'S-1-3-0' -and ([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::InheritOnly) -ne 0) { continue }",
  // The parent rule: an inherit-only entry never applies to the folder itself.
  "    if ($ownEntriesOnly -and ([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::InheritOnly) -ne 0) { continue }",
  // Only to find an index file whose directory's narrowing did not reach it (its parent is owner-only already).
  "    if ($skipInherited -and ([int]$ace.AceFlags -band [int][System.Security.AccessControl.AceFlags]::Inherited) -ne 0) { continue }",
  "    $mask = [int64]$ace.AccessMask",
  "    if ($mask -lt 0) { $mask += 4294967296 }",
  "    if (($mask -band $bits) -ne 0) { return $false }",
  "  }",
  "  return $true",
  "}",
  "function New-OwnerOnlySecurity {",
  "  $security = [System.Security.AccessControl.DirectorySecurity]::new()",
  "  $security.SetAccessRuleProtection($true, $false)",
  "  $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'",
  "  foreach ($who in $trusted) {",
  "    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($who), [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)",
  "    $security.AddAccessRule($rule)",
  "  }",
  "  return $security",
  "}",
  // Reparse tags: read only for a reparse point met while narrowing, with FindFirstFileW (dwReserved0),
  // compiled on first use; C# string literals take their double quotes from [char]34 (none in this script).
  `$cloudTagMask = [int64]${String(CLOUD_FILES_TAG_MASK)}`,
  `$cloudTagValue = [int64]${String(CLOUD_FILES_TAG_VALUE)}`,
  "$q = [string][char]34",
  "$reparseSource = 'using System; using System.Runtime.InteropServices; namespace CausorynAcl { public static class ReparseTag { [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct FindData { public uint Attributes; public uint CreatedLow; public uint CreatedHigh; public uint AccessedLow; public uint AccessedHigh; public uint WrittenLow; public uint WrittenHigh; public uint SizeHigh; public uint SizeLow; public uint Reserved0; public uint Reserved1; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string ShortName; } [DllImport(' + $q + 'kernel32.dll' + $q + ', CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr FindFirstFileW(string name, out FindData data); [DllImport(' + $q + 'kernel32.dll' + $q + ')] static extern bool FindClose(IntPtr handle); public static long Of(string path) { FindData data; IntPtr handle = FindFirstFileW(path, out data); if (handle == new IntPtr(-1)) { throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); } FindClose(handle); if ((data.Attributes & 0x400) == 0) { return -1; } return (long)data.Reserved0; } } }'",
  "function Get-ReparseTag([string]$p) {",
  "  if ($null -eq $script:reparseType) {",
  "    $compiler = [Microsoft.CSharp.CSharpCodeProvider]::new()",
  "    $options = [System.CodeDom.Compiler.CompilerParameters]::new()",
  "    $options.GenerateInMemory = $true",
  "    [void]$options.ReferencedAssemblies.Add('System.dll')",
  "    $compiled = $compiler.CompileAssemblyFromSource($options, $reparseSource)",
  "    if ($compiled.Errors.HasErrors) { throw [System.InvalidOperationException]::new('the reparse tag helper did not compile') }",
  "    $script:reparseType = $compiled.CompiledAssembly.GetType('CausorynAcl.ReparseTag', $true)",
  "  }",
  "  $helper = $script:reparseType",
  "  return [int64]$helper::Of($p)",
  "}",
  "function Get-ReparseRefusal([string]$p) {",
  "  $tag = [int64](Get-ReparseTag $p)",
  "  if ($tag -lt 0) { return 'not a reparse point any more' }",
  "  if (($tag -band $cloudTagMask) -eq $cloudTagValue) { return $null }",
  "  return ('a reparse point with tag 0x' + $tag.ToString('x8'))",
  "}",
  "function Set-OwnerOnly([string]$p) {",
  "  $attributes = [System.IO.File]::GetAttributes($p)",
  "  if (($attributes -band [System.IO.FileAttributes]::Directory) -eq 0) { return 'not a directory' }",
  "  if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {",
  "    $refusal = Get-ReparseRefusal $p",
  "    if ($null -ne $refusal) { return $refusal }",
  "  }",
  "  [System.IO.DirectoryInfo]::new($p).SetAccessControl((New-OwnerOnlySecurity))",
  "  return $null",
  "}",
  "$null = [System.Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')",
  "$json = [System.Web.Script.Serialization.JavaScriptSerializer]::new()",
  "$json.MaxJsonLength = 67108864",
  "$reparseType = $null",
  "$paths = [System.Collections.Generic.List[string]]::new()",
  "foreach ($item in $json.DeserializeObject($env:CAUSORYN_ACL_PATHS)) { $paths.Add([string]$item) }",
  "$narrow = [System.Collections.Generic.List[int]]::new()",
  "foreach ($item in $json.DeserializeObject($env:CAUSORYN_ACL_NARROW)) { $narrow.Add([int]$item) }",
  "$create = [System.Collections.Generic.List[int]]::new()",
  "foreach ($item in $json.DeserializeObject($env:CAUSORYN_ACL_CREATE)) { $create.Add([int]$item) }",
  "$parents = [System.Collections.Generic.List[int]]::new()",
  "foreach ($item in $json.DeserializeObject($env:CAUSORYN_ACL_PARENT)) { $parents.Add([int]$item) }",
  "$parentRoots = [System.Collections.Generic.List[int]]::new()",
  "foreach ($item in $json.DeserializeObject($env:CAUSORYN_ACL_PARENT_ROOT)) { $parentRoots.Add([int]$item) }",
  "$inside = [System.Collections.Generic.List[object]]::new()",
  "foreach ($item in $json.DeserializeObject($env:CAUSORYN_ACL_INSIDE)) { $inside.Add($item) }",
  "$entries = [System.Collections.Generic.List[object]]::new()",
  "$results = [System.Collections.Generic.List[object]]::new()",
  "$gate = $true",
  "for ($i = 0; $i -lt $paths.Count; $i++) {",
  "  $entry = Read-Entry $paths[$i]",
  "  $entries.Add($entry)",
  "  $results.Add($entry.out)",
  "  if ($parents.Contains($i)) { if ($null -eq $entry.raw -or -not (Test-Rule $entry.raw $parentBits $trustedParent $true $false)) { $gate = $false } }",
  "  elseif ($parentRoots.Contains($i)) { if ($null -eq $entry.raw -or -not (Test-Rule $entry.raw $parentRootBits $trustedParent $true $false)) { $gate = $false } }",
  "  elseif ($null -ne $entry.raw) { if (-not (Test-Rule $entry.raw $noWriteBits $trusted $false $false)) { $gate = $false } }",
  "  elseif ($entry.out.e -ne 'missing') { $gate = $false }",
  "}",
  "$changed = $false",
  "$stopped = $false",
  "if ($gate) {",
  "  foreach ($i in $create) {",
  "    if ($null -ne $entries[$i].raw) { continue }",
  "    try {",
  "      [void][System.IO.Directory]::CreateDirectory($paths[$i], (New-OwnerOnlySecurity))",
  "      $results[$i]['c'] = 1",
  "      $changed = $true",
  "    } catch {",
  "      $results[$i]['ce'] = (Get-Inner $_.Exception).GetType().FullName",
  "      $changed = $true",
  "      $stopped = $true",
  "      break",
  "    }",
  "  }",
  "}",
  "if ($gate -and -not $stopped) {",
  "  foreach ($i in $narrow) {",
  "    $raw = $entries[$i].raw",
  "    if ($null -eq $raw) { continue }",
  "    if (Test-Rule $raw $ownerOnlyBits $trusted $false $false) {",
  // Owner-only already: narrowed again only when an index file inside kept entries inherited from before
  // (a narrowing stopped before Windows passed the new DACL on to every entry).
  "      $stale = $false",
  "      foreach ($pair in $inside) {",
  "        if ([int]$pair.p -ne $i) { continue }",
  "        $child = $entries[[int]$pair.i].raw",
  "        if ($null -ne $child -and -not (Test-Rule $child $ownerOnlyBits $trusted $false $false) -and (Test-Rule $child $ownerOnlyBits $trusted $false $true)) { $stale = $true }",
  "      }",
  "      if (-not $stale) { continue }",
  "    }",
  "    try {",
  "      $refusal = Set-OwnerOnly $paths[$i]",
  "      if ($null -ne $refusal) { $results[$i]['ne'] = $refusal; break }",
  "      $results[$i]['n'] = 1",
  "      $changed = $true",
  "    } catch {",
  "      $results[$i]['ne'] = (Get-Inner $_.Exception).GetType().FullName",
  "      $changed = $true",
  "      break",
  "    }",
  "  }",
  "}",
  "if ($changed) {",
  "  for ($i = 0; $i -lt $paths.Count; $i++) {",
  "    $again = (Read-Entry $paths[$i]).out",
  "    if ($again.ContainsKey('s')) { $results[$i]['r'] = $again.s } else { $results[$i]['re'] = $again.e; if ($again.ContainsKey('t')) { $results[$i]['rt'] = $again.t } }",
  "  }",
  "}",
  "[Console]::Out.Write($json.Serialize(@{ v = 1; user = $sid; userToken = $token; g = [int]$gate; results = $results.ToArray() }))",
].join("\n");

const ACE_FLAG_CODES: ReadonlySet<string> = new Set(["OI", "CI", "NP", "IO", "ID", "SA", "FA", "TP", "CR"]);

/** The current user, as the SID and as the SDDL token Windows writes for it (an alias such as `LA`, or the SID). */
export interface WindowsAclPrincipal {
  readonly userSid: string;
  readonly userToken?: string | undefined;
  /**
   * The descriptors judged for this principal carry no owner (the check
   * without PowerShell: icacls.exe saves the DACL only). The owner is then
   * unknown, so nothing is allowed because of it: the descriptor must have no
   * owner section, and an OWNER RIGHTS entry is judged like another SID's.
   */
  readonly ownerUnknown?: boolean | undefined;
}

export type WindowsAclVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

class SddlParseError extends Error {}

interface ParsedAce {
  readonly type: string;
  /** Only `A` (allow) and `D` (deny) ACEs are fully parsed. */
  readonly supported: boolean;
  readonly flags: ReadonlySet<string>;
  readonly mask: number;
  /** Full SID, or a machine/domain-relative alias such as `LA`. */
  readonly sid: string;
}

type ParsedDacl =
  | { readonly kind: "absent" }
  | { readonly kind: "null" }
  | { readonly kind: "present"; readonly aces: readonly ParsedAce[] };

interface ParsedSecurityDescriptor {
  readonly owner: string | undefined;
  readonly dacl: ParsedDacl;
}

const SID_PATTERN = /^S-1-\d{1,15}(?:-\d{1,10})+$/;

function isSectionTag(sddl: string, index: number): boolean {
  return /^[OGDS]:/.test(sddl.slice(index, index + 2));
}

/** A SID token: `S-1-…` or a two-letter alias, normalised to the full SID where the alias is machine-independent. */
function normalizeSidToken(token: string): string {
  if (SID_PATTERN.test(token)) return token;
  if (/^[A-Z]{2}$/.test(token)) {
    const full = SDDL_SID_ALIASES[token];
    if (full !== undefined) return full;
    if (SDDL_DOMAIN_RELATIVE_ALIASES[token] !== undefined) return token;
  }
  throw new SddlParseError(`unknown SID ${JSON.stringify(token)}`);
}

/** Reads the owner or group SID that starts at `index`; returns it and the index after it. */
function readSectionSid(sddl: string, index: number): [string, number] {
  let end = index;
  if (sddl.startsWith("S-", index)) {
    while (end < sddl.length && /[S0-9-]/.test(sddl.charAt(end)) && !isSectionTag(sddl, end)) end += 1;
  } else {
    end = index + 2;
  }
  return [normalizeSidToken(sddl.slice(index, end)), end];
}

/** The text of the parenthesised ACE at `index` (without its parentheses) and the index after it. */
function readAceText(sddl: string, index: number): [string, number] {
  let depth = 0;
  let quoted = false;
  for (let i = index; i < sddl.length; i += 1) {
    const ch = sddl.charAt(i);
    if (quoted) {
      if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return [sddl.slice(index + 1, i), i + 1];
    }
  }
  throw new SddlParseError("an ACE is not closed");
}

function parseAccessMask(rights: string): number {
  if (/^0[xX][0-9a-fA-F]{1,8}$/.test(rights)) return Number.parseInt(rights.slice(2), 16) >>> 0;
  if (rights.length % 2 !== 0) throw new SddlParseError(`unknown access rights ${JSON.stringify(rights)}`);
  let mask = 0;
  for (let i = 0; i < rights.length; i += 2) {
    const code = rights.slice(i, i + 2);
    const value = ACCESS_RIGHT_CODES[code];
    if (value === undefined) throw new SddlParseError(`unknown access right ${JSON.stringify(code)}`);
    mask = (mask | value) >>> 0;
  }
  return mask;
}

function parseAceFlags(flags: string): ReadonlySet<string> {
  if (flags.length % 2 !== 0) throw new SddlParseError(`unknown ACE flags ${JSON.stringify(flags)}`);
  const parsed = new Set<string>();
  for (let i = 0; i < flags.length; i += 2) {
    const code = flags.slice(i, i + 2);
    if (!ACE_FLAG_CODES.has(code)) throw new SddlParseError(`unknown ACE flag ${JSON.stringify(code)}`);
    parsed.add(code);
  }
  return parsed;
}

function parseAce(text: string): ParsedAce {
  const typeMatch = /^([A-Z]{1,2});/.exec(text);
  if (typeMatch === null) throw new SddlParseError("an ACE has no type");
  const type = typeMatch[1] as string;
  if (type !== "A" && type !== "D") {
    return { type, supported: false, flags: new Set(), mask: 0, sid: "" };
  }
  const fields = text.split(";");
  if (fields.length !== 6) throw new SddlParseError(`an ${type} ACE has ${String(fields.length)} fields instead of 6`);
  const [, flags, rights, objectGuid, inheritObjectGuid, sid] = fields as [string, string, string, string, string, string];
  if (objectGuid.length > 0 || inheritObjectGuid.length > 0) {
    throw new SddlParseError(`an ${type} ACE carries an object GUID`);
  }
  return { type, supported: true, flags: parseAceFlags(flags), mask: parseAccessMask(rights), sid: normalizeSidToken(sid) };
}

/** Parses the owner and DACL of an SDDL string (the group and the SACL are read past, not evaluated). */
function parseSecurityDescriptor(sddl: string): ParsedSecurityDescriptor {
  if (!/^[\x20-\x7e]*$/.test(sddl)) throw new SddlParseError("the descriptor is not printable ASCII");
  let owner: string | undefined;
  let dacl: ParsedDacl = { kind: "absent" };
  const seen = new Set<string>();
  let i = 0;
  while (i < sddl.length) {
    if (!isSectionTag(sddl, i)) throw new SddlParseError(`unexpected text at offset ${String(i)}`);
    const tag = sddl.charAt(i);
    if (seen.has(tag)) throw new SddlParseError(`section ${tag}: appears twice`);
    seen.add(tag);
    i += 2;
    if (tag === "O" || tag === "G") {
      const [sid, next] = readSectionSid(sddl, i);
      if (tag === "O") owner = sid;
      i = next;
      continue;
    }
    const flags = new Set<string>();
    while (i < sddl.length && sddl.charAt(i) !== "(" && !isSectionTag(sddl, i)) {
      const flag = ["NO_ACCESS_CONTROL", "AI", "AR", "P"].find((candidate) => sddl.startsWith(candidate, i));
      if (flag === undefined) throw new SddlParseError(`unknown ACL flag at offset ${String(i)}`);
      flags.add(flag);
      i += flag.length;
    }
    const aces: ParsedAce[] = [];
    while (i < sddl.length && sddl.charAt(i) === "(") {
      const [text, next] = readAceText(sddl, i);
      i = next;
      // The SACL (audit and mandatory-label entries) never grants access: it is read past, not evaluated.
      if (tag === "D") aces.push(parseAce(text));
    }
    if (tag === "D") {
      dacl = flags.has("NO_ACCESS_CONTROL") ? { kind: "null" } : { kind: "present", aces };
    }
  }
  return { owner, dacl };
}

/** `S-1-5-11 (Authenticated Users)`, `DU (Domain Users)`, or the bare SID. */
export function describeWindowsSid(sid: string): string {
  const name = WELL_KNOWN_SID_NAMES[sid] ?? SDDL_DOMAIN_RELATIVE_ALIASES[sid];
  return name === undefined ? sid : `${sid} (${name})`;
}

function hexMask(mask: number): string {
  return `0x${(mask >>> 0).toString(16)}`;
}

export interface WindowsAclEvaluationOptions {
  /**
   * Skip inherited (`ID`) entries: narrowing the parent directory replaces
   * them (doctor's prediction for a file inside a directory the server would
   * narrow).
   */
  readonly ignoreInherited?: boolean | undefined;
  /** `parent` rule only: the path is the root directory of a volume, which cannot be deleted or renamed (DELETE allowed). */
  readonly volumeRoot?: boolean | undefined;
  /**
   * `parent` rule only: the directory will be created in it with mkdirSync and narrowed afterwards
   * (tiers 2 and 3), so until then it carries what the parent passes on. Every inheritable entry
   * (object or container inherit, inherit-only ones included) must then give no other SID a
   * write-capable right: an account that may write the new directory could open a handle in that
   * window and keep its access after the narrowing. Tier 1 creates it owner-only from the start.
   */
  readonly inheritedByNewEntries?: boolean | undefined;
}

/** Whether `target` is the root directory of a drive-letter volume (`D:\`). */
function isVolumeRoot(target: string): boolean {
  const resolved = path.win32.resolve(target);
  return /^[A-Za-z]:\\$/.test(resolved);
}

/**
 * Whether an SDDL descriptor leaves a Causoryn data path private under
 * `rule`: owned by the current user, SYSTEM or Administrators, with no allow
 * entry that gives another SID a write-capable right (see
 * WRITE_CAPABLE_RIGHTS) and, for `owner-only`, a read-capable right (see
 * READ_CAPABLE_RIGHTS). Inherit-only entries count too (they reach the files
 * created inside later), except CREATOR OWNER ones, which Windows replaces
 * with the creator; OWNER RIGHTS entries apply to the owner, which is
 * already checked. Deny entries never grant anything and are skipped.
 * The `parent` rule also trusts TrustedInstaller and refuses only the rights
 * in PARENT_REFUSED_RIGHTS (and unknown ones).
 * When the owner cannot be read (`principal.ownerUnknown`), only the DACL is
 * judged: there must be no owner section, and OWNER RIGHTS entries count as
 * another SID's (the unknown owner may be another account).
 * Refusal reasons never name the current user.
 */
export function evaluateWindowsDataPathSddl(
  sddl: string,
  principal: WindowsAclPrincipal,
  rule: WindowsAclRule = "no-write",
  options: WindowsAclEvaluationOptions = {},
): WindowsAclVerdict {
  let parsed: ParsedSecurityDescriptor;
  try {
    parsed = parseSecurityDescriptor(sddl);
  } catch (error) {
    const detail = error instanceof SddlParseError ? error.message : "unexpected parser error";
    return { ok: false, reason: `its security descriptor could not be parsed (${detail}; fail closed)` };
  }
  const userToken = principal.userToken === undefined ? undefined : safeNormalize(principal.userToken);
  const trusted = (sid: string): boolean =>
    sid === principal.userSid ||
    (userToken !== undefined && sid === userToken) ||
    sid === SYSTEM_SID ||
    sid === ADMINISTRATORS_SID ||
    (rule === "parent" && sid === TRUSTED_INSTALLER_SID);
  const ownerUnknown = principal.ownerUnknown === true;
  if (ownerUnknown) {
    if (parsed.owner !== undefined) {
      return { ok: false, reason: "its security descriptor names an owner where none could be read (fail closed)" };
    }
  } else if (parsed.owner === undefined) {
    return { ok: false, reason: "its owner could not be read (fail closed)" };
  } else if (!trusted(parsed.owner)) {
    return {
      ok: false,
      reason: `it is owned by ${describeWindowsSid(parsed.owner)}, not by the current user, SYSTEM or Administrators${rule === "parent" ? " (or TrustedInstaller)" : ""}`,
    };
  }
  if (parsed.dacl.kind === "absent") {
    return { ok: false, reason: "it has no DACL, so every user has full access" };
  }
  if (parsed.dacl.kind === "null") {
    return { ok: false, reason: "it has a NULL DACL (NO_ACCESS_CONTROL), so every user has full access" };
  }
  for (const ace of parsed.dacl.aces) {
    if (!ace.supported) {
      return {
        ok: false,
        reason: `its DACL holds a ${ace.type} entry (a conditional, callback, object or other ACE type Causoryn does not evaluate; fail closed)`,
      };
    }
    // OWNER RIGHTS entries apply to the owner: trusted only when the owner was read and passed above.
    if (ace.type === "D" || trusted(ace.sid) || (!ownerUnknown && ace.sid === OWNER_RIGHTS_SID)) continue;
    if (ace.sid === CREATOR_OWNER_SID && ace.flags.has("IO")) continue;
    if (
      rule === "parent" &&
      options.inheritedByNewEntries === true &&
      (ace.flags.has("OI") || ace.flags.has("CI")) &&
      (ace.mask & WRITE_CAPABLE_RIGHTS) !== 0
    ) {
      return {
        ok: false,
        reason: `its DACL passes on to a directory created in it a right for ${describeWindowsSid(ace.sid)} to write, delete or re-permission it (access mask ${hexMask(ace.mask)}), and without PowerShell's full language Causoryn creates the directory first and narrows it afterwards; create the data directory yourself with only your account, SYSTEM and Administrators allowed, or choose one inside your user profile`,
      };
    }
    // An inherit-only entry of the parent never applies to it, and the directories created in it get
    // their own protected DACL: only what applies to the parent itself counts there.
    if (rule === "parent" && ace.flags.has("IO")) continue;
    if (options.ignoreInherited === true && ace.flags.has("ID")) continue;
    const unknownBits = (ace.mask & ~KNOWN_FILE_RIGHTS) >>> 0;
    if (unknownBits !== 0) {
      return {
        ok: false,
        reason: `its DACL grants ${describeWindowsSid(ace.sid)} access rights Causoryn does not recognise (access mask ${hexMask(ace.mask)}; fail closed)`,
      };
    }
    const scope = ace.flags.has("IO") ? ", inherited by new entries created inside it" : "";
    if (rule === "parent") {
      const refusedRights = options.volumeRoot === true ? PARENT_ROOT_REFUSED_RIGHTS : PARENT_REFUSED_RIGHTS;
      if ((ace.mask & refusedRights) !== 0) {
        return {
          ok: false,
          reason: `its DACL lets ${describeWindowsSid(ace.sid)} delete or rename it or the entries inside it, or re-permission or take over it (access mask ${hexMask(ace.mask)}${scope}), so it could replace a data directory created in it`,
        };
      }
      continue;
    }
    if ((ace.mask & WRITE_CAPABLE_RIGHTS) !== 0) {
      return {
        ok: false,
        reason: `its DACL lets ${describeWindowsSid(ace.sid)} write, delete or re-permission it (access mask ${hexMask(ace.mask)}${scope})`,
      };
    }
    if (rule === "owner-only" && (ace.mask & READ_CAPABLE_RIGHTS) !== 0) {
      return {
        ok: false,
        reason: `its DACL lets ${describeWindowsSid(ace.sid)} read it (access mask ${hexMask(ace.mask)}${scope}), and only the current user, SYSTEM and Administrators may read Causoryn's own directories and index files`,
      };
    }
  }
  return { ok: true };
}

function safeNormalize(token: string): string | undefined {
  try {
    return normalizeSidToken(token);
  } catch {
    return undefined;
  }
}

/**
 * Result of one path: private under its rule (`narrowed` when this run
 * narrowed it, `created` when this run created it), absent, refused with a
 * reason (no path in it; `createFailed` when creating it failed), or, for a
 * `narrow` target when nothing is changed (`narrowing: "predict"`), private
 * by the no-write rule but in need of narrowing.
 */
export type WindowsAclPathResult =
  | { readonly state: "private"; readonly narrowed?: true; readonly created?: true }
  | { readonly state: "missing" }
  | {
      readonly state: "refused";
      readonly reason: string;
      readonly createFailed?: true;
      /** The check without PowerShell refused it because it does not lie inside the user's profile. */
      readonly outsideProfile?: true;
    }
  | { readonly state: "needs-narrowing" };

/**
 * How the ACLs were read: `powershell` (the full .NET script), or, on a
 * locked-down machine, `constrained-powershell` (Get-Acl in
 * ConstrainedLanguage mode) or `icacls` (no PowerShell; the owner is
 * unknown, DACLs only, and the profile and ancestor rules apply). See
 * inspectWindowsAclsTiered.
 */
export type WindowsAclMethod = "powershell" | "constrained-powershell" | "icacls";

/**
 * Per-path results in input order (with the method when the caller used
 * inspectWindowsAclsTiered), or why the check itself could not run (always
 * fail closed).
 */
export type WindowsAclInspection =
  | { readonly ok: true; readonly results: readonly WindowsAclPathResult[]; readonly method?: WindowsAclMethod }
  | {
      readonly ok: false;
      readonly failure: string;
      /** The fallback method a read-only caller stopped before (`icaclsScratch: false`). */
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
  /** Absolute path of powershell.exe (`%SystemRoot%\System32\` + WINDOWS_POWERSHELL_RELATIVE_PATH). */
  readonly powershellPath: string;
  /**
   * The caller's environment (default process.env). Only TEMP and TMP (and
   * SystemRoot when the PowerShell path does not name it) are taken from it:
   * see buildWindowsAclEnvironment.
   */
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  readonly run?: WindowsAclRunner | undefined;
  /**
   * What happens to `narrow` targets that are not owner-only yet. `predict`
   * (the default; nothing is changed): they are reported `needs-narrowing`,
   * and the owner-only files directly inside them are judged without their
   * inherited entries, which narrowing replaces. `apply` (the server): they
   * are narrowed in the same run once every path passed the no-write rule,
   * every path is read again and judged by its rule.
   */
  readonly narrowing?: "predict" | "apply" | undefined;
}

const defaultRunner: WindowsAclRunner = (executable, args, options) => {
  const result = spawnSync(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: options.timeoutMs,
    maxBuffer: options.maxOutputBytes,
    encoding: "latin1",
  });
  return { status: result.status, stdout: result.stdout ?? "", error: result.error, signal: result.signal };
};

/** A variable of `env` by its name in any letter case (Windows names are case-insensitive). */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** A drive-absolute Windows directory without `..` or characters Windows refuses in a path. */
function isPlainWindowsDirectory(value: string): boolean {
  return /^[A-Za-z]:\\[^;"<>|?*\0]*$/.test(value) && !value.split(/[\\/]/).includes("..");
}

/**
 * The environment of the PowerShell run, the same for the server and
 * `causoryn doctor`: SystemRoot and windir (from the PowerShell path, which
 * the caller built from SystemRoot, or else from the caller's environment),
 * TEMP and TMP, and PSModulePath set to Windows PowerShell's own modules
 * directory (`$PSHOME\Modules`). Nothing else of the caller's environment
 * reaches the process: no CLR profiler (COR_ENABLE_PROFILING,
 * COR_PROFILER_PATH), no module path that would load another module, no
 * language-mode or Node variables. The path list is added by the caller.
 */
export function buildWindowsAclEnvironment(
  powershellPath: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  const suffix = `\\System32\\${WINDOWS_POWERSHELL_RELATIVE_PATH}`;
  const fromPath = powershellPath.toLowerCase().endsWith(suffix.toLowerCase())
    ? powershellPath.slice(0, -suffix.length)
    : undefined;
  const systemRoot = fromPath ?? envValue(sourceEnv, "SystemRoot") ?? envValue(sourceEnv, "windir");
  if (systemRoot !== undefined && isPlainWindowsDirectory(systemRoot)) {
    const root = systemRoot.replace(/[\\/]+$/, "");
    env["SystemRoot"] = root;
    env["windir"] = root;
    env["PSModulePath"] = path.win32.join(root, "System32", path.win32.dirname(WINDOWS_POWERSHELL_RELATIVE_PATH), "Modules");
  }
  for (const name of ["TEMP", "TMP"]) {
    const value = envValue(sourceEnv, name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Splits the path list so each JSON chunk fits one environment variable. */
function chunkPaths(paths: readonly string[]): string[][] | undefined {
  const chunks: string[][] = [];
  let current: string[] = [];
  let length = 2;
  for (const entry of paths) {
    const entryLength = JSON.stringify(entry).length + 1;
    if (entryLength + 2 > MAX_PATHS_JSON_LENGTH) return undefined;
    if (current.length > 0 && length + entryLength > MAX_PATHS_JSON_LENGTH) {
      chunks.push(current);
      current = [];
      length = 2;
    }
    current.push(entry);
    length += entryLength;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function describeRunFailure(result: WindowsAclRunResult, timeoutMs: number, narrowing: boolean): string | undefined {
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") {
      const stopped = `Windows PowerShell did not finish within ${String(timeoutMs / 1000)} s`;
      return narrowing
        ? `${stopped}, possibly while Windows passed the owner-only ACL of Causoryn's own directories on to every entry inside them; the next start finishes it (a directory whose index files kept the old entries is narrowed again)`
        : stopped;
    }
    if (code === "ENOBUFS") return "Windows PowerShell printed more output than expected";
    return `Windows PowerShell could not be started (${code ?? "unknown error"})`;
  }
  if (result.signal !== undefined && result.signal !== null) return `Windows PowerShell was stopped (${result.signal})`;
  if (result.status !== 0) return `Windows PowerShell exited with code ${String(result.status)}`;
  return undefined;
}

/** One read of a path by the script: its SDDL, or why there is none. */
type RawRead = { readonly sddl: string } | { readonly error: "missing" } | { readonly error: "error"; readonly type: string };

interface RawEntry {
  /** The first read, before anything was narrowed. */
  readonly before: RawRead;
  /** This run narrowed the directory. */
  readonly narrowed: boolean;
  /** Why this run could not narrow it (a .NET exception type or a short reason). */
  readonly narrowError?: string | undefined;
  /** This run created the directory (it was missing at the first read). */
  readonly created: boolean;
  /** Why this run could not create it (a .NET exception type). */
  readonly createError?: string | undefined;
  /** The second read, after a change (every path is read again then). */
  readonly after?: RawRead | undefined;
}

/** A .NET exception type name as the script prints it. */
const TYPE_NAME_PATTERN = /^[A-Za-z0-9_.+`]{1,200}$/;

/** Why a directory was not narrowed: a .NET exception type name or the script's short reason. */
const NARROW_ERROR_PATTERN = /^[A-Za-z0-9_.+` ]{1,200}$/;

function parseRead(sddl: unknown, error: unknown, type: unknown): RawRead | undefined {
  if (typeof sddl === "string" && error === undefined && type === undefined) return { sddl };
  if (sddl !== undefined) return undefined;
  if (error === "missing" && type === undefined) return { error: "missing" };
  if (error === "error") return { error: "error", type: typeof type === "string" && TYPE_NAME_PATTERN.test(type) ? type : "unknown error" };
  return undefined;
}

const ENTRY_KEYS: ReadonlySet<string> = new Set(["s", "e", "t", "c", "ce", "n", "ne", "r", "re", "rt"]);

/**
 * Validates the script's JSON document; undefined when it does not have the
 * expected shape (including a narrowing or a creation that was not asked
 * for, or a second read of only some paths).
 */
/** The language mode the script reported instead of a result (`{ v: 1, lm }`, not FullLanguage), if it did. */
function restrictedLanguageModeOf(stdout: string): string | undefined {
  let document: unknown;
  try {
    document = JSON.parse(stdout.replace(/^(?:﻿|ï»¿)/, "").trim());
  } catch {
    return undefined;
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) return undefined;
  const fields = document as Record<string, unknown>;
  const keys = Object.keys(fields).sort();
  if (keys.length !== 2 || keys[0] !== "lm" || keys[1] !== "v" || fields["v"] !== 1) return undefined;
  const mode = fields["lm"];
  return typeof mode === "string" && /^[A-Za-z]{1,40}$/.test(mode) && mode !== "FullLanguage" ? mode : undefined;
}

function parseScriptOutput(
  stdout: string,
  expectedCount: number,
  narrowIndexes: ReadonlySet<number>,
  createIndexes: ReadonlySet<number>,
): { readonly principal: WindowsAclPrincipal; readonly entries: readonly RawEntry[] } | undefined {
  let document: unknown;
  try {
    // A console set to UTF-8 may put a byte order mark first (decoded as latin1 here).
    document = JSON.parse(stdout.replace(/^(?:﻿|ï»¿)/, "").trim());
  } catch {
    return undefined;
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) return undefined;
  const { v, user, userToken, g, results } = document as Record<string, unknown>;
  if (v !== 1 || typeof user !== "string" || !SID_PATTERN.test(user)) return undefined;
  if (typeof userToken !== "string" || !userToken.startsWith("O:")) return undefined;
  if (g !== undefined && g !== 0 && g !== 1) return undefined;
  // The SID itself, a machine-independent alias of it (SY, LS, NS for the service
  // accounts) or a machine/domain-relative alias (LA for the built-in Administrator).
  const token = userToken.slice(2);
  const resolvedToken = safeNormalize(token);
  if (resolvedToken === undefined) return undefined;
  if (resolvedToken !== user && SDDL_DOMAIN_RELATIVE_ALIASES[resolvedToken] === undefined) return undefined;
  if (!Array.isArray(results) || results.length !== expectedCount) return undefined;
  const entries: RawEntry[] = [];
  for (const [index, item] of (results as unknown[]).entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
    const fields = item as Record<string, unknown>;
    if (Object.keys(fields).some((key) => !ENTRY_KEYS.has(key))) return undefined;
    const before = parseRead(fields["s"], fields["e"], fields["t"]);
    if (before === undefined) return undefined;
    const { c, ce, n, ne, r, re, rt } = fields;
    if (n !== undefined && n !== 1) return undefined;
    if (ne !== undefined && (typeof ne !== "string" || n !== undefined)) return undefined;
    if ((n !== undefined || ne !== undefined) && (g !== 1 || !narrowIndexes.has(index))) return undefined;
    if (c !== undefined && c !== 1) return undefined;
    if (ce !== undefined && (typeof ce !== "string" || c !== undefined)) return undefined;
    // Only a listed directory that was missing at the first read is created, and only after the gate.
    if (c !== undefined || ce !== undefined) {
      if (g !== 1 || !createIndexes.has(index) || !("error" in before) || before.error !== "missing") return undefined;
      if (n !== undefined || ne !== undefined) return undefined;
    }
    const reread = r !== undefined || re !== undefined || rt !== undefined;
    const after = reread ? parseRead(r, re, rt) : undefined;
    if (reread && after === undefined) return undefined;
    entries.push({
      before,
      narrowed: n === 1,
      ...(typeof ne === "string" ? { narrowError: NARROW_ERROR_PATTERN.test(ne) ? ne : "unknown error" } : {}),
      created: c === 1,
      ...(typeof ce === "string" ? { createError: TYPE_NAME_PATTERN.test(ce) ? ce : "unknown error" } : {}),
      ...(after === undefined ? {} : { after }),
    });
  }
  // A change is followed by a second read of every path; no change, no second read.
  const changed = entries.some(
    (entry) => entry.narrowed || entry.narrowError !== undefined || entry.created || entry.createError !== undefined,
  );
  const reread = entries.filter((entry) => entry.after !== undefined).length;
  if (changed ? reread !== entries.length : reread !== 0) {
    // A narrowing refused before anything was written (a reparse point) changes nothing.
    const refusedOnly =
      entries.every((entry) => !entry.narrowed && !entry.created && entry.createError === undefined) && reread === 0;
    if (!refusedOnly) return undefined;
  }
  return { principal: { userSid: user, userToken: token }, entries };
}

interface NormalizedTarget {
  readonly path: string;
  readonly rule: WindowsAclRule;
  readonly narrow: boolean;
  /** A directory the run creates when it is missing (apply only). */
  readonly create: boolean;
}

function normalizeTarget(target: string | WindowsAclTarget, apply: boolean): NormalizedTarget {
  if (typeof target === "string") return { path: target, rule: "no-write", narrow: false, create: false };
  const create = apply && target.create === true;
  const narrow = target.narrow === true || create;
  return { path: target.path, rule: narrow ? "owner-only" : (target.rule ?? "no-write"), narrow, create };
}

function comparableWindowsPath(target: string): string {
  return path.win32.resolve(target).toLowerCase();
}

/** Whether a `narrow` target's first read passes the no-write rule but not the owner-only rule. */
function needsNarrowing(entry: RawEntry, principal: WindowsAclPrincipal): boolean {
  if (!("sddl" in entry.before)) return false;
  return (
    evaluateWindowsDataPathSddl(entry.before.sddl, principal, "no-write").ok &&
    !evaluateWindowsDataPathSddl(entry.before.sddl, principal, "owner-only").ok
  );
}

/** A `create` target that was missing at the first read: created by this run, or why not. */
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
  // Created by this run with the owner-only DACL: anything else (an entry another account made first) is refused.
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
  if ("error" in before && before.error === "error") return refused(`its ACL could not be read (${before.type}; fail closed)`);
  if (target.create && "error" in before) return judgeCreated(target, entry, principal);
  // Every path must pass its gate rule (no-write, or parent) as it was before anything changed.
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
    // Absent at the first read, there at the second: it must pass the gate rule as well.
    const verdict = evaluateWindowsDataPathSddl(final.sddl, principal, gateRule, ruleOptions);
    if (!verdict.ok) return refused(verdict.reason);
  }
  if (predict && target.narrow && needsNarrowing(entry, principal)) return { state: "needs-narrowing" };
  const verdict = evaluateWindowsDataPathSddl(final.sddl, principal, target.rule, {
    ...ruleOptions,
    ignoreInherited: predict && parentNeedsNarrowing,
  });
  if (!verdict.ok) {
    // An owned directory left as it was because another data path was refused (or an earlier narrowing failed).
    const leftAsItWas = !predict && target.narrow && !entry.narrowed && needsNarrowing(entry, principal);
    return refused(leftAsItWas ? `${verdict.reason}; Causoryn makes it private itself once no other data path is refused` : verdict.reason);
  }
  return entry.narrowed ? { state: "private", narrowed: true } : { state: "private" };
}

/**
 * Reads the security descriptor of every target with Windows PowerShell (one
 * run for any realistic list; a list too large for one environment variable
 * is split, except when directories are to be narrowed: then it fails) and
 * judges it with evaluateWindowsDataPathSddl under its rule; see
 * InspectWindowsAclsOptions.narrowing for the directories Causoryn owns. A
 * plain string is a `no-write` target. Links are not resolved or refused
 * here: callers refuse them with lstat first and re-check each path's
 * identity afterwards. Each path reaches the script in its `\\?\` form, the
 * form Node's own file calls use, so both name the same entry.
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

/** What one check read for a path, with the principal it was judged for. */
interface ReadItem {
  readonly principal: WindowsAclPrincipal;
  readonly entry: RawEntry;
}

/** The fallback a failed full-language run leads to (see selectWindowsAclFallback). */
type WindowsAclFallback = "constrained-powershell" | "icacls";

type FullLanguageOutcome =
  | { readonly ok: true; readonly read: readonly ReadItem[] }
  | {
      readonly ok: false;
      /** The refusal text of inspectWindowsAcls. */
      readonly failure: string;
      /** The same reason without the conclusion, for the tiered check's messages. */
      readonly reason: string;
      readonly fallback?: WindowsAclFallback | undefined;
    };

/** The full-language .NET script (tier 1): one run for any realistic list. */
function runFullLanguageCheck(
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
  // The \\?\ form, as Node's own file calls use it: .NET then names the same entry (it would
  // drop a trailing dot or space of a plain path, reaching a sibling) and is not held to MAX_PATH.
  const chunks = chunkPaths(normalized.map((target) => path.win32.toNamespacedPath(target.path)));
  if (chunks === undefined) return stop("a path is too long to pass to Windows PowerShell");
  if (apply && chunks.length > 1 && normalized.some((target) => target.narrow)) {
    // The no-write check of every path must come before any narrowing, in one run.
    return stop("too many paths to check and narrow in one Windows PowerShell run");
  }
  // A run that may narrow gets more time per directory (bounded): see NARROW_TIMEOUT_PER_DIRECTORY_MS.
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

/**
 * Judges what a check read (any tier): every path by its rule as tier 1
 * does; in predict mode the directories the server would narrow are
 * reported, and the files inside them judged without inherited entries.
 */
function judgeReads(
  normalized: readonly NormalizedTarget[],
  read: readonly ReadItem[],
  apply: boolean,
): WindowsAclPathResult[] {
  // predict: the directories the server would narrow (their files' inherited entries would be replaced),
  // also an owner-only one again when an index file inside kept entries inherited from before.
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
      if (target.narrow || target.rule !== "owner-only" || item === undefined || !keptInheritedEntries(item.entry, item.principal)) return;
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

/** The index of the `narrow` target that is the directory `file` lies in, if any. */
function indexOfOwnedDirectory(targets: readonly NormalizedTarget[], file: string): number | undefined {
  const directory = comparableWindowsPath(path.win32.dirname(file));
  const index = targets.findIndex((target) => target.narrow && comparableWindowsPath(target.path) === directory);
  return index === -1 ? undefined : index;
}

/**
 * Whether an owner-only file fails the owner-only rule only through entries
 * it inherited: once its directory is owner-only, those entries are left over
 * from before (a narrowing stopped before Windows passed the new DACL on).
 */
function keptInheritedEntries(entry: RawEntry, principal: WindowsAclPrincipal): boolean {
  if (!("sddl" in entry.before)) return false;
  return (
    !evaluateWindowsDataPathSddl(entry.before.sddl, principal, "owner-only").ok &&
    evaluateWindowsDataPathSddl(entry.before.sddl, principal, "owner-only", { ignoreInherited: true }).ok
  );
}

/*
 * Locked-down machines: the ConstrainedLanguage check (tier 2) and the check
 * without PowerShell (tier 3). See inspectWindowsAclsTiered.
 */

/** One read of a path by a check: its SDDL, missing, or why it could not be read. */
export type WindowsAclRead = RawRead;

/**
 * The fixed script of the ConstrainedLanguage check (tier 2). AppLocker or
 * WDAC script enforcement runs `-Command` in ConstrainedLanguage mode, which
 * blocks method calls on all but a few core types, so this script uses only
 * cmdlets, property reads, string concatenation and the `-split` operator:
 * it imports the Security module by its manifest under $PSHOME (no module
 * search; auto-loading stays off, because with the minimal environment
 * Windows PowerShell rebuilds its module analysis cache on every run) and,
 * for each path of $env:CAUSORYN_ACL_PATHS (newline-separated, in their
 * `\\?\` form), writes one line: `<index>|ok|<SDDL of Get-Acl>`,
 * `<index>|missing` or `<index>|error|<the error's .NET reason>`. No double
 * quote (the script travels on the command line); no path is printed back.
 */
export const WINDOWS_ACL_CONSTRAINED_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$PSModuleAutoLoadingPreference = 'None'",
  "Import-Module -Name ($PSHOME + '\\Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1')",
  "$i = 0",
  "foreach ($p in ($env:CAUSORYN_ACL_PATHS -split [string][char]10)) {",
  "  try { $line = [string]$i + '|ok|' + [string](Get-Acl -LiteralPath $p).Sddl }",
  "  catch {",
  "    $reason = [string]$_.CategoryInfo.Reason",
  "    if ($reason -eq 'ItemNotFoundException') { $line = [string]$i + '|missing' } else { $line = [string]$i + '|error|' + $reason }",
  "  }",
  "  $line",
  "  $i++",
  "}",
].join("\n");

/** One output line of the ConstrainedLanguage script. */
const CONSTRAINED_LINE_PATTERN = /^(\d{1,9})\|(?:(ok)\|(.*)|(missing)|error\|([A-Za-z0-9_.]{0,200}))$/;

/** Strips the byte order mark a console set to UTF-8 may put first (decoded as latin1 or UTF-8). */
function withoutByteOrderMark(text: string): string {
  return text.replace(/^(?:﻿|ï»¿)/, "");
}

/**
 * Parses the ConstrainedLanguage script's output: exactly one line per path,
 * in order. Undefined for anything else (fail closed).
 */
export function parseConstrainedAclOutput(stdout: string, expectedCount: number): readonly WindowsAclRead[] | undefined {
  const lines = withoutByteOrderMark(stdout).split(/\r?\n/);
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  if (lines.length !== expectedCount) return undefined;
  const reads: WindowsAclRead[] = [];
  for (const [index, line] of lines.entries()) {
    const match = CONSTRAINED_LINE_PATTERN.exec(line);
    if (match === null || Number(match[1]) !== index) return undefined;
    if (match[2] === "ok") reads.push({ sddl: match[3] ?? "" });
    else if (match[4] === "missing") reads.push({ error: "missing" });
    else reads.push({ error: "error", type: match[5] === undefined || match[5] === "" ? "unknown error" : match[5] });
  }
  return reads;
}

/** Whether a failed run of the ConstrainedLanguage script printed nothing of its own. */
function constrainedRunPrintedNothing(stdout: string): boolean {
  return !withoutByteOrderMark(stdout)
    .split(/\r?\n/)
    .some((line) => CONSTRAINED_LINE_PATTERN.test(line));
}

/** The fields of one CSV line whose fields are all quoted (as whoami /fo csv writes them); undefined otherwise. */
function parseQuotedCsvLine(line: string): string[] | undefined {
  const fields: string[] = [];
  let index = 0;
  for (;;) {
    if (line.charAt(index) !== '"') return undefined;
    index += 1;
    let value = "";
    for (;;) {
      if (index >= line.length) return undefined;
      const ch = line.charAt(index);
      if (ch === '"') {
        if (line.charAt(index + 1) === '"') {
          value += '"';
          index += 2;
          continue;
        }
        index += 1;
        break;
      }
      value += ch;
      index += 1;
    }
    fields.push(value);
    if (index === line.length) return fields;
    if (line.charAt(index) !== ",") return undefined;
    index += 1;
  }
}

/**
 * The current user's SID from `whoami.exe /user /fo csv /nh`: one line of two
 * quoted fields, the (localized, possibly non-ASCII) account name and the
 * SID. Only the SID column is used. Undefined for anything else.
 */
export function parseWhoamiUserSid(stdout: string): string | undefined {
  const lines = withoutByteOrderMark(stdout)
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  if (lines.length !== 1) return undefined;
  const fields = parseQuotedCsvLine(lines[0] as string);
  if (fields === undefined || fields.length !== 2) return undefined;
  const sid = fields[1] as string;
  return SID_PATTERN.test(sid) ? sid : undefined;
}

/**
 * The DACL that `icacls <path> /save <file>` wrote for its one entry: the
 * file is UTF-16LE (measured without a byte order mark; one is accepted),
 * the entry's name on one line and its DACL in SDDL (no owner) on the next.
 * Undefined for any other shape.
 */
export function parseIcaclsSavedDacl(content: Uint8Array): string | undefined {
  let bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) bytes = bytes.subarray(2);
  if (bytes.length === 0 || bytes.length % 2 !== 0) return undefined;
  const lines = bytes.toString("utf16le").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== 2) return undefined;
  const [name, dacl] = lines as [string, string];
  if (name.length === 0 || !dacl.startsWith("D:")) return undefined;
  return dacl;
}

/**
 * How Windows writes the current user in SDDL: `LA` for the built-in
 * Administrator account (RID 500; a GitHub runner), otherwise the SID. LA is
 * always a member of Administrators, which every rule trusts anyway.
 */
function sddlTokenOfUser(sid: string): string {
  return /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-500$/.test(sid) ? "LA" : sid;
}

/** File-system reads of the profile rule (injectable for tests). */
export interface WindowsProfileFileSystem {
  /** The entry itself (links not followed); undefined when it does not exist. */
  readonly lstat: (target: string) => { readonly isSymbolicLink: () => boolean } | undefined;
  /** The real path (links resolved); throws when it does not exist. */
  readonly realpath: (target: string) => string;
}

const NODE_PROFILE_FILE_SYSTEM: WindowsProfileFileSystem = {
  lstat: (target) => {
    try {
      return lstatSync(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    }
  },
  realpath: (target) => realpathSync.native(target),
};

const DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;

/** A drive-absolute path, resolved, without a `\\?\` prefix or a trailing separator (except a root's), lower case. */
function comparableDrivePath(target: string): string {
  const resolved = path.win32.resolve(target.replace(/^\\\\\?\\(?=[A-Za-z]:)/, ""));
  return (/^[A-Za-z]:\\$/.test(resolved) ? resolved : trimTrailingBackslashes(resolved)).toLowerCase();
}

/** `value` without its trailing backslashes, in linear time (a /\\+$/ replace is quadratic on many backslashes). */
function trimTrailingBackslashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x5c) end -= 1;
  return value.slice(0, end);
}

function isSameOrInsideDrivePath(child: string, parent: string): boolean {
  const c = comparableDrivePath(child);
  const p = comparableDrivePath(parent);
  return c === p || c.startsWith(p.endsWith("\\") ? p : `${p}\\`);
}

/** The refusal of a path outside the profile (the caller adds the path and the advice). */
const OUTSIDE_PROFILE_REASON =
  "it does not resolve inside your user profile: without Windows PowerShell the owner of a path cannot be read, so only paths inside the profile (whose default ACL keeps other accounts out) are trusted";

/**
 * The profile rule of the check without PowerShell (tier 3), which cannot
 * read a path's owner: why `target` is not trusted, or undefined. The
 * profile directory is the anchor (default: defaultWindowsProfileDir, the
 * account's profile, not the spoofable USERPROFILE). The real path of the
 * nearest existing ancestor of `target`, with the missing rest appended,
 * must lie inside the profile's real path, and no existing component of
 * `target` may be a link or junction unless it is the profile directory or a
 * folder above it (a relocated profile). Paths are compared as Windows does
 * (letter case ignored).
 */
export function windowsProfileLocationProblem(
  target: string,
  profileDir: string | undefined,
  fileSystem: WindowsProfileFileSystem = NODE_PROFILE_FILE_SYSTEM,
): string | undefined {
  const located = locateInProfile(target, profileDir, fileSystem);
  return "problem" in located ? located.problem : undefined;
}

/**
 * The existing folders from the profile directory (included) down to the
 * parent of `target` (included; `target` itself is not), by their real
 * paths, top down; missing folders below the deepest existing one are left
 * out (a check creates them). Undefined when `target` does not pass
 * windowsProfileLocationProblem. The check without PowerShell cannot read
 * their owners, so it requires each of them to keep other accounts from
 * writing (no other account can then have created, renamed or replaced what
 * lies below them).
 */
export function windowsProfileAncestors(
  target: string,
  profileDir: string | undefined,
  fileSystem: WindowsProfileFileSystem = NODE_PROFILE_FILE_SYSTEM,
): readonly string[] | undefined {
  const located = locateInProfile(target, profileDir, fileSystem);
  if ("problem" in located) return undefined;
  const { real, realProfile } = located;
  const top = path.win32.resolve(realProfile);
  const below = path.win32.resolve(real).slice(top.length).split("\\").filter((part) => part.length > 0);
  if (below.length === 0) return [];
  const ancestors = [top];
  let current = top;
  try {
    for (const segment of below.slice(0, -1)) {
      current = path.win32.join(current, segment);
      if (fileSystem.lstat(current) === undefined) break;
      ancestors.push(current);
    }
  } catch {
    return undefined;
  }
  return ancestors;
}

/**
 * Where `target` lies against the profile: its real path (the real path of
 * its nearest existing ancestor with the missing rest appended) and the
 * profile's, or why it is not trusted (see windowsProfileLocationProblem).
 */
function locateInProfile(
  target: string,
  profileDir: string | undefined,
  fileSystem: WindowsProfileFileSystem,
): { readonly real: string; readonly realProfile: string } | { readonly problem: string } {
  if (profileDir === undefined || !DRIVE_ABSOLUTE_PATTERN.test(profileDir)) {
    return {
      problem:
        "your user profile directory is unknown or not on a local drive, so without Windows PowerShell no data path can be shown to be private",
    };
  }
  const plainTarget = target.replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
  if (!DRIVE_ABSOLUTE_PATTERN.test(plainTarget)) {
    return { problem: "it is not on a local drive, so without Windows PowerShell it cannot be shown to be private" };
  }
  const anchor = path.win32.resolve(profileDir);
  const resolved = path.win32.resolve(plainTarget);
  try {
    const root = path.win32.parse(resolved).root;
    let current = root;
    let nearest = root;
    const rest: string[] = [];
    for (const segment of resolved.slice(root.length).split("\\").filter((part) => part.length > 0)) {
      current = path.win32.join(current, segment);
      if (rest.length > 0) {
        rest.push(segment);
        continue;
      }
      const entry = fileSystem.lstat(current);
      if (entry === undefined) {
        rest.push(segment);
        continue;
      }
      if (entry.isSymbolicLink() && !isSameOrInsideDrivePath(anchor, current)) {
        return {
          problem: `it is reached through a link or junction (${current}); without Windows PowerShell only a path of real directories inside your user profile is trusted`,
        };
      }
      nearest = current;
    }
    let realProfile: string;
    try {
      realProfile = fileSystem.realpath(anchor).replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
    } catch {
      return {
        problem:
          "your user profile directory could not be resolved, so without Windows PowerShell no data path can be shown to be private",
      };
    }
    const real = path.win32.join(fileSystem.realpath(nearest).replace(/^\\\\\?\\(?=[A-Za-z]:)/, ""), ...rest);
    return isSameOrInsideDrivePath(real, realProfile) ? { real, realProfile } : { problem: OUTSIDE_PROFILE_REASON };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";
    return { problem: `it could not be checked against your user profile (${code})` };
  }
}

/**
 * The account's profile directory (Node's os.userInfo(): the profile Windows
 * records for the process token, not the USERPROFILE variable, which the
 * process environment can set to anything), or undefined.
 */
export function defaultWindowsProfileDir(): string | undefined {
  try {
    const dir = os.userInfo().homedir;
    return typeof dir === "string" && dir.length > 0 ? dir : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which fallback a failed full-language run leads to: `constrained-powershell`
 * when the script reported a restricted language mode, `icacls` when Windows
 * PowerShell could not start (any spawn error but a timeout or too much
 * output: ENOENT, EACCES, a policy block ...) or exited non-zero without a
 * JSON document of its own. Undefined after a success and in every case that
 * stays fail closed (a timeout, too much output, a signal, unexpected output).
 */
export function selectWindowsAclFallback(result: WindowsAclRunResult): WindowsAclFallback | undefined {
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return code === "ETIMEDOUT" || code === "ENOBUFS" ? undefined : "icacls";
  }
  if (result.signal !== undefined && result.signal !== null) return undefined;
  if (result.status === 0) return restrictedLanguageModeOf(result.stdout) === undefined ? undefined : "constrained-powershell";
  return printedJsonDocument(result.stdout) ? undefined : "icacls";
}

function printedJsonDocument(stdout: string): boolean {
  try {
    const document: unknown = JSON.parse(withoutByteOrderMark(stdout).trim());
    return typeof document === "object" && document !== null;
  } catch {
    return false;
  }
}

/**
 * The startup notice for a fallback method (it names the method and its
 * limitation), or undefined for the full check.
 */
export function windowsAclMethodNotice(method: WindowsAclMethod): string | undefined {
  if (method === "constrained-powershell") {
    return "Windows PowerShell runs in ConstrainedLanguage mode (AppLocker or WDAC script enforcement), so the data directory ACL was checked with Get-Acl, whoami.exe and icacls.exe instead of the full check; that check cannot read a reparse point's tag, so it does not make a reparse point among Causoryn's own directories (such as a OneDrive folder) private and refuses it";
  }
  if (method === "icacls") {
    return "Windows PowerShell could not run, so the data directory ACL was checked with whoami.exe and icacls.exe; they cannot read a path's owner, so only data paths inside your user profile are accepted, each with every folder above it inside the profile keeping other accounts from writing, an entry for the owner (OWNER RIGHTS) counts as another account's, and a reparse point among Causoryn's own directories (such as a OneDrive folder) is not made private and is refused";
  }
  return undefined;
}

export interface InspectWindowsAclsTieredOptions extends InspectWindowsAclsOptions {
  /** Absolute path of icacls.exe (default: System32 of `powershellPath`). */
  readonly icaclsPath?: string | undefined;
  /** Absolute path of whoami.exe (default: System32 of `powershellPath`). */
  readonly whoamiPath?: string | undefined;
  /** The profile directory the check without PowerShell anchors on (default: defaultWindowsProfileDir()). */
  readonly profileDir?: string | undefined;
  /**
   * Whether the check without PowerShell may make its temporary private
   * folder for the output of icacls.exe (default true). A caller that writes
   * nothing (causoryn doctor) passes false: that check then stops before
   * reading any ACL, with the method and the reason, unless every path is
   * refused by the profile rule, which needs no read.
   */
  readonly icaclsScratch?: boolean | undefined;
}

/** What the fallback checks start their tools with. */
interface FallbackContext {
  readonly run: WindowsAclRunner;
  readonly env: Record<string, string>;
  readonly icaclsPath: string | undefined;
  readonly whoamiPath: string | undefined;
}

/** `%SystemRoot%\System32` when `powershellPath` is Windows PowerShell's place in it. */
function system32Of(powershellPath: string): string | undefined {
  const suffix = `\\${WINDOWS_POWERSHELL_RELATIVE_PATH}`;
  return powershellPath.toLowerCase().endsWith(suffix.toLowerCase()) ? powershellPath.slice(0, -suffix.length) : undefined;
}

/** Upper bound of the output of whoami.exe and icacls.exe (stdout is not used past the status). */
const MAX_TOOL_OUTPUT_BYTES = 1024 * 1024;

/** Upper bound of a file icacls.exe saved for one entry. */
const MAX_SAVED_DACL_BYTES = 1024 * 1024;

function runTool(context: FallbackContext, executable: string, args: readonly string[], timeoutMs: number): WindowsAclRunResult {
  return context.run(executable, args, {
    cwd: path.win32.dirname(executable),
    env: context.env,
    timeoutMs,
    maxOutputBytes: MAX_TOOL_OUTPUT_BYTES,
  });
}

function describeToolFailure(name: string, result: WindowsAclRunResult, timeoutMs: number): string | undefined {
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") return `${name} did not finish within ${String(timeoutMs / 1000)} s`;
    return `${name} could not be started (${code ?? "unknown error"})`;
  }
  if (result.signal !== undefined && result.signal !== null) return `${name} was stopped (${result.signal})`;
  if (result.status !== 0) return `${name} exited with code ${String(result.status)}`;
  return undefined;
}

/** The current user from whoami.exe (no shell, absolute path). */
function readCurrentUser(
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

type NarrowDirectory = (target: string, foreignSids: readonly string[]) => string | undefined;

/**
 * Narrows a directory with icacls.exe, by SID only (no account name, so the
 * system language does not matter): `/inheritance:r` drops what it inherits,
 * `/grant:r` gives full control, inherited by everything inside, to the
 * current user, SYSTEM and Administrators; a second call removes the allow
 * entries set on the directory itself for other SIDs (`foreignSids`), as the
 * full check replaces the whole DACL. Returns why it failed, if it did.
 */
function narrowWithIcacls(context: FallbackContext, principal: WindowsAclPrincipal): NarrowDirectory {
  return (target, foreignSids) => {
    if (context.icaclsPath === undefined) return "icacls.exe was not found next to Windows PowerShell";
    const namespaced = path.win32.toNamespacedPath(target);
    const grants = [principal.userSid, SYSTEM_SID, ADMINISTRATORS_SID].map((sid) => `*${sid}:(OI)(CI)F`);
    const narrowed = runTool(context, context.icaclsPath, [namespaced, "/inheritance:r", "/grant:r", ...grants, "/q"], MAX_NARROWING_TIMEOUT_MS);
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

/**
 * The other SIDs that an allow entry set on the entry itself (not inherited)
 * gives access to; only full SIDs (icacls.exe takes no machine- or
 * domain-relative alias: such an entry stays, and the second read refuses it).
 */
function foreignExplicitSids(sddl: string, principal: WindowsAclPrincipal): string[] {
  let parsed: ParsedSecurityDescriptor;
  try {
    parsed = parseSecurityDescriptor(sddl);
  } catch {
    return [];
  }
  if (parsed.dacl.kind !== "present") return [];
  const userToken = principal.userToken === undefined ? undefined : safeNormalize(principal.userToken);
  const sids = new Set<string>();
  for (const ace of parsed.dacl.aces) {
    if (!ace.supported || ace.type !== "A" || ace.flags.has("ID")) continue;
    const sid = ace.sid;
    if (sid === principal.userSid || sid === userToken || sid === SYSTEM_SID || sid === ADMINISTRATORS_SID) continue;
    // With the owner unknown, an OWNER RIGHTS entry is another SID's (see evaluateWindowsDataPathSddl).
    if (sid === OWNER_RIGHTS_SID && principal.ownerUnknown !== true) continue;
    if (sid === CREATOR_OWNER_SID && ace.flags.has("IO")) continue;
    if (SID_PATTERN.test(sid)) sids.add(sid);
  }
  return [...sids];
}

const REPARSE_POINT_REFUSAL =
  "it is a reparse point (such as a OneDrive folder), whose reparse tag cannot be read without full Windows PowerShell";

/**
 * Why a directory is not narrowed by a fallback check, or undefined: it must
 * be a directory, not a link, and not a reparse point of any kind (the tag,
 * which tells a cloud-files placeholder from a mount point, cannot be read
 * without a compiled helper). Node's lstat reports only links; a listing of
 * the parent reports every reparse point as a link (libuv reads the entry's
 * attributes; measured with a junction and a OneDrive folder). `strict`
 * (narrowing): any doubt refuses; otherwise (a prediction) only what is
 * positively a link or reparse point.
 */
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
    return doubt(`its folder could not be listed to rule out a reparse point (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
  const exact = listing.filter((candidate) => candidate.name === name);
  const matches = exact.length > 0 ? exact : listing.filter((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
  if (matches.length !== 1) return doubt("it could not be found in its folder's listing to rule out a reparse point");
  return matches[0]?.isSymbolicLink() === true ? REPARSE_POINT_REFUSAL : undefined;
}

/** Device and file id of a directory that is not a link, or undefined. */
function directoryIdentity(target: string): { readonly dev: bigint; readonly ino: bigint } | undefined {
  try {
    const entry = lstatSync(target, { bigint: true });
    return entry.isDirectory() && !entry.isSymbolicLink() ? { dev: entry.dev, ino: entry.ino } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Creates one directory with Node (its parent exists: targets come top down)
 * and narrows it at once; it must still be empty and the same directory
 * afterwards (what another account could do through the entries the new
 * directory inherited before it was narrowed). Returns why it failed.
 */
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
  if (after === undefined || after.dev !== identity.dev || after.ino !== identity.ino) return "it was replaced while it was made private";
  return undefined;
}

/** Reads every path once; a failure stops the check (`fallback`: the check without PowerShell may still run). */
type ReadAll = (
  paths: readonly string[],
) =>
  | { readonly ok: true; readonly reads: readonly WindowsAclRead[] }
  | { readonly ok: false; readonly failure: string; readonly fallback?: "icacls" | undefined };

/** The ConstrainedLanguage reads (tier 2): one run of the fixed script per chunk of paths. */
function readWithConstrainedPowerShell(options: InspectWindowsAclsOptions, context: FallbackContext): ReadAll {
  return (paths) => {
    // The script splits its list on line feeds; Windows refuses control characters in names anyway.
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
        // PowerShell did not run the script at all (it could not start, or stopped before its first line).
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

/**
 * The private scratch folder of the check without PowerShell: icacls.exe
 * can only save a DACL to a file, so each one is saved into a fresh folder
 * created in the profile (the location the check trusts anyway) and narrowed
 * first, so no other account can put another file in its place; it must be
 * empty, the same folder and owner-only afterwards. Removed after the check.
 */
function openIcaclsScratch(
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
  if (after === undefined || after.dev !== identity.dev || after.ino !== identity.ino) return fail("was replaced while it was made private");
  const own = readOneWithIcacls(dir, context, path.win32.join(dir, "self.acl"));
  if ("failure" in own) return fail(`could not be checked (${own.failure})`);
  if (!("sddl" in own) || !evaluateWindowsDataPathSddl(own.sddl, principal, "owner-only").ok) return fail("is not private after narrowing");
  return { ok: true, dir, identity };
}

/**
 * After the last read: the scratch folder must still be the one created, and still owner-only.
 * Every ACL of the check (the profile root's included) was read through files in it, so a folder
 * swapped or re-permissioned meanwhile (only possible when the profile root itself lets another
 * account do that) would have let saved files be rewritten: fail closed.
 */
function scratchStillPrivate(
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

function removeScratch(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // A leftover empty-or-not scratch folder is private to the user; nothing more to do.
  }
}

/**
 * A file icacls.exe saved into the scratch folder: a plain file with one name, read once and removed.
 * It is opened once and judged and read through that descriptor; the entry at the path afterwards
 * must be that same file and not a link (the path is never read again).
 */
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

/** Whether a path exists (links not followed): `missing`, `present`, or the error code. */
function entryPresence(target: string): "missing" | "present" | { readonly code: string } {
  try {
    lstatSync(target);
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : { code: code ?? "unknown error" };
  }
}

/**
 * One read without PowerShell: `icacls <path> /save <file> /q`, then the
 * saved DACL. The owner cannot be read this way (icacls saves the DACL only):
 * the SDDL has no owner section and is judged with `ownerUnknown` (no owner
 * is invented). A failure to start icacls.exe stops the check.
 */
function readOneWithIcacls(target: string, context: FallbackContext, file: string): WindowsAclRead | { readonly failure: string } {
  if (context.icaclsPath === undefined) return { failure: "icacls.exe was not found next to Windows PowerShell" };
  const presence = entryPresence(target);
  if (presence === "missing") return { error: "missing" };
  if (presence !== "present") return { error: "error", type: presence.code };
  const result = runTool(context, context.icaclsPath, [path.win32.toNamespacedPath(target), "/save", file, "/q"], DEFAULT_TIMEOUT_MS);
  if (result.error !== undefined || (result.signal !== undefined && result.signal !== null)) {
    return { failure: describeToolFailure("icacls.exe", result, DEFAULT_TIMEOUT_MS) ?? "icacls.exe failed" };
  }
  if (result.status !== 0) {
    takeSavedFile(file);
    return entryPresence(target) === "missing" ? { error: "missing" } : { error: "error", type: `icacls.exe exit code ${String(result.status)}` };
  }
  const content = takeSavedFile(file);
  if (content === undefined) return { error: "error", type: "the output of icacls.exe could not be read" };
  const dacl = parseIcaclsSavedDacl(content);
  if (dacl === undefined) return { error: "error", type: "icacls.exe saved an unexpected result" };
  return { sddl: dacl };
}

/** The reads without PowerShell (tier 3); the paths refused before reading (outside the profile, below an open folder) are not read. */
function readWithIcacls(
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

/** Whether a read passes the rule every path must pass before anything is created or narrowed (as tier 1's gate). */
function passesGate(target: NormalizedTarget, read: WindowsAclRead, principal: WindowsAclPrincipal): boolean {
  if ("error" in read) return read.error === "missing" && target.rule !== "parent";
  const rule = target.rule === "parent" ? "parent" : "no-write";
  return evaluateWindowsDataPathSddl(read.sddl, principal, rule, {
    volumeRoot: target.rule === "parent" && isVolumeRoot(target.path),
    // This gate runs only in tiers 2 and 3, which create a missing directory before narrowing it.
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

type FallbackOutcome =
  | { readonly ok: true; readonly read: readonly ReadItem[] }
  | { readonly ok: false; readonly failure: string; readonly fallback?: "icacls" | undefined };

/**
 * The fallback checks' run, in tier 1's order: read every path; only when
 * every path passed its gate rule (no-write, or parent), create the missing
 * directories top down (each narrowed at once) and narrow the owned
 * directories that are not owner-only yet (or whose index files kept entries
 * inherited from before), stopping at the first failure; after any change,
 * read every path again. Narrowing refuses reparse points.
 */
function runFallbackCheck(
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
  /** Whether an owned directory holds an index file that fails owner-only only through inherited entries. */
  const holdsStaleFile = (directory: number): boolean =>
    normalized.some((target, index) => {
      if (target.narrow || target.rule !== "owner-only" || indexOfOwnedDirectory(normalized, target.path) !== directory) return false;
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
        // A prediction: say now that a reparse point would not be narrowed.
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
    // No fallback once something changed: the check stops (fail closed).
    if (!second.ok) return { ok: false, failure: second.failure };
    second.reads.forEach((read, index) => {
      (entries[index] as MutableEntry).after = read;
    });
  }
  return { ok: true, read: entries.map((entry) => ({ principal, entry })) };
}

/**
 * inspectWindowsAcls for every machine, including locked-down ones: the full
 * .NET script first (tier 1, method `powershell`); when it reports a
 * restricted language mode, the ConstrainedLanguage check (tier 2,
 * `constrained-powershell`: Get-Acl per path); when Windows PowerShell cannot
 * run at all (selectWindowsAclFallback), or the ConstrainedLanguage script
 * cannot either, the check without PowerShell (tier 3, `icacls`: icacls.exe
 * reads each DACL into a private scratch folder. It cannot read the owner,
 * so it invents none: each DACL is judged with the owner unknown (no owner
 * allowance; OWNER RIGHTS entries count as another SID's), every path must
 * pass windowsProfileLocationProblem, and every folder from the profile down
 * to it must pass the no-write rule (refuseOpenAncestors). Residual: an
 * entry inside the profile that another account owns but cannot write is
 * not detected). Tiers 2 and
 * 3 take the current user from whoami.exe, judge with the same parser and
 * rules as tier 1 and, when narrowing is `apply`, create the missing
 * directories with Node and narrow with icacls.exe (SIDs only, no shell),
 * refusing to narrow a reparse point. In predict mode they change nothing
 * (tier 3 only writes its scratch folder, and not even that with
 * `icaclsScratch: false`). Anything else fails closed, with the reasons of
 * every tier tried.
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
    const constrained = runFallbackCheck(normalized, apply, principal, readWithConstrainedPowerShell(options, context), narrow);
    if (constrained.ok) {
      return { ok: true, method: "constrained-powershell", results: judgeReads(normalized, constrained.read, apply) };
    }
    reasons = `${reasons}; ${constrained.failure}`;
    if (constrained.fallback !== "icacls") return { ok: false, failure: reasons };
  }
  // Without PowerShell the owner cannot be read: every descriptor is judged by its DACL alone.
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
      return refused.outsideProfile ? { state: "refused", reason: refused.reason, outsideProfile: true } : { state: "refused", reason: refused.reason };
    });
    return { ok: true, method: "icacls", results };
  } finally {
    if (scratch !== undefined) removeScratch(scratch);
  }
}

/**
 * The ancestor rule of the check without PowerShell: it cannot read owners,
 * and an owner can always re-permission what it owns, so every existing
 * folder from the profile directory down to each data path
 * (windowsProfileAncestors) must pass the no-write rule on its DACL (read
 * with icacls.exe in the same check, owner unknown): then no other account
 * can have created, renamed or replaced anything below it. A path below a
 * folder that fails it is refused (added to `refusedFirst`, so the run's gate
 * fails and nothing is created or narrowed). Returns why the check itself
 * must stop (icacls.exe could not start), if it must.
 */
function refuseOpenAncestors(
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
      refusedFirst.set(index, { reason: "the folders above it inside your user profile could not be listed (fail closed)", outsideProfile: false });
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
