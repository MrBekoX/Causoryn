import { Buffer } from "node:buffer";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  statSync,
  type Dir,
  type Dirent,
} from "node:fs";
import path from "node:path";

import { parseGitConfig, type GitConfigEntry } from "@causoryn/workspace/git";
import {
  compileIgnorePattern,
  DEFAULT_IGNORE_PATTERNS,
  findMatchingIgnorePatternWithBudget,
  matchesIgnorePatternWithBudget,
  SMART_BIN_IGNORE_PATTERNS,
  type CompiledIgnorePattern,
  type IgnoreMatchBudget,
} from "@causoryn/workspace";

// Causoryn v0.2.3 — Modüler, salt-okunur, deterministik workspace ignore keşfi
// ve akıllı `bin/` ayrımı (AC-3, AC-4).
//
// Kaynaklar (deterministik birleştirme sırası):
//   1. Kök `.gitignore` (negasyon-güvenli, symlink yok, <= 256 KB)
//   2. `.git/info/exclude` (yalnızca `.git` gerçek non-symlink dizinse; CWE-59)
//   3. İç içe (nested) `.gitignore` dosyaları (sınırlı BFS yürüyüşü:
//      derinlik <= 6, en fazla 64 dosya, en fazla 4.000 dizin, her desen kendi
//      alt dizinine kapsamlandırılır, dirOnly `/` korunur, dosya-bazlı negasyon-güvenli)
//   4. Akıllı `bin/` ayrımı (yalnızca çağıran açık `ignore` vermediğinde):
//      TŞ §20 `DEFAULT_IGNORE_PATTERNS` dokunulmadan, auto-config içinde kaba
//      `**/bin/**` yerine `**/bin/{Debug,Release,x64,x86,AnyCPU}/**` ve derinlik
//      <= 4 sınırlı taramada bulunan `.csproj`/`.fsproj`/`.vbproj` dizinlerinin
//      en fazla 128 `<dir>/bin/**` deseni konur; böylece Node (`bin/cli.ts`) ve
//      Rust (`src/bin/main.rs`) kaynakları gizlenmez.
//   5. The repository's own `core.ignorecase` (`.git/config`, see
//      readRepositoryIgnoreCase): when true, the discovered patterns match other
//      letter cases as git matches them (Claude Security F44).
//
// Total work budgets of one discovery run (F46 / F49): the per-file and
// per-walk caps above are each bounded, but their product is not. Matching is
// charged with the work the matcher really does (matchesIgnorePatternWithBudget:
// a fixed cost per pattern attempt plus every step of the segment matchers):
// - the prune check of every child directory (pruned or not) of both walks to
//   MAX_DISCOVERY_MATCH_WORK, and every directory entry the walks examine to
//   MAX_DISCOVERY_DIRECTORY_ENTRIES; when either runs out the walk stops there
//   and the patterns accepted so far are kept (the remaining nested files are
//   not read, and the bin/ refinement is applied only after a complete scan);
// - the negation-conflict check of every parsed entry (kept or dropped) to
//   MAX_DISCOVERY_NEGATION_WORK; when it runs out every later entry is kept
//   without the check (conservative: such an entry may also hide a negated
//   file, but nothing a pattern names is indexed) and discovery goes on.
// `limitReached` names the budget (a stopped walk first). The charges depend
// only on the workspace content, so the same input always stops at the same
// place; realistic repositories use a small fraction of every budget.

export const MAX_IGNORE_FILE_BYTES = 256 * 1024;
export const MAX_NESTED_GITIGNORE_DEPTH = 6;
export const MAX_NESTED_GITIGNORE_FILES = 64;
export const MAX_NESTED_WALK_DIRS = 4_000;
export const MAX_DISCOVERED_IGNORE_PATTERNS = 1_000;
export const MAX_CSPROJ_SCAN_DEPTH = 4;
export const MAX_CSPROJ_SCAN_DIRS = 2_000;
export const MAX_CSPROJ_BIN_PATTERNS = 128;
export const MAX_LINES_PER_IGNORE_FILE = 4_000;
export const MAX_NEGATED_ANCESTOR_DEPTH = 16;
export const MAX_WILDCARDS_PER_PATTERN = 16;

