import type { CheckFinding, CheckReport, FindingLevel } from "./check-types.js";
import { compareStrings, fingerprintOf, safePathOf, sortFindings, sortNotifications } from "./findings-order.js";
import { sanitizeText } from "./sanitize.js";

/**
 * SARIF 2.1.0 writer (OASIS errata01; raw/context-inject/standards/sarif-oasis-2.1.0.md).
 *
 * Design points, each tied to the spec:
 * - Locations are workspace-relative URIs with `uriBaseId` "%SRCROOT%" (3.4.4); the
 *   `originalUriBaseIds` entry carries no `uri` (3.14.14), so the file holds no machine
 *   path and is byte-identical between machines (Appendix F, determinism). Each path
 *   segment is percent-encoded (RFC 3986, 3.4.3); text and JSON keep the plain path.
 * - `partialFingerprints` hold one sha256 of rule id + stable subject (3.27.16); line
 *   numbers are not part of it, so a finding that only moves keeps its identity.
 * - Baseline-suppressed guard findings carry an accepted `external` suppression (3.35).
 * - `invocations[0].toolExecutionNotifications` states trust and coverage limits with
 *   fixed message templates; there are no timestamps and no raw error text.
 */

export const SARIF_VERSION = "2.1.0";
export const SARIF_SCHEMA_URI =
  "https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json";
export const SRCROOT_BASE_ID = "%SRCROOT%";
export const FINGERPRINT_KEY = "causorynFinding/v1";
const INFORMATION_URI = "https://github.com/MrBekoX/Causoryn";
const MAX_RULE_TEXT = 300;
/** A UTF-16 surrogate without its pair: `encodeURIComponent` throws on it. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

interface SarifMessage {
  readonly text: string;
}

interface SarifRule {
  readonly id: string;
  readonly shortDescription: SarifMessage;
  readonly defaultConfiguration: { readonly level: FindingLevel };
}

interface SarifRegion {
  readonly startLine: number;
  readonly endLine?: number;
}

interface SarifResult {
  readonly ruleId: string;
  readonly ruleIndex: number;
  readonly level: FindingLevel;
  readonly message: SarifMessage;
  readonly locations?: readonly {
    readonly physicalLocation: {
      readonly artifactLocation: { readonly uri: string; readonly uriBaseId: string };
      readonly region?: SarifRegion;
    };
  }[];
  readonly partialFingerprints: Readonly<Record<string, string>>;
  readonly suppressions?: readonly { readonly kind: "external"; readonly status: "accepted" }[];
}

export interface SarifLog {
  readonly $schema: string;
  readonly version: typeof SARIF_VERSION;
  readonly runs: readonly [
    {
      readonly tool: {
        readonly driver: {
          readonly name: string;
          readonly version: string;
          readonly informationUri: string;
          readonly rules: readonly SarifRule[];
        };
      };
      readonly originalUriBaseIds: Readonly<Record<string, { readonly description: SarifMessage }>>;
      readonly invocations: readonly [
        {
          readonly executionSuccessful: true;
          readonly toolExecutionNotifications?: readonly {
            readonly message: SarifMessage;
            readonly level: FindingLevel;
            readonly descriptor: { readonly id: string };
          }[];
        },
      ];
      readonly results: readonly SarifResult[];
    },
  ];
}

function regionOf(finding: CheckFinding): SarifRegion | undefined {
  const start = finding.location?.startLine;
  if (start === undefined || !Number.isSafeInteger(start) || start < 1) return undefined;
  const end = finding.location?.endLine;
  if (end !== undefined && Number.isSafeInteger(end) && end >= start) {
    return { startLine: start, endLine: end };
  }
  return { startLine: start };
}

function buildRules(findings: readonly CheckFinding[]): SarifRule[] {
  const byId = new Map<string, SarifRule>();
  for (const finding of findings) {
    // Keyed by the id as it is written, so two raw ids that sanitise alike cannot make a duplicate rule.
    const id = sanitizeText(finding.ruleId, 200);
    if (byId.has(id)) continue;
    byId.set(id, {
      id,
      shortDescription: { text: sanitizeText(finding.ruleDescription, MAX_RULE_TEXT) || id },
      defaultConfiguration: { level: finding.level },
    });
  }
  return [...byId.values()].sort((a, b) => compareStrings(a.id, b.id));
}

/**
 * The artifact uri of a workspace-relative path: every segment is percent-encoded
 * (RFC 3986, so a space, `#`, `?` or `%` in a file name cannot change what the uri means)
 * and the `/` separators stay. A lone surrogate becomes U+FFFD instead of throwing.
 */
function toArtifactUri(relativePath: string): string {
  return relativePath
    .split("/")
    .map((segment) => encodeURIComponent(segment.replace(LONE_SURROGATE, "�")))
    .join("/");
}

export function buildSarifLog(report: CheckReport): SarifLog {
  const findings = sortFindings(report.findings);
  const rules = buildRules(findings);
  const indexById = new Map(rules.map((rule, index) => [rule.id, index]));

  const results: SarifResult[] = findings.map((finding) => {
    const ruleId = sanitizeText(finding.ruleId, 200);
    const path = safePathOf(finding);
    const region = regionOf(finding);
    const base = {
      ruleId,
      ruleIndex: indexById.get(ruleId) ?? 0,
      level: finding.level,
      message: { text: sanitizeText(finding.message) || ruleId },
    };
    const locations =
      path === undefined
        ? {}
        : {
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: toArtifactUri(path), uriBaseId: SRCROOT_BASE_ID },
                  ...(region === undefined ? {} : { region }),
                },
              },
            ],
          };
    return {
      ...base,
      ...locations,
      partialFingerprints: { [FINGERPRINT_KEY]: fingerprintOf(finding) },
      ...(finding.suppressed ? { suppressions: [{ kind: "external" as const, status: "accepted" as const }] } : {}),
    };
  });

  const notifications = sortNotifications(report.notifications).map((notification) => ({
    message: { text: sanitizeText(notification.message) || notification.code },
    level: notification.level,
    descriptor: { id: sanitizeText(notification.code, 200) },
  }));

  return {
    $schema: SARIF_SCHEMA_URI,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: report.toolName,
            version: report.toolVersion,
            informationUri: INFORMATION_URI,
            rules,
          },
        },
        originalUriBaseIds: {
          [SRCROOT_BASE_ID]: { description: { text: "Root directory of the analysed workspace." } },
        },
        invocations: [
          {
            executionSuccessful: true,
            ...(notifications.length === 0 ? {} : { toolExecutionNotifications: notifications }),
          },
        ],
        results,
      },
    ],
  };
}

/** The SARIF log as pretty-printed JSON with a trailing newline (byte-stable). */
export function serializeSarif(report: CheckReport): string {
  return `${JSON.stringify(buildSarifLog(report), null, 2)}\n`;
}
