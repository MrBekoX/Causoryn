import type { SnapshotGraph } from "@causoryn/domain";

import { CausorynToolError } from "../../errors.js";
import { nodeIdentityRelativePath } from "../shared/service-deps.js";

/**
 * The previews answer an unresolvable or ambiguous target as a status; the tool turns
 * both into the error every other symbol tool uses (SYMBOL_NOT_FOUND, AMBIGUOUS_SYMBOL
 * with candidates). Every other status (`ok`, `invalid-name`, `unsupported-kind`,
 * `conflicting`) stays a normal, useful result.
 */

const MAX_ECHOED_SYMBOL_CHARS = 200;

export interface PreviewTargetStatus {
  readonly status: string;
  readonly candidates: readonly string[];
  readonly candidateCount: number;
}

function echoed(symbol: string): string {
  return symbol.length <= MAX_ECHOED_SYMBOL_CHARS ? symbol : `${symbol.slice(0, MAX_ECHOED_SYMBOL_CHARS)}...`;
}

export function refactorTargetError(
  result: PreviewTargetStatus,
  snapshot: SnapshotGraph,
  symbol: string,
): CausorynToolError | undefined {
  if (result.status === "unresolved-target") {
    return new CausorynToolError(
      "SYMBOL_NOT_FOUND",
      `Symbol not found in published snapshot: ${echoed(symbol)}; inspect node IDs from causoryn_map_system or causoryn_find_symbols`,
    );
  }
  if (result.status !== "ambiguous-target") return undefined;
  const wanted = new Set(result.candidates);
  const candidates = snapshot.nodes
    .filter((node) => wanted.has(node.id))
    .map((node) => {
      const relativePath = nodeIdentityRelativePath(node);
      return {
        symbolId: node.id,
        qualifiedName: node.qualifiedName,
        kind: node.kind,
        ...(relativePath === undefined ? {} : { relativePath }),
      };
    })
    .sort((a, b) => (a.symbolId < b.symbolId ? -1 : a.symbolId > b.symbolId ? 1 : 0));
  const shown = candidates.length < result.candidateCount ? ` (the first ${String(candidates.length)} are returned)` : "";
  return new CausorynToolError(
    "AMBIGUOUS_SYMBOL",
    `Query "${echoed(symbol)}" matched ${String(result.candidateCount)} distinct symbol nodes${shown}; select one of the returned candidate symbolIds`,
    { candidates },
  );
}
