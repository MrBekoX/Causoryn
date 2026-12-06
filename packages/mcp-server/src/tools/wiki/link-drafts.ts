import {
  canonicalJson,
  sha256Hex,
  utf8Encode,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";
import {
  wikiChildPageId,
  type WikiLinkDraft,
  type WikiPageKind,
  type WikiProjection,
} from "@causoryn/wiki";

import { byString } from "./shared.js";

/**
 * Graph-derived wiki link drafts (WP4): structural PARENT_OF links plus
 * DEPENDS_ON / CALLS / IMPLEMENTS links mapped from graph edges. Pure and
 * deterministic: the same graph and projection always give the same drafts.
 */

type DraftLinkKind = "DEPENDS_ON" | "CALLS" | "IMPLEMENTS";

/**
 * Graph edge kind → wiki link kind. File-level IMPORTS edges are dependency
 * facts, so they map to DEPENDS_ON (WP4): the endpoints are rolled up to the
 * nearest ancestor that owns a wiki page, generically for every language.
 */
const EDGE_TO_LINK_KIND: ReadonlyMap<string, DraftLinkKind> = new Map([
  ["DEPENDS_ON", "DEPENDS_ON"],
  ["IMPORTS", "DEPENDS_ON"],
  ["CALLS", "CALLS"],
  ["IMPLEMENTS", "IMPLEMENTS"],
]);

/** Node kind → the page kind that represents it (mirrors the projection's child pages). */
const NODE_PAGE_KIND: ReadonlyMap<string, WikiPageKind> = new Map([
  ["Module", "module"],
  ["Class", "component"],
  ["Interface", "component"],
  ["Type", "component"],
  ["Function", "symbol"],
  ["Method", "symbol"],
  ["Handler", "symbol"],
  ["Endpoint", "api"],
  ["Event", "event"],
  ["Topic", "event"],
  ["Queue", "event"],
  ["Table", "data"],
  ["ApiContract", "contract"],
  ["EventContract", "contract"],
  ["SchemaContract", "contract"],
  ["ContractVersion", "contract"],
]);

/** CONTAINS ancestors climbed to find an endpoint's page (bounded). */
const ROLLUP_DEPTH = 8;
/** Evidence references kept on one collapsed link (bounded, deterministic). */
const LINK_EVIDENCE_LIMIT = 20;

const RESOLUTION_RANK: Readonly<Record<string, number>> = {
  unresolved: 0,
  heuristic: 1,
  verified: 2,
};

export function wikiLinkId(kind: string, fromPageId: string, toRef: string): string {
  return `wikilink:${sha256Hex(utf8Encode(canonicalJson([kind, fromPageId, toRef])))}`;
}

interface EvidenceRefDraft {
  evidenceId: string;
  relativePath: string;
  startLine: number;
  endLine: number;
  sourceHash: string;
}

interface CollapsedLink {
  readonly kind: DraftLinkKind;
  readonly fromPageId: string;
  readonly toPageId: string;
  /**
   * Weakest resolution among the edges that name BOTH pages directly (or via
   * a CONTAINS ancestor). `undefined` when every contribution is a file-level
   * inference, which is always presented as heuristic.
   */
  directResolution: GraphEdge["resolution"] | undefined;
  readonly refs: Map<string, EvidenceRefDraft>;
}

/** The page standing for one edge endpoint, and how it was found. */
interface PageTarget {
  readonly pageId: string | undefined;
  /** True when the page is the single declaration of a page-less `File` (an inference). */
  readonly inferred: boolean;
  /** True when a `File` endpoint could not be attributed to exactly one page. */
  readonly unattributed: boolean;
}

const NO_PAGE: PageTarget = { pageId: undefined, inferred: false, unattributed: false };
const UNATTRIBUTED: PageTarget = { pageId: undefined, inferred: false, unattributed: true };

/**
 * Page that represents `nodeId`: its own, else the nearest CONTAINS
 * ancestor's (a `Module` page counts). A `File` endpoint with no page-owning
 * ancestor (no indexer emits `Module` nodes today, so this is the usual case)
 * is attributed ONLY when it directly contains exactly one declaration page:
 * then the file-level edge is that declaration's, labelled heuristic. A file
 * with zero or several declaration pages is `unattributed`: linking one of
 * them (or all of them) would be a guess, so no link is made and the edge is
 * counted and reported instead.
 */
function pageResolver(
  graph: SnapshotGraph,
  projection: WikiProjection,
): (nodeId: string) => PageTarget {
  const pageIds = new Set(projection.pages.map((page) => page.id));
  const nodesById = new Map<string, GraphNode>(graph.nodes.map((node) => [node.id, node]));
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  const contains = graph.edges
    .filter((edge) => edge.kind === "CONTAINS")
    .sort((a, b) => byString(a.id, b.id));
  for (const edge of contains) {
    // A file hangs from its Module and, as before, from the Workspace root. The root never owns a
    // page, so it is not a roll-up parent: otherwise the edge id order would decide whether a
    // file climbs to its Module page or stops at the root.
    if (!parentOf.has(edge.to) && nodesById.get(edge.from)?.kind !== "Workspace") {
      parentOf.set(edge.to, edge.from);
    }
    const children = childrenOf.get(edge.from) ?? [];
    children.push(edge.to);
    childrenOf.set(edge.from, children);
  }
  const ownPage = (node: GraphNode): string | undefined => {
    const kind = NODE_PAGE_KIND.get(node.kind);
    if (kind === undefined) return undefined;
    const pageId = wikiChildPageId(graph.meta.workspaceId, kind, node.id);
    return pageIds.has(pageId) ? pageId : undefined;
  };
  return (nodeId) => {
    const start = nodesById.get(nodeId);
    if (start === undefined) return NO_PAGE;
    let current: GraphNode | undefined = start;
    for (let depth = 0; depth <= ROLLUP_DEPTH && current !== undefined; depth += 1) {
      const pageId = ownPage(current);
      if (pageId !== undefined) return { pageId, inferred: false, unattributed: false };
      const parentId = parentOf.get(current.id);
      current = parentId === undefined ? undefined : nodesById.get(parentId);
    }
    if (start.kind !== "File") return NO_PAGE;
    const declared = (childrenOf.get(start.id) ?? [])
      .map((childId) => nodesById.get(childId))
      .filter((child): child is GraphNode => child !== undefined)
      .map(ownPage)
      .filter((pageId): pageId is string => pageId !== undefined);
    const [only] = declared;
    return declared.length === 1 && only !== undefined
      ? { pageId: only, inferred: true, unattributed: false }
      : UNATTRIBUTED;
  };
}

function evidenceRefsOf(
  edge: GraphEdge,
  evidenceById: ReadonlyMap<string, Evidence>,
): EvidenceRefDraft[] {
  const refs: EvidenceRefDraft[] = [];
  for (const evidenceId of edge.evidenceIds) {
    const evidence = evidenceById.get(evidenceId);
    if (evidence?.span === undefined) continue;
    refs.push({
      evidenceId: evidence.id,
      relativePath: evidence.span.relativePath,
      startLine: evidence.span.startLine,
      endLine: evidence.span.endLine,
      sourceHash: evidence.span.sourceHash,
    });
  }
  return refs;
}

function unattributedNote(count: number): string {
  return `${String(count)} file-level import${count === 1 ? "" : "s"} not attributed to a page: the importing or imported file declares zero or several pages, so linking one of them would be a guess; the graph edges themselves are unchanged`;
}

/**
 * Structural PARENT_OF links plus graph-derived links. Edges are mapped
 * through the table above, endpoints are resolved to pages by node id (with a
 * bounded CONTAINS roll-up; a page-less `File` endpoint is attributed only
 * when it declares exactly one page, and that link is always heuristic),
 * parallel edges collapse into one link whose resolution is the WEAKEST of the
 * edges that name both pages directly and whose evidence is the bounded union,
 * and self-links are dropped. A verified link without span-backed evidence is
 * downgraded to heuristic with a warning, never shown as verified. Edges that
 * touch a file that cannot be attributed are counted in one warning.
 */
export function buildLinkDrafts(
  graph: SnapshotGraph,
  projection: WikiProjection,
  warnings: string[],
): readonly WikiLinkDraft[] {
  const drafts: WikiLinkDraft[] = [];
  for (const page of projection.pages) {
    if (page.parentId === null) continue;
    drafts.push({
      id: wikiLinkId("PARENT_OF", page.parentId, page.id),
      fromPageId: page.parentId,
      toRef: page.id,
      kind: "PARENT_OF",
      resolution: "heuristic",
      evidenceRefs: [],
    });
  }

  const resolvePage = pageResolver(graph, projection);
  const evidenceById = new Map<string, Evidence>(graph.evidence.map((item) => [item.id, item]));
  const edges = [...graph.edges].sort((a, b) => byString(a.id, b.id));
  const collapsed = new Map<string, CollapsedLink>();
  let unattributedEdges = 0;
  for (const edge of edges) {
    const kind = EDGE_TO_LINK_KIND.get(edge.kind);
    if (kind === undefined) continue;
    const from = resolvePage(edge.from);
    const to = resolvePage(edge.to);
    if (from.unattributed || to.unattributed) {
      unattributedEdges += 1;
      continue;
    }
    if (from.pageId === undefined || to.pageId === undefined || from.pageId === to.pageId) continue;
    const inferred = from.inferred || to.inferred;
    const key = canonicalJson([kind, from.pageId, to.pageId]);
    let link = collapsed.get(key);
    if (link === undefined) {
      link = {
        kind,
        fromPageId: from.pageId,
        toPageId: to.pageId,
        directResolution: undefined,
        refs: new Map(),
      };
      collapsed.set(key, link);
    }
    if (!inferred) {
      const weakest = link.directResolution;
      if (weakest === undefined || (RESOLUTION_RANK[edge.resolution] ?? 0) < (RESOLUTION_RANK[weakest] ?? 0)) {
        link.directResolution = edge.resolution;
      }
    }
    for (const ref of evidenceRefsOf(edge, evidenceById)) {
      if (!link.refs.has(ref.evidenceId)) link.refs.set(ref.evidenceId, ref);
    }
  }
  if (unattributedEdges > 0) warnings.push(unattributedNote(unattributedEdges));

  const titleOf = new Map(projection.pages.map((page) => [page.id, page.title]));
  for (const link of collapsed.values()) {
    const refs = [...link.refs.values()]
      .sort((a, b) => byString(a.evidenceId, b.evidenceId))
      .slice(0, LINK_EVIDENCE_LIMIT);
    let resolution: GraphEdge["resolution"] = link.directResolution ?? "heuristic";
    if (resolution === "verified" && refs.length === 0) {
      resolution = "heuristic";
      warnings.push(
        `Wiki link ${link.kind} (${titleOf.get(link.fromPageId) ?? link.fromPageId} → ${titleOf.get(link.toPageId) ?? link.toPageId}): the verified edge has no span-backed evidence, so the link was downgraded to heuristic (it is not presented as verified)`,
      );
    }
    drafts.push({
      id: wikiLinkId(link.kind, link.fromPageId, link.toPageId),
      fromPageId: link.fromPageId,
      toRef: link.toPageId,
      kind: link.kind,
      resolution,
      evidenceRefs: refs,
    });
  }

  drafts.sort((a, b) => byString(a.id, b.id));
  const seen = new Set<string>();
  return drafts.filter((draft) => {
    if (seen.has(draft.id)) return false;
    seen.add(draft.id);
    return true;
  });
}
