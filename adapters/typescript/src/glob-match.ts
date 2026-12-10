/**
 * A small glob translator for the test-file patterns of the runners Jest,
 * Vitest, Mocha and `node --test`: `**`, `*`, `?`, `[set]`, `{a,b}` and the
 * extglob groups `?(..)`, `*(..)`, `+(..)`, `@(..)`. A construct outside this
 * set (`!(..)`, a back-reference) makes the pattern unreadable (undefined),
 * never an approximation. The paths are POSIX paths relative to the config
 * directory.
 */

const REGEX_SPECIAL = /[\\^$.*+?()[\]{}|/]/g;

function escapeLiteral(char: string): string {
  return char.replace(REGEX_SPECIAL, "\\$&");
}

/** Splits `text` at top-level `separator` characters (outside nested braces, parentheses and sets). */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSet = false;
  let current = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === "\\") {
      current += char + (text[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (inSet) {
      if (char === "]") inSet = false;
      current += char;
      continue;
    }
    if (char === "[") inSet = true;
    else if (char === "{" || char === "(") depth += 1;
    else if (char === "}" || char === ")") depth -= 1;
    if (char === separator && depth === 0 && !inSet) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

function findClosing(text: string, open: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === openChar) depth += 1;
    else if (char === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function translate(glob: string): string | undefined {
  let out = "";
  let index = 0;
  while (index < glob.length) {
    const char = glob[index] as string;
    const next = glob[index + 1];
    if (char === "\\") {
      out += escapeLiteral(next ?? "");
      index += 2;
      continue;
    }
    if ((char === "?" || char === "*" || char === "+" || char === "@" || char === "!") && next === "(") {
      if (char === "!") return undefined;
      const close = findClosing(glob, index + 1, "(", ")");
      if (close < 0) return undefined;
      const alternatives: string[] = [];
      for (const alternative of splitTopLevel(glob.slice(index + 2, close), "|")) {
        const translated = translate(alternative);
        if (translated === undefined) return undefined;
        alternatives.push(translated);
      }
      const group = `(?:${alternatives.join("|")})`;
      out += char === "?" ? `${group}?` : char === "*" ? `${group}*` : char === "+" ? `${group}+` : group;
      index = close + 1;
      continue;
    }
    if (char === "*") {
      if (next === "*") {
        let end = index;
        while (glob[end] === "*") end += 1;
        if (glob[end] === "/") {
          out += "(?:[^/]*/)*";
          index = end + 1;
        } else {
          out += ".*";
          index = end;
        }
        continue;
      }
      out += "[^/]*";
      index += 1;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }
    if (char === "{") {
      const close = findClosing(glob, index, "{", "}");
      if (close < 0) return undefined;
      const alternatives: string[] = [];
      for (const alternative of splitTopLevel(glob.slice(index + 1, close), ",")) {
        const translated = translate(alternative);
        if (translated === undefined) return undefined;
        alternatives.push(translated);
      }
      out += `(?:${alternatives.join("|")})`;
      index = close + 1;
      continue;
    }
    if (char === "[") {
      const close = glob.indexOf("]", index + 2);
      if (close < 0) return undefined;
      const body = glob.slice(index + 1, close);
      out += body.startsWith("!") ? `[^${body.slice(1)}]` : `[${body}]`;
      index = close + 1;
      continue;
    }
    out += escapeLiteral(char);
    index += 1;
  }
  return out;
}

const cache = new Map<string, RegExp | undefined>();

/** The regular expression of `glob`, or undefined when the glob uses a construct this translator does not model. */
export function globToRegExp(glob: string): RegExp | undefined {
  if (cache.has(glob)) return cache.get(glob);
  let compiled: RegExp | undefined;
  // Bounded: a long or deeply repeated `**` pattern could backtrack catastrophically.
  const source = glob.length > 200 || glob.split("**").length > 5 ? undefined : translate(glob.startsWith("./") ? glob.slice(2) : glob);
  if (source !== undefined) {
    try {
      compiled = new RegExp(`^${source}$`);
    } catch {
      compiled = undefined;
    }
  }
  if (cache.size > 512) cache.clear();
  cache.set(glob, compiled);
  return compiled;
}
