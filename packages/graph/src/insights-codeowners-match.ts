/**
 * CODEOWNERS parser and matcher with GitHub's documented semantics, written so a
 * hostile file cannot cost more than a fixed budget:
 *
 * - No RegExp is ever built from file content. Patterns compile to segment lists
 *   (`*`, `?` and literal characters inside one segment, `**` as a whole segment).
 * - Matching is a small dynamic programme over (pattern segments x path segments) with
 *   a greedy two-pointer glob per segment, and every step is charged to a budget.
 * - Limits: 3 MiB file size, no NUL byte, 4096 characters per line, 256 segments per
 *   pattern, a maximum rule count (a truncated rule set would change which rule wins).
 *
 * Semantics (https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners):
 * the last matching rule wins; a rule without owners makes the matched paths unowned
 * again; patterns are case sensitive; a pattern with a slash at the start or in the
 * middle is anchored at the repository root, otherwise it matches at any depth; a
 * trailing slash limits it to directories; a pattern matches a path or anything beneath
 * a matching directory, except that a pattern ending in `/*` matches direct children
 * only; `**` as a whole segment matches zero or more directories; `*` and `?` never
 * cross `/`; `\` escapes the next character; `!` negation and escaped `#` are not
 * supported by GitHub and are skipped; `[ ]` are plain characters. GitLab section
 * headers (`[Section]`, `^[Section]`) are not supported and are skipped with a reason.
 *
 * `?` counts one UTF-16 code unit, so a character outside the Basic Multilingual Plane
 * needs two of them; names are otherwise compared exactly.
 */
import { GraphRepositoryError } from "@causoryn/domain/ports";

import { spendMatchBudget, type MatchBudget } from "./insights-codeowners-budget.js";

export { CodeownersBudgetExceeded, createMatchBudget, spendMatchBudget, type MatchBudget } from "./insights-codeowners-budget.js";

export const CODEOWNERS_MAX_BYTES = 3 * 1024 * 1024;
export const CODEOWNERS_MAX_LINE_LENGTH = 4096;
export const CODEOWNERS_MAX_PATTERN_SEGMENTS = 256;
export const CODEOWNERS_DEFAULT_MAX_RULES = 20_000;
export const CODEOWNERS_MAX_RULES_CEILING = 100_000;
const MAX_WARNINGS = 50;
const MAX_OWNER_LENGTH = 254;
const MAX_OWNER_PART_LENGTH = 100;

const KIND_LITERAL = 0;
const KIND_STAR = 1;
const KIND_ANY = 2;

interface GlobSegment {
  readonly kind: "glob";
  readonly text: string;
  /** One entry per `text` character: literal, `*` or `?`. */
  readonly kinds: Uint8Array;
  /** The whole segment when it has no wildcard (fast exact comparison). */
  readonly literal: string | undefined;
  /** True for exactly `*`. */
  readonly singleStar: boolean;
}

interface DoubleStarSegment {
  readonly kind: "doublestar";
}

type PatternSegment = GlobSegment | DoubleStarSegment;

export interface CodeownersRule {
  /** 1-based line number in the file. */
  readonly line: number;
  /** The pattern token as written. */
  readonly pattern: string;
  /** Owners as written (`@user`, `@org/team`, e-mail address); empty = explicitly unowned. */
  readonly owners: readonly string[];
  readonly segments: readonly PatternSegment[];
  readonly directoryOnly: boolean;
  readonly directChildrenOnly: boolean;
  /** First segment when it is an exact name and the pattern is anchored (cheap reject). */
  readonly firstLiteral: string | undefined;
}

export interface CodeownersWarning {
  readonly line: number;
  /** Stable reason code; the line content is never echoed. */
  readonly reason: string;
}

export interface ParsedCodeowners {
  readonly rules: readonly CodeownersRule[];
  /** At most 50 entries; `skipped` has the full counts. */
  readonly warnings: readonly CodeownersWarning[];
  readonly skipped: { readonly total: number; readonly byReason: Readonly<Record<string, number>> };
}

export interface ParseCodeownersOptions {
  readonly maxRules?: number;
}

function rejected(message: string): GraphRepositoryError {
  return new GraphRepositoryError("insights/codeowners-rejected", message);
}

