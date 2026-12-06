import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import { analyzeImpact } from "./impact.js";
import { CONTAINER_NODE_KINDS } from "./impact-types.js";
import { isEntryName } from "./insights-dead-code-entries.js";
import {
  assertQueryableSnapshot,
  capList,
  cmp,
  languageOf,
  MAX_LISTED_ITEMS,
  nodePath,
  parseInsightOptions,
  simpleName,
  STRUCTURAL_EDGE_KINDS,
} from "./insights-graph-shared.js";
import { languageProfile } from "./insights-language-rules.js";
import { scan } from "./insights-refactor-scan.js";
import {
  buildSnapshotIndex,
  owningNodes,
  resolveTarget,
  targetOf,
} from "./insights-refactor-target.js";
import {
  SafeDeleteOptionsSchema,
  type SafeDeleteOptions,
  type SafeDeleteResult,
} from "./insights-refactor-types.js";

/**
 * Safe-delete preview (D23): would removing the symbol (or file) break something the graph can
 * see? `safe` is only answered when no usage edge points at the removed scope AND none of the
 * known blind spots applies (framework registration, entry names, inherited members, weak
 * language analysis, named imports of the declaring file, name-only candidates). Read-only.
 */

const MAX_SUBTREE_NODES = 5000;
const MAX_SUBTREE_DEPTH = 3;

function buildScope(snapshot: SnapshotGraph, nodeById: ReadonlyMap<string, GraphNode>, root: GraphNode): Set<string> {
  const children = new Map<string, string[]>();
  for (const edge of snapshot.edges) {
    if (!STRUCTURAL_EDGE_KINDS.has(edge.kind)) continue;
    const list = children.get(edge.from);
    if (list === undefined) children.set(edge.from, [edge.to]);
    else list.push(edge.to);
  }
  const scope = new Set<string>([root.id]);
  let frontier: string[] = [root.id];
  for (let depth = 0; depth < MAX_SUBTREE_DEPTH && frontier.length > 0 && scope.size < MAX_SUBTREE_NODES; depth += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const childId of (children.get(id) ?? []).slice().sort(cmp)) {
        const child = nodeById.get(childId);
        if (child === undefined || scope.has(childId) || CONTAINER_NODE_KINDS.has(child.kind)) continue;
        if (scope.size >= MAX_SUBTREE_NODES) break;
        scope.add(childId);
        next.push(childId);
      }
    }
    frontier = next;
  }
  return scope;
}

function impactSummary(snapshot: SnapshotGraph, node: GraphNode): SafeDeleteResult["impact"] {
  const analysis = analyzeImpact(snapshot, { targets: [node.id], maxDepth: 2 });
  return {
    totalAffectedNodes: analysis.summary.totalAffectedNodes,
    truncated: analysis.truncated,
    affected: [...analysis.affectedNodes]
      .sort((a, b) => a.minDepth - b.minDepth || cmp(a.qualifiedName, b.qualifiedName) || cmp(a.nodeId, b.nodeId))
      .slice(0, 10)
      .map((entry) => ({
        qualifiedName: entry.qualifiedName,
        kind: entry.kind,
        minDepth: entry.minDepth,
        certainty: entry.certainty,
        resolution: entry.resolution,
      })),
  };
}

function baseResult(snapshot: SnapshotGraph, maxSites: number): Omit<SafeDeleteResult, "status" | "reasons"> {
  return {
    snapshotId: snapshot.meta.id,
    candidates: [],
    candidateCount: 0,
    verdict: "unsure",
    subtreeNodeCount: 0,
    blockingUsages: [],
    testOnlyUsages: [],
    possibleUsages: [],
    unlocated: [],
    summary: { blocking: 0, testOnly: 0, possible: 0, unlocated: 0 },
    warnings: [],
    truncated: false,
    truncatedBy: [],
    limits: { maxSites, maxListedItems: MAX_LISTED_ITEMS },
  };
}

