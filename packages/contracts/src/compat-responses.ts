import { RESPONSE_PROFILE, diffProperties, type PropertyDiffResult } from "./compat-properties.js";
import { clipReason, clipText, type ContractCompatibilityFinding } from "./compat-types.js";
import { appendAll } from "./order.js";
import { classifyTypeChange, compareTypes } from "./type-compat.js";
import type { ContractCandidate, ContractEvidenceSpan, ContractResponseShape } from "./types.js";

/**
 * Response-side compatibility (gate 7a). Consumers READ responses, so the
 * request-side directions are mirrored: removing a property, making a required
 * property optional or an incompatible type change breaks them, while added
 * properties are safe (see `RESPONSE_PROFILE`).
 *
 * Responses are matched by status (case-insensitive: `2XX` = `2xx`). A response
 * whose schema discovery could not read (external or unresolved `$ref`,
 * composition keywords, an unfollowed `$ref` response object) or whose two sides
 * read different media types is never compared property by property: it is
 * reported once as suppressed so the caller emits `discovery-partial` instead of
 * a false "everything was removed" or "nothing changed".
 */

function byStatus(responses: readonly ContractResponseShape[] | undefined): Map<string, ContractResponseShape> {
  const map = new Map<string, ContractResponseShape>();
  for (const response of responses ?? []) {
    const key = response.status.toUpperCase();
    if (!map.has(key)) map.set(key, response);
  }
  return map;
}

function isSuccessStatus(status: string): boolean {
  return status.startsWith("2");
}

function sortedUnion(a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

export function diffResponses(
  base: ContractCandidate,
  target: ContractCandidate,
  evidence: readonly ContractEvidenceSpan[],
): PropertyDiffResult {
  const findings: ContractCompatibilityFinding[] = [];
  const suppressed: string[] = [];
  const baseResponses = byStatus(base.responses);
  const targetResponses = byStatus(target.responses);

  for (const status of sortedUnion(baseResponses, targetResponses)) {
    const before = baseResponses.get(status);
    const after = targetResponses.get(status);
    const label = `response ${status}`;

    if (before !== undefined && after === undefined) {
      if (before.presenceUnknown === true) {
        // An unfollowed `$ref` response object: whether it declared a body is unknown.
        suppressed.push(`${label} (response-schema-comparison)`);
        continue;
      }
      const success = isSuccessStatus(status);
      findings.push({
        ruleId: "response-schema-removed",
        classification: success ? "breaking_candidate" : "risk",
        summary:
          `${label} no longer declares a body schema in the target — consumers lose its documented shape ` +
          `(${success ? "success response → breaking_candidate" : "non-success response → risk"})`,
        property: label,
        evidence,
      });
      continue;
    }
    if (before === undefined && after !== undefined) {
      if (after.presenceUnknown === true) {
        suppressed.push(`${label} (response-schema-comparison)`);
        continue;
      }
      findings.push({
        ruleId: "response-schema-added",
        classification: "backward-safe",
        summary: `${label} is new in the target (addition; existing consumers are unaffected)`,
        property: label,
        evidence,
      });
      continue;
    }
    if (before === undefined || after === undefined) continue;

    if (!before.resolved || !after.resolved) {
      suppressed.push(`${label} (response-property-comparison)`);
      continue;
    }
    if (before.mediaType !== undefined && after.mediaType !== undefined && before.mediaType !== after.mediaType) {
      // Two different bodies (e.g. JSON vs XML) are not the same contract surface.
      suppressed.push(`${label} (response-media-type-comparison)`);
      continue;
    }
    if (before.bodyType !== undefined && after.bodyType !== undefined) {
      const comparison = compareTypes(base.sourceKind, before.bodyType, after.bodyType);
      if (before.bodyType === after.bodyType) {
        if (comparison.relation === "undecidable") {
          suppressed.push(`${label} (response-body-type-changed)`);
        }
      } else if (comparison.relation !== "equal") {
        const classification = classifyTypeChange(comparison.relation, "response");
        findings.push({
          ruleId: "response-body-type-changed",
          classification,
          summary:
            `${label} body type changed from "${clipText(before.bodyType)}" to "${clipText(after.bodyType)}" — ` +
            `${clipReason(comparison.reason)} (response side: ${comparison.relation} → ${classification})`,
          property: label,
          evidence,
        });
      }
    }
    const diff = diffProperties(before.properties, after.properties, RESPONSE_PROFILE, {
      sourceKind: base.sourceKind,
      baseFull: true,
      bothFull: true,
      evidence,
      scope: label,
    });
    appendAll(findings, diff.findings);
    appendAll(suppressed, diff.suppressed);
  }
  return { findings, suppressed };
}
