import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import { createSnapshotFileIndex } from "./coverage-paths.js";
import type { CoverageReport, CoverageTestHits } from "./coverage-types.js";
import { cmp } from "./test-plan-signals.js";
import { mapReportFiles, memoised, type ReportMapping } from "./test-plan-coverage-mapping.js";
import {
  bestOf,
  lowerBound,
  sourceOf,
  spanOf,
  statsOf,
  testIndexOf,
  testsInWindow,
  windowOf,
  type EntryStats,
  type MappedFile,
  type SpanLines,
  type TestLineIndex,
} from "./test-plan-coverage-spans.js";
import { createTestNameResolver, type TestNameResolver } from "./test-plan-test-names.js";
import {
  MAX_ATTRIBUTION_STEPS,
  MAX_UNMAPPED_LISTED,
  type TestPlanCoverageSection,
  type TestPlanCoverageSource,
  type TestPlanObservedCandidate,
  type TestPlanSuiteCoveredSymbol,
} from "./test-plan-types.js";

/**
 * Coverage-report signals of the test plan (WP8 / D21). A coverage report is a runtime
 * observation made by someone else at some earlier time: it is mapped onto the changed
 * nodes' source spans and reported as `observed` (heuristic, no evidence ids, freshness not
 * verified). Test identities come from graph nodes only; coverage without an identifiable
 * test is reported as "covered by the suite (test unknown)".
 *
 * Cost: changed nodes are processed in id order and a node only meets the tests that reach its
 * span (a per-file line index). Per-pair state exists only for the candidates that are kept
 * (`maxCandidates`, at most one more is looked for to tell whether the list was truncated), and
 * all attribution work is capped by `MAX_ATTRIBUTION_STEPS`.
 */

export type SymbolCoverageState = "covered" | "uncovered" | "unknown";

/** Per changed node: what the supplied reports say about its lines. */
export interface SymbolCoverageStatus {
  readonly state: SymbolCoverageState;
  readonly executableLines: number;
  readonly coveredLines: number;
  readonly source?: TestPlanCoverageSource;
}

/** Structural work counters (tests prove the cost bounds with them instead of timers). */
export interface CoverageWork {
  /** Coverage-index entries visited by per-test attribution (never above the budget). */
  readonly indexEntriesVisited: number;
  /** Changed symbols whose per-test attribution was skipped because the budget ran out. */
  readonly attributionSkippedNodes: number;
}

export interface CoverageDerivation {
  readonly section: TestPlanCoverageSection;
  /** `${changedNodeId}\u0000${testNodeId}` pairs that have a kept observed candidate. */
  readonly observedPairs: ReadonlySet<string>;
  readonly status: ReadonlyMap<string, SymbolCoverageStatus>;
  /** Node ids that gained a signal from coverage (an observed candidate or suite coverage). */
  readonly signalledNodeIds: ReadonlySet<string>;
  readonly rationales: readonly string[];
  /** The observed list was cut by maxCandidates. */
  readonly truncated: boolean;
  readonly work: CoverageWork;
}

export interface DeriveCoverageOptions {
  /** Attribution work budget (default `MAX_ATTRIBUTION_STEPS`); lower values are for tests. */
  readonly maxAttributionSteps?: number;
}

function describeSource(source: TestPlanCoverageSource): string {
  return `${source.format} coverage report #${String(source.reportIndex)}`;
}

// ---------------------------------------------------------------------------------------
// Stage 2: changed nodes -> line statistics
// ---------------------------------------------------------------------------------------

interface NodeCoverage {
  readonly node: GraphNode;
  readonly span: SpanLines | undefined;
  readonly entries: readonly EntryStats[];
  readonly best: EntryStats | undefined;
}

