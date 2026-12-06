import { canonicalJson, type GraphEdge, type GraphNode } from "@causoryn/domain";

import {
  byString,
  CONTRACT_NODE_KINDS,
  draft,
  edgesFrom,
  edgesTo,
  emptyDraft,
  evidenceRefsForEdges,
  isSqlSchemaContract,
  nodeDisplayName,
  resolutionLabel,
  sortedNodesOfKind,
  statusForEdges,
  WIKI_CONTRACT_PAGE_LIMIT,
  type WikiBuildContext,
  type WikiSectionDraft,
} from "./projection-context.js";

/**
 * Sections fed by the contract index (WP7b): the Events & Integrations, Data & Schemas and
 * Contracts & Policies pages. Everything derives from the snapshot graph only (contract nodes and
 * PRODUCES_CONTRACT / CONSUMES_CONTRACT edges); a page without such data keeps its `no_data`
 * sections, nothing is invented (TŞ v2.1 §16A.1). Output bounds: contract-derived list rows are
 * capped by `WIKI_CONTRACT_PAGE_LIMIT` (root lists) and `MAX_EDGE_LINES` (producer/consumer rows);
 * the cut part is reported by count. Graphs without contract data render exactly as before.
 */

const MAX_EDGE_LINES = 50;
const CONTRACT_EDGE_KINDS: readonly string[] = ["PRODUCES_CONTRACT", "CONSUMES_CONTRACT"];

interface EdgeEntry {
  readonly edge: GraphEdge;
  readonly line: string;
}

function contractLine(node: GraphNode): string {
  return `- ${node.kind} ${node.qualifiedName}`;
}

function cappedNodeLines(nodes: readonly GraphNode[]): string[] {
  const lines = nodes.slice(0, WIKI_CONTRACT_PAGE_LIMIT).map(contractLine);
  if (nodes.length > WIKI_CONTRACT_PAGE_LIMIT) {
    lines.push(`- ${String(nodes.length - WIKI_CONTRACT_PAGE_LIMIT)} more not shown (limit)`);
  }
  return lines;
}

/* ---------------------------------------------------------------------------
 * Root category lists
 * ------------------------------------------------------------------------- */

export function buildEventsList(ctx: WikiBuildContext): WikiSectionDraft {
  const events = sortedNodesOfKind(ctx.graph, ["Event", "Topic", "Queue"]);
  const eventContracts = sortedNodesOfKind(ctx.graph, ["EventContract"]);
  if (events.length === 0 && eventContracts.length === 0) return emptyDraft("events");
  const lines = [
    ...events.map((node) => `- ${node.kind.toLowerCase()} ${node.qualifiedName}`),
    ...cappedNodeLines(eventContracts),
  ];
  return draft("events", "ok", lines.join("\n"));
}

export function buildSchemasList(ctx: WikiBuildContext): WikiSectionDraft {
  const counts = new Map<string, number>();
  for (const kind of ["Database", "Table", "Column"]) {
    const count = ctx.graph.nodes.filter((node) => node.kind === kind).length;
    if (count > 0) counts.set(kind, count);
  }
  const sqlContracts = sortedNodesOfKind(ctx.graph, ["SchemaContract"]).filter(isSqlSchemaContract);
  if (sqlContracts.length > 0) counts.set("SchemaContract (sql)", sqlContracts.length);
  if (counts.size === 0) return emptyDraft("schemas");
  const lines = [
    ...[...counts.entries()]
      .sort((a, b) => byString(a[0], b[0]))
      .map(([kind, count]) => `- ${kind}: ${String(count)}`),
    ...cappedNodeLines(sqlContracts),
  ];
  return draft("schemas", "ok", lines.join("\n"));
}

export function buildContractsList(ctx: WikiBuildContext): WikiSectionDraft {
  const contracts = sortedNodesOfKind(ctx.graph, CONTRACT_NODE_KINDS);
  if (contracts.length === 0) return emptyDraft("contracts");
  return draft("contracts", "ok", cappedNodeLines(contracts).join("\n"));
}

