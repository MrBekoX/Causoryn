/**
 * Git config, gitfile pointer, and objects/info/alternates byte parsers
 * (fail-closed subsets matching git's config.c, setup.c, odb.c, and quote.c).
 */
import { exactUtf8, notUtf8Refusal, refusal } from "./git-layout-walk.js";

/** git's `%(prefix)/` include prefix (path.c interpolate_path). */
export const PREFIX_INCLUDE = "%(prefix)/";
export const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const NUL = 0x00;
export const LF = 0x0a;
export const CR = 0x0d;
const QUOTE = 0x22;
const HASH = 0x23;
const BACKSLASH = 0x5c;

/** Escapes of git's unquote_c_style (quote.c) and the byte each stands for. */
const C_ESCAPES: ReadonlyMap<number, number> = new Map([
  [0x61, 0x07], // \a
  [0x62, 0x08], // \b
  [0x66, 0x0c], // \f
  [0x6e, 0x0a], // \n
  [0x72, 0x0d], // \r
  [0x74, 0x09], // \t
  [0x76, 0x0b], // \v
  [BACKSLASH, BACKSLASH],
  [QUOTE, QUOTE],
]);

export interface GitConfigEntry {
  /** Lower-cased section name (legacy dotted names kept as written, lower-cased). */
  readonly section: string;
  /** Subsection as written, or null. */
  readonly subsection: string | null;
  /** Lower-cased key. */
  readonly key: string;
  /** Value, or null for a key without '=' (boolean true). */
  readonly value: string | null;
}

function isAlpha(c: string): boolean {
  return /^[A-Za-z]$/.test(c);
}

function isKeyChar(c: string): boolean {
  return /^[A-Za-z0-9-]$/.test(c);
}

function isSpace(c: string): boolean {
  return c === " " || c === "\t" || c === "\r" || c === "\v" || c === "\f";
}

/**
 * Parses git config text the way git's config.c does for the parts that
 * matter here: section headers (`[s]`, `[s "sub"]`, `[s.sub]`, entries on the
 * header line), comments, quoting, escapes and line continuations. Returns
 * null on any syntax git itself rejects.
 */
export function parseGitConfig(text: string): GitConfigEntry[] | null {
  const src = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n/g, "\n");
  const n = src.length;
  let i = 0;
  const next = (): string => (i < n ? src[i++]! : "\n");
  const atEnd = (): boolean => i >= n;
  let section: string | null = null;
  let subsection: string | null = null;
  const entries: GitConfigEntry[] = [];

  const parseValue = (): string | null => {
    let quote = false;
    let comment = false;
    let trimLength = 0;
    let value = "";
    for (;;) {
      const c = next();
      if (c === "\n") {
        if (quote) return null;
        return trimLength > 0 ? value.slice(0, trimLength) : value;
      }
      if (comment) continue;
      if (isSpace(c) && !quote) {
        if (trimLength === 0) trimLength = value.length;
        if (value.length > 0) value += c;
        continue;
      }
      if (!quote && (c === ";" || c === "#")) {
        comment = true;
        continue;
      }
      if (trimLength > 0) trimLength = 0;
      if (c === "\\") {
        const escaped = next();
        if (escaped === "\n") continue; // line continuation
        if (escaped === "t") value += "\t";
        else if (escaped === "b") value += "\b";
        else if (escaped === "n") value += "\n";
        else if (escaped === "\\" || escaped === '"') value += escaped;
        else return null;
        continue;
      }
      if (c === '"') {
        quote = !quote;
        continue;
      }
      value += c;
    }
  };

  const parseHeader = (): boolean => {
    let name = "";
    for (;;) {
      const c = next();
      if (c === "\n") return false;
      if (c === "]") {
        section = name.toLowerCase();
        subsection = null;
        return name.length > 0;
      }
      if (isSpace(c)) {
        // Extended form: [section "subsection"]
        let d = next();
        while (isSpace(d)) d = next();
        if (d !== '"') return false;
        let sub = "";
        for (;;) {
          let e = next();
          if (e === "\n") return false;
          if (e === '"') break;
          if (e === "\\") {
            e = next();
            if (e === "\n") return false;
          }
          sub += e;
        }
        if (next() !== "]") return false;
        section = name.toLowerCase();
        subsection = sub;
        return name.length > 0;
      }
      if (!/^[A-Za-z0-9.-]$/.test(c)) return false;
      name += c;
    }
  };

  let lineComment = false;
  while (!atEnd()) {
    const c = next();
    if (c === "\n") {
      lineComment = false;
      continue;
    }
    if (lineComment) continue;
    if (isSpace(c)) continue;
    if (c === "#" || c === ";") {
      lineComment = true;
      continue;
    }
    if (c === "[") {
      if (!parseHeader()) return null;
      continue;
    }
    if (!isAlpha(c) || section === null) return null;
    let key = c.toLowerCase();
    let d = next();
    while (isKeyChar(d)) {
      key += d.toLowerCase();
      d = next();
    }
    while (d === " " || d === "\t") d = next();
    if (d === "\n") {
      entries.push({ section, subsection, key, value: null });
      continue;
    }
    if (d !== "=") return null;
    const value = parseValue();
    if (value === null) return null;
    entries.push({ section, subsection, key, value });
  }
  return entries;
}

