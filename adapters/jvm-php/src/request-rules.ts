/**
 * The per-file rules of the worker's request validation, applied on the host before a request is
 * built. The worker rejects the WHOLE request when one file breaks a rule, so a file that breaks one
 * is not sent: it keeps its File node, gets one warning, and the other files are analyzed.
 *
 * The values and the predicates are copies of the worker's (`worker/validate.ts`, `worker/limits.ts`);
 * the host never imports the worker, and a test that imports both keeps the two sides equal.
 */

/** Largest accepted file content in UTF-8 bytes (the worker's `MAX_FILE_CONTENT_BYTES`). */
export const MAX_FILE_CONTENT_BYTES = 2_000_000;

/** Longest accepted path in UTF-8 bytes. */
export const MAX_PATH_BYTES = 4096;

/** In Unicode mode only an unpaired surrogate is a `Surrogate` code point. */
const LONE_SURROGATE = /\p{Surrogate}/u;
const FORBIDDEN_PATH_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u;
/** What a warning shows as an escape instead of the character itself. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Surrogate}]/gu;

/** Longest path quoted in a warning, in UTF-16 code units. */
const MAX_DISPLAY_PATH_CHARS = 200;

/**
 * The reason a file cannot be sent to the worker, or `undefined` when the worker accepts it. The
 * path is the normalized relative path (the host turns backslashes into slashes before this check,
 * so a remaining backslash can only come from a caller that skipped the normalization).
 */
export function fileRuleViolation(path: string, content: string): string | undefined {
  if (path.length === 0) return "its path is empty";
  if (LONE_SURROGATE.test(path)) return "its path is not valid Unicode";
  if (Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES) return `its path is over ${String(MAX_PATH_BYTES)} bytes`;
  if (FORBIDDEN_PATH_CHARACTERS.test(path)) {
    return "its path must not contain control or format characters or backslashes";
  }
  if (LONE_SURROGATE.test(content)) return "its content is not valid Unicode";
  if (Buffer.byteLength(content, "utf8") > MAX_FILE_CONTENT_BYTES) {
    return `its content is over ${String(MAX_FILE_CONTENT_BYTES)} bytes`;
  }
  return undefined;
}

/** A path as a warning shows it: bounded, with every invisible or control character written as an escape. */
export function displayPath(path: string): string {
  const cut = path.length > MAX_DISPLAY_PATH_CHARS ? `${path.slice(0, MAX_DISPLAY_PATH_CHARS)}...` : path;
  return cut.replace(UNPRINTABLE, (character) => {
    const code = character.codePointAt(0) ?? 0;
    const hex = code.toString(16);
    return code <= 0xffff ? `\\u${hex.padStart(4, "0")}` : `\\u{${hex}}`;
  });
}
