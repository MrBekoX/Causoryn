/**
 * Names built from source text. Source text is attacker-controlled, and names reach logs, terminals
 * and agents: control characters are removed, text with Unicode format characters (bidirectional
 * overrides, zero-width joiners, the BOM) is rejected, and long text is cut and suffixed with a
 * digest so two different long texts stay different names.
 */
import { createHash } from "node:crypto";
import { MAX_NAME_CHARS, MAX_QUALIFIED_NAME_CHARS, MAX_REFERENCE_CHARS } from "./limits.js";

/** Replaces a name that contained a Unicode format character; the digest keeps names distinct. */
export const REJECTED_NAME_PREFIX = "rejected-name";

const CONTROL_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const FORMAT_CHARACTER = /\p{Cf}/u;

/** First 12 hex digits of the SHA-256 of the text's UTF-8 bytes. */
export function digest12(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

/** The text without control characters and line or paragraph separators; `undefined` when it has a format character. */
export function sanitizeText(text: string): string | undefined {
  const stripped = text.replace(CONTROL_CHARACTERS, "");
  return FORMAT_CHARACTER.test(stripped) ? undefined : stripped;
}

function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const last = text.charCodeAt(end - 1);
  // Never leave half of a surrogate pair at the cut.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}...#${digest12(text)}`;
}

function bounded(text: string, limit: number): string {
  const clean = sanitizeText(text);
  if (clean === undefined) return `${REJECTED_NAME_PREFIX}#${digest12(text)}`;
  return cut(clean, limit);
}

/**
 * The key under which an identifier is kept in the referenced names of a file: the identifier itself, or `#` and its digest when it is longer than `MAX_REFERENCE_CHARS`.
 * A long identifier is not dropped: the declaration that has the same name finds the same key.
 */
export function referenceKey(text: string): string {
  return text.length <= MAX_REFERENCE_CHARS ? text : `#${digest12(text)}`;
}

/** The digest suffix that `cut` puts after the kept part of a name. */
const CUT_SUFFIX = /\.\.\.#[0-9a-f]{12}$/u;

/**
 * True when the text is not the name that the source wrote: a reader bounded it (it was cut, or rejected for a format character), so the name no longer has the parts
 * a lookup derives from it (its last segment, its namespace, its head). A cut name is still a stable key, but nothing may be proven from the parts of it.
 */
export function isCutName(text: string): boolean {
  return text.length > MAX_QUALIFIED_NAME_CHARS || text.startsWith(REJECTED_NAME_PREFIX) || CUT_SUFFIX.test(text);
}

/** A name built from source text, at most `MAX_NAME_CHARS` characters plus the digest suffix. */
export function boundedName(text: string, limit: number = MAX_NAME_CHARS): string {
  return bounded(text, limit);
}

/** A declared qualified name or a literal route path, bounded at `MAX_QUALIFIED_NAME_CHARS`. */
export function boundedQualifiedName(text: string): string {
  return bounded(text, MAX_QUALIFIED_NAME_CHARS);
}

export { compactCode, withoutComments } from "./comments.js";
export type { CommentLanguage } from "./comments.js";
