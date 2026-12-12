import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import { buildCoverage, createAssessor, type Assessor, type Coverage } from "./insights-dead-code-assess.js";
import {
  isConventionalFile,
  isEntryName,
  resolveEntries,
  type ResolvedEntries,
} from "./insights-dead-code-entries.js";
import { isNextjsFrameworkExport } from "./insights-dead-code-nextjs.js";
import {
  DEAD_CODE_EXCLUSIONS,
  DeadCodeOptionsSchema,
  MAX_DEAD_CODE_EVIDENCE_IDS,
  type DeadCodeCandidate,
  type DeadCodeExclusion,
  type DeadCodeOptions,
  type DeadCodeResult,
  type DeadCodeTruncation,
} from "./insights-dead-code-types.js";
import { collectUsage, type UsageCount, type UsageIndex } from "./insights-dead-code-usage.js";
import {
  assertQueryableSnapshot,
  BoundedSorted,
  capList,
  cmp,
  confidenceRank,
  dedupeSorted,
  isSourcePath,
  isTestPath,
  languageOf,
  MAX_LISTED_ITEMS,
  nodePath,
  parseInsightOptions,
  simpleName,
  SYMBOL_KINDS,
  type InsightConfidence,
} from "./insights-graph-shared.js";
import { parseManifests } from "./insights-manifest-parse.js";

export {
  DEAD_CODE_LIMIT_CEILINGS,
  DeadCodeOptionsSchema,
  type DeadCodeCandidate,
  type DeadCodeExclusion,
  type DeadCodeLanguageCoverage,
  type DeadCodeOptions,
  type DeadCodeResult,
  type DeadCodeTruncation,
} from "./insights-dead-code-types.js";
export type { UnmatchedEntry } from "./insights-dead-code-entries.js";

/**
 * Dead-code candidates (D18). A node is a candidate only when the graph shows ZERO incoming
 * usage edges (any kind in USAGE_EDGE_KINDS, self loops excluded) and it is not an entry point.
 * The answer is graph evidence, never proof: every candidate carries a confidence level and the
 * reasons that cap it. Four phases: collectUsage (one edge pass), buildCoverage, createAssessor
 * (all confidence caps), then this orchestrator walks the nodes and summarizes.
 */

function compareCandidates(a: DeadCodeCandidate, b: DeadCodeCandidate): number {
  return (
    confidenceRank(b.confidence) - confidenceRank(a.confidence) ||
    cmp(a.relativePath ?? "", b.relativePath ?? "") ||
    (a.startLine ?? 0) - (b.startLine ?? 0) ||
    cmp(a.qualifiedName, b.qualifiedName) ||
    cmp(a.nodeId, b.nodeId)
  );
}

interface CandidateSinks {
  readonly candidates: BoundedSorted<DeadCodeCandidate>;
  readonly testOnly: BoundedSorted<DeadCodeCandidate>;
  readonly byConfidence: Record<InsightConfidence, number>;
}

function candidateEvidence(index: UsageIndex, coverage: Coverage, node: GraphNode, counts: UsageCount | undefined): string[] {
  const declared =
    node.kind === "File"
      ? (coverage.symbolsByPath.get(node.qualifiedName) ?? []).flatMap((symbol) => index.declaredEvidence.get(symbol.id) ?? [])
      : (index.declaredEvidence.get(node.id) ?? []);
  const evidence = counts !== undefined && counts.test > 0 ? (index.testEvidence.get(node.id) ?? declared) : declared;
  return dedupeSorted(evidence).slice(0, MAX_DEAD_CODE_EVIDENCE_IDS);
}

const WILDCARD_BUDGET_RATIONALE =
  "wildcard entry matching hit its work or match budget: the public/bin entry-point lists may be incomplete, so TS/JS candidates are capped at medium confidence";

function summarize(
  snapshot: SnapshotGraph,
  options: { readonly maxResults: number },
  sinks: CandidateSinks,
  counters: { evaluatedSymbols: number; evaluatedFiles: number; excluded: Record<DeadCodeExclusion, number> },
  coverage: Coverage,
  entries: ResolvedEntries,
  rationales: readonly string[],
): DeadCodeResult {
  const distinct = dedupeSorted(entries.budgetExceeded ? [...rationales, WILDCARD_BUDGET_RATIONALE] : rationales);
  const truncatedBy: DeadCodeTruncation[] = [];
  if (sinks.candidates.total > options.maxResults || sinks.testOnly.total > options.maxResults) truncatedBy.push("maxResults");
  const listTotals = {
    public: entries.public.size,
    bin: entries.bin.size,
    scripts: entries.scripts.size,
    unmatched: entries.unmatchedTotal,
  };
  if (
    distinct.length > MAX_LISTED_ITEMS ||
    Object.values(listTotals).some((total) => total > MAX_LISTED_ITEMS)
  ) {
    truncatedBy.push("maxListedItems");
  }
  if (entries.budgetExceeded) truncatedBy.push("wildcardBudget");
  return {
    snapshotId: snapshot.meta.id,
    candidates: sinks.candidates.result().slice(0, options.maxResults),
    testOnly: sinks.testOnly.result().slice(0, options.maxResults),
    summary: {
      candidateCount: sinks.candidates.total,
      testOnlyCount: sinks.testOnly.total,
      evaluatedSymbols: counters.evaluatedSymbols,
      evaluatedFiles: counters.evaluatedFiles,
      byConfidence: sinks.byConfidence,
      excluded: counters.excluded,
    },
    coverage: coverage.rows,
    entryPoints: {
      public: capList([...entries.public].sort(cmp)),
      bin: capList([...entries.bin].sort(cmp)),
      scripts: capList([...entries.scripts].sort(cmp)),
      unmatched: capList(entries.unmatched),
      totals: listTotals,
    },
    truncated: truncatedBy.length > 0,
    truncatedBy,
    limits: { maxResults: options.maxResults, maxListedItems: MAX_LISTED_ITEMS },
    rationales: capList(distinct),
    rationaleCount: distinct.length,
  };
}

