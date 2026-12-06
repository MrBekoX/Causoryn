/**
 * @causoryn/preflight — Preflight çekirdeği (sprint-5 D6 + D4 dilimleri).
 *
 * D6 — derive_test_plan: TESTS kenarları + test-dosyası isimlendirme
 * bağlamı + değişen CALLS noktalarından deterministik test adayları
 * (TŞ v2.1 §15 Test Intelligence). Saf çekirdektir: saat okumaz, MCP
 * türlerini import etmez, çalıştırma iddiası üretmez; MCP zarfı
 * packages/mcp-server katmanındadır.
 *
 * WP8 — test-plan signals: language-aware test-file naming (Python, Go, Rust, ...) and
 * coverage-report ingestion (`parseCoverageReport`: lcov, Cobertura, coverage.py JSON,
 * Go coverprofile, JaCoCo) feeding `deriveTestPlan({ coverage })` as `observed` signals.
 * Reports are untrusted text handed in by the caller; this package never reads files.
 *
 * D4 — build_preflight_manifest: intent + hedef kümesi → Preflight Manifest
 * birleştirme katmanı (TŞ v2.1 §10.2/§10.3). packages/graph analyzeImpact
 * çağrısıyla impactCandidates + certainty türetilir; D2/D3 sözleşme
 * değerlendirme kayıtları TŞ status sözlüğüne eşlenir; testPlanId (D6 çıktısı
 * referansı), limitations ve git-read salt-okunur sourceRevision birleştirilir.
 * Sembole bağlanamayan hedef requiresDisambiguation + aday listesiyle
 * raporlanır (otomatik kesinleştirme YOK). Manifest yalnızca ADAYDIR:
 * buildPreflightManifest hiçbir koşulda kod yazmaz/dosya değiştirmez
 * (candidateOnly sabit true; test manifest.test.ts ile kanıtlanır).
 */
export { PreflightError } from "./errors.js";
export { detectCoverageFormat, parseCoverageReport } from "./coverage-report.js";
export { isUsableWorkspaceRoot } from "./coverage-paths.js";
export { COVERAGE_FORMATS, COVERAGE_LIMITS, COVERAGE_MAX_LINE } from "./coverage-types.js";
export type {
  CoverageFile,
  CoverageFormat,
  CoverageLimits,
  CoverageReport,
  CoverageTestHits,
  ParseCoverageOptions,
} from "./coverage-types.js";
export type { PreflightErrorCode } from "./errors.js";
export {
  MAX_ATTRIBUTION_STEPS,
  MAX_COVERAGE_REPORTS,
  MAX_UNMAPPED_LISTED,
  TEST_PLAN_DEFAULTS,
  TEST_PLAN_LIMIT_CEILINGS,
  deriveTestPlan,
} from "./test-plan.js";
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
  TestPlanSymbolRef,
  TestPlanSummary,
  TestPlanTruncatedBy,
  TestPlanUnresolvedSymbol,
} from "./test-plan.js";
export {
  buildPreflightManifest,
  PREFLIGHT_MANIFEST_DEFAULTS,
  PREFLIGHT_MANIFEST_LIMITS,
} from "./manifest.js";
export type {
  FileAuthorizationDecision,
  FileAuthorizer,
  PreflightContractCheck,
  PreflightContractCheckInput,
  PreflightContractClassification,
  PreflightContractCounterpart,
  PreflightContractRelation,
  PreflightContractStatus,
  PreflightDisambiguationCandidate,
  PreflightDisambiguationEntry,
  PreflightIdentifiedTarget,
  PreflightImpactCandidate,
  PreflightImpactLimits,
  PreflightManifest,
  PreflightManifestInput,
  PreflightSourceRevision,
} from "./manifest.js";
