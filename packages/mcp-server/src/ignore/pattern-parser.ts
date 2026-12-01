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

/**
 * True when the entry could ignore the negated target (or one of its
 * ancestors), or when the negation budget ran out before that was settled
 * (the caller then keeps the entry without the check).
 */
function wouldOverIgnoreNegatedTarget(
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
  if (target.hasWildcard || target.isDir) {
    if (budget.negationMatch(body, dirOnly, target.rawNegPattern) !== false) {
      return true;
    }
    const bodySegments = body.split("/").filter((s) => s.length > 0);
    const maxAnc = Math.min(bodySegments.length - 1, MAX_NEGATED_ANCESTOR_DEPTH);
    for (let i = 1; i <= maxAnc; i += 1) {
      const anc = bodySegments.slice(0, i).join("/");
      if (budget.negationMatch(anc, true, target.rawNegPattern) !== false) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Parses a single `.gitignore` or `.git/info/exclude` file deterministically
 * with negation safety and line, wildcard, and depth caps.
 * Keeps patterns at root scope when `subDirPosix === ""`, or scopes each
 * pattern under `<subDirPosix>` otherwise. Every negation-conflict match is
 * charged to `budget`; once its negation work runs out, that and every later
 * entry is kept without the negation check.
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

  const negatedPrefixes = new Set<string>();
  const seenNegatedPatterns = new Set<string>();
  const negatedTargets: NegatedTarget[] = [];
  let negatedTargetsOverflowed = false;
  const rawEntries: string[] = [];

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
      const isDir = rawNeg.endsWith("/");
      const cleaned = rawNeg.replace(/^\/+/, "").replace(/\/+$/, "");
      if (cleaned.length > 0 && cleaned.length <= MAX_PATTERN_LENGTH) {
        const segments = cleaned.split("/").filter((s) => s.length > 0);
        const ancestors: string[] = [];
        const maxPrefixSegs = Math.min(segments.length, MAX_NEGATED_ANCESTOR_DEPTH);
        for (let i = 1; i <= maxPrefixSegs; i += 1) {
          const prefix = segments.slice(0, i).join("/");
          negatedPrefixes.add(comparableToken(prefix));
          if (i < segments.length) {
            ancestors.push(prefix);
          }
        }
        negatedPrefixes.add(comparableToken(cleaned));

        const negKey = comparableToken(rawNeg);
        if (!seenNegatedPatterns.has(negKey)) {
          seenNegatedPatterns.add(negKey);
          const negHasWildcard = hasWildcardChars(rawNeg);
          if (
            negHasWildcard &&
            (countWildcards(rawNeg) > MAX_WILDCARDS_PER_PATTERN ||
              countGlobstarSegments(rawNeg) > MAX_GLOBSTAR_SEGMENTS)
          ) {
            negatedTargetsOverflowed = true;
          } else if (negatedTargets.length < MAX_NEGATED_MATCH_TARGETS) {
            negatedTargets.push({
              targetPath: cleaned,
              isDir,
              ancestors,
              rawNegPattern: compileIgnorePattern(rawNeg),
              hasWildcard: negHasWildcard,
            });
          } else {
            negatedTargetsOverflowed = true;
          }
        }
      }
      continue;
    }
    rawEntries.push(trimmed);
  }

  const patterns: string[] = [];
  const seen = new Set<string>();
  const seenNormalizedEntries = new Set<string>();

  for (const entry of rawEntries) {
    if (patterns.length >= maxPatterns) {
      break;
    }
    if (entry.length > MAX_PATTERN_LENGTH) {
      continue;
    }
    const posix = collapseConsecutiveGlobstars(
      entry.split("\\").join("/").replace(/\/{2,}/g, "/"),
    );
    // Deduplicate normalized entries in O(1) before wildcard and negation checks.
    if (seenNormalizedEntries.has(posix)) {
      continue;
    }
    seenNormalizedEntries.add(posix);

    if (
      countGlobstarSegments(posix) > MAX_GLOBSTAR_SEGMENTS ||
      countWildcards(posix) > MAX_WILDCARDS_PER_PATTERN
    ) {
      continue;
    }
    const hasLeadingSlash = posix.startsWith("/");
    const dirOnly = posix.endsWith("/");
    const stripped = posix.replace(/^\/+/, "");
    const body = stripped.replace(/\/+$/, "");

    if (body.length === 0 || body === ".") {
      continue;
    }
    if (subDirPosix !== "" && body.split("/").some((seg) => seg === "..")) {
      continue;
    }

    if (negatedPrefixes.size > 0) {
      if (body === "*" || body === "**" || body === "**/*") {
        continue;
      }
      if (negatedTargetsOverflowed && hasWildcardChars(posix)) {
        continue;
      }
      const baseTarget = body.endsWith("/**")
        ? body.slice(0, -3)
        : body.endsWith("/*")
          ? body.slice(0, -2)
          : body;
      if (baseTarget.length > 0 && negatedPrefixes.has(comparableToken(baseTarget))) {
        continue;
      }
      const firstSeg = stripped.split("/")[0]?.trim() ?? "";
      if (
        firstSeg.length > 0 &&
        negatedPrefixes.has(comparableToken(firstSeg)) &&
        (stripped === firstSeg ||
          stripped === `${firstSeg}/` ||
          stripped === `${firstSeg}/*` ||
          stripped === `${firstSeg}/**`)
      ) {
        continue;
      }
      let conflictsWithNegation = false;
      const localPattern = negatedTargets.length > 0 ? budget.compileForNegationCheck(posix) : undefined;
      if (localPattern !== undefined) {
        for (const target of negatedTargets) {
          if (wouldOverIgnoreNegatedTarget(localPattern, body, dirOnly, target, budget)) {
            conflictsWithNegation = true;
            break;
          }
        }
        // Undecided when the budget ran out during this entry: kept unchecked.
        if (budget.negationExhausted) conflictsWithNegation = false;
      }
      if (conflictsWithNegation) {
        continue;
      }
    }

    const scoped =
      subDirPosix === ""
        ? posix
        : scopeNestedPattern(subDirPosix, body, hasLeadingSlash, dirOnly);
    if (scoped === null) {
      continue;
    }
    const finalPattern = collapseConsecutiveGlobstars(scoped);
    if (
      finalPattern.length > MAX_PATTERN_LENGTH ||
      countGlobstarSegments(finalPattern) > MAX_GLOBSTAR_SEGMENTS ||
      countWildcards(finalPattern) > MAX_WILDCARDS_PER_PATTERN
    ) {
      continue;
    }
    if (!seen.has(finalPattern)) {
      seen.add(finalPattern);
      patterns.push(finalPattern);
    }
  }

  return patterns;
}
