import { CALL_LIMIT_MAXIMA, type CallLimits } from "./call-limiter.js";
import { historyCallBudgetMs, resolveHistoryResourceLimits } from "./history/budgets.js";

/**
 * Per-tool wall-clock budgets of the server-wide call limiter.
 *
 * The plain `callBudgetMs` (CAUSORYN_CALL_BUDGET_MS) fits tools that read the
 * graph. Two groups of tools carry a longer, honest bound of their own and must
 * not be cut short by the default:
 *
 *  - The history tools enforce their own deadlines (`CAUSORYN_HISTORY_MAX_REQUEST_MS`
 *    with the wait for an analysis slot included, `CAUSORYN_HISTORY_MAX_ANALYSIS_MS`
 *    per commit) and answer a partial envelope when one is reached. Their call
 *    budget is derived from those limits plus the first-index wait a call spends
 *    before its handler starts (`historyCallBudgetMs`), so the outer
 *    budget never replaces the designed partial answer with a non-retryable
 *    LIMIT_EXCEEDED. An operator who raises CAUSORYN_HISTORY_MAX_REQUEST_MS
 *    therefore raises the history call budget with it, without touching
 *    CAUSORYN_CALL_BUDGET_MS.
 *  - `causoryn_wiki_build` and `causoryn_export_documentation` write their
 *    output and do not observe cancellation: stopping them at a budget would
 *    report a failure for work that still completes. They get the hard maximum
 *    instead of the default budget; they still wait in the call queue.
 *
 * A budget set above the derived value (CAUSORYN_CALL_BUDGET_MS larger) is kept.
 */

const HISTORY_ANALYSIS_TOOLS: ReadonlySet<string> = new Set([
  "causoryn_compare_architecture",
  "causoryn_architecture_timeline",
]);

const UNCANCELLABLE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "causoryn_wiki_build",
  "causoryn_export_documentation",
]);

/** True for the history tools whose own deadlines produce partial answers. */
export function isHistoryAnalysisTool(toolName: string): boolean {
  return HISTORY_ANALYSIS_TOOLS.has(toolName);
}

/**
 * The wall-clock budget of one call of `toolName`, or undefined when the plain
 * `limits.callBudgetMs` applies. The history limits are read from the
 * environment at call time, like the history tools read them. `indexWaitMs` is
 * the configured first-index wait a call spends before its handler starts
 * (CAUSORYN_INDEX_WAIT_MS); the history budget covers it.
 */
export function toolCallBudgetMs(
  toolName: string,
  limits: CallLimits,
  env: NodeJS.ProcessEnv = process.env,
  indexWaitMs = 0,
): number | undefined {
  if (HISTORY_ANALYSIS_TOOLS.has(toolName)) {
    // The history tool logs an invalid CAUSORYN_HISTORY_* value itself; read quietly here.
    const derived = historyCallBudgetMs(resolveHistoryResourceLimits(() => undefined, env), indexWaitMs);
    return Math.max(limits.callBudgetMs, derived);
  }
  if (UNCANCELLABLE_WRITE_TOOLS.has(toolName)) {
    return Math.max(limits.callBudgetMs, CALL_LIMIT_MAXIMA.callBudgetMs);
  }
  return undefined;
}
