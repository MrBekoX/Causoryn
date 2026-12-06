import type { CompareContentSet } from "@causoryn/graph";

/** Environment override of the fresh analyses one history tool call may run. */
export const HISTORY_ANALYSIS_BUDGET_ENV = "CAUSORYN_HISTORY_MAX_ANALYSES";
/** Source text (UTF-8 bytes) one fresh commit analysis may accept. */
export const HISTORY_MAX_COMMIT_BYTES_ENV = "CAUSORYN_HISTORY_MAX_COMMIT_BYTES";
/** Source text (UTF-8 bytes) the fresh analyses of one tool call may accept together. */
export const HISTORY_MAX_REQUEST_BYTES_ENV = "CAUSORYN_HISTORY_MAX_REQUEST_BYTES";
/** Wall-clock milliseconds one fresh commit analysis may take. */
export const HISTORY_MAX_ANALYSIS_MS_ENV = "CAUSORYN_HISTORY_MAX_ANALYSIS_MS";
/** Wall-clock milliseconds the fresh analyses of one tool call may take together. */
export const HISTORY_MAX_REQUEST_MS_ENV = "CAUSORYN_HISTORY_MAX_REQUEST_MS";
/** Fresh commit analyses that may run at the same time in this server process. */
export const HISTORY_MAX_CONCURRENT_ENV = "CAUSORYN_HISTORY_MAX_CONCURRENT";
/** Milliseconds a call waits for a free analysis slot (0: do not wait). */
export const HISTORY_BUSY_WAIT_MS_ENV = "CAUSORYN_HISTORY_BUSY_WAIT_MS";
/** Total bytes of the history cache directory's entries. */
export const HISTORY_CACHE_MAX_BYTES_ENV = "CAUSORYN_HISTORY_CACHE_MAX_BYTES";
/** Entries kept in the history cache directory. */
export const HISTORY_CACHE_MAX_ENTRIES_ENV = "CAUSORYN_HISTORY_CACHE_MAX_ENTRIES";
/** Default fresh analyses per `causoryn_compare_architecture` call (one per side). */
export const DEFAULT_COMPARE_FRESH_ANALYSES = 2;
/** Default fresh analyses per `causoryn_architecture_timeline` call. */
export const DEFAULT_TIMELINE_FRESH_ANALYSES = 4;

/**
 * Note attached to every point analyzed from git objects (the documented
 * approximation). Source files and the build files the analyzers read (C#
 * project files, Directory.Build.props, workspace package.json) come from the
 * commit; restored and installed packages are not in git.
 */
export const COMMIT_ANALYSIS_NOTE =
  "was analyzed from its git objects (source files and build files from the commit; installed packages are not in git: NuGet restore outputs are used only when they match the commit's package references, node_modules type declarations come from the working tree)";
export const HISTORY_CACHE_NOTE = "served from the history cache";
/** Build input notes shown in one point's envelope note (the rest is counted). */
export const MAX_ENVELOPE_BUILD_INPUT_NOTES = 5;

/** Envelope note details for the build input notes of a point: the first few, then a count. */
export function buildInputNoteDetails(notes: readonly string[]): string[] {
  const shown = notes.slice(0, MAX_ENVELOPE_BUILD_INPUT_NOTES);
  const rest = notes.length - shown.length;
  return rest > 0 ? [...shown, `${String(rest)} more build input note(s) were left out`] : [...shown];
}

/** setTimeout's largest delay. */
export const MAX_TIMER_MS = 2_147_483_647;
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** Resource limits of the fresh commit analyses. */
export interface HistoryResourceLimits {
  /** Source text (UTF-8 bytes) one analysis may accept. */
  readonly maxCommitBytes: number;
  /** Source text (UTF-8 bytes) the fresh analyses of one call may accept together. */
  readonly maxRequestBytes: number;
  /** Wall-clock milliseconds of one analysis. */
  readonly maxAnalysisMs: number;
  /** Wall-clock milliseconds of all fresh analyses of one call, waiting for a slot included. */
  readonly maxRequestMs: number;
  /** Fresh analyses running at the same time in this process. */
  readonly maxConcurrentAnalyses: number;
  /** Milliseconds a call waits for a free analysis slot (0: no waiting). */
  readonly busyWaitMs: number;
}

/**
 * Defaults. The byte budgets bound the memory of a fresh analysis: the
 * accepted source text is held on the main thread (as strings) and copied
 * once into the analysis worker, whose heap limit grows with the per-commit
 * budget (historyAnalysisWorkerHeapMb: 1024 MiB for 32 MiB). 32 MiB of
 * analyzable source text is already a very large commit (about a million
 * lines); 64 MiB per call covers both sides of a compare. Larger
 * repositories raise them with `CAUSORYN_HISTORY_MAX_COMMIT_BYTES` /
 * `CAUSORYN_HISTORY_MAX_REQUEST_BYTES`.
 */
export const DEFAULT_HISTORY_RESOURCE_LIMITS: HistoryResourceLimits = Object.freeze({
  maxCommitBytes: 32 * 1024 * 1024,
  maxRequestBytes: 64 * 1024 * 1024,
  maxAnalysisMs: 120_000,
  maxRequestMs: 300_000,
  maxConcurrentAnalyses: 1,
  busyWaitMs: 30_000,
});