/* ---------------------------------------------------------------------------
 * Node page sections
 * ------------------------------------------------------------------------- */

/**
 * Legacy edge rows first (unchanged rendering), then the capped contract rows. A contract row that
 * is not `verified` makes the section `partial`: a heuristic match is never shown as verified.
 */
function edgeRowsSection(
  ctx: WikiBuildContext,
  sectionKey: string,
  legacy: readonly EdgeEntry[],
  contract: readonly EdgeEntry[],
): WikiSectionDraft {
  if (legacy.length === 0 && contract.length === 0) return emptyDraft(sectionKey);
  const shown = contract.slice(0, MAX_EDGE_LINES);
  const lines = [...legacy, ...shown].map((entry) => entry.line);
  if (contract.length > shown.length) {
    lines.push(`- ${String(contract.length - shown.length)} more not shown (limit)`);
  }
  const partial =
    statusForEdges(legacy.map((entry) => entry.edge)) === "partial" ||
    shown.some((entry) => entry.edge.resolution !== "verified");
  return draft(
    sectionKey,
    partial ? "partial" : "ok",
    lines.join("\n"),
    evidenceRefsForEdges(
      ctx,
      [...legacy, ...shown].map((entry) => entry.edge),
    ),
  );
}

function contractEntries(
  ctx: WikiBuildContext,
  node: GraphNode,
  kinds: readonly string[],
): EdgeEntry[] {
  return edgesTo(ctx, node.id, kinds).map((edge) => ({
    edge,
    line: `- ${edge.kind} ← ${nodeDisplayName(ctx, edge.from)} ${resolutionLabel(edge.resolution)}`,
  }));
}

export function buildEventPageSections(ctx: WikiBuildContext, node: GraphNode): WikiSectionDraft[] {
  const publishers = edgesFrom(ctx, node.id, ["PUBLISHES"]).map((edge) => ({
    edge,
    line: `- PUBLISHES → ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
  }));
  const subscribers = edgesTo(ctx, node.id, ["SUBSCRIBES"]).map((edge) => ({
    edge,
    line: `- SUBSCRIBES ← ${nodeDisplayName(ctx, edge.from)} ${resolutionLabel(edge.resolution)}`,
  }));
  return [
    edgeRowsSection(ctx, "publishers", publishers, contractEntries(ctx, node, ["PRODUCES_CONTRACT"])),
    edgeRowsSection(ctx, "subscribers", subscribers, contractEntries(ctx, node, ["CONSUMES_CONTRACT"])),
  ];
}

export function buildDataPageSections(ctx: WikiBuildContext, node: GraphNode): WikiSectionDraft[] {
  const access = edgesTo(ctx, node.id, ["READS", "WRITES"])
    .map((edge) => ({
      edge,
      line: `- ${edge.kind} ← ${nodeDisplayName(ctx, edge.from)} ${resolutionLabel(edge.resolution)}`,
    }))
    .sort((a, b) => byString(a.edge.id, b.edge.id));
  return [edgeRowsSection(ctx, "readers-writers", access, contractEntries(ctx, node, CONTRACT_EDGE_KINDS))];
}

export function buildContractPageSections(ctx: WikiBuildContext, node: GraphNode): WikiSectionDraft[] {
  const lines = [`- ${node.kind} ${node.qualifiedName}`];
  if (Object.keys(node.attributes).length > 0) {
    lines.push(`- attributes: ${canonicalJson(node.attributes as never)}`);
  }
  const sections = [draft("definition", "ok", lines.join("\n"))];
  const linked = contractEntries(ctx, node, CONTRACT_EDGE_KINDS);
  if (linked.length > 0) sections.push(edgeRowsSection(ctx, "producers-consumers", [], linked));
  return sections;
}
