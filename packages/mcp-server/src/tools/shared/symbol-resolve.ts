import {
  isNameResolvableNode,
  preferCodeNodes,
  type Evidence,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";
import { z } from "zod";

import { CausorynToolError } from "../../errors.js";
import {
  nodeIdentityRelativePath,
  WORKSPACE_DEFINITION_KINDS,
} from "./service-deps.js";

export interface SymbolHit {
  readonly symbolId: string;
  readonly qualifiedName: string;
  readonly kind: string;
  readonly language?: string;
  readonly relativePath?: string;
}

export const AmbiguityDataSchema = z.strictObject({
  candidates: z.array(
    z.strictObject({
      symbolId: z.string(),
      qualifiedName: z.string(),
      kind: z.string(),
      relativePath: z.string().optional(),
    }),
  ),
});

export const EvidenceSpanSchema = z.strictObject({
  relativePath: z.string(),
  startLine: z.number().int(),
  endLine: z.number().int(),
  sourceHash: z.string(),
});

export const EvidenceChainContextRefSchema = z.strictObject({
  kind: z.enum(["node", "edge", "finding"]),
  id: z.string(),
  label: z.string(),
  location: z
    .strictObject({
      relativePath: z.string(),
      startLine: z.number().int(),
      endLine: z.number().int(),
    })
    .optional(),
});

export const EvidenceRecordSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  span: EvidenceSpanSchema.optional(),
  analyzerId: z.string(),
  analyzerVersion: z.string(),
  rationale: z.string(),
  partial: z.boolean().optional(),
  missingFields: z.array(z.string()).optional(),
  contextRefs: z.array(EvidenceChainContextRefSchema).optional(),
});

export const SymbolContextNodeSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  qualifiedName: z.string(),
  language: z.string().optional(),
  location: z
    .strictObject({
      relativePath: z.string(),
      startLine: z.number().int(),
      endLine: z.number().int(),
    })
    .optional(),
  relativePath: z.string().optional(),
});

export const SymbolContextEdgeSchema = z.strictObject({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.string(),
  resolution: z.string(),
  evidenceIds: z.array(z.string()),
});

export function hitOf(node: GraphNode): SymbolHit {
  const relativePath = nodeIdentityRelativePath(node);
  return {
    symbolId: node.id,
    qualifiedName: node.qualifiedName,
    kind: node.kind,
    ...(node.language === undefined ? {} : { language: node.language }),
    ...(relativePath === undefined ? {} : { relativePath }),
  };
}

/**
 * Resolves a symbol by node ID or exact qualifiedName. Throws SYMBOL_NOT_FOUND
 * on 0 matches and AMBIGUOUS_SYMBOL with disambiguation candidates on >1 matches.
 */
export function resolveSymbolNode(
  snapshot: SnapshotGraph,
  symbolId: string,
): GraphNode {
  const byId = snapshot.nodes.find((node) => node.id === symbolId);
  if (byId !== undefined) return byId;
  // Name lookup never sees the derived Package/Module layer (reachable by node id above).
  const byNameAll = snapshot.nodes.filter(
    (node) => node.qualifiedName === symbolId && isNameResolvableNode(node),
  );
  const hasRealDefinition = byNameAll.some((node) =>
    WORKSPACE_DEFINITION_KINDS.has(node.kind),
  );
  // A contract node (an operationId, a message name) never competes with a code symbol of the same name.
  const byName = preferCodeNodes(
    hasRealDefinition ? byNameAll.filter((node) => node.kind !== "UnknownExternal") : byNameAll,
  );
  if (byName.length === 0) {
    throw new CausorynToolError(
      "SYMBOL_NOT_FOUND",
      `Symbol not found in published snapshot: ${symbolId}; inspect node IDs from causoryn_map_system or causoryn_find_symbols`,
    );
  }
  if (byName.length > 1) {
    throw new CausorynToolError(
      "AMBIGUOUS_SYMBOL",
      `Query "${symbolId}" matched ${String(byName.length)} distinct symbol nodes; select one of the returned candidate symbolIds`,
      {
        candidates: byName.map((node) => {
          const hit = hitOf(node);
          return {
            symbolId: hit.symbolId,
            qualifiedName: hit.qualifiedName,
            kind: hit.kind,
            ...(hit.relativePath === undefined
              ? {}
              : { relativePath: hit.relativePath }),
          };
        }),
      },
    );
  }
  return byName[0] as GraphNode;
}

export function symbolNodeOf(node: GraphNode): z.infer<typeof SymbolContextNodeSchema> {
  const relativePath = nodeIdentityRelativePath(node);
  return {
    id: node.id,
    kind: node.kind,
    qualifiedName: node.qualifiedName,
    ...(node.language === undefined ? {} : { language: node.language }),
    ...(node.location === undefined
      ? {}
      : {
          location: {
            relativePath: node.location.relativePath,
            startLine: node.location.startLine,
            endLine: node.location.endLine,
          },
        }),
    ...(relativePath === undefined ? {} : { relativePath }),
  };
}

export function evidenceRecordOf(item: Evidence): z.infer<typeof EvidenceRecordSchema> {
  return {
    id: item.id,
    kind: item.kind,
    ...(item.span === undefined ? {} : { span: { ...item.span } }),
    analyzerId: item.analyzerId,
    analyzerVersion: item.analyzerVersion,
    rationale: item.rationale,
  };
}