/** Line statistics per changed node (in the given order) and the status the missing-coverage list reads. */
function summariseNodes(
  nodes: readonly GraphNode[],
  byPath: ReadonlyMap<string, readonly MappedFile[]>,
): { readonly coverages: readonly NodeCoverage[]; readonly status: ReadonlyMap<string, SymbolCoverageStatus> } {
  const coverages: NodeCoverage[] = [];
  const status = new Map<string, SymbolCoverageStatus>();
  for (const node of nodes) {
    const span = spanOf(node);
    const entries = span === undefined ? [] : (byPath.get(span.path) ?? []).map((mapped) => statsOf(mapped, span));
    const best = bestOf(entries);
    coverages.push({ node, span, entries, best });
    if (span === undefined || best === undefined) {
      status.set(node.id, { state: "unknown", executableLines: 0, coveredLines: 0 });
    } else {
      status.set(node.id, {
        state: entries.some((entry) => entry.covered > 0) ? "covered" : "uncovered",
        executableLines: best.executable,
        coveredLines: best.covered,
        source: sourceOf(best),
      });
    }
  }
  return { coverages, status };
}

// ---------------------------------------------------------------------------------------
// Stage 3: per-test attribution (bounded)
// ---------------------------------------------------------------------------------------

interface Contribution {
  readonly entry: EntryStats;
  readonly test: CoverageTestHits;
}

/** A kept (changed node, test node) pair; the candidate text is built from it later. */
interface ObservedDraft {
  readonly node: GraphNode;
  readonly target: GraphNode;
  readonly observedTestName: string;
  readonly coveredLines: number;
  readonly executableLines: number;
  readonly best: EntryStats;
}

interface Attribution {
  readonly drafts: ObservedDraft[];
  truncated: boolean;
  /** Nodes with at least one resolvable test (kept or not). */
  readonly nodesWithPairs: Set<string>;
  /** Nodes some reaching test of which matches no test node. */
  readonly unmappedNodes: Set<string>;
  readonly unmappedNames: Set<string>;
  /** Nodes whose attribution did not fit the work budget. */
  readonly skipped: Set<string>;
  steps: number;
}

interface Window {
  readonly entry: EntryStats;
  readonly index: TestLineIndex;
  readonly from: number;
  readonly to: number;
}

/** Windows of per-test index entries inside the node's span, one per mapped file that has tests. */
function windowsOf(coverage: NodeCoverage): Window[] {
  const span = coverage.span as SpanLines;
  const windows: Window[] = [];
  for (const entry of coverage.entries) {
    const index = testIndexOf(entry.mapped);
    if (index === undefined) continue;
    const { from, to } = windowOf(index, span.first, span.last);
    if (to > from) windows.push({ entry, index, from, to });
  }
  return windows;
}

/** One kept pair: lines reached (union over the names mapped to the test), best entry, first name. */
function draftOf(coverage: NodeCoverage, target: GraphNode, contributions: readonly Contribution[]): ObservedDraft {
  const span = coverage.span as SpanLines;
  const lines = new Set<number>();
  const names = new Set<string>();
  let best = (contributions[0] as Contribution).entry;
  for (const { entry, test } of contributions) {
    if (entry.executable > 0 && entry.covered > best.covered) best = entry;
    const reached = test.coveredLines;
    for (let i = lowerBound(reached, span.first); i < reached.length && (reached[i] as number) <= span.last; i += 1) {
      lines.add(reached[i] as number);
    }
    names.add(test.test);
  }
  return {
    node: coverage.node,
    target,
    observedTestName: [...names].sort(cmp)[0] as string,
    coveredLines: lines.size,
    executableLines: best.executable,
    best,
  };
}

/** Resolves the tests that reach one node and keeps drafts while capacity is left. */
function scanNode(
  coverage: NodeCoverage,
  windows: readonly Window[],
  resolver: TestNameResolver,
  maxCandidates: number,
  out: Attribution,
): void {
  const full = out.drafts.length >= maxCandidates;
  const groups = new Map<string, { readonly target: GraphNode; readonly parts: Contribution[] }>();
  let anyPair = false;
  for (const window of windows) {
    for (const testIndex of testsInWindow(window.index, window.from, window.to)) {
      const test = window.entry.mapped.file.tests[testIndex] as CoverageTestHits;
      const targets = resolver.resolve(test.test);
      if (targets.length === 0) {
        out.unmappedNames.add(test.test);
        out.unmappedNodes.add(coverage.node.id);
        continue;
      }
      for (const target of targets) {
        if (target.id === coverage.node.id) continue;
        anyPair = true;
        if (full) continue;
        let group = groups.get(target.id);
        if (group === undefined) {
          group = { target, parts: [] };
          groups.set(target.id, group);
        }
        group.parts.push({ entry: window.entry, test });
      }
    }
  }
  if (!anyPair) return;
  out.nodesWithPairs.add(coverage.node.id);
  if (full) {
    out.truncated = true;
    return;
  }
  for (const id of [...groups.keys()].sort(cmp)) {
    if (out.drafts.length >= maxCandidates) {
      out.truncated = true;
      return;
    }
    const group = groups.get(id) as { readonly target: GraphNode; readonly parts: Contribution[] };
    out.drafts.push(draftOf(coverage, group.target, group.parts));
  }
}

