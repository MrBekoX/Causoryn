import { compileIgnorePattern, type CompiledIgnorePattern } from "@causoryn/workspace";

import {
  MAX_LINES_PER_IGNORE_FILE,
  MAX_NEGATED_ANCESTOR_DEPTH,
  MAX_WILDCARDS_PER_PATTERN,
  type DiscoveryBudget,
} from "./budget.js";
import { comparableToken, isSafeRelativeDirPosix } from "./safe-fs.js";

const MAX_NEGATED_MATCH_TARGETS = 64;
const MAX_PATTERN_LENGTH = 512;
const MAX_GLOBSTAR_SEGMENTS = 4;

interface NegatedTarget {
  readonly targetPath: string;
  readonly isDir: boolean;
  readonly ancestors: readonly string[];
  readonly rawNegPattern: CompiledIgnorePattern;
  readonly hasWildcard: boolean;
  readonly firstLineIndex: number;
  lastLineIndex: number;
}

interface OrderedIgnoreEntry {
  readonly lineIndex: number;
  readonly isNegation: boolean;
  readonly posix: string;
  readonly hasLeadingSlash: boolean;
  readonly dirOnly: boolean;
  readonly body: string;
}

function scopeNestedPattern(
  subDirPosix: string,
  body: string,
  hasLeadingSlash: boolean,
  dirOnly: boolean,
): string | null {
  if (!isSafeRelativeDirPosix(subDirPosix)) {
    return null;
  }
  if (body === "**") {
    return `${subDirPosix}/**`;
  }
  const hasInternalSlash = body.includes("/");
  const isAnchored = hasLeadingSlash || hasInternalSlash;
  if (isAnchored) {
    if (dirOnly) {
      return body.endsWith("/**") ? `${subDirPosix}/${body}` : `${subDirPosix}/${body}/`;
    }
    return `${subDirPosix}/${body}`;
  }
  if (dirOnly) {
    return `${subDirPosix}/**/${body}/`;
  }
  return `${subDirPosix}/**/${body}`;
}

function hasWildcardChars(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

function countWildcards(pattern: string): number {
  let count = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*" || ch === "?") {
      count += 1;
    }
  }
  return count;
}

function collapseConsecutiveGlobstars(posixPattern: string): string {
  const parts = posixPattern.split("/");
  const collapsed: string[] = [];
  for (const part of parts) {
    if (part === "**" && collapsed[collapsed.length - 1] === "**") {
      continue;
    }
    collapsed.push(part);
  }
  return collapsed.join("/");
}

function countGlobstarSegments(posixPattern: string): number {
  let count = 0;
  for (const seg of posixPattern.split("/")) {
    if (seg === "**") count += 1;
  }
  return count;
}

function exceedsPatternBounds(pattern: string): boolean {
  return (
    pattern.length > MAX_PATTERN_LENGTH ||
    countGlobstarSegments(pattern) > MAX_GLOBSTAR_SEGMENTS ||
    countWildcards(pattern) > MAX_WILDCARDS_PER_PATTERN
  );
}

/**
 * True when a positive entry could ignore an earlier negated target (or one of
 * its ancestors), or when the negation budget ran out before that was settled.
 */
function wouldOverIgnoreEarlierNegation(
  rawLocalPattern: CompiledIgnorePattern,
  body: string,
  dirOnly: boolean,
  target: NegatedTarget,
  budget: DiscoveryBudget,
): boolean {
  for (const ancestor of target.ancestors) {
    if (budget.negationMatch(ancestor, true, rawLocalPattern) !== false) {
      return true;
    }
  }
  if (budget.negationMatch(target.targetPath, target.isDir, rawLocalPattern) !== false) {
    return true;
  }
  if (target.hasWildcard) {
    if (budget.negationMatch(body, dirOnly, target.rawNegPattern) !== false) {
      return true;
    }
  }
  return false;
}

