/**
 * Gitignore-compatible deterministic ignore pattern matcher (TŞ v2.1 §20 workspace.ignore).
 *
 * Supported semantics:
 * - `**`  : zero or more path segments
 * - `*`   : zero or more characters inside a segment (never crosses `/`)
 * - `?`   : single character inside a segment (never crosses `/`)
 * - `/`   : leading or internal slash anchors the pattern to the workspace root
 * - trailing `/` : directory-only match
 * - `!`   : ordered gitignore negation (last matching rule wins per ancestor depth;
 *           files inside an excluded parent directory cannot be re-included unless
 *           the parent directory itself is un-ignored; hard security deny rules in
 *           `LOOK_ALIKE_DENY_PATTERNS` can never be negated)
 *
 * Security / complexity guarantee (SEC-01, F32, F44): zero RegExp engine for globs;
 * every multi-pattern ancestor pass runs under an explicit step budget and fails closed.
 */

import {
  appendClosure,
  changesUnderFold,
  compilePattern,
  compilePatternCached,
  IGNORE_MATCH_WORK_BUDGET,
  IGNORE_PATTERN_ATTEMPT_STEPS,
  IS_WIN,
  isNegationPatternString,
  LOOK_ALIKE_DENY_PATTERNS,
  lookAlikeFold,
  matchesCompiledBody,
  matchSegment,
  matchSegmentsWithBudget,
  PLATFORM_CASE_MODE,
  toPosix,
  type CompiledPattern,
  type IgnoreMatchBudget,
  type PatternCaseMode,
} from "./ignore-matcher-core.js";

export {
  IGNORE_MATCH_WORK_BUDGET,
  IGNORE_PATTERN_ATTEMPT_STEPS,
  LOOK_ALIKE_DENY_PATTERNS,
  lookAlikeFold,
  type IgnoreMatchBudget,
};

/**
 * Matches a single relative POSIX path against a single pattern (no ancestor
 * expansion). A standalone `!` negation pattern does not ignore a path and
 * returns `false`.
 */
export function matchesIgnorePattern(
  candidatePosixPath: string,
  isDirectory: boolean,
  pattern: string,
): boolean {
  const compiled = compilePatternCached(pattern, PLATFORM_CASE_MODE);
  if (compiled.negated) {
    return false;
  }
  const normalized = toPosix(candidatePosixPath);
  const candidate = IS_WIN ? normalized.toLowerCase() : normalized;
  return matchesCompiledBody(compiled, candidate, isDirectory);
}

/**
 * Returns the effective matching ignore pattern for `candidatePosixPath`, or
 * `undefined` when not ignored. Without `!` negation rules, returns the first
 * matching pattern; with `!` rules, evaluates in order (last match wins;
 * `LOOK_ALIKE_DENY_PATTERNS` cannot be negated).
 */
export function findMatchingIgnorePattern(
  candidatePosixPath: string,
  isDirectory: boolean,
  patterns: readonly string[],
): string | undefined {
  let hasNegation = false;
  for (const pattern of patterns) {
    if (isNegationPatternString(pattern)) {
      hasNegation = true;
      break;
    }
  }
  if (!hasNegation) {
    for (const pattern of patterns) {
      if (matchesIgnorePattern(candidatePosixPath, isDirectory, pattern)) {
        return pattern;
      }
    }
    return undefined;
  }

  const normalized = toPosix(candidatePosixPath);
  const candidate = IS_WIN ? normalized.toLowerCase() : normalized;
  let matched: string | undefined;
  for (const pattern of patterns) {
    const compiled = compilePatternCached(pattern, PLATFORM_CASE_MODE);
    if (compiled.negated) {
      if (matched !== undefined && matchesCompiledBody(compiled, candidate, isDirectory)) {
        matched = undefined;
      }
      continue;
    }
    if (matchesCompiledBody(compiled, candidate, isDirectory)) {
      if (LOOK_ALIKE_DENY_PATTERNS.has(pattern)) {
        return pattern;
      }
      matched = pattern;
    }
  }
  return matched;
}