/** Total retention of the history cache directory. */
export interface HistoryCacheQuota {
  readonly maxEntries: number;
  readonly maxTotalBytes: number;
}

export const DEFAULT_HISTORY_CACHE_QUOTA: HistoryCacheQuota = Object.freeze({
  maxEntries: 256,
  maxTotalBytes: 1024 * 1024 * 1024,
});

/** Result of one commit analysis (fresh or from the cache). */
export interface CommitContentAnalysis {
  readonly contentSet: CompareContentSet;
  readonly state: "ready" | "partial";
  /** Files of the commit that were analyzed. */
  readonly fileCount: number;
  /**
   * Files the ignore/extension rules allow (or could not decide within their
   * work budget) that were not analyzed: above maxFileBytes, an unusable git
   * path, refused by the working-tree part of the policy (a link on the path,
   * a Windows name alias), or a path the ignore rules could not decide.
   */
  readonly skippedFiles: number;
  /**
   * Languages whose sidecar worker could not run ("C#", "Python", "Go",
   * "Rust"): their files were analyzed at a lower level, so the result
   * depends on this machine's toolchain.
   */
  readonly degradedWorkers: readonly string[];
  /**
   * Why a build input of the commit was not used as the analyzers would use
   * it (restore outputs that do not match the commit, project files whose
   * package references cannot be verified, build files left out by a limit).
   * Each starts with BUILD_INPUT_NOTE_PREFIX; sorted, bounded.
   */
  readonly buildInputNotes: readonly string[];
}

/**
 * Reason codes of a point that a resource limit (or the analysis worker)
 * kept from being analyzed.
 */
export type HistoryLimitCode =
  | "commit-byte-budget-exceeded"
  | "request-byte-budget-exceeded"
  | "analysis-deadline-exceeded"
  | "request-deadline-exceeded"
  | "analysis-busy"
  /** The analysis worker reached its heap limit (historyAnalysisWorkerHeapMb). */
  | "analysis-memory-exceeded"
  /** The analysis worker could not start, crashed or exited without a result. */
  | "analysis-worker-failed";

/** A failure that is reported as the point's reason as is (no internal detail). */
export class CommitAnalysisLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommitAnalysisLimitError";
  }
}

/** A resource limit stopped (or prevented) a fresh analysis; reported as the point's reason. */
export class HistoryBudgetError extends Error {
  readonly code: HistoryLimitCode;

  constructor(code: HistoryLimitCode, message: string) {
    super(message);
    this.name = "HistoryBudgetError";
    this.code = code;
  }

  /** The unanalyzed reason of the point: `<code>: <detail>`. */
  get reason(): string {
    return `${this.code}: ${this.message}`;
  }
}

/** Budget of one running analysis (bytes and deadline), handed to analyzeCommitContentSet. */
export interface CommitAnalysisMeter {
  /** Throws HistoryBudgetError once the analysis or call deadline has passed. */
  readonly checkDeadline: () => void;
  /** The deadline error once the deadline has passed, otherwise undefined. */
  readonly deadlineError: () => HistoryBudgetError | undefined;
  /** Counts source text accepted into the analysis; throws HistoryBudgetError above a byte budget. */
  readonly acceptBytes: (bytes: number) => void;
  /** Timeout for the next git process: the time left, at most the git default. */
  readonly gitTimeoutMs: () => number;
  /** Milliseconds until the deadline (0 once it has passed). */
  readonly remainingMs: () => number;
  /** The error that reports this analysis' deadline (whichever of analysis and call deadline comes first). */
  readonly expiredError: () => HistoryBudgetError;
  /** Heap limit of the analysis worker (historyAnalysisWorkerHeapMb of the per-commit budget). */
  readonly workerHeapMb: number;
}

/** How the path-only rules rule on a committed path. */
export type PathRuling = "included" | "excluded" | "undecided";

/** analyzerFingerprint key that records a sidecar worker's run state -> language. */
const WORKER_STATE_KEYS: ReadonlyMap<string, string> = new Map([
  ["refsrc", "C#"],
  ["pystate", "Python"],
  ["gostate", "Go"],
  ["ruststate", "Rust"],
]);
const DEGRADED_WORKER_STATES: ReadonlySet<string> = new Set(["worker-unavailable", "sync-run-degraded"]);
export const WORKER_LANGUAGES: ReadonlySet<string> = new Set(WORKER_STATE_KEYS.values());

/** Language -> whether its worker ran, for every worker the fingerprint records. */
export function workerStatesOf(analyzerFingerprint: string): Map<string, boolean> {
  const states = new Map<string, boolean>();
  for (const segment of analyzerFingerprint.split("|")) {
    const separator = segment.indexOf("=");
    if (separator < 0) continue;
    const language = WORKER_STATE_KEYS.get(segment.slice(0, separator));
    if (language === undefined) continue;
    states.set(language, !DEGRADED_WORKER_STATES.has(segment.slice(separator + 1)));
  }
  return states;
}

export function degradedWorkersOf(analyzerFingerprint: string): string[] {
  return [...workerStatesOf(analyzerFingerprint)]
    .filter(([, ran]) => !ran)
    .map(([language]) => language)
    .sort();
}
