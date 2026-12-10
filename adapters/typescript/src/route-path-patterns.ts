/**
 * Route path patterns. Express reads a registered path with path-to-regexp: Express 4 (`path-to-regexp` 0.1) takes `:name`,
 * `*`, `?`, `+` and groups, Express 5 (`path-to-regexp` 8) takes `:name`, `*name`, `{optional}` and reserves `()[]?+!`. A path
 * without any of these characters is a literal and matches only itself (ignoring case and a trailing slash, the defaults of
 * both versions).
 */

const PATTERN_SYNTAX = /[:*{}()[\]?+]/;

/** True when the path uses pattern syntax, so it can match more than one request path. */
export function hasPatternSyntax(path: string): boolean {
  return PATTERN_SYNTAX.test(path);
}

function normalized(path: string): string {
  const lower = path.toLowerCase();
  return lower.length > 1 && lower.endsWith("/") ? lower.slice(0, -1) : lower;
}

/**
 * A matcher for one route path pattern, built once: true when a request for a literal path can match the pattern. A pattern of
 * `:name` and `*` segments is matched exactly; a pattern with another form (a group, an optional part) is matched by its literal
 * prefix, which can only over-report.
 */
export function pathMatcher(pattern: string): (literal: string) => boolean {
  if (!hasPatternSyntax(pattern)) {
    const exact = normalized(pattern);
    return (literal) => exact === normalized(literal);
  }
  const text = normalized(pattern);
  if (/[{}()[\]?+]/.test(text)) {
    const prefix = text.slice(0, text.search(/[:*{}()[\]?+]/));
    return (literal) => normalized(literal).startsWith(prefix);
  }
  let source = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === ":") {
      let end = index + 1;
      while (end < text.length && /[a-z0-9_$]/.test(text[end] as string)) end += 1;
      source += "[^/]+";
      index = end - 1;
    } else if (char === "*") {
      let end = index + 1;
      while (end < text.length && /[a-z0-9_$]/.test(text[end] as string)) end += 1;
      source += ".*";
      index = end - 1;
    } else {
      source += char.replace(/[.\\^$|]/g, "\\$&");
    }
  }
  const expression = new RegExp(`^${source}/?$`);
  return (literal) => expression.test(normalized(literal));
}