export type AncestorIgnoreMatch =
  | {
      readonly kind: "matched";
      /** The deciding matching pattern, as written. */
      readonly pattern: string;
      /** Number of `/` segments of the shortest ignored ancestor (the path itself = all). */
      readonly depth: number;
    }
  | { readonly kind: "none" }
  /** The budget ran out before the decision was complete; callers fail closed. */
  | { readonly kind: "budget-exhausted" };

export interface AncestorIgnoreMatchOptions {
  readonly budget: IgnoreMatchBudget;
  /** Folds letter case of patterns and path; defaults to the platform rule (Windows only). */
  readonly caseInsensitive?: boolean;
  /**
   * Folds each path segment and each pattern with {@link lookAlikeFold} before
   * matching, in place of the case rule above.
   */
  readonly lookAlikeFold?: boolean;
}

/** One ignore decision over a fixed pattern list; see {@link compileIgnoreRuleSet}. */
export interface IgnoreRuleSet {
  /**
   * Decides whether `posixRelative` or any of its ancestors is ignored (git top-down
   * ancestor semantics, with ordered `!` negations and un-negatable secret rules).
   * Every step is charged to `budget`; `budget-exhausted` means the caller fails closed.
   */
  match(posixRelative: string, lastIsDirectory: boolean, budget: IgnoreMatchBudget): AncestorIgnoreMatch;
}

export interface IgnoreRuleSetOptions {
  /**
   * Patterns (entries of the pattern list) that are matched again with
   * look-alike folding on every platform: a deny on either pass denies. The
   * configured {@link LOOK_ALIKE_DENY_PATTERNS} are always among them.
   */
  readonly foldedPatterns?: readonly string[];
}

/**
 * Shared ignore decision used by WorkspaceAccessPolicy and every path filter
 * that must agree with it (history inventory, tracked-files scan).
 */
export function compileIgnoreRuleSet(
  patterns: readonly string[],
  options: IgnoreRuleSetOptions = {},
): IgnoreRuleSet {
  const exactPatterns = [...patterns];
  const hasNegation = exactPatterns.some(isNegationPatternString);
  const foldRequested = new Set(options.foldedPatterns ?? []);
  const foldedPatterns = [
    ...new Set(exactPatterns.filter((pattern) => foldRequested.has(pattern) || LOOK_ALIKE_DENY_PATTERNS.has(pattern))),
  ];
  const foldSensitivePatterns = foldedPatterns.filter(changesUnderFold);
  return {
    match(posixRelative, lastIsDirectory, budget) {
      const exact = findFirstAncestorIgnoreMatch(posixRelative, lastIsDirectory, exactPatterns, { budget });
      if (exact.kind !== "none" || foldedPatterns.length === 0) {
        return exact;
      }
      const pathChanges = posixRelative.split("/").some(changesUnderFold);
      // When exactPatterns carries `!` negations, evaluate foldedPatterns even on lowercase
      // paths so a `.gitignore` negation cannot bypass a caller-configured folded deny rule.
      const candidates = hasNegation || pathChanges ? foldedPatterns : foldSensitivePatterns;
      if (candidates.length === 0) {
        return exact;
      }
      return findFirstAncestorIgnoreMatch(posixRelative, lastIsDirectory, candidates, {
        budget,
        lookAlikeFold: true,
      });
    },
  };
}

/**
 * Matches `posixRelative` AND each of its ancestors against `patterns` in one pass
 * per pattern (Claude Security F32). Without `!` rules, returns the shallowest
 * first match; with `!` rules, applies ordered gitignore negation per depth and
 * stops at the shallowest depth that remains ignored (a file inside an excluded
 * parent directory cannot be re-included unless its parent was un-ignored).
 */