/** Directory entries (files and directories, pruned or not) all walks of one run may examine. */
export const MAX_DISCOVERY_DIRECTORY_ENTRIES = 200_000;
/**
 * Prune-check work of both walks of one run, in matcher steps
 * (matchesIgnorePatternWithBudget). Realistic repositories use a few percent
 * (a VisualStudio.gitignore-sized file over 1,600 directories about 7%, a
 * 1,000-line file about 23%).
 */
export const MAX_DISCOVERY_MATCH_WORK = 300_000_000;
/**
 * Negation-conflict work of all parsed ignore files of one run, in matcher
 * steps; realistic ignore files use well under 1%.
 */
export const MAX_DISCOVERY_NEGATION_WORK = 20_000_000;

const MAX_NEGATED_MATCH_TARGETS = 64;
const MAX_PATTERN_LENGTH = 512;
const MAX_GLOBSTAR_SEGMENTS = 4;
const IS_WIN = process.platform === "win32";
const DOTNET_PROJECT_FILE_RE = /\.(?:csproj|fsproj|vbproj)$/i;

const OPEN_READ_NOFOLLOW_FLAGS =
  fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

/**
 * The total work budget of a discovery run that ran out: "directory-entries"
 * and "match-work" stopped the walk; "negation-work" kept the later entries
 * without the negation-conflict check.
 */
export type IgnoreDiscoveryLimit = "directory-entries" | "match-work" | "negation-work";

/** Total work budgets of one run; omitted fields use the MAX_DISCOVERY_* defaults. */
export interface IgnoreDiscoveryBudgets {
  readonly maxDirectoryEntries?: number;
  readonly maxMatchWork?: number;
  readonly maxNegationWork?: number;
}

export interface WorkspaceIgnoreDiscoveryOptions {
  readonly hasExplicitIgnore?: boolean;
  /** Lower total budgets than the defaults (tests and tuning). */
  readonly budgets?: IgnoreDiscoveryBudgets;
}

export interface WorkspaceIgnoreDiscoveryResult {
  readonly extraIgnore: readonly string[];
  readonly refinedDefaultIgnore?: readonly string[];
  /**
   * Set when a total work budget ran out (see IgnoreDiscoveryLimit); a stopped
   * walk is reported in preference to the negation budget.
   */
  readonly limitReached?: IgnoreDiscoveryLimit;
  /**
   * Present (true) when the repository's own `.git/config` sets
   * `core.ignorecase`: `extraIgnore` then matches other letter cases, as git
   * matches it (Claude Security F44).
   */
  readonly gitignoreIgnoreCase?: true;
}

/** The total budgets of one discovery run (see the header comment). */
class DiscoveryBudget {
  private readonly pruneWork: IgnoreMatchBudget;
  private readonly negationWork: IgnoreMatchBudget;
  private directoryEntries: number;
  private walkLimit: "directory-entries" | "match-work" | undefined;
  private negationLimit = false;

  constructor(budgets: IgnoreDiscoveryBudgets | undefined) {
    this.pruneWork = { remaining: budgets?.maxMatchWork ?? MAX_DISCOVERY_MATCH_WORK };
    this.negationWork = { remaining: budgets?.maxNegationWork ?? MAX_DISCOVERY_NEGATION_WORK };
    this.directoryEntries = budgets?.maxDirectoryEntries ?? MAX_DISCOVERY_DIRECTORY_ENTRIES;
  }

  /** The walk ran out of match work or directory entries: nothing more is walked. */
  get walkStopped(): boolean {
    return this.walkLimit !== undefined;
  }

