/**
 * Java unicode escapes (JLS 3.3). `\uXXXX` is translated before the text is read as tokens, in code, in comments and in literals alike, and a translated character is read as if it had
 * been written: `// \u000A void f() {}` declares `f` (the translated line feed ends the comment), `*\u002F` closes a block comment, `"\u0022` closes a string, and `f\u0061` is the name `fa`.
 * The parser reads the raw text, so a declaration or a name that depends on a translation is misread, not missing.
 *
 * An escape is eligible when the backslash is preceded by an even number of contiguous backslashes (`\\u0041` is a backslash and the text `u0041`), and is `u` (one or more) and four
 * hexadecimal digits. The raw text is lexed once (`piecesOf`: code, string, comment). An eligible escape is harmless when it changes no token:
 * - in a string, a character or a text block, one whose translation is not `"`, `'`, `\`, a carriage return or a line feed (`"caf\u00e9"`, `'\u0000'`);
 * - in a comment, one whose translation is not a carriage return, a line feed, `*` or `/` (`// caf\u00e9`).
 * Every other eligible escape (in code, an identifier or a name included) may change what the file declares: the file is unreadable (see `markUnreadable`). Nothing is translated and
 * mapped back, because a translation moves the offsets and the rows of every node after it.
 *
 * Kotlin has no such escape (`\uXXXX` exists only inside a string or a character literal, where it is the character, Kotlin specification, Lexical grammar), and PHP's `\u{...}` only
 * inside a double-quoted string or a heredoc, so neither can change a token.
 */
import { piecesOf } from "../comments.js";

/**
 * An eligible unicode escape: the contiguous backslashes before it, the `u`s and the four hexadecimal digits. The match starts at the first backslash of a run (nothing before it is a
 * backslash), so a run is matched once: a pattern that could start inside a run would rescan the rest of it at every backslash, the square of the run.
 */
const ESCAPE = /(?<!\\)(\\+)(u+)([0-9A-Fa-f]{4})/gu;

/** Most eligible escapes that are classified; a file with more is unreadable (an escape past the bound is not known to be harmless). */
const MAX_ESCAPES = 100_000;

/** True when the text of a Java file holds a unicode escape that may change a token (see the header of this module). */
export function hasDangerousEscape(text: string): boolean {
  if (!text.includes("\\u")) return false;
  const pieces = piecesOf(text, "java");
  let piece = 0;
  let seen = 0;
  for (const match of text.matchAll(ESCAPE)) {
    const run = (match[1] as string).length;
    if (run % 2 === 0) continue;
    seen += 1;
    if (seen > MAX_ESCAPES) return true;
    const at = match.index + run - 1;
    while (piece < pieces.length - 1 && (pieces[piece] as { to: number }).to <= at) piece += 1;
    const kind = pieces[piece]?.kind ?? "code";
    if (kind === "code") return true;
    const translated = String.fromCharCode(Number.parseInt(match[3] as string, 16));
    if (kind === "comment" ? "\r\n*/".includes(translated) : "\"'\\\r\n".includes(translated)) return true;
  }
  return false;
}
