import { withoutDerivedLayer } from "@causoryn/domain";
import { diffContentSets, type CompareNodeIdentity } from "@causoryn/graph";
import type { PreflightManifest } from "@causoryn/preflight";

import { VerificationError } from "./errors.js";
import type {
  VerificationReport,
  VerifyChangeInput,
} from "./test-status-schema.js";
import {
  NO_FINDINGS_DISCLAIMER,
  UNTRUSTED_RULES_TRUST_WARNING,
  type PreflightAlignment,
  type VerifyCheckName,
} from "./types.js";
import {
  evaluateArchitectureCheck,
  evaluateGraphDiffCheck,
  evaluateTestPlanCheck,
} from "./verify-checks.js";
import { evaluateContractsCheck } from "./verify-contracts-check.js";
import {
  assertSnapshotUsable,
  assertTestStatusSchema,
  authorizeScopeFiles,
  invalid,
  normalizeChecks,
  normalizeObservedRun,
  requireNonBlank,
  sortedUnique,
  testStatusOf,
  toContentSet,
} from "./verify-inputs.js";
import {
  computeVerificationReportId,
  serializeVerificationReport,
} from "./verify-serialization.js";
import { evaluateVerdict } from "./verify-verdict.js";

/**
 * causoryn_verify_change saf çekirdeği — sprint-6 E1.
 *
 * SAF ÇEKİRDEK: fs/thread/saat/rastgele okumaz; MCP türlerini import etmez;
 * girdileri mutasyona uğratmaz. Tüm çıktı dizileri kanonik sıralı → aynı
 * (base, target, kapsam, kurallar) girdisi iki koşumda bit-bit aynı JSON'u
 * üretir; girdi dizi sırası çıktıyı değiştirmez (TŞ §8 invariant vi).
 */

export { serializeVerificationReport };

/**
 * Verify raporunu üretir: base ↔ working-tree karşılaştırması + istenen
 * dört denetim + deterministik verdict. Kod yazmaz; çalışma ağacını
 * değiştirmez; test çalıştırmaz (TŞ §10.4).
 */