  /** The negation-conflict check ran out of work: later entries are kept unchecked. */
  get negationExhausted(): boolean {
    return this.negationLimit;
  }

  get limitReached(): IgnoreDiscoveryLimit | undefined {
    return this.walkLimit ?? (this.negationLimit ? "negation-work" : undefined);
  }

  /** Pays for one examined directory entry; false once the budget is gone. */
  chargeDirectoryEntry(): boolean {
    if (this.walkLimit !== undefined) return false;
    if (this.directoryEntries <= 0) {
      this.walkLimit = "directory-entries";
      return false;
    }
    this.directoryEntries -= 1;
    return true;
  }

  /** One negation-conflict match; undefined once the negation budget ran out. */
  negationMatch(candidate: string, isDirectory: boolean, pattern: CompiledIgnorePattern): boolean | undefined {
    if (this.negationLimit) return undefined;
    const matched = matchesIgnorePatternWithBudget(candidate, isDirectory, pattern, this.negationWork);
    if (this.negationWork.remaining < 0) {
      this.negationLimit = true;
      return undefined;
    }
    return matched;
  }

  /** An entry compiled for the negation check, its compilation charged; undefined once that budget ran out. */
  compileForNegationCheck(pattern: string): CompiledIgnorePattern | undefined {
    if (this.negationLimit) return undefined;
    this.negationWork.remaining -= pattern.length + 1;
    if (this.negationWork.remaining < 0) {
      this.negationLimit = true;
      return undefined;
    }
    return compileIgnorePattern(pattern);
  }

  /**
   * Whether any prune pattern matches the child directory (in order, like
   * findMatchingIgnorePattern); undefined once the match budget ran out.
   */
  pruned(candidate: string, patterns: readonly CompiledIgnorePattern[]): boolean | undefined {
    if (this.walkLimit !== undefined) return undefined;
    const matched = findMatchingIgnorePatternWithBudget(candidate, true, patterns, this.pruneWork);
    if (this.pruneWork.remaining < 0) {
      this.walkLimit = "match-work";
      return undefined;
    }
    return matched !== undefined;
  }
}

function stripWin32DevicePrefix(p: string): string {
  if (!IS_WIN) return p;
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

function comparablePath(p: string): string {
  const stripped = stripWin32DevicePrefix(p);
  return IS_WIN ? stripped.toLowerCase() : stripped;
}

function comparableToken(token: string): string {
  return IS_WIN ? token.toLowerCase() : token;
}

function isStrictlyInside(canonicalRoot: string, target: string): boolean {
  const rootCmp = comparablePath(canonicalRoot);
  const targetCmp = comparablePath(target);
  const boundary = rootCmp.endsWith(path.sep) ? rootCmp : rootCmp + path.sep;
  return targetCmp.startsWith(boundary);
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isGitignoreFileName(name: string): boolean {
  return IS_WIN ? name.toLowerCase() === ".gitignore" : name === ".gitignore";
}

/**
 * Bir dizin adının kapsamlı ignore deseni veya `<dir>/bin/**` kuralı üretiminde
 * glob enjeksiyonu (`*`, `?`) veya yol kaçışı (`..`, `/`, `\`, `\0`) taşımadığını
 * doğrular (SEC-08).
 */
export function isSafeIgnoreDirSegment(name: string): boolean {
  if (name.length === 0 || name === "." || name === "..") {
    return false;
  }
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i];
    if (ch === "*" || ch === "?" || ch === "\0" || ch === "/" || ch === "\\") {
      return false;
    }
  }
  return true;
}

function isSafeRelativeDirPosix(dirPosix: string): boolean {
  if (dirPosix === "") return true;
  return dirPosix.split("/").every((seg) => isSafeIgnoreDirSegment(seg));
}