export function findFirstAncestorIgnoreMatch(
  posixRelative: string,
  lastIsDirectory: boolean,
  patterns: readonly string[],
  options: AncestorIgnoreMatchOptions,
): AncestorIgnoreMatch {
  const lookAlike = options.lookAlikeFold === true;
  const caseInsensitive = options.caseInsensitive ?? IS_WIN;
  const caseMode: PatternCaseMode = lookAlike ? "fold" : caseInsensitive ? "lower" : "exact";
  const budget = options.budget;

  const tokens: string[] = [];
  const checkpoints: number[] = [];
  for (const segment of posixRelative.split("/")) {
    const folded = lookAlike ? lookAlikeFold(segment) : caseInsensitive ? segment.toLowerCase() : segment;
    for (const token of toPosix(folded).split("/")) {
      tokens.push(token);
    }
    checkpoints.push(tokens.length);
  }
  const depthCount = checkpoints.length;

  let hasNegation = false;
  for (const pattern of patterns) {
    if (isNegationPatternString(pattern)) {
      hasNegation = true;
      break;
    }
  }
  if (!hasNegation) {
    return matchAncestorsPositiveOnly(tokens, checkpoints, depthCount, lastIsDirectory, patterns, caseMode, budget);
  }
  return matchAncestorsWithNegations(tokens, checkpoints, depthCount, lastIsDirectory, patterns, caseMode, budget);
}

function matchAncestorsPositiveOnly(
  tokens: readonly string[],
  checkpoints: readonly number[],
  depthCount: number,
  lastIsDirectory: boolean,
  patterns: readonly string[],
  caseMode: PatternCaseMode,
  budget: IgnoreMatchBudget,
): AncestorIgnoreMatch {
  let best: { readonly pattern: string; readonly depth: number } | undefined;
  for (const pattern of patterns) {
    const maxDepth = best === undefined ? depthCount : best.depth - 1;
    if (maxDepth < 1) {
      break;
    }
    let hitDepth: number | undefined;
    visitMatchingDepths(
      compilePatternCached(pattern, caseMode),
      tokens,
      checkpoints,
      maxDepth,
      lastIsDirectory,
      budget,
      true,
      (depth) => {
        hitDepth = depth;
      },
    );
    if (budget.remaining < 0) {
      return { kind: "budget-exhausted" };
    }
    if (hitDepth !== undefined) {
      best = { pattern, depth: hitDepth };
    }
  }
  return best === undefined ? { kind: "none" } : { kind: "matched", pattern: best.pattern, depth: best.depth };
}

function matchAncestorsWithNegations(
  tokens: readonly string[],
  checkpoints: readonly number[],
  depthCount: number,
  lastIsDirectory: boolean,
  patterns: readonly string[],
  caseMode: PatternCaseMode,
  budget: IgnoreMatchBudget,
): AncestorIgnoreMatch {
  // 0 = not ignored, 1 = ignored (negatable), 2 = hard-denied (secret/VCS rule, un-negatable).
  const depthState = new Uint8Array(depthCount);
  const depthPattern = new Array<string | undefined>(depthCount);
  let maxDepth = depthCount;

  for (const pattern of patterns) {
    const compiled = compilePatternCached(pattern, caseMode);
    const isHardDeny = !compiled.negated && LOOK_ALIKE_DENY_PATTERNS.has(pattern);
    visitMatchingDepths(
      compiled,
      tokens,
      checkpoints,
      maxDepth,
      lastIsDirectory,
      budget,
      false,
      (depth) => {
        const idx = depth - 1;
        if (isHardDeny) {
          depthState[idx] = 2;
          depthPattern[idx] = pattern;
          if (depth < maxDepth) {
            maxDepth = depth;
          }
        } else if (!compiled.negated) {
          if (depthState[idx] !== 2) {
            depthState[idx] = 1;
            depthPattern[idx] = pattern;
          }
        } else if (depthState[idx] === 1) {
          depthState[idx] = 0;
          depthPattern[idx] = undefined;
        }
      },
    );
    if (budget.remaining < 0) {
      return { kind: "budget-exhausted" };
    }
    if (depthState[0] === 2) {
      return { kind: "matched", pattern: depthPattern[0] as string, depth: 1 };
    }
  }

  for (let depth = 1; depth <= depthCount; depth += 1) {
    if (depthState[depth - 1] !== 0) {
      return { kind: "matched", pattern: depthPattern[depth - 1] as string, depth };
    }
  }
  return { kind: "none" };
}

/**
 * Visits every checkpoint depth (1-based, at most `maxDepth`) at which `compiled`
 * matches in one pass over `tokens`. When `stopAtFirst` is true, returns on the
 * shallowest matching depth.
 */
