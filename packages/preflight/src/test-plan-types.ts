import type {
  EdgeKind,
  NodeKind,
  Resolution,
} from "@causoryn/domain";

import type { CoverageFormat, CoverageReport } from "./coverage-types.js";

/** TŞ v2.1 §20 (Sayfa 22) resource budget tavanları (impact örüntüsü). */
export const TEST_PLAN_LIMIT_CEILINGS: TestPlanAppliedLimits = {
  maxDepth: 6,
  maxCandidates: 50,
};

/** İstek yapılmadığında uygulanan varsayılanlar. */
export const TEST_PLAN_DEFAULTS: TestPlanAppliedLimits = {
  maxDepth: 3,
  maxCandidates: 20,
};

/** Most coverage reports `DeriveTestPlanInput.coverage` accepts (more fails closed, WP8 / D21). */
export const MAX_COVERAGE_REPORTS = 16;

/** Most unmapped test names `TestPlanCoverageSection.unmappedTests` lists (the count is exact). */
export const MAX_UNMAPPED_LISTED = 50;

/**
 * Work budget of per-test attribution: how many coverage-index entries (a test reaching a line
 * of a changed symbol) all changed symbols together may visit. Beyond it, the remaining symbols
 * keep their coverage status but get no per-test attribution, and a rationale says so.
 */
export const MAX_ATTRIBUTION_STEPS = 5_000_000;

/**
 * Eşleşme düzeyi (sprint-5 D6): direct — TESTS kenarı; naming — test
 * dosyası isimlendirme bağlamı; call-site — değişen çağrı noktası
 * üzerinden CALLS zinciri.
 */
export type TestPlanMatchLevel = "direct" | "naming" | "call-site";

/** Aday sinyal gücü: direct > call-site > naming (birleşme önceliği). */
export type MatchLevelStrength = 3 | 2 | 1;

export const MATCH_LEVEL_STRENGTH: Readonly<
  Record<TestPlanMatchLevel, MatchLevelStrength>
> = { direct: 3, "call-site": 2, naming: 1 };

/** Kesme nedeni: hangi resource budget tavanı vuruldu (TŞ §20). */
export type TestPlanTruncatedBy = "maxCandidates" | "maxDepth";

/** Uygulanan sınırlar; istek tavanı aşarsa tavana kırpılır. */
export interface TestPlanAppliedLimits {
  readonly maxDepth: number;
  readonly maxCandidates: number;
}

/** deriveTestPlan girdisi (sprint-5 D6: değişen sembol/dosya seti). */
export interface DeriveTestPlanInput {
  /**
   * Değişen semboller: yayımlanmış node kimliği (`node:...`) veya TAM
   * qualifiedName. Belirsiz ad otomatik kesinleştirilmez; adaylarla
   * `unresolvedSymbols`'a yazılır (impact.ts:342-375 ile aynı sözleşme).
   */
  readonly changedSymbols?: readonly string[];
  /**
   * Değişen dosyalar: depo-göreli yol. Snapshot'ta qualifiedName'i bu yola
   * eşit (TS adapter convention'ı: analyzer.ts:545) veya
   * location.relativePath'i bu yola eşit File node'u aranır.
   */
  readonly changedFiles?: readonly string[];
  /** call-site BFS derinlik sınırı (tavan: TEST_PLAN_LIMIT_CEILINGS). */
  readonly maxDepth?: number;
  /** Tutulacak toplam aday sınırı (tavan: TEST_PLAN_LIMIT_CEILINGS). */
  readonly maxCandidates?: number;
  /**
   * Mevcut kapsam raporları (parseCoverageReport çıktısı; WP8 / D21), en çok
   * MAX_COVERAGE_REPORTS (16) tane; raporlar COVERAGE_LIMITS içinde kalmalıdır. Boş/yok →
   * kapsam sinyali yok ve çıktı kapsam alanları içermez. Rapor çalışma ağacı
   * değişikliğinden ESKİ olabilir; bu yüzden sinyal `observed` + heuristic olarak etiketlenir.
   */
  readonly coverage?: readonly CoverageReport[];
}

