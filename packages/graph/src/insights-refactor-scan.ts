import type { Evidence, GraphNode, SnapshotGraph } from "@causoryn/domain";

import { CONTAINER_NODE_KINDS } from "./impact-types.js";
import {
  cmp,
  confidenceFromResolution,
  isTestPath,
  lastIdentifier,
  nodePath,
  REGISTRATION_KINDS,
  simpleName,
  STRUCTURAL_EDGE_KINDS,
  USAGE_EDGE_KINDS,
  type InsightConfidence,
} from "./insights-graph-shared.js";
import type { RefactorSite, UnlocatedReference } from "./insights-refactor-types.js";

/**
 * Single linear scan of incoming usage edges for the rename / safe-delete previews. It collects
 * EVERYTHING and sorts afterwards: no first-seen cap, so which sites survive a `maxSites` cut
 * never depends on the order of the edge array.
 */

export function compareSites(a: RefactorSite, b: RefactorSite): number {
  return (
    cmp(a.relativePath, b.relativePath) ||
    a.startLine - b.startLine ||
    a.endLine - b.endLine ||
    cmp(a.kind, b.kind) ||
    cmp(a.edgeKind ?? "", b.edgeKind ?? "") ||
    cmp(a.fromQualifiedName ?? "", b.fromQualifiedName ?? "") ||
    cmp(a.edgeId ?? "", b.edgeId ?? "") ||
    cmp(a.evidenceId ?? "", b.evidenceId ?? "")
  );
}

function siteKey(site: RefactorSite): string {
  return `${site.relativePath}:${String(site.startLine)}:${site.edgeId ?? ""}:${site.evidenceId ?? ""}`;
}

export interface ScanInput {
  readonly snapshot: SnapshotGraph;
  readonly nodeById: ReadonlyMap<string, GraphNode>;
  readonly target: GraphNode;
  /** Target plus everything removed with it (safe-delete), or just the target (rename). */
  readonly scope: ReadonlySet<string>;
  /** rename keeps recursion / in-scope usage; safe-delete drops it. */
  readonly includeInternal: boolean;
  /** File-level imports of the declaring file become low-confidence candidates (named imports leave no edge). */
  readonly declaringFileId?: string;
  readonly scopePath?: string;
}

export interface ScanOutput {
  readonly sites: RefactorSite[];
  readonly possible: RefactorSite[];
  readonly unlocated: UnlocatedReference[];
  readonly heritageInbound: Map<string, number>;
  readonly heritageOutbound: Set<string>;
  readonly registeredInScope: boolean;
  /** Non-container nodes that structurally contain the target (its owning type, usually one). */
  readonly targetOwners: readonly GraphNode[];
  /** Files that import the declaring file (paths); empty without `declaringFileId`. */
  readonly importerPaths: readonly string[];
}

