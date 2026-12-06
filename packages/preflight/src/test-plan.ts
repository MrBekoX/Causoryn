import {
  isNameResolvableNode,
  preferCodeNodes,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";

import { PreflightError } from "./errors.js";
import { cmp, filePathOf } from "./graph-order.js";
import { validateCoverageInput } from "./test-plan-coverage-input.js";
import { deriveCoverage, refineMissingCoverageReason, type CoverageDerivation } from "./test-plan-coverage.js";
import {
  collectCallSiteSignals,
  collectDirectSignals,
  collectNamingSignals,
  mergeRawSignals,
} from "./test-plan-signals.js";
import {
  MAX_ATTRIBUTION_STEPS,
  MAX_COVERAGE_REPORTS,
  MAX_UNMAPPED_LISTED,
  TEST_PLAN_DEFAULTS,
  TEST_PLAN_LIMIT_CEILINGS,
  type DeriveTestPlanInput,
  type RawSignal,
  type TestPlanAppliedLimits,
  type TestPlanCandidate,
  type TestPlanCoverageReportSummary,
  type TestPlanCoverageSection,
  type TestPlanCoverageSource,
  type TestPlanEdgeRef,
  type TestPlanMatchLevel,
  type TestPlanMissingCoverageCandidate,
  type TestPlanObservedCandidate,
  type TestPlanResult,
  type TestPlanSuiteCoveredSymbol,
  type TestPlanSummary,
  type TestPlanSymbolRef,
  type TestPlanTruncatedBy,
  type TestPlanUnresolvedSymbol,
} from "./test-plan-types.js";

/**
 * causoryn_derive_test_plan çekirdeği — sprint-5 D6.
 *
 * Saf fonksiyon: girdi yalnızca SnapshotGraph + DeriveTestPlanInput;
 * saat okumaz, rastgelelik kullanmaz, MCP türlerini import etmez. Tüm
 * çıktı dizileri kanonik sıralı → aynı girdi iki koşumda bit-bit aynı
 * JSON'u üretir; girdi dizi sırası çıktıyı değiştirmez.
 */

export {
  MAX_ATTRIBUTION_STEPS,
  MAX_COVERAGE_REPORTS,
  MAX_UNMAPPED_LISTED,
  TEST_PLAN_DEFAULTS,
  TEST_PLAN_LIMIT_CEILINGS,
};
export type {
  DeriveTestPlanInput,
  TestPlanAppliedLimits,
  TestPlanCandidate,
  TestPlanCoverageReportSummary,
  TestPlanCoverageSection,
  TestPlanCoverageSource,
  TestPlanEdgeRef,
  TestPlanMatchLevel,
  TestPlanMissingCoverageCandidate,
  TestPlanObservedCandidate,
  TestPlanResult,
  TestPlanSuiteCoveredSymbol,
  TestPlanSummary,
  TestPlanSymbolRef,
  TestPlanTruncatedBy,
  TestPlanUnresolvedSymbol,
};

function requireLimit(
  name: string,
  requested: number | undefined,
  ceiling: number,
  rationales: string[],
): number {
  if (requested === undefined) return ceiling;
  if (typeof requested !== "number" || !Number.isInteger(requested) || requested < 1) {
    throw new PreflightError(
      "preflight/invalid-input",
      `${name} must be a positive integer: ${String(requested)}`,
    );
  }
  if (requested > ceiling) {
    rationales.push(
      `${name}=${String(requested)} exceeds the ceiling and was capped at ${String(ceiling)} (resource budget)`,
    );
    return ceiling;
  }
  return requested;
}

/**
 * Test planını türetir: değişen sembol/dosya kümesi → TESTS + naming +
 * call-site sinyalleri → birleşik, kanonik sıralı test adayları +
 * coverage gap adayları + açık gerekçeler. Çalıştırma iddiası üretmez.
 */
export function deriveTestPlan(
  snapshot: SnapshotGraph,
  input: DeriveTestPlanInput,
): TestPlanResult {
  // 1) Snapshot durumu: yalnızca ready/partial (impact.ts ile aynı kural).
  const state = snapshot.meta?.state;
  if (state !== "ready" && state !== "partial") {
    throw new PreflightError(
      "preflight/snapshot-state",
      `a test plan can only be derived from a ready or partial snapshot; snapshot state: ${String(state)}`,
    );
  }

  // 2) Hedef girdisi: en az bir üye; boş/blank reddedilir; tekilleştirme
  //    kanonik sırada (girdi sırası çıktıyı değiştirmemeli).
  const rawSymbols = input.changedSymbols ?? [];
  const rawFiles = input.changedFiles ?? [];
  if (rawSymbols.length === 0 && rawFiles.length === 0) {
    throw new PreflightError(
      "preflight/invalid-input",
      "changedSymbols and changedFiles cannot both be empty: provide at least one changed symbol or file",
    );
  }
  for (const target of rawSymbols) {
    if (typeof target !== "string" || target.trim().length === 0) {
      throw new PreflightError(
        "preflight/invalid-input",
        `changedSymbols entries must not be empty or blank: ${String(target)}`,
      );
    }
  }
  for (const file of rawFiles) {
    if (typeof file !== "string" || file.trim().length === 0) {
      throw new PreflightError(
        "preflight/invalid-input",
        `changedFiles entries must not be empty or blank: ${String(file)}`,
      );
    }
  }
  const uniqueSymbols = [...new Set(rawSymbols)].sort(cmp);
  const uniqueFiles = [...new Set(rawFiles)].sort(cmp);

  // 3) Sınırlar: tavan aşılırsa kırpılır ve rationale düşer (TŞ §20).
  const rationales: string[] = [];
  const limits: TestPlanAppliedLimits = {
    maxDepth: requireLimit(
      "maxDepth",
      input.maxDepth,
      TEST_PLAN_LIMIT_CEILINGS.maxDepth,
      rationales,
    ),
    maxCandidates: requireLimit(
      "maxCandidates",
      input.maxCandidates,
      TEST_PLAN_LIMIT_CEILINGS.maxCandidates,
      rationales,
    ),
  };

  // 3b) Kapsam girdisi (WP8 / D21): yapı doğrulaması; boş liste = girdi yok.
  const coverageReports = validateCoverageInput(input.coverage);

  // 4) Node/kenar endeksleri: id → node; TESTS ve CALLS ters komşulukları.
  const nodeById = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) nodeById.set(node.id, node);
  const incomingTests = new Map<string, GraphEdge[]>();
  const incomingCalls = new Map<string, GraphEdge[]>();
  for (const edge of snapshot.edges) {
    if (edge.kind === "TESTS") {
      const list = incomingTests.get(edge.to);
      if (list === undefined) incomingTests.set(edge.to, [edge]);
      else list.push(edge);
    } else if (edge.kind === "CALLS") {
      const list = incomingCalls.get(edge.to);
      if (list === undefined) incomingCalls.set(edge.to, [edge]);
      else list.push(edge);
    }
  }
  for (const list of incomingTests.values()) list.sort((a, b) => cmp(a.id, b.id));
  for (const list of incomingCalls.values()) list.sort((a, b) => cmp(a.id, b.id));

  // 5) Sembol çözümleme: önce node kimliği, sonra tam qualifiedName.
  const identifiedSymbols: TestPlanSymbolRef[] = [];
  const unresolvedSymbols: TestPlanUnresolvedSymbol[] = [];
  for (const target of uniqueSymbols) {
    const byId = nodeById.get(target);
    if (byId !== undefined) {
      identifiedSymbols.push({
        nodeId: byId.id,
        kind: byId.kind,
        qualifiedName: byId.qualifiedName,
      });
      continue;
    }
    // Code first, then contracts, then placeholders: an operationId equal to a handler name is not an ambiguity.
    const byName = preferCodeNodes(
      snapshot.nodes.filter((node) => node.qualifiedName === target && isNameResolvableNode(node)),
    );
    if (byName.length === 1) {
      const node = byName[0] as GraphNode;
      identifiedSymbols.push({
        nodeId: node.id,
        kind: node.kind,
        qualifiedName: node.qualifiedName,
      });
      continue;
    }
    if (byName.length === 0) {
      const reason = `target not resolved: "${target}" was not found in the published snapshot as a node ID or exact qualifiedName`;
      unresolvedSymbols.push({ target, reason });
      rationales.push(reason);
    } else {
      const candidateIds = byName.map((node) => node.id).sort(cmp);
      const reason = `ambiguous target: "${target}" matches ${String(byName.length)} nodes by exact qualifiedName (${candidateIds.join(", ")}); target it by node ID instead`;
      unresolvedSymbols.push({ target, reason });
      rationales.push(reason);
    }
  }
  identifiedSymbols.sort((a, b) => cmp(a.nodeId, b.nodeId));
  unresolvedSymbols.sort((a, b) => cmp(a.target, b.target));

  // 6) Değişen dosyaların File node'larıyla eşleşmesi.
  const fileNodeByPath = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) {
    if (node.kind !== "File") continue;
    const path = filePathOf(node);
    const existing = fileNodeByPath.get(path);
    if (existing === undefined || cmp(existing.id, node.id) > 0) {
      fileNodeByPath.set(path, node);
    }
  }
  const matchedFileNodes: GraphNode[] = [];
  for (const file of uniqueFiles) {
    const node = fileNodeByPath.get(file);
    if (node === undefined) {
      rationales.push(
        `changed file not matched: "${file}" has no File node with this path in the snapshot; no signal was produced`,
      );
    } else {
      matchedFileNodes.push(node);
    }
  }
  matchedFileNodes.sort((a, b) => cmp(a.id, b.id));

  // 7) Değişen node kümesi: çözümlenen semboller + eşleşen dosya node'ları.
  const changedNodes: GraphNode[] = [];
  for (const symbol of identifiedSymbols) {
    const node = nodeById.get(symbol.nodeId);
    if (node !== undefined) changedNodes.push(node);
  }
  changedNodes.push(...matchedFileNodes);
  changedNodes.sort((a, b) => cmp(a.id, b.id));

  // 8–10) Sinyaller: direct TESTS, call-site reverse CALLS BFS, naming convention.
  const rawSignals: RawSignal[] = [];
  const truncatedBy = new Set<TestPlanTruncatedBy>();
  collectDirectSignals(changedNodes, incomingTests, nodeById, rawSignals);
  collectCallSiteSignals(
    identifiedSymbols,
    incomingCalls,
    nodeById,
    limits,
    rawSignals,
    truncatedBy,
  );
  collectNamingSignals(
    snapshot,
    identifiedSymbols,
    matchedFileNodes,
    fileNodeByPath,
    nodeById,
    rawSignals,
  );

  // 10b) Kapsam raporu sinyali (WP8 / D21): gözlenen adaylar; aynı (değişen, test)
  //      çiftindeki naming sinyalini geçersiz kılar (gözlem isimden güçlüdür).
  let coverage: CoverageDerivation | undefined;
  if (coverageReports.length > 0) {
    coverage = deriveCoverage(snapshot, coverageReports, changedNodes, limits.maxCandidates);
    if (coverage.truncated) truncatedBy.add("maxCandidates");
    rationales.push(...coverage.rationales);
  }
  const observedPairs = coverage?.observedPairs;
  const signals =
    observedPairs === undefined
      ? rawSignals
      : rawSignals.filter(
          (signal) =>
            signal.matchLevel !== "naming" ||
            !observedPairs.has(`${signal.changedNodeId}\u0000${signal.testNodeId}`),
        );

  // 11–12) Birleşme, kanonik sıralama, maxCandidates bütçesi ve kimlik ataması.
  const candidates = mergeRawSignals(
    signals,
    nodeById,
    limits.maxCandidates,
    truncatedBy,
  );

  // 13) missingCoverageCandidates: hiç incoming TESTS kenarı bilmeyen değişen semboller.
  //     Kapsam raporu varsa: raporda kapsanan semboller listeden çıkar (kapsam bölümünde
  //     görünürler); kapsanmayan/verisiz semboller gerekçeyle işaretlenir.
  const missingCoverageCandidates: TestPlanMissingCoverageCandidate[] = [];
  let coveredByReport = 0;
  for (const symbol of identifiedSymbols) {
    if ((incomingTests.get(symbol.nodeId) ?? []).length > 0) continue;
    const reason = `missing-coverage: no TESTS edge points to changed symbol "${symbol.qualifiedName}"; possible coverage gap (a candidate only; whether tests exist has not been verified)`;
    const refined = coverage === undefined ? reason : refineMissingCoverageReason(coverage, symbol.nodeId, reason);
    if (refined === undefined) {
      coveredByReport += 1;
      continue;
    }
    missingCoverageCandidates.push({
      nodeId: symbol.nodeId,
      kind: symbol.kind,
      qualifiedName: symbol.qualifiedName,
      reason: refined,
    });
  }
  missingCoverageCandidates.sort((a, b) => {
    const nameGap = cmp(a.qualifiedName, b.qualifiedName);
    return nameGap !== 0 ? nameGap : cmp(a.nodeId, b.nodeId);
  });
  if (coveredByReport > 0) {
    rationales.push(
      `${String(coveredByReport)} changed symbol(s) without a TESTS edge are covered according to the supplied coverage reports and are not listed as missing-coverage candidates (see coverage.observedCandidates and coverage.suiteCovered)`,
    );
  }

  // 14) Gerekçeler: sinyalsiz eşleşen dosyalar + boş plan notu.
  const candidateChangedIds = new Set(candidates.map((c) => c.changedNodeId));
  for (const id of coverage?.signalledNodeIds ?? []) candidateChangedIds.add(id);
  for (const node of matchedFileNodes) {
    if (!candidateChangedIds.has(node.id)) {
      rationales.push(
        `changed file produced no signal: "${filePathOf(node)}" matched a File node but yielded no TESTS, naming, or CALLS signal`,
      );
    }
  }
  if (candidates.length === 0 && (coverage?.section.observedCandidates.length ?? 0) === 0) {
    rationales.push(
      "test plan is empty: no test candidate can be derived from the change set using structural signals (this is a candidate gap; deciding which tests to run is up to the user or host workflow)",
    );
  }

  // 15) Özet + kesme raporu (sabit kanonik sıra — TŞ §20 örüntüsü).
  const summary: TestPlanSummary = {
    direct: candidates.filter((c) => c.matchLevel === "direct").length,
    naming: candidates.filter((c) => c.matchLevel === "naming").length,
    callSite: candidates.filter((c) => c.matchLevel === "call-site").length,
    totalCandidates: candidates.length,
    missingCoverageCandidates: missingCoverageCandidates.length,
    ...(coverage === undefined ? {} : { observed: coverage.section.observedCandidates.length }),
  };
  const truncatedByOrder: TestPlanTruncatedBy[] = ["maxCandidates", "maxDepth"];
  const truncatedByList = truncatedByOrder.filter((reason) => truncatedBy.has(reason));
  const uniqueRationales = [...new Set(rationales)].sort(cmp);

  return {
    snapshotId: snapshot.meta.id,
    identifiedSymbols,
    unresolvedSymbols,
    candidates,
    missingCoverageCandidates,
    summary,
    truncated: truncatedByList.length > 0,
    truncatedBy: truncatedByList,
    limits,
    rationales: uniqueRationales,
    ...(coverage === undefined ? {} : { coverage: coverage.section }),
  };
}
