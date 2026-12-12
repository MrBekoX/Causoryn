import {
  ASSESSMENT_MARKER_RULES,
  compareFindings,
  maxClassification,
  type ContractChangeKind,
  type ContractCompatibilityClassification,
  type ContractCompatibilityFinding,
  type ContractCompatibilityReport,
  type ContractPairEvaluation,
} from "./compat-types.js";
import { eventVersionPairFindings } from "./compat-event-version.js";
import { diffGraphqlContract } from "./compat-graphql.js";
import { diffProperties, REQUEST_PROFILE } from "./compat-properties.js";
import { diffResponses } from "./compat-responses.js";
import { ContractDiscoveryError } from "./errors.js";
import { appendAll, compareStrings, sortUnique } from "./order.js";
import { isPlainObject } from "./parse-safety.js";
import type {
  ContractCandidate,
  ContractDiagnostic,
  ContractEvidenceSpan,
  DiscoveryOutput,
} from "./types.js";

// Public vocabulary lives in compat-types.ts (leaf); re-exported for existing importers.
export { compareFindings, maxClassification };
export type {
  ContractChangeKind,
  ContractCompatibilityClassification,
  ContractCompatibilityFinding,
  ContractCompatibilityReport,
  ContractPairEvaluation,
};

const SERIALIZER_UNKNOWN_MARKER = "serializer unknown";

/** Suppressed rule evaluations named in one discovery-partial summary; the rest is only counted. */
const MAX_LISTED_SUPPRESSED = 20;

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

  // GraphQL has its own direction-aware rule set; every other format shares the
  // request-side property rules plus the (OpenAPI) response-side rules.
  // Request bodies read from different media types (e.g. JSON vs XML) are two
  // different surfaces: no property comparison, reported as unknown instead.
  const requestMediaTypesDiffer =
    base.requestMediaType !== undefined &&
    target.requestMediaType !== undefined &&
    base.requestMediaType !== target.requestMediaType;
  const structural =
    base.sourceKind === "graphql"
      ? [diffGraphqlContract(base, target, baseFull, bothFull, pairEvidence)]
      : [
          requestMediaTypesDiffer
            ? { findings: [], suppressed: ["request body (request-media-type-comparison)"] }
            : diffProperties(base.properties, target.properties, REQUEST_PROFILE, {
                sourceKind: base.sourceKind,
                baseFull,
                bothFull,
                evidence: pairEvidence,
              }),
          diffResponses(base, target, pairEvidence),
        ];
  for (const part of structural) {
    appendAll(findings, part.findings);
    appendAll(suppressed, part.suppressed);
  }

  if (suppressed.length > 0) {
    const listed = suppressed.slice(0, MAX_LISTED_SUPPRESSED).join(", ");
    const omitted =
      suppressed.length > MAX_LISTED_SUPPRESSED
        ? `, … and ${String(suppressed.length - MAX_LISTED_SUPPRESSED)} more (${String(suppressed.length)} in total)`
        : "";
    findings.push({
      ruleId: "discovery-partial",
      classification: "unknown",
      summary:
        "these rule evaluations rely on a complete property list, resolved property types, or a readable " +
        "schema/response body and were suppressed because a candidate has certainty=partial, a schema or " +
        "nested object could not be fully read (unresolved reference, composition keywords, depth/node " +
        "cap, unfollowed response $ref) or the two sides read different media types (no fabricated claim " +
        "was produced): " +
        listed +
        omitted,
      evidence: pairEvidence,
    });
  }

  // Gate 7b (b): event version rules judge the structural findings above; they
  // are added AFTER them so they never count as "a structural difference".
  const versionFindings = eventVersionPairFindings(base, target, findings, pairEvidence);

  if (findings.length === 0) {
    findings.push({
      ruleId: "no-change-detected",
      classification: "backward-safe",
      summary: "no structural difference found under this rule set — backward-safe",
      evidence: pairEvidence,
    });
  }
  appendAll(findings, versionFindings);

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