function isRegularNonSymlinkDirectory(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isVerifiedChildDirectory(absDir: string, canonicalRoot: string): boolean {
  if (!isRegularNonSymlinkDirectory(absDir)) {
    return false;
  }
  try {
    const realDir = stripWin32DevicePrefix(realpathSync(absDir));
    return isStrictlyInside(canonicalRoot, realDir);
  } catch {
    return false;
  }
}

function isRegularNonSymlinkFile(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/**
 * Tek bir normal (symlink olmayan), `canonicalRoot` içine sarmalanmış dosyayı
 * `O_NOFOLLOW` + `(dev, ino)` eşleşmesiyle en fazla `maxBytes` bayt olacak şekilde
 * salt-okunur okur (CWE-59 + TOCTOU koruması, SEC-07). Koşul sağlanmazsa `null`
 * döner ve fırlatmaz. `encoding`: `latin1` keeps one character per byte (git config).
 */
function readSafeRegularFileText(
  filePath: string,
  canonicalRoot: string,
  maxBytes: number,
  encoding: BufferEncoding = "utf8",
): string | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
      return null;
    }
    const realFile = stripWin32DevicePrefix(realpathSync(filePath));
    if (!isStrictlyInside(canonicalRoot, realFile)) {
      return null;
    }

    const fd = openSync(filePath, OPEN_READ_NOFOLLOW_FLAGS);
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile() || fdStat.size > maxBytes) {
        return null;
      }
      if (st.ino !== 0 && (fdStat.dev !== st.dev || fdStat.ino !== st.ino)) {
        return null;
      }
      const buf = Buffer.allocUnsafe(maxBytes + 1);
      let totalRead = 0;
      while (totalRead <= maxBytes) {
        const chunk = readSync(fd, buf, totalRead, maxBytes + 1 - totalRead, totalRead);
        if (chunk === 0) break;
        totalRead += chunk;
      }
      if (totalRead > maxBytes) {
        return null;
      }
      return buf.subarray(0, totalRead).toString(encoding);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Entries of `dirPath` sorted by name, each one charged to the directory-entry
 * budget as it is read; undefined once the budget runs out (the partial
 * listing is dropped, so the outcome does not depend on the directory order).
 * An unreadable directory has no entries.
 */
function readSortedDirents(dirPath: string, budget: DiscoveryBudget): Dirent[] | undefined {
  const entries: Dirent[] = [];
  let dir: Dir;
  try {
    dir = opendirSync(dirPath);
  } catch {
    return entries;
  }
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (!budget.chargeDirectoryEntry()) return undefined;
      entries.push(entry);
    }
  } catch {
    return [];
  } finally {
    try {
      dir.closeSync();
    } catch {
      // A close failure of a read-only directory handle is not actionable.
    }
  }
  return entries.sort((a, b) => compareLex(a.name, b.name));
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

