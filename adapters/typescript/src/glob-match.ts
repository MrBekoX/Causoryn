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

const MAX_GLOB_LENGTH = 200;
const MAX_DOUBLE_STAR_GROUPS = 2;
const MAX_GROUP_DEPTH = 4;
const MAX_SEGMENT_REPEATERS = 2;
const MAX_TOTAL_REPEATERS = 4;
const MAX_BRANCH_PRODUCT = 32;
const MAX_REGEX_SOURCE_LENGTH = 512;

interface TranslateState {
  doubleStarCount: number;
  segmentRepeaters: number;
  totalRepeaters: number;
  branchProduct: number;
}

/**
 * Parses a glob alternative that must be a non-empty plain literal (no wildcards,
 * character classes, braces, or nested extglobs). Backslash escapes a literal char.
 */
function parsePlainLiteral(text: string): string | undefined {
  if (text.length === 0) return undefined;
  let literal = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === "\\") {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      literal += next;
      index += 1;
      continue;
    }
    if (
      char === "*" ||
      char === "?" ||
      char === "[" ||
      char === "]" ||
      char === "{" ||
      char === "}" ||
      char === "(" ||
      char === ")" ||
      char === "+" ||
      char === "@" ||
      char === "!"
    ) {
      return undefined;
    }
    literal += char;
  }
  return literal.length > 0 ? literal : undefined;
}

function recordRepeater(state: TranslateState, countInSegment: boolean): boolean {
  state.totalRepeaters += 1;
  if (state.totalRepeaters > MAX_TOTAL_REPEATERS) return false;
  if (countInSegment) {
    state.segmentRepeaters += 1;
    if (state.segmentRepeaters > MAX_SEGMENT_REPEATERS) return false;
  }
  return true;
}

function recordBranchFactor(state: TranslateState, factor: number): boolean {
  if (factor <= 1) return true;
  state.branchProduct *= factor;
  return state.branchProduct <= MAX_BRANCH_PRODUCT;
}

/**
 * Translates the body of a repeating extglob `*(...)` or `+(...)`.
 * To prevent catastrophic backtracking (ReDoS) from nested quantifiers (`*(*)`,
 * `+(+(a))`) or overlapping repeating alternatives (`*(a|aa)`), only non-empty
 * plain literals with pairwise-distinct first characters are accepted.
 */
function translateRepeatingExtglob(
  body: string,
  quantifier: "*" | "+",
  state: TranslateState,
): string | undefined {
  if (!recordRepeater(state, true)) return undefined;
  const parts = splitTopLevel(body, "|");
  const escaped: string[] = [];
  const firstChars = new Set<string>();
  for (const part of parts) {
    const literal = parsePlainLiteral(part);
    if (literal === undefined) return undefined;
    const first = literal[0] as string;
    if (firstChars.has(first)) return undefined;
    firstChars.add(first);
    escaped.push(escapeLiteral(literal));
  }
  return `(?:${escaped.join("|")})${quantifier}`;
}

function translateAlternation(
  rawAlternatives: readonly string[],
  optional: boolean,
  state: TranslateState,
  depth: number,
): string | undefined {
  if (rawAlternatives.length === 0) return undefined;
  const factor = optional ? rawAlternatives.length + 1 : rawAlternatives.length;
  if (!recordBranchFactor(state, factor)) return undefined;
  const seenRaw = new Set<string>();
  const translatedAlts: string[] = [];
  const seenTranslated = new Set<string>();
  for (const alternative of rawAlternatives) {
    if (alternative.length === 0 || seenRaw.has(alternative)) return undefined;
    seenRaw.add(alternative);
    const translated = translate(alternative, state, depth + 1);
    if (translated === undefined || translated.length === 0 || seenTranslated.has(translated)) {
      return undefined;
    }
    seenTranslated.add(translated);
    translatedAlts.push(translated);
  }
  const group = `(?:${translatedAlts.join("|")})`;
  return optional ? `${group}?` : group;
}

function translate(glob: string, state: TranslateState, depth: number): string | undefined {
  if (depth > MAX_GROUP_DEPTH) return undefined;
  let out = "";
  let index = 0;
  while (index < glob.length) {
    if (out.length > MAX_REGEX_SOURCE_LENGTH) return undefined;
    const char = glob[index] as string;
    const next = glob[index + 1];
    if (char === "\\") {
      if (next === "/" && depth === 0) state.segmentRepeaters = 0;
      out += escapeLiteral(next ?? "");
      index += 2;
      continue;
    }
    if ((char === "?" || char === "*" || char === "+" || char === "@" || char === "!") && next === "(") {
      if (char === "!") return undefined;
      const close = findClosing(glob, index + 1, "(", ")");
      if (close < 0) return undefined;
      const inner = glob.slice(index + 2, close);
      if (char === "*" || char === "+") {
        const repeating = translateRepeatingExtglob(inner, char, state);
        if (repeating === undefined) return undefined;
        out += repeating;
        index = close + 1;
        continue;
      }
      const group = translateAlternation(splitTopLevel(inner, "|"), char === "?", state, depth);
      if (group === undefined) return undefined;
      out += group;
      index = close + 1;
      continue;
    }
    if (char === "*") {
      if (next === "*") {
        if (depth > 0) return undefined;
        state.doubleStarCount += 1;
        if (state.doubleStarCount > MAX_DOUBLE_STAR_GROUPS) return undefined;
        let end = index;
        while (glob[end] === "*") end += 1;
        if (glob[end] === "/") {
          if (!recordRepeater(state, false)) return undefined;
          state.segmentRepeaters = 0;
          out += "(?:[^/]*/)*";
          index = end + 1;
        } else {
          if (!recordRepeater(state, true)) return undefined;
          out += ".*";
          index = end;
        }
        continue;
      }
      if (!recordRepeater(state, true)) return undefined;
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
      const group = translateAlternation(
        splitTopLevel(glob.slice(index + 1, close), ","),
        false,
        state,
        depth,
      );
      if (group === undefined) return undefined;
      out += group;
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
    if (char === "/" && depth === 0) state.segmentRepeaters = 0;
    out += escapeLiteral(char);
    index += 1;
  }
  return out.length > MAX_REGEX_SOURCE_LENGTH ? undefined : out;
}

const cache = new Map<string, RegExp | undefined>();

/** The regular expression of `glob`, or undefined when the glob uses a construct this translator does not model. */
export function globToRegExp(glob: string): RegExp | undefined {
  if (cache.has(glob)) return cache.get(glob);
  let compiled: RegExp | undefined;
  const trimmed = glob.startsWith("./") ? glob.slice(2) : glob;
  // Bounded: long, consecutive `**/**`, branching-blowup, deeply nested, or repeating-extglob patterns could backtrack catastrophically.
  const rejected =
    glob.length > MAX_GLOB_LENGTH ||
    trimmed.split("**").length > MAX_DOUBLE_STAR_GROUPS + 1 ||
    /\*\*\/\*\*/.test(trimmed);
  const source = rejected
    ? undefined
    : translate(
        trimmed,
        { doubleStarCount: 0, segmentRepeaters: 0, totalRepeaters: 0, branchProduct: 1 },
        0,
      );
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
