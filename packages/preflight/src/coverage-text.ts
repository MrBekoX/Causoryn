/**
 * Line-oriented text helpers shared by the line-based coverage formats (lcov, Go coverprofile).
 */

/** Calls `visit` for every non-empty line of `text` (without "\n"/"\r\n") in one forward pass. */
export function forEachLine(text: string, visit: (line: string) => void): void {
  let start = 0;
  while (start <= text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const stop = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    if (stop > start) visit(text.slice(start, stop));
    if (newline === -1) break;
    start = newline + 1;
  }
}