interface NegatedTarget {
  readonly targetPath: string;
  readonly isDir: boolean;
  readonly ancestors: readonly string[];
  readonly rawNegPattern: CompiledIgnorePattern;
  readonly hasWildcard: boolean;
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
 * Tek bir `.gitignore` veya `.git/info/exclude` dosyasının metnini negasyon-güvenli,
 * satır/joker/derinlik tavanlı ve deterministik biçimde ayrıştırır.
 * `subDirPosix === ""` ise kök seviyesinde tutar; aksi hâlde her deseni
 * `<subDirPosix>` altına kapsamlandırır.
 * Every negation-conflict match is charged to `budget`; once its negation
 * work runs out, this and every later entry is kept without that check.
 */
function parseSafeIgnoreFileContent(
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
    // Yinelenen ham satırları negasyon/joker denetiminden ÖNCE O(1) ele (SEC-05).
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

function readGitInfoExclude(canonicalRoot: string, maxPatterns: number, budget: DiscoveryBudget): string[] {
  const gitDir = path.join(canonicalRoot, ".git");
  if (!isVerifiedChildDirectory(gitDir, canonicalRoot)) {
    return [];
  }
  const infoDir = path.join(gitDir, "info");
  if (!isVerifiedChildDirectory(infoDir, canonicalRoot)) {
    return [];
  }
  const excludeFile = path.join(infoDir, "exclude");
  const content = readSafeRegularFileText(excludeFile, canonicalRoot, MAX_IGNORE_FILE_BYTES);
  if (content === null) {
    return [];
  }
  return parseSafeIgnoreFileContent(content, "", maxPatterns, budget);
}

/** A UTF-8 byte order mark read as Latin-1 text (one character per byte). */
const UTF8_BOM_AS_LATIN1 = String.fromCharCode(0xef, 0xbb, 0xbf);

/** git's limit for a config file it reads as metadata (git-repository-layout). */
const MAX_GIT_CONFIG_BYTES = 1024 * 1024;

/** An integer as git's strtoimax(value, &end, 0) reads it, with an optional k/m/g unit. */
const GIT_INTEGER_RE = /^[+-]?(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)[kmg]?$/i;

/**
 * A config boolean as git reads it (config.c git_config_bool): no `=` is true;
 * true/yes/on and false/no/off/"" in any case; an integer is true unless it is 0.
 * git refuses any other value; it counts as true here, the side that ignores more.
 */
function gitConfigBool(value: string | null): boolean {
  if (value === null) return true;
  const text = value.toLowerCase();
  if (text === "true" || text === "yes" || text === "on") return true;
  if (text === "" || text === "false" || text === "no" || text === "off") return false;
  if (GIT_INTEGER_RE.test(text)) {
    const digits = text.replace(/[kmg]$/, "").replace(/^[+-]/, "");
    return digits.startsWith("0x") ? Number.parseInt(digits.slice(2), 16) !== 0 : !/^0+$/.test(digits);
  }
  return true;
}

/** The last `[<section>] <key>` entry of `entries` (git: the last value wins), or undefined. */
function lastConfigEntry(entries: readonly GitConfigEntry[], section: string, key: string): GitConfigEntry | undefined {
  let found: GitConfigEntry | undefined;
  for (const entry of entries) {
    if (entry.section === section && entry.subsection === null && entry.key === key) found = entry;
  }
  return found;
}

function readGitConfigEntries(file: string, canonicalRoot: string): readonly GitConfigEntry[] | undefined {
  const content = readSafeRegularFileText(file, canonicalRoot, MAX_GIT_CONFIG_BYTES, "latin1");
  if (content === null) return undefined;
  // git skips a UTF-8 BOM at the start of a config file (config.c).
  const body = content.startsWith(UTF8_BOM_AS_LATIN1) ? content.slice(3) : content;
  return parseGitConfig(body) ?? undefined;
}

/**
 * The workspace repository's own `core.ignorecase` (Claude Security F44): git
 * matches `.gitignore` patterns case-insensitively when it is true, which clone
 * and init set on case-insensitive filesystems (macOS, Windows). Read only from
 * `<root>/.git/config`, and `<root>/.git/config.worktree` when
 * `extensions.worktreeConfig` is on, when `.git` is a real directory inside the
 * root, with the reader `.git/info/exclude` uses (no link followed, `(dev, ino)`
 * checked); never global or system config, never by running git. Includes are not
 * followed. Undefined when the key is absent or a file is missing, unreadable or
 * not valid git config: the caller then keeps the platform's case rule.
 */
function readRepositoryIgnoreCase(canonicalRoot: string): boolean | undefined {
  const gitDir = path.join(canonicalRoot, ".git");
  if (!isVerifiedChildDirectory(gitDir, canonicalRoot)) {
    return undefined;
  }
  const entries = readGitConfigEntries(path.join(gitDir, "config"), canonicalRoot);
  if (entries === undefined) {
    return undefined;
  }
  let ignoreCase = lastConfigEntry(entries, "core", "ignorecase");
  const worktreeConfig = lastConfigEntry(entries, "extensions", "worktreeconfig");
  if (worktreeConfig !== undefined && gitConfigBool(worktreeConfig.value)) {
    const worktreeEntries = readGitConfigEntries(path.join(gitDir, "config.worktree"), canonicalRoot);
    ignoreCase = (worktreeEntries === undefined ? undefined : lastConfigEntry(worktreeEntries, "core", "ignorecase")) ?? ignoreCase;
  }
  return ignoreCase === undefined ? undefined : gitConfigBool(ignoreCase.value);
}

interface WalkQueueItem {
  readonly absDir: string;
  readonly relPosix: string;
  readonly depth: number;
}

/**
 * .NET project directories of the bounded scan. It stops early when a total
 * budget runs out; the caller then does not apply the incomplete result.
 */
function scanDotnetProjectDirs(
  canonicalRoot: string,
  prunePatterns: readonly CompiledIgnorePattern[],
  budget: DiscoveryBudget,
): string[] {
  const foundDirs = new Set<string>();
  const queue: WalkQueueItem[] = [{ absDir: canonicalRoot, relPosix: "", depth: 0 }];
  let head = 0;
  let visitedDirs = 0;

  while (head < queue.length && !budget.walkStopped) {
    const current = queue[head] as WalkQueueItem;
    head += 1;
    visitedDirs += 1;
    if (visitedDirs > MAX_CSPROJ_SCAN_DIRS) {
      break;
    }
    if (current.depth > 0 && !isVerifiedChildDirectory(current.absDir, canonicalRoot)) {
      continue;
    }

    const dirents = readSortedDirents(current.absDir, budget);
    if (dirents === undefined) break;
    let hasProjectFile = false;

    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isFile() && !hasProjectFile && DOTNET_PROJECT_FILE_RE.test(dirent.name)) {
        const candidateFile = path.join(current.absDir, dirent.name);
        if (isRegularNonSymlinkFile(candidateFile)) {
          hasProjectFile = true;
          foundDirs.add(current.relPosix);
        }
        continue;
      }
      if (
        current.depth < MAX_CSPROJ_SCAN_DEPTH &&
        dirent.isDirectory() &&
        queue.length < MAX_CSPROJ_SCAN_DIRS
      ) {
        if (!isSafeIgnoreDirSegment(dirent.name)) {
          continue;
        }
        const childAbs = path.join(current.absDir, dirent.name);
        if (!isRegularNonSymlinkDirectory(childAbs)) {
          continue;
        }
        const childRelPosix =
          current.relPosix === "" ? dirent.name : `${current.relPosix}/${dirent.name}`;
        const pruned = budget.pruned(childRelPosix, prunePatterns);
        if (pruned === undefined) {
          break;
        }
        if (pruned) {
          continue;
        }
        queue.push({
          absDir: childAbs,
          relPosix: childRelPosix,
          depth: current.depth + 1,
        });
      }
    }
  }

