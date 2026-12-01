import { ContractDiscoveryError } from "./errors.js";
import { compareStrings, sortUnique } from "./order.js";
import { isPlainObject } from "./parse-safety.js";
import type {
  ContractCandidate,
  ContractDiagnostic,
  ContractEvidenceSpan,
  DiscoveryOutput,
} from "./types.js";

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
   * Hiçbir çifte bağlanamayan hedef diagnostics bulguları (örn. adı
   * eşleşmeyen tablo kolon değişimi); sessizce bırakılmaz.
   */
  readonly unattachedFindings: readonly ContractCompatibilityFinding[];
}

const CLASSIFICATION_SEVERITY: Readonly<
  Record<ContractCompatibilityClassification, number>
> = {
  "backward-safe": 0,
  unknown: 1,
  risk: 2,
  breaking_candidate: 3,
};

/** changeKind'ı "modified" yapmayan değerlendirme-sınırı bulguları. */
const ASSESSMENT_MARKER_RULES: ReadonlySet<string> = new Set([
  "serializer-unknown",
  "discovery-partial",
  "no-change-detected",
]);

const SERIALIZER_UNKNOWN_MARKER = "serializer unknown";

export function assertValidDiscoveryOutput(value: unknown, label: string): DiscoveryOutput {
  if (!isPlainObject(value) || !Array.isArray(value["contracts"]) || !Array.isArray(value["diagnostics"])) {
    throw new ContractDiscoveryError(
      "contracts/invalid-input",
      `${label} DiscoveryOutput failed validation (contracts/invalid-input): the contracts and diagnostics arrays are required`,
    );
  }
  return value as unknown as DiscoveryOutput;
}

export function assertValidCandidate(value: unknown, label: string): ContractCandidate {
  if (
    !isPlainObject(value) ||
    !Array.isArray(value["properties"]) ||
    !Array.isArray(value["diagnostics"]) ||
    !isPlainObject(value["evidence"])
  ) {
    throw new ContractDiscoveryError(
      "contracts/invalid-input",
      `${label} ContractCandidate failed validation (contracts/invalid-input): the properties/diagnostics arrays and evidence are required`,
    );
  }
  return value as unknown as ContractCandidate;
}

/** Kararlı eşleştirme anahtarı (belgelenmiş biçim; bkz. ContractPairEvaluation). */
export function stableKey(candidate: ContractCandidate): string {
  if (candidate.method !== undefined && candidate.route !== undefined) {
    return `${candidate.method} ${candidate.route}`;
  }
  return `${candidate.sourceKind} ${candidate.nodeKind} ${candidate.qualifiedName}`;
}

