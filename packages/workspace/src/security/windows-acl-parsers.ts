/**
 * Output parsers, fallback tier selection, and diagnostic formatting for
 * Windows PowerShell, ConstrainedLanguage Get-Acl, whoami.exe, and icacls.exe.
 */
import { SDDL_DOMAIN_RELATIVE_ALIASES, safeNormalize } from "./windows-acl-sddl.js";
import {
  SID_PATTERN,
  type RawEntry,
  type RawRead,
  type WindowsAclFallback,
  type WindowsAclMethod,
  type WindowsAclPrincipal,
  type WindowsAclRead,
  type WindowsAclRunResult,
} from "./windows-acl-types.js";

/** A .NET exception type name as the script prints it. */
const TYPE_NAME_PATTERN = /^[A-Za-z0-9_.+`]{1,200}$/;

/** Why a directory was not narrowed: a .NET exception type name or the script's short reason. */
const NARROW_ERROR_PATTERN = /^[A-Za-z0-9_.+` ]{1,200}$/;

const ENTRY_KEYS: ReadonlySet<string> = new Set(["s", "e", "t", "c", "ce", "n", "ne", "r", "re", "rt"]);

/** One output line of the ConstrainedLanguage script. */
const CONSTRAINED_LINE_PATTERN = /^(\d{1,9})\|(?:(ok)\|(.*)|(missing)|error\|([A-Za-z0-9_.]{0,200}))$/;

/** Strips the byte order mark a console set to UTF-8 may put first (decoded as latin1 or UTF-8). */
export function withoutByteOrderMark(text: string): string {
  return text.replace(/^(?:\uFEFF|\u00ef\u00bb\u00bf)/, "");
}

export function describeRunFailure(
  result: WindowsAclRunResult,
  timeoutMs: number,
  narrowing: boolean,
): string | undefined {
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

export function describeToolFailure(name: string, result: WindowsAclRunResult, timeoutMs: number): string | undefined {
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") return `${name} did not finish within ${String(timeoutMs / 1000)} s`;
    return `${name} could not be started (${code ?? "unknown error"})`;
  }
  if (result.signal !== undefined && result.signal !== null) return `${name} was stopped (${result.signal})`;
  if (result.status !== 0) return `${name} exited with code ${String(result.status)}`;
  return undefined;
}

function parseRead(sddl: unknown, error: unknown, type: unknown): RawRead | undefined {
  if (typeof sddl === "string" && error === undefined && type === undefined) return { sddl };
  if (sddl !== undefined) return undefined;
  if (error === "missing" && type === undefined) return { error: "missing" };
  if (error === "error") {
    return {
      error: "error",
      type: typeof type === "string" && TYPE_NAME_PATTERN.test(type) ? type : "unknown error",
    };
  }
  return undefined;
}

/** The language mode the script reported instead of a result (`{ v: 1, lm }`, not FullLanguage), if it did. */
export function restrictedLanguageModeOf(stdout: string): string | undefined {
  let document: unknown;
  try {
    document = JSON.parse(withoutByteOrderMark(stdout).trim());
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

/** Validates the tier-1 PowerShell script's JSON document; undefined on any shape mismatch. */
export function parseScriptOutput(
  stdout: string,
  expectedCount: number,
  narrowIndexes: ReadonlySet<number>,
  createIndexes: ReadonlySet<number>,
): { readonly principal: WindowsAclPrincipal; readonly entries: readonly RawEntry[] } | undefined {
  let document: unknown;
  try {
    document = JSON.parse(withoutByteOrderMark(stdout).trim());
  } catch {
    return undefined;
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) return undefined;
  const { v, user, userToken, g, results } = document as Record<string, unknown>;
  if (v !== 1 || typeof user !== "string" || !SID_PATTERN.test(user)) return undefined;
  if (typeof userToken !== "string" || !userToken.startsWith("O:")) return undefined;
  if (g !== undefined && g !== 0 && g !== 1) return undefined;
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
  const changed = entries.some(
    (entry) => entry.narrowed || entry.narrowError !== undefined || entry.created || entry.createError !== undefined,
  );
  const reread = entries.filter((entry) => entry.after !== undefined).length;
  if (changed ? reread !== entries.length : reread !== 0) {
    const refusedOnly =
      entries.every((entry) => !entry.narrowed && !entry.created && entry.createError === undefined) && reread === 0;
    if (!refusedOnly) return undefined;
  }
  return { principal: { userSid: user, userToken: token }, entries };
}

/** Parses the ConstrainedLanguage script's output: one `<index>|...` line per path in order. */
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
export function constrainedRunPrintedNothing(stdout: string): boolean {
  return !withoutByteOrderMark(stdout)
    .split(/\r?\n/)
    .some((line) => CONSTRAINED_LINE_PATTERN.test(line));
}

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

/** Parses the current user's SID from `whoami.exe /user /fo csv /nh`. */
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

/** Parses the DACL written by `icacls <path> /save <file>` (UTF-16LE, optional BOM). */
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

/** How Windows writes the current user in SDDL: `LA` for RID 500, otherwise the SID. */
export function sddlTokenOfUser(sid: string): string {
  return /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-500$/.test(sid) ? "LA" : sid;
}

function printedJsonDocument(stdout: string): boolean {
  try {
    const document: unknown = JSON.parse(withoutByteOrderMark(stdout).trim());
    return typeof document === "object" && document !== null;
  } catch {
    return false;
  }
}

/** Selects the fallback tier after a failed tier-1 PowerShell run, or undefined when fail-closed. */
export function selectWindowsAclFallback(result: WindowsAclRunResult): WindowsAclFallback | undefined {
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return code === "ETIMEDOUT" || code === "ENOBUFS" ? undefined : "icacls";
  }
  if (result.signal !== undefined && result.signal !== null) return undefined;
  if (result.status === 0) {
    return restrictedLanguageModeOf(result.stdout) === undefined ? undefined : "constrained-powershell";
  }
  return printedJsonDocument(result.stdout) ? undefined : "icacls";
}

/** Startup notice for a fallback method, or undefined for the full PowerShell check. */
export function windowsAclMethodNotice(method: WindowsAclMethod): string | undefined {
  if (method === "constrained-powershell") {
    return "Windows PowerShell runs in ConstrainedLanguage mode (AppLocker or WDAC script enforcement), so the data directory ACL was checked with Get-Acl, whoami.exe and icacls.exe instead of the full check; that check cannot read a reparse point's tag, so it does not make a reparse point among Causoryn's own directories (such as a OneDrive folder) private and refuses it";
  }
  if (method === "icacls") {
    return "Windows PowerShell could not run, so the data directory ACL was checked with whoami.exe and icacls.exe; they cannot read a path's owner, so only data paths inside your user profile are accepted, each with every folder above it inside the profile keeping other accounts from writing, an entry for the owner (OWNER RIGHTS) counts as another account's, and a reparse point among Causoryn's own directories (such as a OneDrive folder) is not made private and is refused";
  }
  return undefined;
}
