import { NODE_KINDS, isNameResolvableNode, type GraphNode } from "@causoryn/domain";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  WORKSPACE_DEFINITION_KINDS,
  type ServiceDeps,
} from "../shared/service-deps.js";
import { hitOf } from "../shared/symbol-resolve.js";

export const FindSymbolsInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  query: z.string().min(1),
  kind: z.enum(NODE_KINDS).optional(),
  limit: z.number().int().positive().optional(),
});

export const FindSymbolsDataSchema = z.strictObject({
  query: z.string(),
  totalMatches: z.number().int().nonnegative(),
  returned: z.number().int().nonnegative(),
  hits: z.array(
    z.strictObject({
      symbolId: z.string(),
      qualifiedName: z.string(),
      kind: z.string(),
      language: z.string().optional(),
      relativePath: z.string().optional(),
    }),
  ),
});

export function findSymbols(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof FindSymbolsInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);
  const snapshot = read.snapshot;

  const needle = input.query.trim().toLowerCase();
  if (needle.length === 0) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "query must not be only whitespace; provide the symbol name to search for",
    );
  }
  const limit = input.limit ?? deps.config.results.maxSymbols;
  if (limit > deps.config.results.maxSymbols) {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `limit=${String(limit)} exceeds the results.maxSymbols ceiling (${String(deps.config.results.maxSymbols)})`,
    );
  }

  const rankOf = (qualifiedName: string): 0 | 1 | 2 | undefined => {
    const lowered = qualifiedName.toLowerCase();
    if (lowered === needle) return 0;
    if (lowered.startsWith(needle)) return 1;
    if (lowered.includes(needle)) return 2;
    return undefined;
  };
  // The derived Package/Module layer is a structure view (causoryn_map_system), never a symbol:
  // a directory called `auth/` must not compete with `class auth` for the name. Asking for its
  // kind explicitly (`kind: "Module"` or `"Package"`) is a direct lookup of the layer, which shows.
  const rawMatches = snapshot.nodes
    .filter((node) => isNameResolvableNode(node) || node.kind === input.kind)
    .map((node) => ({ node, rank: rankOf(node.qualifiedName) }))
    .filter(
      (entry): entry is { node: GraphNode; rank: 0 | 1 | 2 } =>
        entry.rank !== undefined && (input.kind === undefined || entry.node.kind === input.kind),
    )
    .sort((a, b) => {
      const exactA = a.rank === 0 ? 0 : 1;
      const exactB = b.rank === 0 ? 0 : 1;
      if (exactA !== exactB) return exactA - exactB;
      const externalA = a.node.kind === "UnknownExternal" ? 1 : 0;
      const externalB = b.node.kind === "UnknownExternal" ? 1 : 0;
      if (externalA !== externalB) return externalA - externalB;
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.node.qualifiedName !== b.node.qualifiedName) {
        return a.node.qualifiedName < b.node.qualifiedName ? -1 : 1;
      }
      return a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0;
    });

  const realWorkspaceNames = new Set<string>();
  let hasRealWorkspaceMatch = false;
  for (const entry of rawMatches) {
    if (WORKSPACE_DEFINITION_KINDS.has(entry.node.kind)) {
      hasRealWorkspaceMatch = true;
      realWorkspaceNames.add(entry.node.qualifiedName.toLowerCase());
    }
  }
  const matches =
    input.kind === undefined && hasRealWorkspaceMatch
      ? rawMatches.filter(
          (entry) =>
            entry.node.kind !== "UnknownExternal" ||
            !realWorkspaceNames.has(entry.node.qualifiedName.toLowerCase()),
        )
      : rawMatches;

  const exactMatches = matches.filter((entry) => entry.rank === 0);
  const realExactMatches = exactMatches.filter((entry) =>
    WORKSPACE_DEFINITION_KINDS.has(entry.node.kind),
  );
  const disambiguationMatches =
    input.kind === undefined && realExactMatches.length > 0
      ? exactMatches.filter((entry) => entry.node.kind !== "UnknownExternal")
      : exactMatches;
  if (disambiguationMatches.length > 1) {
    throw new CausorynToolError(
      "AMBIGUOUS_SYMBOL",
      `Query "${input.query.trim()}" matched ${String(disambiguationMatches.length)} distinct symbol nodes; narrow with kind/limit or select a candidate symbolId`,
      {
        candidates: disambiguationMatches.map((entry) => {
          const hit = hitOf(entry.node);
          return {
            symbolId: hit.symbolId,
            qualifiedName: hit.qualifiedName,
            kind: hit.kind,
            ...(hit.relativePath === undefined ? {} : { relativePath: hit.relativePath }),
          };
        }),
      },
    );
  }

  const hits = matches.slice(0, limit).map((entry) => hitOf(entry.node));
  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(snapshot),
    warnings: staleWarningOf(read),
    data: {
      query: input.query,
      totalMatches: matches.length,
      returned: hits.length,
      hits,
    },
  });
}