/** Aday yolundaki tek kenar referansı (ImpactEdgeRef örüntüsü). */
export interface TestPlanEdgeRef {
  readonly edgeId: string;
  readonly kind: EdgeKind;
  readonly from: string;
  readonly to: string;
  readonly resolution: Resolution;
  readonly evidenceIds: readonly string[];
}

/** Çözümlenmiş değişen sembol referansı. */
export interface TestPlanSymbolRef {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
}

/**
 * Tek test adayı: TŞ §15 "Her öneri reason, evidenceIds, matchLevel ...
 * taşır" sözleşmesinin bire bir karşılığı. Adaylık iddiasıdır; testin
 * çalıştırıldığı/geçtiği ASLA iddia edilmez.
 */
export interface TestPlanCandidate {
  /** Kanonik aday kimliği: testplan:0001, testplan:0002, ... */
  readonly candidateId: string;
  readonly testNodeId: string;
  readonly testQualifiedName: string;
  readonly testKind: NodeKind;
  /** Adayı üreten değişen node (sembol veya dosya node'u). */
  readonly changedNodeId: string;
  readonly changedQualifiedName: string;
  readonly matchLevel: TestPlanMatchLevel;
  /** Zincirin/kenarın çözümleme düzeyi; naming daima heuristic. */
  readonly resolution: Resolution;
  /** direct: 1; call-site: zincir kenar sayısı; naming: 0. */
  readonly depth: number;
  /** Gerekçe — deterministik metin; çalıştırma iddiası taşımaz. */
  readonly reason: string;
  /** Birleşik kanıt kimlikleri: tekrarsız, kanonik sırada. */
  readonly evidenceIds: readonly string[];
  /** Sinyali üreten kenar zinciri (en güçlü sinyalinki); naming'de boş. */
  readonly edges: readonly TestPlanEdgeRef[];
}

/** Coverage gap adayı: hiç incoming TESTS kenarı bilmeyen değişen sembol. */
export interface TestPlanMissingCoverageCandidate {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly reason: string;
}

/** Çözülemeyen/belirsiz değişen sembol + neden (otomatik kesinleştirme yok). */
export interface TestPlanUnresolvedSymbol {
  readonly target: string;
  readonly reason: string;
}

/** Özet: matchLevel başına aday sayıları + coverage gap sayısı. */
export interface TestPlanSummary {
  readonly direct: number;
  readonly naming: number;
  readonly callSite: number;
  readonly totalCandidates: number;
  readonly missingCoverageCandidates: number;
  /** Yalnızca kapsam girdisi verildiğinde: `coverage.observedCandidates` sayısı. */
  readonly observed?: number;
}

/** Kapsam raporunun hangi dosyası/formatı bir sinyali üretti (rapor kanıt deposunda değildir). */
export interface TestPlanCoverageSource {
  /** 1 tabanlı; `DeriveTestPlanInput.coverage` dizisindeki sıra. */
  readonly reportIndex: number;
  readonly format: CoverageFormat;
  /** Snapshot'taki dosya yolu (rapor yoluyla eşlenmiş). */
  readonly file: string;
}

/**
 * Gözlenen test adayı (WP8 / D21): harici bir kapsam raporu, adı geçen testin değişen
 * sembolün satırlarına ulaştığını kaydetmiş. Test kimliği YALNIZCA graph node'larından gelir
 * (Test node'u veya test dosyası File node'u); eşleşmeyen adlar `unmappedTests`'e yazılır.
 * Testin geçtiği/şimdi çalıştığı iddia edilmez; rapor tazeliği doğrulanmaz.
 */