function visitMatchingDepths(
  compiled: CompiledPattern,
  tokens: readonly string[],
  checkpoints: readonly number[],
  maxDepth: number,
  lastIsDirectory: boolean,
  budget: IgnoreMatchBudget,
  stopAtFirst: boolean,
  onMatch: (depth: number) => void,
): void {
  const depthCount = checkpoints.length;
  const isDirectoryAt = (depth: number): boolean => depth < depthCount || lastIsDirectory;
  if (!compiled.anchored) {
    const segment = compiled.segments[0];
    if (segment === undefined) {
      return;
    }
    for (let depth = 1; depth <= maxDepth; depth += 1) {
      if (compiled.dirOnly && !isDirectoryAt(depth)) {
        continue;
      }
      budget.remaining -= 1;
      if (budget.remaining < 0) {
        return;
      }
      if (segment === "**" || matchSegment(segment, tokens[(checkpoints[depth - 1] as number) - 1] as string, budget)) {
        if (budget.remaining < 0) {
          return;
        }
        onMatch(depth);
        if (stopAtFirst) {
          return;
        }
      }
      if (budget.remaining < 0) {
        return;
      }
    }
    return;
  }

  const patternSegments = compiled.segments;
  const closureEnd = compiled.closureEnd;
  const finalState = patternSegments.length;
  let current = new Int32Array(finalState + 1);
  let next = new Int32Array(finalState + 1);
  let currentLength = appendClosure(current, 0, 0, closureEnd);
  let depth = 1;
  const lastToken = checkpoints[maxDepth - 1] as number;
  for (let tokenIndex = 0; tokenIndex < lastToken; tokenIndex += 1) {
    const token = tokens[tokenIndex] as string;
    let nextLength = 0;
    for (let index = 0; index < currentLength; index += 1) {
      budget.remaining -= 1;
      if (budget.remaining < 0) {
        return;
      }
      const state = current[index] as number;
      if (state >= finalState) {
        continue;
      }
      const patternSegment = patternSegments[state] as string;
      if (patternSegment === "**") {
        nextLength = appendClosure(next, nextLength, state, closureEnd);
      } else if (matchSegment(patternSegment, token, budget)) {
        nextLength = appendClosure(next, nextLength, state + 1, closureEnd);
      } else if (budget.remaining < 0) {
        return;
      }
    }
    if (nextLength === 0) {
      return;
    }
    const swap = current;
    current = next;
    next = swap;
    currentLength = nextLength;
    if (tokenIndex + 1 === checkpoints[depth - 1]) {
      const accepts = current[currentLength - 1] === finalState;
      if (accepts && !(compiled.dirOnly && !isDirectoryAt(depth))) {
        onMatch(depth);
        if (stopAtFirst) {
          return;
        }
      }
      depth += 1;
    }
  }
}

/** A pattern compiled once (with the platform's case rule) for budgeted attempts. */
export interface CompiledIgnorePattern {
  /** The pattern as written. */
  readonly pattern: string;
}

interface CompiledIgnorePatternImpl extends CompiledIgnorePattern {
  readonly compiled: CompiledPattern;
}

/** Compiles `pattern` for budgeted matching; linear in its length. */
export function compileIgnorePattern(pattern: string): CompiledIgnorePattern {
  const compiled: CompiledIgnorePatternImpl = { pattern, compiled: compilePattern(pattern, PLATFORM_CASE_MODE) };
  return compiled;
}

interface BudgetedCandidate {
  readonly path: string;
  readonly basename: string;
  segments: readonly string[] | undefined;
}

function budgetedCandidate(candidatePosixPath: string, budget: IgnoreMatchBudget): BudgetedCandidate | undefined {
  budget.remaining -= candidatePosixPath.length + 1;
  if (budget.remaining < 0) return undefined;
  const normalized = toPosix(candidatePosixPath);
  const candidate = IS_WIN ? normalized.toLowerCase() : normalized;
  return { path: candidate, basename: candidate.slice(candidate.lastIndexOf("/") + 1), segments: undefined };
}

