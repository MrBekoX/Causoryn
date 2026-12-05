import {
  ASSESSMENT_MARKER_RULES,
  clipText,
  type ContractCompatibilityFinding,
} from "./compat-types.js";
import { compareContractCandidates, compareStrings } from "./order.js";
import type { ContractCandidate, ContractEvidenceSpan } from "./types.js";

/**
 * Event contract version rules (gate 7b). The version of an AsyncAPI contract
 * is the document's `info.version` (carried on every channel candidate).
 *
 * - Version line: the major number (`1.4.2` -> `1`); while the major is 0 the
 *   line is `0.<minor>` (semver: anything may change in 0.x, so a minor step is
 *   the signal). A "major bump" is a strictly greater line.
 * - (b) Pair rule: a `breaking_candidate` structural change that does not move
 *   to a greater line is flagged (`event-breaking-without-major-bump`); the
 *   inverse - a greater line without any `breaking_candidate` - is only an
 *   informational note (`event-major-bump-without-breaking-change`).
 * - (a) Alignment rule: producer (`publish`) and consumer (`subscribe`)
 *   candidates of the SAME channel that reference different version lines are
 *   a `risk` (`event-version-mismatch`), reported once per channel.
 * - A version text that is not semver-like (dates, free text) is never
 *   guessed: the verdict is `unknown` with the reason
 *   (`event-version-unparseable`).
 */

export interface ParsedContractVersion {
  /** The trimmed source text. */
  readonly text: string;
  /** `<major>` or, while major is 0, `0.<minor>`. */
  readonly line: string;
  readonly major: number;
  readonly minor: number;
}

/** Versions are short; anything longer is not a version (also bounds hostile input). */
const MAX_VERSION_TEXT = 64;
/** Same digit cap as the SQL scanner: no unsafe-integer arithmetic. */
const MAX_COMPONENT_DIGITS = 9;
/** Distinct lines listed in one summary; the rest is counted. */
const MAX_LISTED_LINES = 10;

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isSuffixChar(code: number): boolean {
  return (
    isDigit(code) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 46 /* . */ ||
    code === 43 /* + */ ||
    code === 45 /* - */
  );
}

/**
 * Reads `v? N (. N (. N)?)? ((-|+) suffix)?`. A suffix is only accepted after
 * at least a minor component, so date-like texts (`2024-05-01`) stay
 * unparseable instead of being read as major 2024. Single linear pass.
 */
export function parseContractVersion(raw: string): ParsedContractVersion | undefined {
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_VERSION_TEXT) return undefined;
  let index = 0;
  const first = text.charCodeAt(0);
  if (first === 118 /* v */ || first === 86 /* V */) index = 1;

  const components: number[] = [];
  while (components.length < 3) {
    const start = index;
    while (index < text.length && isDigit(text.charCodeAt(index))) index += 1;
    const digits = index - start;
    if (digits === 0 || digits > MAX_COMPONENT_DIGITS) return undefined;
    components.push(Number(text.slice(start, index)));
    if (index < text.length && text.charAt(index) === "." && components.length < 3) {
      index += 1;
      continue;
    }
    break;
  }
  if (index < text.length) {
    const sign = text.charAt(index);
    if ((sign !== "-" && sign !== "+") || components.length < 2 || index + 1 >= text.length) return undefined;
    for (let cursor = index + 1; cursor < text.length; cursor += 1) {
      if (!isSuffixChar(text.charCodeAt(cursor))) return undefined;
    }
  }
  const major = components[0] ?? 0;
  const minor = components[1] ?? 0;
  return { text, line: major > 0 ? String(major) : `0.${String(minor)}`, major, minor };
}

/** Negative / zero / positive like a comparator, on version lines only. */
function compareLines(a: ParsedContractVersion, b: ParsedContractVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  return a.major === 0 ? a.minor - b.minor : 0;
}

function describeVersion(version: string | undefined): string {
  return version === undefined ? "none" : `"${clipText(version)}"`;
}

function listLines(lines: readonly ParsedContractVersion[]): string {
  const listed = lines.slice(0, MAX_LISTED_LINES).map((entry) => entry.line);
  const rest = lines.length - listed.length;
  return `[${listed.join(", ")}${rest > 0 ? `, +${String(rest)} more` : ""}]`;
}

/**
 * Pair rule (b). `structural` are the findings the property/response rules
 * already produced for this pair; the version rule only adds to them.
 */
