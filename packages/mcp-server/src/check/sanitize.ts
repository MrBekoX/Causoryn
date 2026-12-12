/**
 * Text and path hygiene for `causoryn check` reports (Ring 3, pure).
 *
 * Everything that reaches a report (a message from a rules file, a symbol name from a
 * scanned repository, a path) is untrusted: it is stripped of control characters and
 * ANSI escape sequences, and capped, so a hostile repository cannot forge extra lines
 * in a terminal, smuggle escape sequences into a CI log, or bloat the report.
 */

export const MAX_MESSAGE_LENGTH = 1000;
const MAX_PATH_LENGTH = 1024;

const ESC = 0x1b;
const BEL = 0x07;

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** Bidirectional marks, embeddings, overrides and isolates: they can reorder text in a terminal or review UI. */
function isBidiControl(code: number): boolean {
  return code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/** Index just after an escape sequence that starts at `start` (the ESC byte). */
function skipEscape(text: string, start: number): number {
  const next = text.charCodeAt(start + 1);
  if (next === 0x5b) {
    // CSI: parameter bytes, then one final byte in 0x40..0x7e.
    let index = start + 2;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      index += 1;
      if (code >= 0x40 && code <= 0x7e) break;
    }
    return index;
  }
  if (next === 0x5d) {
    // OSC: up to BEL or ESC \.
    let index = start + 2;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === BEL) return index + 1;
      if (code === ESC && text.charCodeAt(index + 1) === 0x5c) return index + 2;
      index += 1;
    }
    return index;
  }
  return Math.min(start + 2, text.length);
}

/**
 * Removes ANSI escape sequences and control characters; tab, CR and LF become one space
 * each so a value stays on one line. The result is cut to `maxLength` characters.
 */
export function sanitizeText(value: string, maxLength: number = MAX_MESSAGE_LENGTH): string {
  let out = "";
  let index = 0;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (code === ESC) {
      index = skipEscape(value, index);
      continue;
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (!isControl(code) && !isBidiControl(code)) {
      out += value[index];
    }
    index += 1;
    // Only the first maxLength + 1 characters can matter, so a huge input is not walked to its end.
    if (out.length > maxLength) break;
  }
  if (out.length <= maxLength) return out;
  return `${out.slice(0, Math.max(0, maxLength - 3))}...`;
}

const URL_SCHEME_OR_DRIVE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * A workspace-relative POSIX path, or `undefined` when `raw` is not one: absolute
 * (POSIX, drive letter, UNC), URL-like, containing a `..` segment, empty, over-long or
 * carrying control or bidirectional-override characters. Backslashes become slashes and `./` prefixes go away.
 * A report never contains a path this function rejected.
 */
export function toWorkspaceRelativePosix(raw: string): string | undefined {
  if (raw.length === 0 || raw.length > MAX_PATH_LENGTH) return undefined;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (isControl(code) || isBidiControl(code)) return undefined;
  }
  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/")) return undefined;
  const segments: string[] = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return undefined;
    segments.push(segment);
  }
  const first = segments[0];
  if (first === undefined || URL_SCHEME_OR_DRIVE.test(first)) return undefined;
  return segments.join("/");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRootPrefixes(workspaceRoot: string): readonly string[] {
  const trimmed = workspaceRoot.replace(/[\\/]+$/, "");
  if (trimmed.length === 0) return [];
  const posix = trimmed.replace(/\\/g, "/");
  const native = trimmed.replace(/\//g, "\\");
  return posix === native ? [posix] : [native, posix];
}

// Strictly linear-time patterns (single negated character classes, no nested quantifiers).
const QUOTED_WIN_DRIVE_PATH = /(['"])[A-Za-z]:[\\/][^'"\r\n]*\1/g;
const QUOTED_UNC_OR_DEVICE_PATH = /(['"])\\\\[^'"\r\n]*\1/g;
const UNQUOTED_WIN_DRIVE_PATH = /\b[A-Za-z]:[\\/][^\s'"`<>|;,)]*/g;
const UNQUOTED_UNC_OR_DEVICE_PATH = /\\\\[?.]?\\[^\s'"`<>|;,)]+/g;
const SYSCALL_QUOTED_POSIX_PATH =
  /(\b(?:scandir|open|stat|lstat|readdir|mkdir|unlink|rmdir|rename|readlink|realpath|access)\s+)(['"])\/[^'"\r\n]+\2/g;
const KNOWN_POSIX_ROOT_PATTERN =
  "/(?:Users|home|tmp|var|etc|opt|mnt|private|root|srv|usr|proc|Volumes|workspaces|runner|github)/";
const QUOTED_POSIX_ABS_PATH = new RegExp(`(['"])${KNOWN_POSIX_ROOT_PATTERN}[^'"\\r\\n]*\\1`, "g");
const UNQUOTED_POSIX_ABS_PATH = new RegExp(`(?<![A-Za-z0-9_./:-])${KNOWN_POSIX_ROOT_PATTERN}[^\\s'"\`<>|;,)]*`, "g");

/**
 * Strips raw absolute machine paths from error and warning text before printing to stderr.
 * Paths under `workspaceRoot` are rewritten to POSIX workspace-relative paths; any other
 * absolute Windows, UNC/device, or POSIX system/home path is replaced with `<path>`.
 */
export function redactAbsolutePaths(value: string, workspaceRoot?: string): string {
  let out = value;
  if (workspaceRoot !== undefined && workspaceRoot.length > 0) {
    const flags = process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(workspaceRoot) ? "gi" : "g";
    for (const prefix of normalizeRootPrefixes(workspaceRoot)) {
      const pattern = new RegExp(`${escapeRegExp(prefix)}[\\\\/]([^'"\\s<>|;,)]*)`, flags);
      out = out.replace(pattern, (_match, rest: string) => rest.replace(/\\/g, "/"));
      const bare = new RegExp(escapeRegExp(prefix), flags);
      out = out.replace(bare, "<workspace>");
    }
  }
  out = out.replace(QUOTED_WIN_DRIVE_PATH, (_match, quote: string) => `${quote}<path>${quote}`);
  out = out.replace(QUOTED_UNC_OR_DEVICE_PATH, (_match, quote: string) => `${quote}<path>${quote}`);
  out = out.replace(SYSCALL_QUOTED_POSIX_PATH, (_match, verb: string, quote: string) => `${verb}${quote}<path>${quote}`);
  out = out.replace(QUOTED_POSIX_ABS_PATH, (_match, quote: string) => `${quote}<path>${quote}`);
  out = out.replace(UNQUOTED_WIN_DRIVE_PATH, "<path>");
  out = out.replace(UNQUOTED_UNC_OR_DEVICE_PATH, "<path>");
  out = out.replace(UNQUOTED_POSIX_ABS_PATH, "<path>");
  return out;
}