export function isEndpointCandidate(candidate: ContractCandidate): boolean {
  return candidate.nodeKind === "ApiContract" && candidate.method !== undefined && candidate.route !== undefined;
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

export function sortedMapKeys(map: ReadonlyMap<string, unknown>): string[] {
  return sortUnique([...map.keys()], compareStrings);
}

/** Kanonik sırayla ön-sıralanmış listeden anahtar başına ilk adayı alır. */
export function firstWins(
  candidates: readonly ContractCandidate[],
  keyOf: (candidate: ContractCandidate) => string,
): Map<string, ContractCandidate> {
  const map = new Map<string, ContractCandidate>();
  for (const candidate of candidates) {
    const key = keyOf(candidate);
    if (!map.has(key)) map.set(key, candidate);
  }
  return map;
}

export function lineSpan(diagnostic: ContractDiagnostic): ContractEvidenceSpan {
  return {
    relativePath: diagnostic.relativePath,
    startLine: diagnostic.line,
    endLine: diagnostic.line,
  };
}

/**
 * İki sözleşme sürümünü (base → target) belgeli kural kataloğuyla
 * değerlendirir. Saf: girdileri okur, hiçbir şeyi mutasyona uğratmaz.
 */
export function evaluateContractPair(
  baseInput: ContractCandidate,
  targetInput: ContractCandidate,
): ContractPairEvaluation {
  const base = assertValidCandidate(baseInput, "base");
  const target = assertValidCandidate(targetInput, "target");

  const baseFull = base.certainty === "full";
  const targetFull = target.certainty === "full";
  const bothFull = baseFull && targetFull;
  const pairEvidence: readonly ContractEvidenceSpan[] = [base.evidence, target.evidence];

  const findings: ContractCompatibilityFinding[] = [];
  const suppressed: string[] = [];

  // serializer-unknown işareti (protobuf-discovery aday sözleşmesi; TŞ §11:
  // uyumluluk serializer/runtime'a göre farklılaşabilir → unknown).
  const markers = sortUnique(
    [...base.diagnostics, ...target.diagnostics].filter((entry) =>
      entry.includes(SERIALIZER_UNKNOWN_MARKER),
    ),
    compareStrings,
  );
  if (markers.length > 0) {
    findings.push({
      ruleId: "serializer-unknown",
      classification: "unknown",
      summary:
        "serializer/unknown-structure marker: " +
        markers.join(" | ") +
        " — compatibility can differ by serializer/runtime, so the result is unknown",
      evidence: pairEvidence,
    });
  }

  const baseProps = new Map<string, ContractCandidate["properties"][number]>();
  for (const property of base.properties) baseProps.set(property.name, property);
  const targetProps = new Map<string, ContractCandidate["properties"][number]>();
  for (const property of target.properties) targetProps.set(property.name, property);

  for (const name of sortUnique([...baseProps.keys(), ...targetProps.keys()], compareStrings)) {
    const before = baseProps.get(name);
    const after = targetProps.get(name);

    if (before !== undefined && after !== undefined) {
      if (before.required && !after.required) {
        if (bothFull) {
          findings.push({
            ruleId: "required-property-relaxed",
            classification: "backward-safe",
            summary:
              `property "${name}" exists in both versions; only its requiredness was relaxed ` +
              "(required→optional) — existing senders remain valid",
            property: name,
            evidence: pairEvidence,
          });
        } else {
          suppressed.push(`${name} (required-property-relaxed)`);
        }
      }
      if (!before.required && after.required) {
        if (baseFull) {
          findings.push({
            ruleId: "optional-property-made-required",
            classification: "risk",
            summary:
              `property "${name}" was optional in base and is required in target ` +
              "(nullable→required → risk; discovery tracks the required list, not nullability)",
            property: name,
            evidence: pairEvidence,
          });
        } else {
          suppressed.push(`${name} (optional-property-made-required)`);
        }
      }
      continue;
    }

    if (before !== undefined && after === undefined) {
      if (bothFull) {
        findings.push(
          before.required
            ? {
                ruleId: "required-property-removed",
                classification: "breaking_candidate",
                summary:
                  `required property "${name}" is missing in the target version ` +
                  "(removing a required property → breaking_candidate)",
                property: name,
                evidence: pairEvidence,
              }
            : {
                ruleId: "optional-property-removed",
                classification: "risk",
                summary:
                  `optional property "${name}" is missing in the target version — the inverse of the ` +
                  "optional-addition rule; flagged as risk (not counted as a breaking change)",
                property: name,
                evidence: pairEvidence,
              },
        );
      } else {
        suppressed.push(
          before.required
            ? `${name} (required-property-removed)`
            : `${name} (optional-property-removed)`,
        );
      }
      continue;
    }

    if (before === undefined && after !== undefined) {
      if (baseFull) {
        findings.push(
          after.required
            ? {
                ruleId: "added-required-property",
                classification: "risk",
                summary:
                  `NEW required property "${name}" in target — existing producers do not send it; ` +
                  "flagged as risk (not counted as a breaking change)",
                property: name,
                evidence: pairEvidence,
              }
            : {
                ruleId: "optional-property-added",
                classification: "backward-safe",
                summary:
                  `new optional property "${name}" (rule: a new optional field → ` +
                  "backward-safe)",
                property: name,
                evidence: pairEvidence,
              },
        );
      } else {
        suppressed.push(
          after.required ? `${name} (added-required-property)` : `${name} (optional-property-added)`,
        );
      }
    }
  }

  if (suppressed.length > 0) {
    findings.push({
      ruleId: "discovery-partial",
      classification: "unknown",
      summary:
        "these rule evaluations rely on a complete property list and were suppressed because " +
        "a candidate has certainty=partial (no fabricated claim was produced): " +
        suppressed.join(", "),
      evidence: pairEvidence,
    });
  }

  if (findings.length === 0) {
    findings.push({
      ruleId: "no-change-detected",
      classification: "backward-safe",
      summary: "no structural difference found under this rule set — backward-safe",
      evidence: pairEvidence,
    });
  }

  findings.sort(compareFindings);

  const hasChangeFinding = findings.some((finding) => !ASSESSMENT_MARKER_RULES.has(finding.ruleId));
  return {
    matchKey: stableKey(base),
    sourceKind: base.sourceKind,
    nodeKind: base.nodeKind,
    name: base.name,
    changeKind: hasChangeFinding ? "modified" : "unchanged",
    baseContractId: base.contractId,
    targetContractId: target.contractId,
    classification: maxClassification(findings),
    findings,
  };
}
