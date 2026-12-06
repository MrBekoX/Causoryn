/**
 * Node/edge tür kataloğu — TŞ v2.1 §8'in bire bir listesi.
 * Çalışma zamanı setleri, ID üretiminde tür doğrulaması için türetilir.
 */

export const NODE_KINDS = [
  "Workspace",
  "Repository",
  "Project",
  "Module",
  "Package",
  "File",
  "Namespace",
  "Class",
  "Interface",
  "Type",
  "Function",
  "Method",
  "Endpoint",
  "Handler",
  "Event",
  "Topic",
  "Queue",
  "Database",
  "Table",
  "Column",
  "ApiContract",
  "EventContract",
  "SchemaContract",
  "ContractVersion",
  "Test",
  "Config",
  "UnknownExternal",
] as const;

export type NodeKind = (typeof NODE_KINDS)[number];

export const EDGE_KINDS = [
  "CONTAINS",
  "IMPORTS",
  "DECLARES",
  "CALLS",
  "REFERENCES",
  "IMPLEMENTS",
  "INHERITS",
  "INJECTS",
  "ROUTES_TO",
  "READS",
  "WRITES",
  "PUBLISHES",
  "SUBSCRIBES",
  "HANDLES",
  "PRODUCES_CONTRACT",
  "CONSUMES_CONTRACT",
  "VALIDATES",
  "TESTS",
  "DEPENDS_ON",
  "CONFIGURES",
] as const;

export type EdgeKind = (typeof EDGE_KINDS)[number];

export const RESOLUTIONS = ["verified", "heuristic", "unresolved"] as const;

export type Resolution = (typeof RESOLUTIONS)[number];

export const NODE_KIND_SET: ReadonlySet<string> = new Set(NODE_KINDS);

/**
 * The contract node kinds the contract index CREATES (WP7b): an OpenAPI/GraphQL operation, an
 * AsyncAPI channel, a SQL/JSON Schema/Protobuf definition. Contracts are spec-derived data nodes:
 * an operationId or a GraphQL/protobuf type name usually equals a handler or class name in the
 * code, so they are read from the graph by kind and never compete with code symbols in
 * exact-name resolution.
 *
 * `ContractVersion` is in the node catalogue ({@link NODE_KINDS}) but is deliberately NOT listed
 * here: nothing in the repository creates such a node (no analyzer, no index step), so a name
 * tie-break has nothing to rank. The wiki, agent-context and flow lists that include it read the
 * catalogue defensively; they are a separate follow-up, not part of this predicate.
 */
export const INDEXED_CONTRACT_NODE_KINDS = ["ApiContract", "EventContract", "SchemaContract"] as const;

const CONTRACT_NODE_KIND_SET: ReadonlySet<string> = new Set(INDEXED_CONTRACT_NODE_KINDS);

export function isContractNodeKind(kind: string): boolean {
  return CONTRACT_NODE_KIND_SET.has(kind);
}

/**
 * Exact-name tie-break for the nodes of ONE qualifiedName. The order is: workspace definitions
 * (every non-contract, non-placeholder node), then contract nodes, then `UnknownExternal`
 * placeholders. The best non-empty tier that CAN beat a contract wins:
 * - a definition next to a contract: the contract is dropped. The placeholders next to a
 *   definition are NOT dropped here: `preferCodeNodes([Function, ApiContract, UnknownExternal])`
 *   is `[Function, UnknownExternal]`. The callers differ, as they did before the contract index:
 *   `find_symbols` and `resolveSymbolNode` (MCP layer) drop the placeholder next to a workspace
 *   definition themselves, `analyzeImpact` and `traceBusinessFlow` (graph package) do not, so a
 *   definition plus a placeholder of one name stays ambiguous there;
 * - a contract next to only placeholders: the contract is kept, the placeholders are dropped
 *   (a placeholder is "something I could not resolve", a contract is a real declaration);
 * - no contract node at all: the list is returned as it is, so two definitions stay ambiguous.
 *
 * The caller passes the nodes of ONE exact (case-sensitive) qualifiedName; `find_symbols`, which
 * matches names case-insensitively, groups by the exact name for this tie-break (WP7b R3-C2).
 */
export function preferCodeNodes<T extends { readonly kind: string }>(nodes: readonly T[]): T[] {
  const contracts = nodes.filter((node) => isContractNodeKind(node.kind));
  if (contracts.length === 0) return [...nodes];
  const rest = nodes.filter((node) => !isContractNodeKind(node.kind));
  return rest.some((node) => node.kind !== "UnknownExternal") ? rest : contracts;
}

export const EDGE_KIND_SET: ReadonlySet<string> = new Set(EDGE_KINDS);

export const RESOLUTION_SET: ReadonlySet<string> = new Set(RESOLUTIONS);