export function previewSafeDelete(snapshot: SnapshotGraph, rawOptions: SafeDeleteOptions): SafeDeleteResult {
  const options = parseInsightOptions(SafeDeleteOptionsSchema, rawOptions, "previewSafeDelete");
  assertQueryableSnapshot(snapshot, "safe-delete preview");
  const index = buildSnapshotIndex(snapshot);
  const base = baseResult(snapshot, options.maxSites);
  const resolved = resolveTarget(index, options.symbol);
  if (resolved.status === "unresolved-target") {
    return { ...base, status: "unresolved-target", reasons: [`target not resolved: "${options.symbol}" is neither a node id nor an exact qualifiedName`] };
  }
  if (resolved.status === "ambiguous-target") {
    return {
      ...base,
      status: "ambiguous-target",
      candidates: capList(resolved.candidates),
      candidateCount: resolved.candidates.length,
      truncated: resolved.candidates.length > MAX_LISTED_ITEMS,
      truncatedBy: resolved.candidates.length > MAX_LISTED_ITEMS ? ["maxListedItems"] : [],
      reasons: [`ambiguous target: "${options.symbol}" matches ${String(resolved.candidates.length)} nodes; target it by node id`],
    };
  }
  const node = resolved.node;
  const path = nodePath(node);
  const scope = buildScope(snapshot, index.nodeById, node);
  // A symbol's declaring file may be imported by name: that import leaves no edge to the symbol.
  const declaringFile = node.kind === "File" || path === undefined ? undefined : index.fileByPath.get(path);
  const scanned = scan({
    snapshot,
    nodeById: index.nodeById,
    target: node,
    scope,
    includeInternal: false,
    ...(node.kind === "File" ? { scopePath: node.qualifiedName } : {}),
    ...(declaringFile === undefined ? {} : { declaringFileId: declaringFile.id }),
  });
  const blocking = scanned.sites.filter((site) => !site.isTest);
  const testOnly = scanned.sites.filter((site) => site.isTest);
  const blockingUnlocated = scanned.unlocated.filter((entry) => !entry.isTest);
  const importPossible = scanned.possible.filter((site) => site.edgeKind === "IMPORTS").length;
  const nameOnlyPossible = scanned.possible.length - importPossible;

  const reasons: string[] = [];
  const uncertain: string[] = [];
  if (blocking.length > 0) {
    reasons.push(`${String(blocking.length)} blocking usage(s) outside the deleted scope (non-test); they must be removed or redirected first`);
  }
  if (blockingUnlocated.length > 0) {
    uncertain.push(`${String(blockingUnlocated.length)} usage edge(s) have no source span, so they cannot be located`);
  }
  if (nameOnlyPossible > 0) {
    uncertain.push(`${String(nameOnlyPossible)} name-only candidate(s) (unresolved dynamic calls or ambiguous edges) could refer to it`);
  }
  if (scanned.importerPaths.length > 0) {
    uncertain.push(
      `${String(scanned.importerPaths.length)} file(s) import the declaring file: a named import, type annotation or value use of the symbol leaves no edge, so use through those imports cannot be ruled out`,
    );
  }
  if (scanned.registeredInScope) {
    uncertain.push("the symbol is registered with a framework (route, handler, subscription, injection or contract edge): removal changes runtime behaviour that is not a plain call");
  }
  if (isEntryName(simpleName(node.qualifiedName))) {
    uncertain.push("the name is an entry-point convention (main/init/dunder) that the runtime calls implicitly");
  }
  const owners = node.kind === "Method" ? owningNodes(index, node, scanned.targetOwners) : [];
  if (owners.some((owner) => scanned.heritageOutbound.has(owner.id))) {
    uncertain.push("the member belongs to a type with base types or interfaces: it may be an override or interface implementation called through the base");
  }
  if (node.kind !== "File" && languageProfile(languageOf(node)).semanticWeak) {
    uncertain.push("the language analysis has no semantic resolution (lexical or symbol-only analysis, or an unknown language), so a missing edge is weak evidence");
  }
  if (testOnly.length > 0) {
    reasons.push(`${String(testOnly.length)} test usage(s) reference it; update or remove those tests together with the deletion`);
  }
  const verdict: SafeDeleteResult["verdict"] = blocking.length > 0 ? "blocked" : uncertain.length > 0 ? "unsure" : "safe";
  reasons.push(...uncertain);
  if (verdict === "safe") reasons.push("no production usage edge points at the symbol or its members");

  const max = options.maxSites;
  const truncated =
    blocking.length > max || testOnly.length > max || scanned.possible.length > max || scanned.unlocated.length > max;
  const impact = options.includeImpact ? impactSummary(snapshot, node) : undefined;
  return {
    ...base,
    status: "ok",
    target: targetOf(node),
    verdict,
    reasons,
    subtreeNodeCount: scope.size,
    blockingUsages: blocking.slice(0, max),
    testOnlyUsages: testOnly.slice(0, max),
    possibleUsages: scanned.possible.slice(0, max),
    unlocated: scanned.unlocated.slice(0, max),
    ...(impact === undefined ? {} : { impact }),
    summary: {
      blocking: blocking.length,
      testOnly: testOnly.length,
      possible: scanned.possible.length,
      unlocated: scanned.unlocated.length,
    },
    warnings: [
      "usage outside the indexed workspace (consumers of a published package, reflection, string-based wiring) is invisible to the graph",
      ...(path === undefined ? ["the target has no known file location"] : []),
    ],
    truncated,
    truncatedBy: truncated ? ["maxSites"] : [],
  };
}