function checkPositiveAgainstNegations(
  entry: OrderedIgnoreEntry,
  negatedTargets: readonly NegatedTarget[],
  negatedAtLine: ReadonlyMap<string, number>,
  budget: DiscoveryBudget,
): boolean {
  const localPattern = negatedTargets.length > 0 ? budget.compileForNegationCheck(entry.posix) : undefined;
  if (localPattern === undefined) {
    return false;
  }
  const baseTarget = entry.body.endsWith("/**")
    ? entry.body.slice(0, -3)
    : entry.body.endsWith("/*")
      ? entry.body.slice(0, -2)
      : entry.body;
  const baseTargetCmp = comparableToken(baseTarget);
  const isLiteralDirContainer =
    !hasWildcardChars(baseTarget) && (entry.dirOnly || entry.body.endsWith("/**"));

  let conflicts = false;
  for (const target of negatedTargets) {
    if (target.firstLineIndex < entry.lineIndex) {
      if (wouldOverIgnoreEarlierNegation(localPattern, entry.body, entry.dirOnly, target, budget)) {
        conflicts = true;
        break;
      }
    } else {
      // Negation appears AFTER this positive rule (standard `.gitignore` order).
      // Emit both in order so `ignore-matcher` evaluates exact git ancestor semantics,
      // dropping a literal container rule (`staging/`, `generated/**`) only when it
      // names a strict ancestor of a later negation that was never explicitly un-ignored.
      let hidesUnnegatedLiteralAncestor = false;
      for (const ancestor of target.ancestors) {
        const ancMatched = budget.negationMatch(ancestor, true, localPattern);
        if (ancMatched === undefined) {
          hidesUnnegatedLiteralAncestor = true;
          break;
        }
        if (ancMatched) {
          const ancCmp = comparableToken(ancestor);
          const unignoredAt = negatedAtLine.get(ancCmp);
          const explicitlyUnignored =
            unignoredAt !== undefined && unignoredAt > entry.lineIndex && unignoredAt < target.lastLineIndex;
          if (!explicitlyUnignored && isLiteralDirContainer && baseTargetCmp === ancCmp) {
            hidesUnnegatedLiteralAncestor = true;
            break;
          }
        }
      }
      if (hidesUnnegatedLiteralAncestor) {
        conflicts = true;
        break;
      }
      budget.negationMatch(target.targetPath, target.isDir, localPattern);
    }
    if (budget.negationExhausted) {
      break;
    }
  }
  // Undecided when the budget ran out during this entry: kept unchecked.
  if (budget.negationExhausted) {
    return false;
  }
  return conflicts;
}

/**
 * Parses a single `.gitignore` or `.git/info/exclude` file deterministically,
 * preserving ordered positive and `!` negation rules with line, wildcard,
 * depth, and work-budget caps. Keeps patterns at root scope when
 * `subDirPosix === ""`, or scopes each pattern under `<subDirPosix>` otherwise.
 */
