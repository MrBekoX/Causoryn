import { cappedEvidence, type IndexedEdge } from "./contract-index-graph.js";
import { matchContractEdgesBounded } from "./match.js";
import { compareEdges } from "./order.js";
import type { ContractCandidate, ServiceAnchor } from "./types.js";

/**
 * Edges of anchor groups, with one set of labelling rules for every caller: the index-time
 * contract layer and `causoryn_detect_contract_drift` both call it, so an anchor is capped the same
 * way in both. Each group goes through the bounded matcher (a candidate-pair budget of `maxEdges` x 10),
 * so a hostile fan-out is never materialised.
 *
 * - `strong` anchors keep the matcher's labels: `verified` for an exact route, topic or table name.
 * - `weak` anchors (a table name on a line without a SQL statement keyword) are capped at `heuristic`.
 * - `unprovenEndpoints` are registrations whose handler no adapter proved (an external or heuristic
 *   `ROUTES_TO` target, an inline handler, no `ROUTES_TO` at all). The registration may be an HTTP
 *   client call, so its edges are capped at `heuristic` and say so; the route basis is kept.
 *
 * One edge per (kind, from, contract): a strong edge replaces its weak or unproven twin. When more
 * than `maxEdges` edges remain, verified ones are kept first, then the canonical order. The evidence
 * of every edge is cut to the first 5 code spans plus the spec span (`cappedEvidence`), so the size
 * of the result is bounded by `maxEdges` x a small constant, not by the fan-in on one symbol.
 */

export interface AnchorGroups {
  readonly strong: readonly ServiceAnchor[];
  readonly weak?: readonly ServiceAnchor[];
  readonly unprovenEndpoints?: readonly ServiceAnchor[];
}

export interface GroupedMatch {
  /** In canonical order, at most `maxEdges`. */
  readonly edges: IndexedEdge[];
  /** Edges the `maxEdges` cap dropped. */
  readonly droppedEdges: number;
  /** true when the candidate-pair budget stopped the matching of any group. */
  readonly pairTruncated: boolean;
  /** The candidate-pair budget that applied. */
  readonly pairBudget: number;
  /**
   * Routes skipped because they are over `MAX_ANCHOR_ROUTE_CHARS`: endpoint anchors, and OpenAPI
   * operations (each counted once, however many anchor groups there are).
   */
  readonly skippedRoutes: number;
}

function edgeKey(edge: IndexedEdge): string {
  return `${edge.edgeKind}|${edge.fromSymbol}|${edge.toContractId}`;
}

/** Verified edges first, then the canonical edge order (K-036: higher-value edges survive the cap). */
function compareByValue(a: IndexedEdge, b: IndexedEdge): number {
  const rank = (edge: IndexedEdge): number => (edge.resolution === "verified" ? 0 : 1);
  return rank(a) - rank(b) || compareEdges(a, b);
}

export function matchAnchorGroups(
  contracts: readonly ContractCandidate[],
  groups: AnchorGroups,
  maxEdges: number,
): GroupedMatch {
  const merged = new Map<string, IndexedEdge>();
  const weakMatch = matchContractEdgesBounded(contracts, groups.weak ?? [], maxEdges);
  for (const edge of weakMatch.edges) {
    merged.set(edgeKey(edge), { ...edge, resolution: "heuristic", matchBasis: "name-similarity", weakAnchor: true });
  }
  const unprovenMatch = matchContractEdgesBounded(contracts, groups.unprovenEndpoints ?? [], maxEdges);
  for (const edge of unprovenMatch.edges) {
    merged.set(edgeKey(edge), { ...edge, resolution: "heuristic", handlerNotProven: true });
  }
  const strongMatch = matchContractEdgesBounded(contracts, groups.strong, maxEdges);
  for (const edge of strongMatch.edges) {
    merged.set(edgeKey(edge), edge); // an edge with a real SQL statement or a proven handler replaces its twin
  }

  let edges = [...merged.values()].sort(compareByValue);
  const droppedEdges = Math.max(0, edges.length - maxEdges);
  if (droppedEdges > 0) edges = edges.slice(0, maxEdges);
  edges.sort(compareEdges);
  const contractById = new Map(contracts.map((contract) => [contract.contractId, contract]));
  edges = edges.map((edge) => {
    const contract = contractById.get(edge.toContractId);
    return contract === undefined ? edge : { ...edge, evidence: cappedEvidence(edge.evidence, contract) };
  });
  return {
    edges,
    droppedEdges,
    pairTruncated: weakMatch.truncated || unprovenMatch.truncated || strongMatch.truncated,
    pairBudget: Math.max(weakMatch.pairBudget, unprovenMatch.pairBudget, strongMatch.pairBudget),
    // Every group sees the same contracts, so their skipped operations are the same ones: count them once.
    skippedRoutes: weakMatch.skippedRoutes + unprovenMatch.skippedRoutes + strongMatch.skippedRoutes + strongMatch.skippedContractRoutes,
  };
}
