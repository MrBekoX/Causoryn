import { compareStrings } from "./order.js";
import type { ContractCandidate, ContractEvidenceSpan } from "./types.js";

/**
 * Shared compatibility vocabulary (leaf module: imports only `order.ts` and
 * `types.ts`, so every compat module can depend on it without a module cycle).
 */

/** Uyumluluk sınıflaması — TŞ §11 sözlüğü + sprint-5 D2 gereği "unknown". */
export type ContractCompatibilityClassification =
  | "backward-safe"
  | "risk"
  | "breaking_candidate"
  | "unknown";

/** K-013(7) contractChanges gövdesiyle hizalı değişim türü. */
export type ContractChangeKind = "added" | "removed" | "modified" | "unchanged";

/** Tek kural değerlendirmesi: kural adı + sınıflama + gerekçe + kanıt. */
export interface ContractCompatibilityFinding {
  /** Belgeli kural kataloğundaki kimlik. */
  readonly ruleId: string;
  readonly classification: ContractCompatibilityClassification;
  /** İnsan-okur gerekçe (deterministik metin; property-kapsamlı kurallarda alan adı içerir). */
  readonly summary: string;
  /** Property-kapsamlı kurallarda alan/kolon adı; diğer kurallarda yoktur. */
  readonly property?: string;
  /**
   * Kanıt: ESKİ (base) satır referansları önce, YENİ (target) sonrası;
   * tek taraflı kurallarda yalnızca ilgili taraf (TŞ §8 Evidence First).
   */
  readonly evidence: readonly ContractEvidenceSpan[];
}

/** Bir sözleşme kimliği (matchKey) için toplu değerlendirme. */
export interface ContractPairEvaluation {
  /**
   * Kararlı eşleştirme anahtarı: endpoint'ler için "<METHOD> <route>";
   * diğer adaylar için "<sourceKind> <nodeKind> <qualifiedName>".
   * contractId bilinçli olarak KULLANILMAZ: aynı sözleşmenin farklı sürüm
   * dosyaları ayrık kimlik alır (types.ts ContractCandidate sözleşmesi).
   */
  readonly matchKey: string;
  readonly sourceKind: ContractCandidate["sourceKind"];
  readonly nodeKind: ContractCandidate["nodeKind"];
  readonly name: string;
  readonly changeKind: ContractChangeKind;
  readonly baseContractId?: string;
  readonly targetContractId?: string;
  readonly classification: ContractCompatibilityClassification;
  /** Kural adı + kanıt taşıyan bulgular (deterministik sıralı). */
  readonly findings: readonly ContractCompatibilityFinding[];
}

/** İki keşif çıktısı arasındaki tam uyumluluk raporu. */
export interface ContractCompatibilityReport {
  /** Tüm çift/bulgu değerlendirmelerinin en şiddetlisi; boş girdide "backward-safe" (boş gerçek: değerlendirilecek sözleşme yok). */
  readonly classification: ContractCompatibilityClassification;
  /** matchKey'e göre deterministik sıralı. */
  readonly evaluations: readonly ContractPairEvaluation[];
  /**
   * Hiçbir çifte bağlanamayan bulgular (örn. adı eşleşmeyen tablo kolon
   * değişimi, hedefteki producer/consumer sürüm uyumsuzluğu); sessizce
   * bırakılmaz.
   */
  readonly unattachedFindings: readonly ContractCompatibilityFinding[];
}

const CLASSIFICATION_SEVERITY: Readonly<Record<ContractCompatibilityClassification, number>> = {
  "backward-safe": 0,
  unknown: 1,
  risk: 2,
  breaking_candidate: 3,
};

/**
 * changeKind'ı "modified" yapmayan değerlendirme-sınırı bulguları. Pair
 * evaluation and drift share this one set (assessment notes, not changes).
 */
export const ASSESSMENT_MARKER_RULES: ReadonlySet<string> = new Set([
  "serializer-unknown",
  "discovery-partial",
  "no-change-detected",
  "event-major-bump-without-breaking-change",
  "event-version-unparseable",
]);

/** Output stays bounded even when a candidate carries a hostile megabyte-long type or version text. */
const MAX_QUOTED_TEXT = 120;

/** Clips a quoted source text for a finding summary (code-unit based, deterministic). */
export function clipText(text: string, max: number = MAX_QUOTED_TEXT): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** Rationale of a type comparison; it can echo canonical type text, so a summary keeps a bounded head only. */
const MAX_REASON_TEXT = 240;

export function clipReason(reason: string): string {
  return clipText(reason, MAX_REASON_TEXT);
}

export function maxClassification(
  findings: readonly ContractCompatibilityFinding[],
): ContractCompatibilityClassification {
  let best: ContractCompatibilityClassification = "backward-safe";
  for (const finding of findings) {
    if (CLASSIFICATION_SEVERITY[finding.classification] > CLASSIFICATION_SEVERITY[best]) {
      best = finding.classification;
    }
  }
  return best;
}

export function compareFindings(a: ContractCompatibilityFinding, b: ContractCompatibilityFinding): number {
  return (
    compareStrings(a.ruleId, b.ruleId) ||
    compareStrings(a.property ?? "", b.property ?? "") ||
    compareStrings(a.summary, b.summary)
  );
}
