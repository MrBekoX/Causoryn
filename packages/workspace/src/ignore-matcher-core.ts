/**
 * Core deterministic glob compiler, segment matchers, and look-alike folding
 * shared by `ignore-matcher.ts`.
 *
 * Security / complexity guarantee (SEC-01): zero RegExp matching for globs.
 * Two-pointer polynomial algorithms make ReDoS structurally impossible.
 */

export const IS_WIN = process.platform === "win32";
const CHAR_STAR = 42; // '*'
const CHAR_QUESTION = 63; // '?'
const CHAR_BANG = 33; // '!'

export function toPosix(p: string): string {
  return p.split("\\").join("/");
}

/**
 * Work left for one ancestor-aware ignore decision, in matcher steps (one step per
 * inner-loop iteration of the segment matcher, plus one per automaton transition).
 * Shared by every pass that belongs to the same decision and decremented in place.
 */
export interface IgnoreMatchBudget {
  remaining: number;
}

/**
 * Steps one ignore pass may spend (Claude Security F32): one match of a path and
 * its ancestors against the rule set.
 */
export const IGNORE_MATCH_WORK_BUDGET = 1_000_000;

/** Fixed charge, in matcher steps, of one budgeted pattern attempt. */
export const IGNORE_PATTERN_ATTEMPT_STEPS = 8;

/** Budget of the exported single-pattern helpers, which run without a cap. */
export const UNBOUNDED: IgnoreMatchBudget = { remaining: Number.POSITIVE_INFINITY };

/**
 * Code points {@link lookAlikeFold} drops: combining marks, and default-ignorable
 * code points (zero-width joiner/space, soft hyphen, word joiner, BOM, variation
 * selectors...), which Linux casefold before 6.12 ignores when it compares names.
 */
const DROPPED_BY_LOOK_ALIKE_FOLD = /[\p{M}\p{Default_Ignorable_Code_Point}]/u;

/**
 * Folds a path segment to the spelling a case-insensitive filesystem may treat it
 * as: compatibility decomposition (NFKD), combining marks and default-ignorable
 * code points dropped, and each character upper-cased then lower-cased.
 */
export function lookAlikeFold(segment: string): string {
  let folded = "";
  for (const ch of segment.normalize("NFKD")) {
    if (DROPPED_BY_LOOK_ALIKE_FOLD.test(ch)) continue;
    folded += ch.toUpperCase().toLowerCase();
  }
  return folded;
}

/**
 * Default secret / VCS deny rules (TŞ §20) that are matched again, when they are
 * configured, with each segment folded by {@link lookAlikeFold} on every platform
 * (Claude Security F44). They are hard security denies and can never be negated.
 */
export const LOOK_ALIKE_DENY_PATTERNS: ReadonlySet<string> = new Set(["**/.git/**", "**/.env*", "**/*.pem"]);

/** Whether folding changes `text` compared with the platform's own case rule. */
export function changesUnderFold(text: string): boolean {
  return lookAlikeFold(text) !== (IS_WIN ? text.toLowerCase() : text);
}

/** How a pattern's letters are compared. */
export type PatternCaseMode = "exact" | "lower" | "fold";

/** The platform's case rule for patterns and paths (Windows: case-insensitive). */
export const PLATFORM_CASE_MODE: PatternCaseMode = IS_WIN ? "lower" : "exact";

export interface CompiledPattern {
  readonly segments: readonly string[];
  readonly dirOnly: boolean;
  readonly anchored: boolean;
  readonly negated: boolean;
  /**
   * `closureEnd[i]` = first index `j >= i` whose segment is not `**` (or the
   * segment count): from state `i`, letting each `**` match zero segments reaches
   * every state in `i..closureEnd[i]`.
   */
  readonly closureEnd: readonly number[];
}

/** True when a raw pattern string is an active `.gitignore` negation rule (`!<non-empty>`). */
export function isNegationPatternString(rawPattern: string): boolean {
  return rawPattern.length > 1 && rawPattern.charCodeAt(0) === CHAR_BANG;
}

export function compilePattern(rawPattern: string, caseMode: PatternCaseMode): CompiledPattern {
  // Check ASCII `!` / `\!` operator BEFORE look-alike folding so compatibility
  // characters like fullwidth `！` never turn a positive pattern into a negation.
  let negated = false;
  let body = rawPattern;
  if (rawPattern.length > 1 && rawPattern.charCodeAt(0) === CHAR_BANG) {
    negated = true;
    body = rawPattern.slice(1);
  } else if (rawPattern.startsWith("\\!")) {
    body = rawPattern.slice(1);
  }
  let p = caseMode === "fold" ? toPosix(lookAlikeFold(toPosix(body))) : toPosix(body);
  const dirOnly = p.endsWith("/");
  if (dirOnly) {
    p = p.slice(0, -1);
  }
  let anchored = p.startsWith("/");
  if (anchored) {
    p = p.slice(1);
  }
  if (!anchored && p.includes("/")) {
    anchored = true;
  }
  const normalized = caseMode === "lower" ? p.toLowerCase() : p;
  const rawSegments = normalized.split("/");
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "**" && segments[segments.length - 1] === "**") {
      continue;
    }
    segments.push(seg);
  }
  const closureEnd = new Array<number>(segments.length + 1);
  closureEnd[segments.length] = segments.length;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    closureEnd[index] = segments[index] === "**" ? (closureEnd[index + 1] as number) : index;
  }
  return {
    segments,
    dirOnly,
    anchored,
    negated,
    closureEnd,
  };
}