/**
 * Nodes are visited in id order, so the drafts come out in the final candidate order
 * (changed node id, then test node id). A node whose window does not fit the remaining work
 * budget is skipped as a whole (it keeps its coverage status).
 */
function attributeTests(
  coverages: readonly NodeCoverage[],
  resolver: TestNameResolver,
  maxCandidates: number,
  maxSteps: number,
): Attribution {
  const out: Attribution = {
    drafts: [],
    truncated: false,
    nodesWithPairs: new Set(),
    unmappedNodes: new Set(),
    unmappedNames: new Set(),
    skipped: new Set(),
    steps: 0,
  };
  for (const coverage of coverages) {
    if (coverage.span === undefined || coverage.best === undefined) continue;
    const windows = windowsOf(coverage);
    let need = 0;
    for (const window of windows) need += window.to - window.from;
    if (need === 0) continue;
    if (out.steps + need > maxSteps) {
      out.skipped.add(coverage.node.id);
      continue;
    }
    out.steps += need;
    scanNode(coverage, windows, resolver, maxCandidates, out);
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Stage 4: section text
// ---------------------------------------------------------------------------------------

function observedCandidatesOf(drafts: readonly ObservedDraft[]): TestPlanObservedCandidate[] {
  return drafts.map((draft, index) => {
    const source = sourceOf(draft.best);
    const { node, target } = draft;
    return {
      candidateId: `testplan:observed:${String(index + 1).padStart(4, "0")}`,
      testNodeId: target.id,
      testQualifiedName: target.qualifiedName,
      testKind: target.kind,
      changedNodeId: node.id,
      changedQualifiedName: node.qualifiedName,
      matchLevel: "observed" as const,
      resolution: "heuristic" as const,
      observedTestName: draft.observedTestName,
      coveredLines: draft.coveredLines,
      executableLines: draft.executableLines,
      source,
      evidenceIds: [],
      reason: `observed: test "${target.qualifiedName}" (reported as "${draft.observedTestName}" in ${describeSource(source)}) reached ${String(draft.coveredLines)} of ${String(draft.executableLines)} executable lines of changed "${node.qualifiedName}" in ${source.file} (runtime observation from an external report; report freshness against the current source is not verified; heuristic, not a statement about test results)`,
    };
  });
}

/**
 * Covered symbols without an identifiable test. Symbols whose attribution was skipped by the
 * work budget are listed too (their tests were not looked at, so the test stays unknown).
 */
function suiteCoveredOf(
  coverages: readonly NodeCoverage[],
  status: ReadonlyMap<string, SymbolCoverageStatus>,
  attribution: Attribution,
): TestPlanSuiteCoveredSymbol[] {
  const covered: TestPlanSuiteCoveredSymbol[] = [];
  for (const { node, best } of coverages) {
    const state = status.get(node.id);
    if (state === undefined || state.state !== "covered" || best === undefined) continue;
    if (attribution.nodesWithPairs.has(node.id)) continue;
    const source = sourceOf(best);
    const skipped = attribution.skipped.has(node.id);
    const unmapped = !skipped && attribution.unmappedNodes.has(node.id);
    covered.push({
      nodeId: node.id,
      kind: node.kind,
      qualifiedName: node.qualifiedName,
      testIdentity: unmapped ? "unmapped" : "unknown",
      coveredLines: state.coveredLines,
      executableLines: state.executableLines,
      source,
      reason: `covered by the suite (test unknown): ${String(state.coveredLines)} of ${String(state.executableLines)} executable lines of changed "${node.qualifiedName}" were reached according to ${describeSource(source)}; ${
        skipped
          ? "per-test attribution was skipped for this symbol because the attribution work budget was exceeded"
          : unmapped
            ? "the report names tests that match no test node in the snapshot (see coverage.unmappedTests)"
            : "the report does not identify which test reached them"
      } (runtime observation from an external report; report freshness against the current source is not verified)`,
    });
  }
  return covered;
}

function rationalesOf(
  mapping: ReportMapping,
  attribution: Attribution,
  maxCandidates: number,
  maxSteps: number,
): string[] {
  const rationales: string[] = [];
  for (const summary of mapping.summaries) {
    if (summary.testIdentity === "none" && summary.mappedFiles > 0) {
      rationales.push(
        `coverage report #${String(summary.index)} (${summary.format}) records no test identity: covered symbols are reported as covered by the suite (test unknown)`,
      );
    }
  }
  rationales.push(...mapping.diagnostics);
  if (attribution.truncated) {
    rationales.push(
      `observed candidates truncated by maxCandidates (${String(maxCandidates)}); more tests were observed than listed`,
    );
  }
  if (attribution.skipped.size > 0) {
    rationales.push(
      `per-test attribution skipped for ${String(attribution.skipped.size)} changed symbol(s): the attribution work budget (${String(maxSteps)} coverage-index entries) was exceeded; their coverage status is still reported (narrow the change set or pass smaller reports to attribute tests)`,
    );
  }
  return rationales;
}

// ---------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------

export function deriveCoverage(
  snapshot: SnapshotGraph,
  reports: readonly CoverageReport[],
  changedNodes: readonly GraphNode[],
  maxCandidates: number,
  options?: DeriveCoverageOptions,
): CoverageDerivation {
  const maxSteps = options?.maxAttributionSteps ?? MAX_ATTRIBUTION_STEPS;
  const fileIndex = createSnapshotFileIndex(snapshot);
  const resolver = memoised(createTestNameResolver(snapshot, fileIndex));
  const nodes = [...new Map(changedNodes.map((node) => [node.id, node] as const)).values()].sort((a, b) =>
    cmp(a.id, b.id),
  );

  const mapping = mapReportFiles(reports, fileIndex);
  const { coverages, status } = summariseNodes(nodes, mapping.byPath);
  const attribution = attributeTests(coverages, resolver, maxCandidates, maxSteps);

  const observedCandidates = observedCandidatesOf(attribution.drafts);
  const suiteCovered = suiteCoveredOf(coverages, status, attribution);
  const unmapped = [...attribution.unmappedNames].sort(cmp);
  const signalled = new Set<string>([
    ...observedCandidates.map((candidate) => candidate.changedNodeId),
    ...suiteCovered.map((symbol) => symbol.nodeId),
  ]);
  return {
    section: {
      reports: mapping.summaries,
      observedCandidates,
      suiteCovered,
      unmappedTests: unmapped.slice(0, MAX_UNMAPPED_LISTED),
      unmappedTestCount: unmapped.length,
      diagnostics: [...new Set(mapping.diagnostics)].sort(cmp),
    },
    observedPairs: new Set(attribution.drafts.map((draft) => `${draft.node.id}\u0000${draft.target.id}`)),
    status,
    signalledNodeIds: signalled,
    rationales: rationalesOf(mapping, attribution, maxCandidates, maxSteps),
    truncated: attribution.truncated,
    work: { indexEntriesVisited: attribution.steps, attributionSkippedNodes: attribution.skipped.size },
  };
}

/**
 * Refines the missing-coverage reason of a changed symbol that has no TESTS edge with what the
 * coverage reports say. Returns `undefined` when the reports cover the symbol (it then leaves
 * the missing-coverage list; coverage.observedCandidates / suiteCovered carry it), otherwise
 * the reason, annotated with "observed uncovered" or "no line data".
 */
export function refineMissingCoverageReason(
  derivation: CoverageDerivation,
  nodeId: string,
  baseReason: string,
): string | undefined {
  const state = derivation.status.get(nodeId);
  if (state === undefined) return baseReason;
  if (state.state === "covered") return undefined;
  const source = state.source;
  return state.state === "uncovered" && source !== undefined
    ? `${baseReason}; observed uncovered: 0 of ${String(state.executableLines)} executable lines hit in ${source.format} coverage report #${String(source.reportIndex)} (report freshness against the current source is not verified)`
    : `${baseReason}; the supplied coverage reports hold no line data for this symbol`;
}
