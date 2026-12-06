import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import {
  assertQueryableSnapshot,
  capList,
  cmp,
  isTestPath,
  languageOf,
  MAX_LISTED_ITEMS,
  nodePath,
  parseInsightOptions,
  simpleName,
  withLastSegment,
  type InsightConfidence,
} from "./insights-graph-shared.js";
import { isValidIdentifier } from "./insights-language-rules.js";
import { compareSites, scan } from "./insights-refactor-scan.js";
import {
  buildSnapshotIndex,
  owningNodes,
  resolveTarget,
  targetOf,
  type SnapshotIndex,
} from "./insights-refactor-target.js";
import {
  RenameOptionsSchema,
  type RefactorSite,
  type RefactorTargetStatus,
  type RefactorTruncation,
  type RenameConflict,
  type RenameFileGroup,
  type RenameOptions,
  type RenamePreviewResult,
} from "./insights-refactor-types.js";

export { previewSafeDelete } from "./insights-refactor-safe-delete.js";
export {
  REFACTOR_LIMIT_CEILINGS,
  RenameOptionsSchema,
  SafeDeleteOptionsSchema,
  type RefactorSite,
  type RefactorTarget,
  type RefactorTargetStatus,
  type RefactorTruncation,
  type RenameConflict,
  type RenameFileGroup,
  type RenameOptions,
  type RenamePreviewResult,
  type SafeDeleteImpactSummary,
  type SafeDeleteOptions,
  type SafeDeleteResult,
  type UnlocatedReference,
} from "./insights-refactor-types.js";

/**
 * Rename preview (D23). Read-only: lists the reference sites (edge evidence spans) a rename
 * would touch. Sites come from a direct scan of incoming usage edges rather than analyzeImpact
 * paths, because impact is capped at 20 paths / 250 nodes (TŞ §20) while a rename needs every
 * site. The preview is always complete; a clash with an existing name only changes `status`.
 */

const RENAMEABLE_KINDS: ReadonlySet<string> = new Set(["Function", "Method", "Class", "Interface", "Type", "Namespace", "Handler"]);

function emptyRenameSummary(): RenamePreviewResult["summary"] {
  return {
    totalSites: 0,
    files: 0,
    testSites: 0,
    possibleSites: 0,
    unlocated: 0,
    conflicts: 0,
    byConfidence: { high: 0, medium: 0, low: 0 },
  };
}

function baseResult(snapshot: SnapshotGraph, newName: string, maxSites: number): Omit<RenamePreviewResult, "status" | "summary" | "warnings"> {
  return {
    snapshotId: snapshot.meta.id,
    newName,
    candidates: [],
    candidateCount: 0,
    conflicts: [],
    files: [],
    possibleSites: [],
    unlocated: [],
    limits: { maxSites, maxListedItems: MAX_LISTED_ITEMS },
    truncated: false,
    truncatedBy: [],
  };
}

function failure(
  base: Omit<RenamePreviewResult, "status" | "summary" | "warnings">,
  status: RefactorTargetStatus,
  warning: string,
  extra: Partial<RenamePreviewResult> = {},
): RenamePreviewResult {
  return { ...base, status, summary: emptyRenameSummary(), warnings: [warning], ...extra };
}

function groupByFile(sites: readonly RefactorSite[]): RenameFileGroup[] {
  const byFile = new Map<string, RefactorSite[]>();
  for (const site of sites) {
    const list = byFile.get(site.relativePath);
    if (list === undefined) byFile.set(site.relativePath, [site]);
    else list.push(site);
  }
  return [...byFile.entries()]
    .sort((a, b) => cmp(a[0], b[0]))
    .map(([relativePath, list]) => ({
      relativePath,
      siteCount: list.length,
      hasTestSites: list.some((site) => site.isTest),
      sites: list,
    }));
}

/** Same-named declarations the rename would collide with: in the declaring file, or in files that import it. */
function findConflicts(
  index: SnapshotIndex,
  node: GraphNode,
  newQualifiedName: string,
  importerPaths: readonly string[],
): RenameConflict[] {
  const path = nodePath(node);
  const importers = new Set(importerPaths);
  const conflicts: RenameConflict[] = [];
  for (const other of index.byQualifiedName.get(newQualifiedName) ?? []) {
    if (other.id === node.id) continue;
    const otherPath = nodePath(other);
    const scope = otherPath === path ? "same-file" : otherPath !== undefined && importers.has(otherPath) ? "importing-file" : undefined;
    if (scope === undefined) continue;
    conflicts.push({
      nodeId: other.id,
      qualifiedName: other.qualifiedName,
      ...(otherPath === undefined ? {} : { relativePath: otherPath }),
      scope,
    });
  }
  return conflicts.sort((a, b) => cmp(a.nodeId, b.nodeId));
}