export function scan(input: ScanInput): ScanOutput {
  const { snapshot, nodeById, target, scope } = input;
  const evidenceById = new Map<string, Evidence>();
  for (const evidence of snapshot.evidence) evidenceById.set(evidence.id, evidence);
  const names = new Set<string>();
  for (const id of scope) {
    const node = nodeById.get(id);
    if (node !== undefined) names.add(simpleName(node.qualifiedName));
  }
  const sites: RefactorSite[] = [];
  const possibleRaw: RefactorSite[] = [];
  const unlocated: UnlocatedReference[] = [];
  const heritageInbound = new Map<string, number>();
  const heritageOutbound = new Set<string>();
  const targetOwners = new Map<string, GraphNode>();
  const importerPaths = new Set<string>();
  let registeredInScope = false;

  for (const edge of snapshot.edges) {
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (STRUCTURAL_EDGE_KINDS.has(edge.kind)) {
      if (to.id === target.id && !CONTAINER_NODE_KINDS.has(from.kind)) targetOwners.set(from.id, from);
      continue;
    }
    if (edge.kind === "INHERITS" || edge.kind === "IMPLEMENTS") {
      heritageInbound.set(to.id, (heritageInbound.get(to.id) ?? 0) + 1);
      heritageOutbound.add(from.id);
    }
    if (REGISTRATION_KINDS.has(edge.kind) && scope.has(from.id)) registeredInScope = true;
    if (!USAGE_EDGE_KINDS.has(edge.kind) && edge.kind !== "TESTS") continue;

    const located: RefactorSite[] = [];
    const makeSite = (kind: RefactorSite["kind"], evidence: Evidence, confidence: InsightConfidence, reason?: string): void => {
      const span = evidence.span;
      if (span === undefined) return;
      located.push({
        kind,
        relativePath: span.relativePath,
        startLine: span.startLine,
        endLine: span.endLine,
        edgeKind: edge.kind,
        edgeId: edge.id,
        fromNodeId: from.id,
        fromQualifiedName: from.qualifiedName,
        resolution: edge.resolution,
        confidence,
        isTest: from.kind === "Test" || edge.kind === "TESTS" || isTestPath(span.relativePath),
        evidenceId: evidence.id,
        ...(to.id !== target.id && scope.has(to.id) ? { viaMember: to.qualifiedName } : {}),
        ...(reason === undefined ? {} : { reason }),
      });
    };
    const evidenceList = edge.evidenceIds.map((id) => evidenceById.get(id)).filter((e): e is Evidence => e !== undefined);

    if (scope.has(to.id)) {
      const internal = scope.has(from.id) || (input.scopePath !== undefined && nodePath(from) === input.scopePath);
      if (internal && !input.includeInternal) continue;
      for (const evidence of evidenceList) makeSite("reference", evidence, confidenceFromResolution(edge.resolution));
      if (located.length === 0) {
        unlocated.push({
          edgeId: edge.id,
          edgeKind: edge.kind,
          fromQualifiedName: from.qualifiedName,
          resolution: edge.resolution,
          isTest: from.kind === "Test" || edge.kind === "TESTS" || isTestPath(nodePath(from)),
          reason: "the edge carries no source span, so the line to edit is unknown",
        });
      } else sites.push(...located);
      continue;
    }

    const candidates = edge.ambiguity?.candidates ?? [];
    if (candidates.some((candidate) => scope.has(candidate) || candidate === target.qualifiedName)) {
      for (const evidence of evidenceList) {
        makeSite("possible", evidence, "medium", "a heuristic edge lists the symbol as one of several candidate targets");
      }
    } else if (
      to.kind === "UnknownExternal" &&
      edge.resolution === "unresolved" &&
      edge.kind === "CALLS" &&
      names.has(lastIdentifier(to.qualifiedName))
    ) {
      for (const evidence of evidenceList) {
        makeSite("possible", evidence, "low", `an unresolved call '${to.qualifiedName}' matches the name only; it is not proven to refer to the symbol`);
      }
    } else if (
      input.declaringFileId !== undefined &&
      edge.kind === "IMPORTS" &&
      to.id === input.declaringFileId &&
      nodePath(from) !== input.scopePath
    ) {
      const importer = nodePath(from);
      if (importer !== undefined) importerPaths.add(importer);
      for (const evidence of evidenceList) {
        makeSite("possible", evidence, "low", "file-level import of the declaring file: a named import or re-export of the symbol may need an edit");
      }
    }
    possibleRaw.push(...located);
  }
  sites.sort(compareSites);
  possibleRaw.sort(compareSites);
  const possible: RefactorSite[] = [];
  let previousKey: string | undefined;
  for (const site of possibleRaw) {
    const key = siteKey(site);
    if (key === previousKey) continue;
    previousKey = key;
    possible.push(site);
  }
  unlocated.sort((a, b) => cmp(a.edgeId, b.edgeId));
  return {
    sites,
    possible,
    unlocated,
    heritageInbound,
    heritageOutbound,
    registeredInScope,
    targetOwners: [...targetOwners.values()].sort((a, b) => cmp(a.id, b.id)),
    importerPaths: [...importerPaths].sort(cmp),
  };
}
