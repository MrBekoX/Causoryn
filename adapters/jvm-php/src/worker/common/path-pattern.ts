/**
 * The combination of two path patterns as Spring's `PathPattern.combine` does it (spring-web 6.2 and 7.1): a class-level pattern and a method-level pattern give the pattern of the
 * route. Trailing and doubled slashes are kept, never normalized. Only the cases that the combination can express without a template match are modelled; the rest is `undefined`
 * (unknown, never a guess).
 */

/** Joins two pattern pieces with exactly one separator between them (`PathPattern.concat`). */
function concat(first: string, second: string): string {
  const firstEnds = first.endsWith("/");
  const secondStarts = second.startsWith("/");
  if (firstEnds && secondStarts) return first + second.slice(1);
  return firstEnds || secondStarts ? first + second : `${first}/${second}`;
}

/** One segment of a pattern against one segment of a path: `*` is any run of characters, `?` one character. */
function segmentMatches(pattern: string, segment: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) return pattern === segment;
  const source = [...pattern].map((char) => (char === "*" ? ".*" : char === "?" ? "." : char.replace(/[.+^${}()|[\]\\]/gu, "\\$&"))).join("");
  return new RegExp(`^${source}$`, "u").test(segment);
}

/** True when the pattern (without a template variable) matches the literal path (`PathPattern.matches`). */
function matches(pattern: string, path: string): boolean {
  const parts = pattern.split("/");
  const segments = path.split("/");
  for (let at = 0; at < parts.length; at += 1) {
    const part = parts[at] as string;
    if (part === "**" && at === parts.length - 1) return true;
    const segment = segments[at];
    if (segment === undefined || !segmentMatches(part, segment)) return false;
  }
  return parts.length === segments.length;
}

/** A pattern as Spring holds it: a pattern that does not start with a slash gets one. */
export function normalizePattern(pattern: string): string {
  return pattern === "" || pattern.startsWith("/") ? pattern : `/${pattern}`;
}

/** The combination of the class-level pattern `first` and the method-level pattern `second`, or `undefined` when it is not modelled (a pattern with an extension wildcard, `*.html`). */
export function combinePatterns(first: string, second: string): string | undefined {
  const a = normalizePattern(first);
  const b = normalizePattern(second);
  if (a === "" && b === "") return "";
  if (a === "") return b;
  if (b === "") return a;
  const captures = a.includes("{");
  if (a !== b && !captures && matches(a, b)) return b;
  if (a.endsWith("/**")) return concat(a.slice(0, -3), b);
  if (a.endsWith("/*")) return concat(a.slice(0, -2), b);
  return captures || !a.includes("*.") ? concat(a, b) : undefined;
}