function compiledForAttempt(
  pattern: string | CompiledIgnorePattern,
  budget: IgnoreMatchBudget,
): CompiledPattern | undefined {
  if (typeof pattern !== "string") return (pattern as CompiledIgnorePatternImpl).compiled;
  budget.remaining -= pattern.length;
  if (budget.remaining < 0) return undefined;
  return compilePatternCached(pattern, PLATFORM_CASE_MODE);
}

function matchCompiledBodyWithBudget(
  candidate: BudgetedCandidate,
  isDirectory: boolean,
  compiled: CompiledPattern,
  budget: IgnoreMatchBudget,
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
    return matchSegment(seg, candidate.basename, budget) && budget.remaining >= 0;
  }
  if (candidate.segments === undefined) {
    budget.remaining -= candidate.path.length + 1;
    if (budget.remaining < 0) return false;
    candidate.segments = candidate.path.split("/");
  }
  return matchSegmentsWithBudget(compiled.segments, candidate.segments, budget) && budget.remaining >= 0;
}

function attemptWithBudget(
  candidate: BudgetedCandidate,
  isDirectory: boolean,
  pattern: string | CompiledIgnorePattern,
  budget: IgnoreMatchBudget,
): boolean {
  budget.remaining -= IGNORE_PATTERN_ATTEMPT_STEPS;
  if (budget.remaining < 0) return false;
  const compiled = compiledForAttempt(pattern, budget);
  if (compiled === undefined || compiled.negated) return false;
  return matchCompiledBodyWithBudget(candidate, isDirectory, compiled, budget);
}

/**
 * `matchesIgnorePattern` with all work charged to `budget`. Once `budget.remaining < 0`
 * the result is `false` and is not a decision.
 */
export function matchesIgnorePatternWithBudget(
  candidatePosixPath: string,
  isDirectory: boolean,
  pattern: string | CompiledIgnorePattern,
  budget: IgnoreMatchBudget,
): boolean {
  const candidate = budgetedCandidate(candidatePosixPath, budget);
  return candidate !== undefined && attemptWithBudget(candidate, isDirectory, pattern, budget);
}

function patternRaw(pattern: string | CompiledIgnorePattern): string {
  return typeof pattern === "string" ? pattern : pattern.pattern;
}

/**
 * `findMatchingIgnorePattern` charged like `matchesIgnorePatternWithBudget`, with
 * the candidate normalized once for the whole list. Supports ordered `!` negation
 * rules identically to `findMatchingIgnorePattern`.
 */
export function findMatchingIgnorePatternWithBudget(
  candidatePosixPath: string,
  isDirectory: boolean,
  patterns: readonly (string | CompiledIgnorePattern)[],
  budget: IgnoreMatchBudget,
): string | undefined {
  const candidate = budgetedCandidate(candidatePosixPath, budget);
  if (candidate === undefined) return undefined;

  let hasNegation = false;
  for (const pattern of patterns) {
    if (isNegationPatternString(patternRaw(pattern))) {
      hasNegation = true;
      break;
    }
  }
  if (!hasNegation) {
    for (const pattern of patterns) {
      if (attemptWithBudget(candidate, isDirectory, pattern, budget)) {
        return patternRaw(pattern);
      }
      if (budget.remaining < 0) return undefined;
    }
    return undefined;
  }

  let matched: string | undefined;
  for (const pattern of patterns) {
    budget.remaining -= IGNORE_PATTERN_ATTEMPT_STEPS;
    if (budget.remaining < 0) return undefined;
    const compiled = compiledForAttempt(pattern, budget);
    if (compiled === undefined) return undefined;
    const raw = patternRaw(pattern);
    if (compiled.negated) {
      if (matched !== undefined && matchCompiledBodyWithBudget(candidate, isDirectory, compiled, budget)) {
        matched = undefined;
      }
      if (budget.remaining < 0) return undefined;
      continue;
    }
    if (matchCompiledBodyWithBudget(candidate, isDirectory, compiled, budget)) {
      if (LOOK_ALIKE_DENY_PATTERNS.has(raw)) {
        return raw;
      }
      matched = raw;
    }
    if (budget.remaining < 0) return undefined;
  }
  return matched;
}