export function previewRename(snapshot: SnapshotGraph, rawOptions: RenameOptions): RenamePreviewResult {
  const options = parseInsightOptions(RenameOptionsSchema, rawOptions, "previewRename");
  assertQueryableSnapshot(snapshot, "rename preview");
  const base = baseResult(snapshot, options.newName, options.maxSites);
  const index = buildSnapshotIndex(snapshot);
  const resolved = resolveTarget(index, options.symbol);
  if (resolved.status === "unresolved-target") {
    return failure(base, "unresolved-target", `target not resolved: "${options.symbol}" is neither a node id nor an exact qualifiedName`);
  }
  if (resolved.status === "ambiguous-target") {
    return failure(
      base,
      "ambiguous-target",
      `ambiguous target: "${options.symbol}" matches ${String(resolved.candidates.length)} nodes; target it by node id`,
      { candidates: capList(resolved.candidates), candidateCount: resolved.candidates.length },
    );
  }
  const node = resolved.node;
  const target = targetOf(node);
  if (!RENAMEABLE_KINDS.has(node.kind)) {
    return failure(base, "unsupported-kind", `${node.kind} nodes cannot be renamed as a symbol (a file or module move is a different change)`, { target });
  }
  const language = languageOf(node);
  const current = simpleName(node.qualifiedName);
  if (options.newName === current) return failure(base, "invalid-name", "the new name equals the current name", { target });
  if (!isValidIdentifier(language, options.newName)) {
    return failure(
      base,
      "invalid-name",
      `the new name is not a valid ${language ?? "identifier"} identifier (letters, digits and \`_\`${language === "typescript" || language === "javascript" ? ", `$`" : ""}; must not start with a digit or be a reserved word)`,
      { target },
    );
  }
  const newQualifiedName = withLastSegment(node.qualifiedName, options.newName);
  const path = nodePath(node);
  const declaringFile = path === undefined ? undefined : index.fileByPath.get(path);
  const result = scan({
    snapshot,
    nodeById: index.nodeById,
    target: node,
    scope: new Set([node.id]),
    includeInternal: true,
    ...(declaringFile === undefined ? {} : { declaringFileId: declaringFile.id }),
    ...(path === undefined ? {} : { scopePath: path }),
  });
  const conflicts = findConflicts(index, node, newQualifiedName, result.importerPaths);

  const declaration: RefactorSite[] =
    node.location === undefined
      ? []
      : [
          {
            kind: "declaration",
            relativePath: node.location.relativePath,
            startLine: node.location.startLine,
            endLine: node.location.endLine,
            resolution: "declaration",
            confidence: "high",
            isTest: isTestPath(node.location.relativePath),
          },
        ];
  const allSites = [...declaration, ...result.sites].sort(compareSites);
  const files = groupByFile(allSites.slice(0, options.maxSites));
  const byConfidence: Record<InsightConfidence, number> = { high: 0, medium: 0, low: 0 };
  for (const site of allSites) byConfidence[site.confidence] += 1;

  const warnings: string[] = [];
  for (const conflict of conflicts.slice(0, MAX_LISTED_ITEMS)) {
    warnings.push(`conflict: ${conflict.qualifiedName} already exists in ${conflict.relativePath ?? "the same scope"} (${conflict.scope})`);
  }
  const owners = node.kind === "Method" ? owningNodes(index, node, result.targetOwners) : [];
  const dependents = owners.reduce((sum, owner) => sum + (result.heritageInbound.get(owner.id) ?? 0), 0);
  if (dependents > 0) {
    warnings.push(`the owning type has ${String(dependents)} subclass/implementor edge(s); overriding or implementing members are not tracked per member and may need the same rename`);
  }
  if (result.possible.length > 0) {
    warnings.push(`${String(result.possible.length)} name-only or file-level candidate(s) are listed separately and are not proven references`);
  }
  warnings.push("string-based uses (reflection, serialized names, config keys) and code outside the indexed workspace are not visible to the graph");

  const truncatedBy: RefactorTruncation[] = [];
  if (
    allSites.length > options.maxSites ||
    result.possible.length > options.maxSites ||
    result.unlocated.length > options.maxSites
  ) {
    truncatedBy.push("maxSites");
  }
  if (conflicts.length > MAX_LISTED_ITEMS) truncatedBy.push("maxListedItems");
  return {
    ...base,
    status: conflicts.length > 0 ? "conflicting" : "ok",
    target,
    newQualifiedName,
    conflicts: capList(conflicts),
    files,
    possibleSites: result.possible.slice(0, options.maxSites),
    unlocated: result.unlocated.slice(0, options.maxSites),
    summary: {
      totalSites: allSites.length,
      files: files.length,
      testSites: allSites.filter((site) => site.isTest).length,
      possibleSites: result.possible.length,
      unlocated: result.unlocated.length,
      conflicts: conflicts.length,
      byConfidence,
    },
    warnings,
    truncated: truncatedBy.length > 0,
    truncatedBy,
  };
}
