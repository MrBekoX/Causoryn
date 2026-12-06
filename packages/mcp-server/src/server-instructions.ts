/**
 * MCP `instructions` returned during initialize (spec 2025-11-25). Short,
 * deterministic and profile-aware: it only names tools the active profile
 * registers and contains no timestamps, paths or counters, so two servers
 * with the same profile advertise byte-identical text.
 */

export interface ServerInstructionsOptions {
  /** True when the opt-in live file watcher is enabled for this server. */
  readonly liveWatch?: boolean;
}

const BASE_LINES: readonly string[] = [
  "Causoryn is a local, deterministic code-intelligence server: no LLM, read-only workspace, every answer carries evidence.",
  "Workflow: causoryn_status -> causoryn_map_system, causoryn_find_symbols, causoryn_get_symbol_context, causoryn_trace, causoryn_get_agent_context (discover) -> causoryn_preflight_change (before editing) -> causoryn_verify_change (after editing); causoryn_contracts checks API contracts, causoryn_get_evidence resolves evidence IDs.",
  "Every reply is one envelope: read status, warnings and error first. status=partial means usable but incomplete; error.retryable and error.userAction say what to do next.",
  "While the first index builds, graph tools answer status=partial with retryAfterMs; retry or poll causoryn_status.",
  "Parameters of another mode of a tool are rejected with INVALID_ARGUMENT, not ignored.",
  "Calls are concurrency-limited: a saturated server answers LIMIT_EXCEEDED, retryable=true. Cancelling stops a call that waits for a slot or the first index and ends history analyses and verify projections early; a synchronous step already running finishes first, and writes already started (wiki build, export, index jobs) still complete.",
];

const WIKI_LINE =
  "Living wiki: causoryn_wiki_build publishes a snapshot; read it with the wiki tools (tree, page, search, links, versions, diff).";
const HISTORY_LINE =
  "History: causoryn_compare_architecture and causoryn_architecture_timeline compare git refs without checking anything out.";
const LEGACY_LINE =
  "Deprecated legacy tools are also listed; each description names its replacement.";
const WATCH_LINE =
  "Live watch is on: it starts after the first index, then file changes trigger an incremental re-index; causoryn_status reports liveWatch (state, lastEventAt, pendingChanges, stale).";

export function buildServerInstructions(
  activeToolNames: readonly string[],
  options: ServerInstructionsOptions = {},
): string {
  const active = new Set(activeToolNames);
  const lines = [...BASE_LINES];
  if (active.has("causoryn_wiki_build")) lines.push(WIKI_LINE);
  if (active.has("causoryn_compare_architecture")) lines.push(HISTORY_LINE);
  if (active.has("causoryn_trace_execution")) lines.push(LEGACY_LINE);
  if (options.liveWatch === true) lines.push(WATCH_LINE);
  return lines.join("\n");
}