/** UTF-8 size of `text` without allocating a buffer. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9;
}

function isOwnerNameChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45 ||
    code === 46 ||
    code === 95
  );
}

function isAlphaNumeric(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function allChars(value: string, accept: (code: number) => boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (!accept(value.charCodeAt(index))) return false;
  }
  return true;
}

function isEmailLocalChar(code: number): boolean {
  return isAlphaNumeric(code) || code === 46 || code === 43 || code === 95 || code === 37 || code === 39 || code === 45;
}

function isEmailDomainChar(code: number): boolean {
  return isAlphaNumeric(code) || code === 46 || code === 45;
}

/** `@user`, `@org/team` or an e-mail address; anything else is not an owner. */
export function isValidCodeownersOwner(token: string): boolean {
  if (token.length === 0 || token.length > MAX_OWNER_LENGTH) return false;
  if (token.charCodeAt(0) === 64) {
    const parts = token.slice(1).split("/");
    if (parts.length > 2) return false;
    return parts.every(
      (part) => part.length > 0 && part.length <= MAX_OWNER_PART_LENGTH && allChars(part, isOwnerNameChar),
    );
  }
  const at = token.indexOf("@");
  if (at <= 0 || at !== token.lastIndexOf("@") || at === token.length - 1) return false;
  const local = token.slice(0, at);
  const domain = token.slice(at + 1);
  if (!allChars(local, isEmailLocalChar) || !allChars(domain, isEmailDomainChar)) return false;
  if (!domain.includes(".") || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return false;
  return !domain.startsWith("-") && !domain.endsWith("-");
}

/** Splits a line into whitespace-separated tokens; a token starting with `#` ends the line. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < line.length) {
    while (index < line.length && isWhitespace(line.charCodeAt(index))) index += 1;
    if (index >= line.length || line.charCodeAt(index) === 35) break;
    const start = index;
    while (index < line.length && !isWhitespace(line.charCodeAt(index))) {
      index += line.charCodeAt(index) === 92 && index + 1 < line.length ? 2 : 1;
    }
    tokens.push(line.slice(start, index));
  }
  return tokens;
}

interface CompiledPattern {
  readonly segments: readonly PatternSegment[];
  readonly directoryOnly: boolean;
  readonly directChildrenOnly: boolean;
  readonly firstLiteral: string | undefined;
}

type CompileOutcome = { readonly ok: true; readonly pattern: CompiledPattern } | { readonly ok: false; readonly reason: string };

interface SegmentBuilder {
  text: string;
  kinds: number[];
  stars: number;
  plain: boolean;
}

function freshBuilder(): SegmentBuilder {
  return { text: "", kinds: [], stars: 0, plain: false };
}

function finishSegment(builder: SegmentBuilder): PatternSegment | undefined {
  if (builder.kinds.length === 0) return undefined;
  if (!builder.plain && builder.stars === 2) return { kind: "doublestar" };
  const wildcard = builder.kinds.some((kind) => kind !== KIND_LITERAL);
  return {
    kind: "glob",
    text: builder.text,
    kinds: Uint8Array.from(builder.kinds),
    literal: wildcard ? undefined : builder.text,
    singleStar: !builder.plain && builder.kinds.length === 1 && builder.kinds[0] === KIND_STAR,
  };
}

function compilePattern(token: string): CompileOutcome {
  const segments: PatternSegment[] = [];
  let builder = freshBuilder();
  let separators = 0;
  let trailingSlash = false;
  const flush = (): void => {
    const segment = finishSegment(builder);
    if (segment !== undefined) segments.push(segment);
    builder = freshBuilder();
  };
  for (let index = 0; index < token.length; index += 1) {
    const char = token.charAt(index);
    if (char === "\\") {
      if (index + 1 >= token.length) return { ok: false, reason: "dangling-escape" };
      index += 1;
      builder.text += token.charAt(index);
      builder.kinds.push(KIND_LITERAL);
      builder.plain = true;
    } else if (char === "/") {
      if (index === token.length - 1) {
        trailingSlash = true;
      } else {
        separators += 1;
        flush();
      }
    } else if (char === "*") {
      builder.stars += 1;
      if (builder.kinds[builder.kinds.length - 1] !== KIND_STAR) {
        builder.text += "*";
        builder.kinds.push(KIND_STAR);
      }
    } else if (char === "?") {
      builder.text += "?";
      builder.kinds.push(KIND_ANY);
      builder.plain = true;
    } else {
      builder.text += char;
      builder.kinds.push(KIND_LITERAL);
      builder.plain = true;
    }
  }
  flush();
  return finishPattern(segments, separators > 0, trailingSlash);
}

function finishPattern(parsed: PatternSegment[], anchored: boolean, trailingSlash: boolean): CompileOutcome {
  const segments: PatternSegment[] = [];
  for (const segment of parsed) {
    const previous = segments[segments.length - 1];
    if (segment.kind === "doublestar" && previous?.kind === "doublestar") continue;
    segments.push(segment);
  }
  if (segments.length === 0) return { ok: false, reason: "empty-pattern" };
  if (segments.length > CODEOWNERS_MAX_PATTERN_SEGMENTS) return { ok: false, reason: "pattern-too-deep" };
  let directoryOnly = trailingSlash;
  const last = segments[segments.length - 1] as PatternSegment;
  if (segments.length > 1 && last.kind === "doublestar") {
    segments.pop();
    directoryOnly = true;
  }
  if (!anchored && segments[0]?.kind !== "doublestar") segments.unshift({ kind: "doublestar" });
  const tail = segments[segments.length - 1] as PatternSegment;
  const directChildrenOnly = !directoryOnly && anchored && tail.kind === "glob" && tail.singleStar;
  const head = segments[0] as PatternSegment;
  const firstLiteral = anchored && head.kind === "glob" ? head.literal : undefined;
  return { ok: true, pattern: { segments, directoryOnly, directChildrenOnly, firstLiteral } };
}

/**
 * Parses CODEOWNERS text. Throws `insights/codeowners-rejected` for a file GitHub would
 * not load (over 3 MiB, NUL byte) or one with more rules than `maxRules`; skips (and
 * counts) individual lines that are invalid.
 */
export function parseCodeowners(text: string, options: ParseCodeownersOptions = {}): ParsedCodeowners {
  const maxRules = options.maxRules ?? CODEOWNERS_DEFAULT_MAX_RULES;
  if (text.length > CODEOWNERS_MAX_BYTES || utf8ByteLength(text) > CODEOWNERS_MAX_BYTES) {
    throw rejected(`The CODEOWNERS file is larger than ${String(CODEOWNERS_MAX_BYTES)} bytes, which GitHub does not load.`);
  }
  if (text.includes("\u0000")) throw rejected("The CODEOWNERS file contains a NUL byte and is not a text file.");

  const rules: CodeownersRule[] = [];
  const warnings: CodeownersWarning[] = [];
  const byReason: Record<string, number> = {};
  let skippedTotal = 0;
  const skip = (line: number, reason: string): void => {
    skippedTotal += 1;
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    if (warnings.length < MAX_WARNINGS) warnings.push({ line, reason });
  };

  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split("\n");
  lines.forEach((rawLine, lineIndex) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const lineNumber = lineIndex + 1;
    if (line.length > CODEOWNERS_MAX_LINE_LENGTH) {
      skip(lineNumber, "line-too-long");
      return;
    }
    const tokens = tokenize(line);
    const first = tokens[0];
    if (first === undefined) return;
    const failure = firstTokenFailure(first);
    if (failure !== undefined) {
      skip(lineNumber, failure);
      return;
    }
    const compiled = compilePattern(first);
    if (!compiled.ok) {
      skip(lineNumber, compiled.reason);
      return;
    }
    const owners = tokens.slice(1);
    if (!owners.every(isValidCodeownersOwner)) {
      skip(lineNumber, "invalid-owner");
      return;
    }
    if (rules.length >= maxRules) {
      throw rejected(`The CODEOWNERS file has more than ${String(maxRules)} rules; a partial rule set would give wrong owners.`);
    }
    rules.push({ line: lineNumber, pattern: first, owners: [...new Set(owners)], ...compiled.pattern });
  });
  return { rules, warnings, skipped: { total: skippedTotal, byReason } };
}