export interface TestPlanObservedCandidate {
  /** testplan:observed:0001, ... */
  readonly candidateId: string;
  readonly testNodeId: string;
  readonly testQualifiedName: string;
  readonly testKind: NodeKind;
  readonly changedNodeId: string;
  readonly changedQualifiedName: string;
  readonly matchLevel: "observed";
  /** Daima heuristic: rapor tazeliği ve satır→sembol eşlemesi doğrulanamaz. */
  readonly resolution: Resolution;
  /** Raporun test adı, olduğu gibi (ilk sıradaki ad). */
  readonly observedTestName: string;
  /** Değişen aralıkta bu testin ulaştığı satır sayısı (adlar birleşimi). */
  readonly coveredLines: number;
  /** Aynı aralıkta raporun çalıştırılabilir saydığı satır sayısı. */
  readonly executableLines: number;
  readonly source: TestPlanCoverageSource;
  /** Rapor kanıt deposunda değildir → daima boş (naming adaylarıyla aynı şekil). */
  readonly evidenceIds: readonly string[];
  readonly reason: string;
}

/** Kapsanıyor ama hangi testin kapsadığı bilinmiyor ("covered by the suite (test unknown)"). */
export interface TestPlanSuiteCoveredSymbol {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  /** unknown: format test kimliği tutmuyor; unmapped: adlar var ama graph'ta karşılığı yok. */
  readonly testIdentity: "unknown" | "unmapped";
  readonly coveredLines: number;
  readonly executableLines: number;
  readonly source: TestPlanCoverageSource;
  readonly reason: string;
}

export interface TestPlanCoverageReportSummary {
  /** 1 tabanlı rapor sırası. */
  readonly index: number;
  readonly format: CoverageFormat;
  readonly testIdentity: "recorded" | "none";
  /** Rapordaki dosya sayısı. */
  readonly files: number;
  readonly mappedFiles: number;
  /** Snapshot'ta karşılığı olmayan (yok sayılan) dosyalar. */
  readonly unmatchedFiles: number;
  /** Birden çok snapshot dosyasına eşlenebilen (yok sayılan) dosyalar. */
  readonly ambiguousFiles: number;
}

/** Kapsam girdisinin sonuç bölümü; yalnızca `coverage` verildiğinde bulunur. */
export interface TestPlanCoverageSection {
  readonly reports: readonly TestPlanCoverageReportSummary[];
  readonly observedCandidates: readonly TestPlanObservedCandidate[];
  readonly suiteCovered: readonly TestPlanSuiteCoveredSymbol[];
  /** Graph'ta karşılığı bulunamayan test adları (sıralı; en çok MAX_UNMAPPED_LISTED (50) listelenir). */
  readonly unmappedTests: readonly string[];
  readonly unmappedTestCount: number;
  readonly diagnostics: readonly string[];
}

/**
 * Test planı sonucu. Sözleşme: yalnızca aday + gerekçe; boş plan bile
 * `rationales` ile açıkça gerekçelenir (negatif senaryo TŞ §20 "analiz
 * edilmeyen aralıklar açık raporlanır" örüntüsüyle aynı dürüstlük ilkesi).
 */
export interface TestPlanResult {
  readonly snapshotId: string;
  readonly identifiedSymbols: readonly TestPlanSymbolRef[];
  readonly unresolvedSymbols: readonly TestPlanUnresolvedSymbol[];
  readonly candidates: readonly TestPlanCandidate[];
  readonly missingCoverageCandidates: readonly TestPlanMissingCoverageCandidate[];
  readonly summary: TestPlanSummary;
  readonly truncated: boolean;
  readonly truncatedBy: readonly TestPlanTruncatedBy[];
  readonly limits: TestPlanAppliedLimits;
  readonly rationales: readonly string[];
  /** Yalnızca `DeriveTestPlanInput.coverage` boş değilse bulunur (WP8 / D21). */
  readonly coverage?: TestPlanCoverageSection;
}

/** Birleşme öncesi ham sinyal: (changedNodeId, testNodeId) çifti başına. */
export interface RawSignal {
  readonly testNodeId: string;
  readonly testQualifiedName: string;
  readonly testKind: NodeKind;
  readonly changedNodeId: string;
  readonly matchLevel: TestPlanMatchLevel;
  readonly strength: MatchLevelStrength;
  readonly resolution: Resolution;
  readonly depth: number;
  readonly reason: string;
  readonly edgeRefs: readonly TestPlanEdgeRef[];
  readonly evidenceIds: readonly string[];
}