export function findDeadCode(snapshot: SnapshotGraph, rawOptions?: DeadCodeOptions): DeadCodeResult {
  const options = parseInsightOptions(DeadCodeOptionsSchema, rawOptions, "findDeadCode");
  assertQueryableSnapshot(snapshot, "dead-code analysis");

  const index = collectUsage(snapshot);
  const parsed = parseManifests(options.manifests);
  const sourceFilePaths = new Set<string>();
  for (const path of index.fileByPath.keys()) if (isSourcePath(path)) sourceFilePaths.add(path);
  const entries = resolveEntries(parsed.manifests, sourceFilePaths, options.entryPoints);
  const coverage = buildCoverage(snapshot, index);
  const assess: Assessor = createAssessor({
    index,
    entries,
    coverage,
    hasExplicitEntryPoints: options.entryPoints.length > 0,
  });
  const isPackageEntry = (path: string | undefined): boolean =>
    path !== undefined && (entries.public.has(path) || entries.bin.has(path) || entries.scripts.has(path));

  const sinks: CandidateSinks = {
    candidates: new BoundedSorted(options.maxResults, compareCandidates),
    testOnly: new BoundedSorted(options.maxResults, compareCandidates),
    byConfidence: { high: 0, medium: 0, low: 0 },
  };
  const counters = {
    evaluatedSymbols: 0,
    evaluatedFiles: 0,
    excluded: Object.fromEntries(DEAD_CODE_EXCLUSIONS.map((key) => [key, 0])) as Record<DeadCodeExclusion, number>,
  };

  for (const node of snapshot.nodes) {
    const isFile = node.kind === "File";
    if (!isFile && !SYMBOL_KINDS.has(node.kind)) continue;
    if (isFile ? !options.includeFiles : !options.includeSymbols) continue;
    const path = nodePath(node);
    if (isFile && !isSourcePath(node.qualifiedName)) continue;
    const language = languageOf(node);
    if (language === undefined || !coverage.evaluatedLanguages.has(language)) continue;

    const counts = isFile ? index.fileUsage.get(node.qualifiedName) : index.usage.get(node.id);
    if (counts !== undefined && counts.nonTest > 0) continue;
    if (index.ambiguousTargets.has(node.id)) {
      counters.excluded["dynamic-reference"] += 1;
      continue;
    }
    if (isFile) counters.evaluatedFiles += 1;
    else counters.evaluatedSymbols += 1;

    if (isTestPath(path)) {
      counters.excluded["test-code"] += 1;
      continue;
    }
    if (isFile && isConventionalFile(path ?? "")) {
      counters.excluded["conventional-file"] += 1;
      continue;
    }
    if (isPackageEntry(path)) {
      counters.excluded["package-entry"] += 1;
      continue;
    }
    if (!isFile && isEntryName(simpleName(node.qualifiedName))) {
      counters.excluded["entry-name"] += 1;
      continue;
    }
    if (
      index.registeredNodes.has(node.id) ||
      (path !== undefined && index.registeredPaths.has(path)) ||
      (!isFile && isNextjsFrameworkExport(path, language, node.kind, simpleName(node.qualifiedName)))
    ) {
      counters.excluded["framework-registered"] += 1;
      continue;
    }

    const { confidence, reasons } = assess(node, path, language, isFile);
    if (confidenceRank(confidence) < confidenceRank(options.minConfidence)) continue;
    const onlyTests = counts !== undefined && counts.test > 0;
    const candidate: DeadCodeCandidate = {
      nodeId: node.id,
      kind: node.kind,
      qualifiedName: node.qualifiedName,
      ...(language === undefined ? {} : { language }),
      ...(path === undefined ? {} : { relativePath: path }),
      ...(node.location === undefined ? {} : { startLine: node.location.startLine, endLine: node.location.endLine }),
      confidence,
      reasons: onlyTests ? ["used only from test code; no production usage edge", ...reasons.slice(1)] : reasons,
      testUsageCount: counts?.test ?? 0,
      evidenceIds: candidateEvidence(index, coverage, node, counts),
    };
    if (onlyTests) sinks.testOnly.add(candidate);
    else {
      sinks.candidates.add(candidate);
      sinks.byConfidence[confidence] += 1;
    }
  }

  return summarize(snapshot, options, sinks, counters, coverage, entries, parsed.warnings);
}