function firstTokenFailure(token: string): string | undefined {
  if (token.startsWith("!")) return "negation-unsupported";
  if (token.startsWith("\\#")) return "escaped-hash-unsupported";
  if (token.startsWith("[") || token.startsWith("^[")) return "section-header-unsupported";
  return undefined;
}

function globMatches(segment: GlobSegment, text: string, budget: MatchBudget): boolean {
  if (segment.literal !== undefined) {
    spendMatchBudget(budget, 1);
    return segment.literal === text;
  }
  const patternLength = segment.text.length;
  let patternIndex = 0;
  let textIndex = 0;
  let starPattern = -1;
  let starText = 0;
  while (textIndex < text.length) {
    spendMatchBudget(budget, 1);
    const kind = patternIndex < patternLength ? (segment.kinds[patternIndex] as number) : -1;
    if (kind === KIND_STAR) {
      starPattern = patternIndex;
      starText = textIndex;
      patternIndex += 1;
    } else if (
      kind === KIND_ANY ||
      (kind === KIND_LITERAL && segment.text.charCodeAt(patternIndex) === text.charCodeAt(textIndex))
    ) {
      patternIndex += 1;
      textIndex += 1;
    } else if (starPattern >= 0) {
      patternIndex = starPattern + 1;
      starText += 1;
      textIndex = starText;
    } else {
      return false;
    }
  }
  while (patternIndex < patternLength && segment.kinds[patternIndex] === KIND_STAR) patternIndex += 1;
  return patternIndex === patternLength;
}

