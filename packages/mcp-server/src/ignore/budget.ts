import {
  compileIgnorePattern,
  findMatchingIgnorePatternWithBudget,
  matchesIgnorePatternWithBudget,
  type CompiledIgnorePattern,
  type IgnoreMatchBudget,
} from "@causoryn/workspace";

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
   * matches it.
   */
  readonly gitignoreIgnoreCase?: true;
}

/**
 * Total work budgets of one discovery run across directory enumeration,
 * prune-pattern matching, and negation-conflict checking.
 */
export class DiscoveryBudget {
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