  return [...foundDirs].sort(compareLex);
}

function buildRefinedDefaultIgnore(dotnetProjectDirs: readonly string[]): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (pattern: string): boolean => {
    if (!seen.has(pattern)) {
      seen.add(pattern);
      result.push(pattern);
      return true;
    }
    return false;
  };

  for (const pattern of DEFAULT_IGNORE_PATTERNS) {
    if (pattern === "**/bin/**") {
      for (const smartSubdir of SMART_BIN_IGNORE_PATTERNS) {
        pushUnique(smartSubdir);
      }
      let csprojBinCount = 0;
      for (const dirPosix of dotnetProjectDirs) {
        if (csprojBinCount >= MAX_CSPROJ_BIN_PATTERNS) {
          break;
        }
        if (!isSafeRelativeDirPosix(dirPosix)) {
          continue;
        }
        const rule = dirPosix === "" ? "bin/**" : `${dirPosix}/bin/**`;
        if (pushUnique(rule)) {
          csprojBinCount += 1;
        }
      }
      continue;
    }
    pushUnique(pattern);
  }

  return result;
}

function appendCappedUnique(
  target: string[],
  seen: Set<string>,
  incoming: readonly string[],
  cap: number,
): void {
  for (const pattern of incoming) {
    if (target.length >= cap) break;
    if (!seen.has(pattern)) {
      seen.add(pattern);
      target.push(pattern);
    }
  }
}