export function verifyChange(input: VerifyChangeInput): VerificationReport {
  // 1) Snapshot durumu: base ve target ready/partial olmalı.
  assertSnapshotUsable(input.baseSnapshot, "baseSnapshot");
  assertSnapshotUsable(input.targetSnapshot, "targetSnapshot");

  // 2) İstenen denetimler: kanonik sıra (girdi sırası çıktıyı değiştirmez).
  const requestedChecks = normalizeChecks(input.checks);
  const requested = new Set<VerifyCheckName>(requestedChecks);

  // 3) preflightId: çözümleyici enjeksiyonu zorunlu; bilinmeyen kimlik sabit
  //    hata kodu (verification/preflight-not-found).
  let manifest: PreflightManifest | undefined;
  if (input.preflightId !== undefined) {
    requireNonBlank("preflightId", input.preflightId);
    if (input.changedSymbols !== undefined || input.changedFiles !== undefined) {
      throw invalid(
        "preflightId cannot be combined with changedSymbols/changedFiles; provide exactly one of them",
      );
    }
    if (input.resolvePreflight === undefined) {
      throw new VerificationError(
        "verification/preflight-not-found",
        `preflightId could not be resolved (no manifest resolver provided): ${input.preflightId}`,
      );
    }
    manifest = input.resolvePreflight(input.preflightId);
    if (manifest === undefined) {
      throw new VerificationError(
        "verification/preflight-not-found",
        `preflightId could not be resolved: unknown ID ${input.preflightId}`,
      );
    }
    if (manifest.preflightId !== input.preflightId) {
      throw invalid(
        `resolved manifest ID does not match the requested one: requested ${input.preflightId}, got ${manifest.preflightId}`,
      );
    }
  }

  // 4) Kapsam: manifest hedefleri veya explicit changedSymbols/changedFiles.
  const targetNodeIds = new Set(input.targetSnapshot.nodes.map((node) => node.id));
  let scopeSymbols: string[] = [];
  let scopeFiles: string[] = [];
  if (manifest !== undefined) {
    const fileTargets: string[] = [];
    for (const target of manifest.identifiedTargets) {
      requireNonBlank("manifest identifiedTargets entry", target.qualifiedName);
      if (target.origin === "file") fileTargets.push(target.qualifiedName);
      else {
        scopeSymbols.push(targetNodeIds.has(target.nodeId) ? target.nodeId : target.qualifiedName);
      }
    }
    scopeFiles = authorizeScopeFiles(fileTargets, input.authorizeFile);
    scopeSymbols = sortedUnique(scopeSymbols);
  } else if (input.changedSymbols !== undefined || input.changedFiles !== undefined) {
    const symbols = input.changedSymbols ?? [];
    for (const symbol of symbols) requireNonBlank("changedSymbols entry", symbol);
    const files = input.changedFiles ?? [];
    scopeSymbols = sortedUnique(symbols);
    scopeFiles = authorizeScopeFiles(files, input.authorizeFile);
  }

  // 5) Observed test koşumu: E3 şema kapısı — evidenceRef ZORUNLU.
  const observedRun = normalizeObservedRun(input.observedTestRun);

  // 6) graph-diff: base ↔ target içerik kümeleri. The derived Package/Module layer belongs to the
  //    architecture rules only: a directory the change adds brings a Module node, which must not
  //    become a diff entry, a test-plan target or a cited evidence record.
  const baseView = withoutDerivedLayer(input.baseSnapshot);
  const targetView = withoutDerivedLayer(input.targetSnapshot);
  const diffWarnings: string[] = [];
  const diff = diffContentSets(toContentSet(baseView), toContentSet(targetView), {
    // Renames reported as removed + added are a limitation of the graph-diff (F5).
    onWarning: (warning) => diffWarnings.push(`graph-diff: ${warning}`),
  });

  const diffStrings = new Set<string>();
  const targetSideSymbols = new Set<string>();
  const targetSidePaths = new Set<string>();
  const collectIdentity = (identity: CompareNodeIdentity, targetSide: boolean): void => {
    diffStrings.add(identity.qualifiedName);
    if (targetSide) targetSideSymbols.add(identity.qualifiedName);
    if (identity.relativePath !== undefined) {
      diffStrings.add(identity.relativePath);
      if (targetSide) targetSidePaths.add(identity.relativePath);
    }
  };
  for (const change of diff.added) collectIdentity(change.node, true);
  for (const change of diff.changed) collectIdentity(change.node, true);
  for (const change of diff.removed) collectIdentity(change.node, false);
  for (const match of diff.renamed) {
    collectIdentity(match.from, false);
    collectIdentity(match.to, true);
  }
  for (const match of diff.uncertain) {
    collectIdentity(match.from, false);
    collectIdentity(match.to, true);
  }

  const unknowns: string[] = [];
  const limitations: string[] = [];
  const evidence = new Set<string>();

  // 7) architecture denetimi
  const { architecture, rulesProvenance, untrustedRulesEvaluated } =
    evaluateArchitectureCheck(requested, input, unknowns, evidence);
  limitations.push(...architecture.limitations);

  // 8) contracts denetimi
  const { contracts, contractDriftEntries, allDriftEntries, partialDetail } = evaluateContractsCheck(
    {
      requested,
      contractDrift: input.contractDrift,
      specs: input.contractSpecs,
      notes: input.contractNotes,
      coverageGaps: input.contractCoverageGaps,
      baseView,
      targetView,
    },
    unknowns,
    evidence,
  );
  limitations.push(...contracts.limitations);

  // 9) graph-diff denetimi
  const graphDiff = evaluateGraphDiffCheck(
    requested,
    baseView,
    targetView,
    diff,
    diffStrings,
    diffWarnings,
    evidence,
  );
  limitations.push(...graphDiff.limitations);

  // 10) test-plan denetimi
  const { testPlan, scopeUnresolved } = evaluateTestPlanCheck(
    requested,
    targetView,
    scopeSymbols,
    scopeFiles,
    targetSideSymbols,
    targetSidePaths,
    observedRun,
    unknowns,
    limitations,
    evidence,
  );

  // 11) preflight hizası
  let alignment: PreflightAlignment | undefined;
  if (manifest !== undefined) {
    const targets = manifest.identifiedTargets.map((target) => ({
      target: target.qualifiedName,
      origin: target.origin,
      observedInDiff: diffStrings.has(target.qualifiedName),
    }));
    const anyObserved = targets.some((target) => target.observedInDiff);
    if (!anyObserved && targets.length > 0) {
      limitations.push(
        `none of the preflight targets were observed in the change set (${String(targets.length)} target(s); informational, not inconclusive)`,
      );
    }
    alignment = { preflightId: manifest.preflightId, targets, anyObserved };
  }

  // 12) verdict: deterministik kural zinciri
  const { verdict, verdictRationale, incompleteChecks, disclaimers } = evaluateVerdict({
    requestedChecks,
    architecture,
    contracts,
    graphDiff,
    testPlan,
    // The verdict counts every drift record; the report lists a bounded selection of them.
    contractDriftEntries: allDriftEntries,
    contractsPartialDetail: partialDetail,
    scopeUnresolved,
    untrustedRulesEvaluated,
    rulesProvenance,
    observedRun,
  });

  // 13) TŞ §10.4 üst düzey izdüşümleri + kanıt birleşimi.
  for (const id of architecture.evidenceIds) evidence.add(id);

  const tests = testStatusOf(testPlan.recommendedCount, observedRun);
  assertTestStatusSchema(tests);

  const body: Omit<VerificationReport, "reportId"> = {
    baseSnapshotId: input.baseSnapshot.meta.id,
    targetSnapshotId: input.targetSnapshot.meta.id,
    targetRevision: "working-tree",
    ...(manifest === undefined ? {} : { preflightId: manifest.preflightId }),
    requestedChecks,
    verdict,
    verdictNote: NO_FINDINGS_DISCLAIMER,
    verdictRationale,
    incompleteChecks,
    disclaimers,
    architectureFindings: architecture.findings.filter((finding) => !finding.suppressed),
    contractDrift: contractDriftEntries,
    tests,
    unknowns: sortedUnique(unknowns),
    evidenceIds: sortedUnique(evidence),
    checks: { architecture, contracts, graphDiff, testPlan },
    ...(alignment === undefined ? {} : { preflightAlignment: alignment }),
    limitations: sortedUnique(limitations),
    ...(rulesProvenance === undefined ? {} : { rulesProvenance }),
    ...(untrustedRulesEvaluated ? { trustWarning: UNTRUSTED_RULES_TRUST_WARNING } : {}),
  };

  return { reportId: computeVerificationReportId(body), ...body };
}
