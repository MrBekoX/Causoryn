/**
 * Identity strings of indexed contracts (WP7b review C7, SEC-3).
 *
 * A contract name comes from an untrusted spec (an `operationId`, a channel id, a type name) and
 * becomes the `qualifiedName` of a snapshot node, which tool outputs, wiki titles and logs echo.
 * At the index boundary a name is therefore
 * - printable: every control character (C0 including TAB, CR and LF; DEL; C1) and the Unicode line
 *   and paragraph separators U+2028/U+2029 become U+FFFD, one code unit for one code unit;
 * - bounded: a name longer than {@link MAX_QUALIFIED_NAME_CHARS} UTF-16 code units is skipped with
 *   a note instead of being clipped, because two long names that share a prefix must not collapse
 *   into one identity.
 *
 * The same function normalises the node identity and the edge endpoints, so an edge always points
 * at the node it was matched with.
 */

/** Longest node identity kept; longer contracts are skipped (not clipped) and reported as a note. */
export const MAX_QUALIFIED_NAME_CHARS = 512;

/** Replaces control characters and U+2028/U+2029 with U+FFFD (length-preserving). */
export function replaceControlCharacters(value: string): string {
  return value.replace(/[\p{Cc}\u{2028}\u{2029}]/gu, "�");
}