/**
 * The path text of a pointer file (the .git file's `gitdir: ` value, commondir,
 * a worktree gitdir file) as git reads it: setup.c strips only trailing CR and
 * LF and then uses the rest as a C string.
 */
export function pointerText(root: string, where: string, bytes: Buffer): string | undefined {
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === LF || bytes[end - 1] === CR)) end -= 1;
  const raw = bytes.subarray(0, end);
  if (raw.length === 0) return undefined;
  if (raw.includes(NUL) || raw.includes(CR) || raw.includes(LF)) {
    throw refusal(
      root,
      `${where} has a NUL, CR or LF inside its path text, where git would read a different path than the one that can be checked`,
    );
  }
  const text = exactUtf8(raw);
  if (text === undefined) throw notUtf8Refusal(root, where);
  return text;
}

const GITFILE_PREFIX = Buffer.from("gitdir: ", "latin1");

/** git's gitfile format (setup.c read_gitfile_gently): "gitdir: <path>", see pointerText. */
export function parseGitfile(root: string, content: Buffer): string | undefined {
  if (content.length < GITFILE_PREFIX.length || !content.subarray(0, GITFILE_PREFIX.length).equals(GITFILE_PREFIX)) {
    return undefined;
  }
  return pointerText(root, "the gitdir pointer in the .git file", content.subarray(GITFILE_PREFIX.length));
}

function isOctalDigit(byte: number | undefined): byte is number {
  return byte !== undefined && byte >= 0x30 && byte <= 0x37;
}

/**
 * git's unquote_c_style (quote.c) on bytes, from the opening quote at `start`.
 */
function unquoteCStyle(bytes: Buffer, start: number): { readonly value: Buffer; readonly end: number } | null {
  const out: number[] = [];
  let i = start + 1;
  while (i < bytes.length) {
    const c = bytes[i++]!;
    if (c === QUOTE) return { value: Buffer.from(out), end: i };
    if (c !== BACKSLASH) {
      out.push(c);
      continue;
    }
    const e = bytes[i++];
    if (e === undefined) return null;
    const simple = C_ESCAPES.get(e);
    if (simple !== undefined) {
      out.push(simple);
      continue;
    }
    const second = bytes[i];
    const third = bytes[i + 1];
    if (e < 0x30 || e > 0x33 || !isOctalDigit(second) || !isOctalDigit(third)) return null;
    out.push(((e - 0x30) << 6) | ((second - 0x30) << 3) | (third - 0x30));
    i += 2;
  }
  return null;
}

function lineEnd(bytes: Buffer, from: number): number {
  const index = bytes.indexOf(LF, from);
  return index < 0 ? bytes.length : index;
}

/**
 * The entries of an objects/info/alternates file exactly as git reads them
 * (odb.c parse_alternates with an LF separator).
 */
export function alternatesEntries(root: string, bytes: Buffer): Buffer[] {
  if (bytes.includes(NUL)) {
    throw refusal(root, "objects/info/alternates contains a NUL byte, where git stops reading it");
  }
  const entries: Buffer[] = [];
  let i = 0;
  while (i < bytes.length) {
    let entry: Buffer | undefined;
    let end: number;
    if (bytes[i] === HASH) {
      end = lineEnd(bytes, i);
    } else if (bytes[i] === QUOTE) {
      const quoted = unquoteCStyle(bytes, i);
      if (quoted === null) throw refusal(root, "objects/info/alternates has a malformed quoted entry");
      entry = quoted.value;
      end = quoted.end;
    } else {
      end = lineEnd(bytes, i);
      entry = bytes.subarray(i, end);
    }
    i = end < bytes.length ? end + 1 : end;
    if (entry !== undefined && entry.length > 0) entries.push(entry);
  }
  return entries;
}

/**
 * A config path value (include path, core.worktree) as git reads it: decoded
 * strictly as UTF-8 from the Latin-1 byte representation produced by parseGitConfig.
 */
export function configPathText(root: string, where: string, value: string): string {
  const text = exactUtf8(Buffer.from(value, "latin1"));
  if (text === undefined) throw notUtf8Refusal(root, where);
  return text;
}

/** Metadata text for a refusal message: a lossy decode of the bytes is enough there. */
export function shownConfigText(value: string): string {
  return Buffer.from(value, "latin1").toString("utf8");
}

export function isIncludePath(entry: GitConfigEntry): boolean {
  if (entry.key !== "path" || entry.value === null) return false;
  return (
    (entry.section === "include" && entry.subsection === null) ||
    (entry.section === "includeif" && entry.subsection !== null)
  );
}

export function isCoreWorktree(entry: GitConfigEntry): boolean {
  return entry.section === "core" && entry.subsection === null && entry.key === "worktree";
}