function collectNestedGitignorePatterns(
  canonicalRoot: string,
  extraIgnore: string[],
  seenExtra: Set<string>,
  initialPrunePatterns: readonly string[],
  budget: DiscoveryBudget,
): void {
  if (extraIgnore.length >= MAX_DISCOVERED_IGNORE_PATTERNS) {
    return;
  }

  const prunePatterns: CompiledIgnorePattern[] = initialPrunePatterns.map(compileIgnorePattern);
  const pruneSeen = new Set<string>(initialPrunePatterns);
  const queue: WalkQueueItem[] = [{ absDir: canonicalRoot, relPosix: "", depth: 0 }];
  const maxQueueSize = MAX_NESTED_WALK_DIRS + 1;
  let head = 0;
  let visitedDirs = 0;
  let nestedFilesRead = 0;

  while (head < queue.length && !budget.walkStopped) {
    if (
      nestedFilesRead >= MAX_NESTED_GITIGNORE_FILES ||
      extraIgnore.length >= MAX_DISCOVERED_IGNORE_PATTERNS
    ) {
      break;
    }

    const current = queue[head] as WalkQueueItem;
    head += 1;
    if (current.depth > 0) {
      visitedDirs += 1;
      if (visitedDirs > MAX_NESTED_WALK_DIRS) {
        break;
      }
      if (!isVerifiedChildDirectory(current.absDir, canonicalRoot)) {
        continue;
      }
    }

    const dirents = readSortedDirents(current.absDir, budget);
    if (dirents === undefined) {
      break;
    }

    if (current.depth > 0) {
      const gitignoreEntry = dirents.find(
        (d) => !d.isSymbolicLink() && d.isFile() && isGitignoreFileName(d.name),
      );
      if (gitignoreEntry !== undefined) {
        const content = readSafeRegularFileText(
          path.join(current.absDir, gitignoreEntry.name),
          canonicalRoot,
          MAX_IGNORE_FILE_BYTES,
        );
        if (content !== null) {
          nestedFilesRead += 1;
          const remaining = MAX_DISCOVERED_IGNORE_PATTERNS - extraIgnore.length;
          const scopedPatterns = parseSafeIgnoreFileContent(content, current.relPosix, remaining, budget);
          appendCappedUnique(
            extraIgnore,
            seenExtra,
            scopedPatterns,
            MAX_DISCOVERED_IGNORE_PATTERNS,
          );
          for (const p of scopedPatterns) {
            if (!pruneSeen.has(p)) {
              pruneSeen.add(p);
              prunePatterns.push(compileIgnorePattern(p));
            }
          }
          if (
            nestedFilesRead >= MAX_NESTED_GITIGNORE_FILES ||
            extraIgnore.length >= MAX_DISCOVERED_IGNORE_PATTERNS
          ) {
            break;
          }
        }
      }
    }

    if (current.depth < MAX_NESTED_GITIGNORE_DEPTH && queue.length < maxQueueSize) {
      for (const dirent of dirents) {
        if (queue.length >= maxQueueSize) {
          break;
        }
        if (dirent.isSymbolicLink() || !dirent.isDirectory()) {
          continue;
        }
        if (!isSafeIgnoreDirSegment(dirent.name)) {
          continue;
        }
        const childAbs = path.join(current.absDir, dirent.name);
        if (!isRegularNonSymlinkDirectory(childAbs)) {
          continue;
        }
        const childRelPosix =
          current.relPosix === "" ? dirent.name : `${current.relPosix}/${dirent.name}`;
        const pruned = budget.pruned(childRelPosix, prunePatterns);
        if (pruned === undefined) {
          return;
        }
        if (pruned) {
          continue;
        }
        queue.push({
          absDir: childAbs,
          relPosix: childRelPosix,
          depth: current.depth + 1,
        });
      }
    }
  }
}

