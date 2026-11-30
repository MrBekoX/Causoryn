import type { IgnoreDiscoveryLimit } from "./workspace-ignore-discovery.js";

/**
 * The outcome of the ignore discovery that built a configuration, when one of
 * its total work budgets ran out (F46 / F49): buildWorkspaceAutoConfig records
 * it against the configuration object it returns, and createCausorynContext
 * reads it back into the context's startup warnings, which causoryn_status and
 * every index job report. Kept beside the configuration instead of in it, so
 * the configuration schema and the status output schema stay as they are; a
 * configuration built again (a roots/list rebind) carries its own outcome or
 * none.
 */
const warningsByConfig = new WeakMap<object, readonly string[]>();

/** The warning for a discovery run that ran out of `limit` (no local path in it). */
export function ignoreDiscoveryWarning(limit: IgnoreDiscoveryLimit): string {
  return limit === "negation-work"
    ? "ignore discovery reached its negation-work budget: later ignore entries were kept without the negation check, so files that a \"!\" rule re-includes may be left out of the index (the workspace has unusually large ignore files)"
    : `ignore discovery stopped at its ${limit} budget: later nested .gitignore files were not read, so files they ignore may be indexed (the workspace has unusually large ignore files or unusually wide directories); add those patterns to extraIgnore to apply them`;
}

/** Records the discovery outcome of `config` (no warning: nothing is recorded). */
export function rememberIgnoreDiscoveryOutcome(config: object, limit: IgnoreDiscoveryLimit | undefined): void {
  if (limit === undefined) {
    warningsByConfig.delete(config);
    return;
  }
  warningsByConfig.set(config, Object.freeze([ignoreDiscoveryWarning(limit)]));
}

/** The discovery warnings recorded for `config` (empty for any other value). */
export function ignoreDiscoveryWarningsOf(config: unknown): readonly string[] {
  if (config === null || typeof config !== "object") return [];
  return warningsByConfig.get(config) ?? [];
}