export function eventVersionPairFindings(
  base: ContractCandidate,
  target: ContractCandidate,
  structural: readonly ContractCompatibilityFinding[],
  evidence: readonly ContractEvidenceSpan[],
): ContractCompatibilityFinding[] {
  if (base.contractVersion === undefined && target.contractVersion === undefined) return [];
  const hasChange = structural.some((finding) => !ASSESSMENT_MARKER_RULES.has(finding.ruleId));
  const hasBreaking = structural.some((finding) => finding.classification === "breaking_candidate");

  const baseVersion = base.contractVersion === undefined ? undefined : parseContractVersion(base.contractVersion);
  const targetVersion = target.contractVersion === undefined ? undefined : parseContractVersion(target.contractVersion);
  if (baseVersion === undefined || targetVersion === undefined) {
    if (!hasChange) return [];
    return [
      {
        ruleId: "event-version-unparseable",
        classification: "unknown",
        summary:
          `event version cannot be compared (base: ${describeVersion(base.contractVersion)}, ` +
          `target: ${describeVersion(target.contractVersion)}) — it is missing or not semver-like, so whether a ` +
          "major bump accompanies the change cannot be judged (unknown, no fabricated verdict)",
        evidence,
      },
    ];
  }

  const bumped = baseVersion.line !== targetVersion.line && compareLines(targetVersion, baseVersion) > 0;
  const range = `"${clipText(baseVersion.text)}" -> "${clipText(targetVersion.text)}"`;
  if (hasBreaking && !bumped) {
    return [
      {
        ruleId: "event-breaking-without-major-bump",
        classification: "breaking_candidate",
        summary:
          `event version ${range} (line ${baseVersion.line} -> ${targetVersion.line}) is not a major bump, but the ` +
          "change is a breaking_candidate — a breaking event change is expected to start a new major version line",
        evidence,
      },
    ];
  }
  if (!hasBreaking && bumped) {
    return [
      {
        ruleId: "event-major-bump-without-breaking-change",
        classification: "backward-safe",
        summary:
          `event version ${range} moves from line ${baseVersion.line} to ${targetVersion.line}, but no breaking_candidate ` +
          "change was found under this rule set — informational (the bump may be intentional or cover changes " +
          "this rule set cannot see)",
        evidence,
      },
    ];
  }
  return [];
}

interface ChannelSides {
  readonly producers: ContractCandidate[];
  readonly consumers: ContractCandidate[];
}

interface ReadVersion {
  readonly candidate: ContractCandidate;
  readonly version: ParsedContractVersion;
}

function distinctLines(entries: readonly ReadVersion[]): ParsedContractVersion[] {
  const byLine = new Map<string, ParsedContractVersion>();
  for (const entry of entries) if (!byLine.has(entry.version.line)) byLine.set(entry.version.line, entry.version);
  return [...byLine.values()].sort(compareLines);
}

/**
 * Alignment rule (a): one finding per channel at most for a mismatch and one
 * for unreadable versions. Input order does not matter.
 */
export function eventVersionAlignmentFindings(
  candidates: readonly ContractCandidate[],
): ContractCompatibilityFinding[] {
  const byTopic = new Map<string, ChannelSides>();
  for (const candidate of [...candidates].sort(compareContractCandidates)) {
    if (candidate.sourceKind !== "asyncapi" || candidate.topic === undefined) continue;
    if (candidate.channelDirection === undefined || candidate.contractVersion === undefined) continue;
    let sides = byTopic.get(candidate.topic);
    if (sides === undefined) {
      sides = { producers: [], consumers: [] };
      byTopic.set(candidate.topic, sides);
    }
    (candidate.channelDirection === "publish" ? sides.producers : sides.consumers).push(candidate);
  }

  const findings: ContractCompatibilityFinding[] = [];
  for (const topic of [...byTopic.keys()].sort(compareStrings)) {
    const sides = byTopic.get(topic) as ChannelSides;
    if (sides.producers.length === 0 || sides.consumers.length === 0) continue;

    const readable = (side: readonly ContractCandidate[]): ReadVersion[] => {
      const out: ReadVersion[] = [];
      for (const candidate of side) {
        const version = parseContractVersion(candidate.contractVersion as string);
        if (version !== undefined) out.push({ candidate, version });
      }
      return out;
    };
    const producers = readable(sides.producers);
    const consumers = readable(sides.consumers);

    const unreadable = [...sides.producers, ...sides.consumers].filter(
      (candidate) => parseContractVersion(candidate.contractVersion as string) === undefined,
    );
    if (unreadable.length > 0) {
      const first = unreadable[0] as ContractCandidate;
      findings.push({
        ruleId: "event-version-unparseable",
        classification: "unknown",
        summary:
          `channel "${clipText(topic)}": ${String(unreadable.length)} producer/consumer document(s) carry a version that is ` +
          `not semver-like (first: ${describeVersion(first.contractVersion)} in ${clipText(first.evidence.relativePath)}), ` +
          "so version alignment cannot be judged (unknown, no fabricated verdict)",
        evidence: unreadable.slice(0, 2).map((candidate) => candidate.evidence),
      });
    }

    const producerLines = distinctLines(producers);
    const consumerLines = distinctLines(consumers);
    if (producerLines.length === 0 || consumerLines.length === 0) continue;
    const union = new Set([...producerLines, ...consumerLines].map((entry) => entry.line));
    if (union.size < 2) continue;

    const firstProducer = producers[0] as ReadVersion;
    const differingConsumer = consumers.find((entry) => entry.version.line !== firstProducer.version.line);
    let producer = firstProducer;
    let consumer = differingConsumer;
    if (consumer === undefined) {
      const firstConsumer = consumers[0] as ReadVersion;
      producer = producers.find((entry) => entry.version.line !== firstConsumer.version.line) as ReadVersion;
      consumer = firstConsumer;
    }
    findings.push({
      ruleId: "event-version-mismatch",
      classification: "risk",
      summary:
        `channel "${clipText(topic)}": producers reference version line ${listLines(producerLines)} but consumers ` +
        `reference ${listLines(consumerLines)} (e.g. producer "${clipText(producer.version.text)}" in ` +
        `${clipText(producer.candidate.evidence.relativePath)}, consumer "${clipText(consumer.version.text)}" in ` +
        `${clipText(consumer.candidate.evidence.relativePath)}) — the two sides of one channel are on different ` +
        "major versions",
      evidence: [producer.candidate.evidence, consumer.candidate.evidence],
    });
  }
  return findings;
}