/**
 * Yetkili bir çalışma alanı kökünden deterministik, salt-okunur ve CWE-59 güvenli
 * ignore yapılandırması keşfeder (kök `.gitignore`, `.git/info/exclude`, sınırlı
 * iç içe `.gitignore` ve isteğe bağlı akıllı `bin/` ayrımı).
 */
export function discoverWorkspaceIgnoreConfig(
  rootDir: string,
  options: WorkspaceIgnoreDiscoveryOptions = {},
): WorkspaceIgnoreDiscoveryResult {
  let canonicalRoot: string;
  try {
    canonicalRoot = stripWin32DevicePrefix(realpathSync(path.resolve(rootDir)));
    if (!statSync(canonicalRoot).isDirectory()) {
      return { extraIgnore: [] };
    }
  } catch {
    return { extraIgnore: [] };
  }

  const extraIgnore: string[] = [];
  const seenExtra = new Set<string>();
  const budget = new DiscoveryBudget(options.budgets);

  // Kaynak 1: Kök .gitignore
  const rootGitignoreRaw = readSafeRegularFileText(
    path.join(canonicalRoot, ".gitignore"),
    canonicalRoot,
    MAX_IGNORE_FILE_BYTES,
  );
  if (rootGitignoreRaw !== null) {
    appendCappedUnique(
      extraIgnore,
      seenExtra,
      parseSafeIgnoreFileContent(rootGitignoreRaw, "", MAX_DISCOVERED_IGNORE_PATTERNS, budget),
      MAX_DISCOVERED_IGNORE_PATTERNS,
    );
  }

  // Kaynak 2: .git/info/exclude (yalnızca .git gerçek non-symlink dizinse)
  if (extraIgnore.length < MAX_DISCOVERED_IGNORE_PATTERNS) {
    appendCappedUnique(
      extraIgnore,
      seenExtra,
      readGitInfoExclude(canonicalRoot, MAX_DISCOVERED_IGNORE_PATTERNS - extraIgnore.length, budget),
      MAX_DISCOVERED_IGNORE_PATTERNS,
    );
  }

  // Kaynak 4: Akıllı bin/ ayrımı (yalnızca açık ignore verilmediğinde). The
  // refinement replaces `**/bin/**` as a whole, so it is applied only when
  // the scan completed within the budgets; otherwise the defaults stay.
  let refinedDefaultIgnore: readonly string[] | undefined;
  if (options.hasExplicitIgnore !== true) {
    const csprojPrunePatterns = [...DEFAULT_IGNORE_PATTERNS, ...extraIgnore].map(compileIgnorePattern);
    const dotnetProjectDirs = scanDotnetProjectDirs(canonicalRoot, csprojPrunePatterns, budget);
    if (!budget.walkStopped) {
      refinedDefaultIgnore = buildRefinedDefaultIgnore(dotnetProjectDirs);
    }
  }

  // Kaynak 3: İç içe (nested) .gitignore yürüyüşü
  if (!budget.walkStopped) {
    const nestedPruneBase = refinedDefaultIgnore ?? DEFAULT_IGNORE_PATTERNS;
    collectNestedGitignorePatterns(
      canonicalRoot,
      extraIgnore,
      seenExtra,
      [...nestedPruneBase, ...extraIgnore],
      budget,
    );
  }

  return {
    extraIgnore,
    ...(refinedDefaultIgnore !== undefined ? { refinedDefaultIgnore } : {}),
    ...(budget.limitReached !== undefined ? { limitReached: budget.limitReached } : {}),
    ...(readRepositoryIgnoreCase(canonicalRoot) === true ? { gitignoreIgnoreCase: true as const } : {}),
  };
}