export function parseSafeIgnoreFileContent(
  raw: string,
  subDirPosix: string,
  maxPatterns: number,
  budget: DiscoveryBudget,
): string[] {
  if (maxPatterns <= 0) {
    return [];
  }
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const lines = text.split(/\r?\n/);
  const lineLimit = Math.min(lines.length, MAX_LINES_PER_IGNORE_FILE);

  const negatedTargets: NegatedTarget[] = [];
  const negatedByKey = new Map<string, NegatedTarget>();
  const negatedAtLine = new Map<string, number>();
  let negatedTargetsOverflowed = false;
  const orderedEntries: OrderedIgnoreEntry[] = [];

  for (let lineIdx = 0; lineIdx < lineLimit; lineIdx += 1) {
    const rawLine = lines[lineIdx];
    if (rawLine === undefined) continue;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.includes("\0")) {
      continue;
    }
    if (trimmed.startsWith("!")) {
      const rawNeg = collapseConsecutiveGlobstars(
        trimmed.slice(1).split("\\").join("/").replace(/\/{2,}/g, "/"),
      );
      const hasLeadingSlash = rawNeg.startsWith("/");
      const isDir = rawNeg.endsWith("/");
      const cleaned = rawNeg.replace(/^\/+/, "").replace(/\/+$/, "");
      if (cleaned.length === 0 || cleaned === "." || rawNeg.length > MAX_PATTERN_LENGTH) {
        continue;
      }
      const segments = cleaned.split("/").filter((s) => s.length > 0);
      const ancestors: string[] = [];
      const maxAncSegs = Math.min(segments.length - 1, MAX_NEGATED_ANCESTOR_DEPTH);
      for (let i = 1; i <= maxAncSegs; i += 1) {
        ancestors.push(segments.slice(0, i).join("/"));
      }
      negatedAtLine.set(comparableToken(cleaned), lineIdx);

      const negKey = comparableToken(rawNeg);
      const existing = negatedByKey.get(negKey);
      const negHasWildcard = hasWildcardChars(rawNeg);
      const negOverBounds =
        countWildcards(rawNeg) > MAX_WILDCARDS_PER_PATTERN ||
        countGlobstarSegments(rawNeg) > MAX_GLOBSTAR_SEGMENTS;
      if (existing !== undefined) {
        existing.lastLineIndex = lineIdx;
      } else if (negHasWildcard && negOverBounds) {
        negatedTargetsOverflowed = true;
      } else if (negatedTargets.length < MAX_NEGATED_MATCH_TARGETS) {
        const created: NegatedTarget = {
          targetPath: cleaned,
          isDir,
          ancestors,
          rawNegPattern: compileIgnorePattern(rawNeg),
          hasWildcard: negHasWildcard,
          firstLineIndex: lineIdx,
          lastLineIndex: lineIdx,
        };
        negatedTargets.push(created);
        negatedByKey.set(negKey, created);
      } else {
        negatedTargetsOverflowed = true;
      }

      if (!negOverBounds && (subDirPosix === "" || !segments.some((seg) => seg === ".."))) {
        orderedEntries.push({
          lineIndex: lineIdx,
          isNegation: true,
          posix: rawNeg,
          hasLeadingSlash,
          dirOnly: isDir,
          body: cleaned,
        });
      }
      continue;
    }

    if (trimmed.length > MAX_PATTERN_LENGTH) {
      continue;
    }
    const posix = collapseConsecutiveGlobstars(
      trimmed.split("\\").join("/").replace(/\/{2,}/g, "/"),
    );
    if (exceedsPatternBounds(posix)) {
      continue;
    }
    const hasLeadingSlash = posix.startsWith("/");
    const dirOnly = posix.endsWith("/");
    const body = posix.replace(/^\/+/, "").replace(/\/+$/, "");
    if (body.length === 0 || body === ".") {
      continue;
    }
    if (subDirPosix !== "" && body.split("/").some((seg) => seg === "..")) {
      continue;
    }
    orderedEntries.push({
      lineIndex: lineIdx,
      isNegation: false,
      posix,
      hasLeadingSlash,
      dirOnly,
      body,
    });
  }

  const patterns: string[] = [];
  const seenPositiveInRun = new Set<string>();
  const seenNegationInRun = new Set<string>();
  let emittedPositiveCount = 0;

  for (const entry of orderedEntries) {
    if (patterns.length >= maxPatterns) {
      break;
    }
    if (entry.isNegation) {
      // Orphan leading `!` at root `.gitignore` has no preceding positive rule to un-ignore.
      if (emittedPositiveCount === 0 && subDirPosix === "") {
        continue;
      }
      if (negatedTargetsOverflowed) {
        continue;
      }
      const scopedBody =
        subDirPosix === ""
          ? entry.posix
          : scopeNestedPattern(subDirPosix, entry.body, entry.hasLeadingSlash, entry.dirOnly);
      if (scopedBody === null) {
        continue;
      }
      const finalBody = collapseConsecutiveGlobstars(scopedBody);
      if (exceedsPatternBounds(finalBody)) {
        continue;
      }
      const finalNeg = `!${finalBody}`;
      if (!seenNegationInRun.has(finalNeg)) {
        seenNegationInRun.add(finalNeg);
        seenPositiveInRun.clear();
        patterns.push(finalNeg);
      }
      continue;
    }

    // Deduplicate identical positive entries within the same run in O(1) before negation checks.
    if (seenPositiveInRun.has(entry.posix)) {
      continue;
    }
    seenPositiveInRun.add(entry.posix);

    if (negatedTargets.length > 0 || negatedTargetsOverflowed) {
      if (entry.body === "*" || entry.body === "**" || entry.body === "**/*") {
        continue;
      }
      if (negatedTargetsOverflowed && hasWildcardChars(entry.posix)) {
        continue;
      }
      if (checkPositiveAgainstNegations(entry, negatedTargets, negatedAtLine, budget)) {
        continue;
      }
    }

    const scoped =
      subDirPosix === ""
        ? entry.posix
        : scopeNestedPattern(subDirPosix, entry.body, entry.hasLeadingSlash, entry.dirOnly);
    if (scoped === null) {
      continue;
    }
    const finalPattern = collapseConsecutiveGlobstars(scoped);
    if (exceedsPatternBounds(finalPattern)) {
      continue;
    }
    patterns.push(finalPattern);
    emittedPositiveCount += 1;
    seenNegationInRun.clear();
  }

  return patterns;
}