const PATTERN_CACHE_CAP = 4_096;
const patternCache = new Map<string, CompiledPattern>();

export function compilePatternCached(rawPattern: string, caseMode: PatternCaseMode): CompiledPattern {
  const key = (caseMode === "lower" ? "i\u0000" : caseMode === "fold" ? "f\u0000" : "s\u0000") + rawPattern;
  const hit = patternCache.get(key);
  if (hit !== undefined) {
    return hit;
  }
  const compiled = compilePattern(rawPattern, caseMode);
  if (patternCache.size >= PATTERN_CACHE_CAP) {
    const oldestKey = patternCache.keys().next().value;
    if (oldestKey !== undefined) {
      patternCache.delete(oldestKey);
    }
  }
  patternCache.set(key, compiled);
  return compiled;
}

/**
 * Two-pointer deterministic segment matcher (`*` and `?`): O(|pattern| * |text|),
 * O(1) memory, zero RegExp, zero recursion (SEC-01).
 */
export function matchSegment(
  pattern: string,
  text: string,
  budget: IgnoreMatchBudget = UNBOUNDED,
): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  const pLen = pattern.length;
  const tLen = text.length;

  while (ti < tLen) {
    budget.remaining -= 1;
    if (budget.remaining < 0) {
      return false;
    }
    if (
      pi < pLen &&
      (pattern.charCodeAt(pi) === CHAR_QUESTION ||
        pattern.charCodeAt(pi) === text.charCodeAt(ti))
    ) {
      pi += 1;
      ti += 1;
    } else if (pi < pLen && pattern.charCodeAt(pi) === CHAR_STAR) {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pLen && pattern.charCodeAt(pi) === CHAR_STAR) {
    pi += 1;
  }

  return pi === pLen;
}

/** Two-pointer segment-sequence matcher (`**` + per-segment `*`/`?`). */
export function matchSegments(
  patSegs: readonly string[],
  candSegs: readonly string[],
): boolean {
  let pi = 0;
  let ci = 0;
  let starIdx = -1;
  let matchIdx = 0;
  const pLen = patSegs.length;
  const cLen = candSegs.length;

  while (ci < cLen) {
    const pSeg = pi < pLen ? patSegs[pi] : undefined;
    if (pSeg === "**") {
      starIdx = pi;
      matchIdx = ci;
      pi += 1;
    } else if (pSeg !== undefined && matchSegment(pSeg, candSegs[ci] as string)) {
      pi += 1;
      ci += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ci = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pLen && patSegs[pi] === "**") {
    pi += 1;
  }

  return pi === pLen;
}

/** `matchSegments` with every segment-level step and segment match charged to `budget`. */
export function matchSegmentsWithBudget(
  patSegs: readonly string[],
  candSegs: readonly string[],
  budget: IgnoreMatchBudget,
): boolean {
  let pi = 0;
  let ci = 0;
  let starIdx = -1;
  let matchIdx = 0;
  const pLen = patSegs.length;
  const cLen = candSegs.length;

  while (ci < cLen) {
    budget.remaining -= 1;
    if (budget.remaining < 0) return false;
    const pSeg = pi < pLen ? patSegs[pi] : undefined;
    if (pSeg === "**") {
      starIdx = pi;
      matchIdx = ci;
      pi += 1;
    } else if (pSeg !== undefined && matchSegment(pSeg, candSegs[ci] as string, budget)) {
      pi += 1;
      ci += 1;
    } else if (budget.remaining < 0) {
      return false;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ci = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pLen && patSegs[pi] === "**") {
    pi += 1;
  }

  return pi === pLen;
}

/** Appends the `**` closure of `state` to the ascending, duplicate-free `states[0..length)`. */
export function appendClosure(
  states: Int32Array,
  length: number,
  state: number,
  closureEnd: readonly number[],
): number {
  let from = state;
  if (length > 0 && (states[length - 1] as number) >= from) {
    from = (states[length - 1] as number) + 1;
  }
  let appended = length;
  const end = closureEnd[state] as number;
  for (let value = from; value <= end; value += 1) {
    states[appended] = value;
    appended += 1;
  }
  return appended;
}

/** Matches a pre-normalized candidate path against the body of `compiled` (ignoring `compiled.negated`). */
export function matchesCompiledBody(
  compiled: CompiledPattern,
  candidateNormalized: string,
  isDirectory: boolean,
): boolean {
  if (compiled.dirOnly && !isDirectory) {
    return false;
  }
  if (!compiled.anchored) {
    const seg = compiled.segments[0];
    if (seg === undefined) {
      return false;
    }
    if (seg === "**") {
      return true;
    }
    const basename = candidateNormalized.slice(candidateNormalized.lastIndexOf("/") + 1);
    return matchSegment(seg, basename);
  }
  return matchSegments(compiled.segments, candidateNormalized.split("/"));
}