interface Scratch {
  current: Uint8Array;
  next: Uint8Array;
}

/**
 * Steps charged for visiting one rule, whatever it matches: the call, the scratch reset and
 * the first pass cost an order of magnitude more than one glob character comparison.
 */
const RULE_VISIT_STEPS = 24;
/** Steps charged per path: splitting it and allocating its two scratch rows. */
const PATH_STEPS = 16;

function ruleMatches(rule: CodeownersRule, pathSegments: readonly string[], scratch: Scratch, budget: MatchBudget): boolean {
  const count = pathSegments.length;
  spendMatchBudget(budget, RULE_VISIT_STEPS);
  let current = scratch.current;
  let next = scratch.next;
  current.fill(0, 0, count + 1);
  current[0] = 1;
  for (const segment of rule.segments) {
    spendMatchBudget(budget, count + 1);
    next.fill(0, 0, count + 1);
    let reachable = false;
    if (segment.kind === "doublestar") {
      let seen = false;
      for (let index = 0; index <= count; index += 1) {
        if (current[index] === 1) seen = true;
        if (seen) {
          next[index] = 1;
          reachable = true;
        }
      }
    } else {
      for (let index = 0; index < count; index += 1) {
        if (current[index] === 1 && globMatches(segment, pathSegments[index] as string, budget)) {
          next[index + 1] = 1;
          reachable = true;
        }
      }
    }
    if (!reachable) return false;
    [current, next] = [next, current];
  }
  if (rule.directChildrenOnly) return current[count] === 1;
  const longest = rule.directoryOnly ? count - 1 : count;
  for (let length = 1; length <= longest; length += 1) {
    if (current[length] === 1) return true;
  }
  return false;
}

/**
 * Rule positions grouped by the directory an anchored rule starts with, so a path only
 * visits the rules that can possibly match it. `general` holds every other rule.
 */
interface RuleIndex {
  readonly byFirstLiteral: ReadonlyMap<string, readonly number[]>;
  readonly general: readonly number[];
}

const NO_POSITIONS: readonly number[] = [];
const indexCache = new WeakMap<readonly CodeownersRule[], RuleIndex>();

/** Built once per rule array (keyed by identity, so do not mutate the array afterwards). */
function indexFor(rules: readonly CodeownersRule[]): RuleIndex {
  const known = indexCache.get(rules);
  if (known !== undefined) return known;
  const byFirstLiteral = new Map<string, number[]>();
  const general: number[] = [];
  rules.forEach((rule, position) => {
    if (rule.firstLiteral === undefined) {
      general.push(position);
      return;
    }
    const bucket = byFirstLiteral.get(rule.firstLiteral);
    if (bucket === undefined) byFirstLiteral.set(rule.firstLiteral, [position]);
    else bucket.push(position);
  });
  const built: RuleIndex = { byFirstLiteral, general };
  indexCache.set(rules, built);
  return built;
}

/**
 * Returns the last rule that matches the repository-relative `path` (`/`-separated, safe),
 * or `undefined` when none does. Throws `CodeownersBudgetExceeded` when `budget` runs out.
 */
export function findOwningRule(
  rules: readonly CodeownersRule[],
  path: string,
  budget: MatchBudget,
): CodeownersRule | undefined {
  const pathSegments = path.split("/");
  spendMatchBudget(budget, PATH_STEPS + pathSegments.length);
  const scratch: Scratch = { current: new Uint8Array(pathSegments.length + 1), next: new Uint8Array(pathSegments.length + 1) };
  const index = indexFor(rules);
  const anchored = index.byFirstLiteral.get(pathSegments[0] as string) ?? NO_POSITIONS;
  const general = index.general;
  // Walk both ascending position lists from the end, so rules are visited last to first.
  let left = anchored.length - 1;
  let right = general.length - 1;
  while (left >= 0 || right >= 0) {
    const takeAnchored = right < 0 || (left >= 0 && (anchored[left] as number) > (general[right] as number));
    const position = takeAnchored ? (anchored[left--] as number) : (general[right--] as number);
    const rule = rules[position] as CodeownersRule;
    if (ruleMatches(rule, pathSegments, scratch, budget)) return rule;
  }
  return undefined;
}
