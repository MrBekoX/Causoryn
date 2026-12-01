/**
 * Pure SDDL parsing, SID alias tables, and Windows data-path ACL policy
 * evaluation (`no-write`, `owner-only`, `parent`).
 */
import path from "node:path";

import {
  ADMINISTRATORS_SID,
  CREATOR_OWNER_SID,
  KNOWN_FILE_RIGHTS,
  OWNER_RIGHTS_SID,
  PARENT_REFUSED_RIGHTS,
  PARENT_ROOT_REFUSED_RIGHTS,
  READ_CAPABLE_RIGHTS,
  SID_PATTERN,
  SYSTEM_SID,
  TRUSTED_INSTALLER_SID,
  WRITE_CAPABLE_RIGHTS,
  type WindowsAclEvaluationOptions,
  type WindowsAclPrincipal,
  type WindowsAclRule,
  type WindowsAclVerdict,
} from "./windows-acl-types.js";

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

/** SDDL aliases relative to the machine or domain (their SID depends on it). */
export const SDDL_DOMAIN_RELATIVE_ALIASES: Readonly<Record<string, string>> = {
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

/** SDDL access-right strings and their masks. */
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

const ACE_FLAG_CODES: ReadonlySet<string> = new Set([
  "OI",
  "CI",
  "NP",
  "IO",
  "ID",
  "SA",
  "FA",
  "TP",
  "CR",
]);

class SddlParseError extends Error {}

interface ParsedAce {
  readonly type: string;
  readonly supported: boolean;
  readonly flags: ReadonlySet<string>;
  readonly mask: number;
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

function isSectionTag(sddl: string, index: number): boolean {
  return /^[OGDS]:/.test(sddl.slice(index, index + 2));
}

/** A SID token: `S-1-…` or a two-letter alias, normalised to the full SID where machine-independent. */
export function normalizeSidToken(token: string): string {
  if (SID_PATTERN.test(token)) return token;
  if (/^[A-Z]{2}$/.test(token)) {
    const full = SDDL_SID_ALIASES[token];
    if (full !== undefined) return full;
    if (SDDL_DOMAIN_RELATIVE_ALIASES[token] !== undefined) return token;
  }
  throw new SddlParseError(`unknown SID ${JSON.stringify(token)}`);
}

export function safeNormalize(token: string): string | undefined {
  try {
    return normalizeSidToken(token);
  } catch {
    return undefined;
  }
}

function readSectionSid(sddl: string, index: number): [string, number] {
  let end = index;
  if (sddl.startsWith("S-", index)) {
    while (end < sddl.length && /[S0-9-]/.test(sddl.charAt(end)) && !isSectionTag(sddl, end)) end += 1;
  } else {
    end = index + 2;
  }
  return [normalizeSidToken(sddl.slice(index, end)), end];
}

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

/** Whether `target` is the root directory of a drive-letter volume (`D:\`). */
export function isVolumeRoot(target: string): boolean {
  const resolved = path.win32.resolve(target);
  return /^[A-Za-z]:\\$/.test(resolved);
}

/**
 * Evaluates whether an SDDL descriptor leaves a Causoryn data path private
 * under `rule` (`no-write`, `owner-only`, or `parent`).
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

/**
 * The other SIDs that an allow entry set on the entry itself (not inherited)
 * gives access to; only full SIDs (icacls.exe takes no machine- or
 * domain-relative alias: such an entry stays, and the second read refuses it).
 */
export function foreignExplicitSids(sddl: string, principal: WindowsAclPrincipal): string[] {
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
    if (sid === OWNER_RIGHTS_SID && principal.ownerUnknown !== true) continue;
    if (sid === CREATOR_OWNER_SID && ace.flags.has("IO")) continue;
    if (SID_PATTERN.test(sid)) sids.add(sid);
  }
  return [...sids];
}
