/**
 * Symbol-level analysis of a git commit from its objects, for the history
 * tools (`causoryn_compare_architecture`, `causoryn_architecture_timeline`).
 *
 * The commit tree is listed and its blobs are read with the hardened
 * read-only git helpers (`readGitTree` / `readGitBlob`): no checkout, nothing
 * is materialized on disk. Only the paths the workspace policy would put into
 * the inventory are read (same ignore, extension and size rules; symlinks,
 * submodules and the committed architecture snapshot are never read). The
 * files are analyzed off the MCP thread in the index worker's inventory
 * analysis mode (`runInventoryAnalysisInWorker`) within per-commit, per-call,
 * wall-clock, heap, and concurrency budgets, with an optional trust-verified
 * history cache under the data root.
 *
 * Public facade re-exporting cohesive modules under `./history/`.
 */

export {
  buildInputNoteDetails,
  COMMIT_ANALYSIS_NOTE,
  CommitAnalysisLimitError,
  DEFAULT_COMPARE_FRESH_ANALYSES,
  DEFAULT_HISTORY_CACHE_QUOTA,
  DEFAULT_HISTORY_RESOURCE_LIMITS,
  DEFAULT_TIMELINE_FRESH_ANALYSES,
  HISTORY_ANALYSIS_BUDGET_ENV,
  HISTORY_BUSY_WAIT_MS_ENV,
  HISTORY_CACHE_MAX_BYTES_ENV,
  HISTORY_CACHE_MAX_ENTRIES_ENV,
  HISTORY_CACHE_NOTE,
  HISTORY_MAX_ANALYSIS_MS_ENV,
  HISTORY_MAX_COMMIT_BYTES_ENV,
  HISTORY_MAX_CONCURRENT_ENV,
  HISTORY_MAX_REQUEST_BYTES_ENV,
  HISTORY_MAX_REQUEST_MS_ENV,
  HistoryBudgetError,
} from "./history/types.js";
export type {
  CommitAnalysisMeter,
  CommitContentAnalysis,
  HistoryCacheQuota,
  HistoryLimitCode,
  HistoryResourceLimits,
  PathRuling,
} from "./history/types.js";

export {
  acquireHistoryAnalysisSlot,
  HISTORY_ANALYSIS_WORKER_MAX_HEAP_MB,
  HISTORY_CALL_BUDGET_MARGIN_MS,
  historyAnalysisWorkerHeapMb,
  historyBusyError,
  historyCallBudgetMs,
  HistoryRequestBudget,
  resolveHistoryAnalysisBudget,
  resolveHistoryCacheQuota,
  resolveHistoryResourceLimits,
} from "./history/budgets.js";

export { pathRuleFilter } from "./history/commit-inventory.js";

export {
  analyzeCommitContentSet,
  describeCommitAnalysisFailure,
  setHistoryAnalysisWorkerEntryForTesting,
} from "./history/commit-runner.js";

export type {
  HistoryCacheFileSystem,
  HistoryCacheStat,
} from "./history/cache-trust.js";

export { openHistoryCache } from "./history/cache-store.js";
export type {
  CachedCommitAnalysis,
  HistoryCache,
  HistoryCacheOptions,
} from "./history/cache-store.js";
