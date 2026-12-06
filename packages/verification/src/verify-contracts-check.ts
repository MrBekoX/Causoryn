import type { SnapshotGraph } from "@causoryn/domain";
import {
  MAX_QUALIFIED_NAME_CHARS,
  replaceControlCharacters,
  type ContractChangeRecord,
  type ContractDriftItem,
  type ContractDriftResult,
} from "@causoryn/contracts";

import {
  VERIFY_CONTRACT_DRIFT_LIST_MAX,
  VERIFY_CONTRACT_LIST_MAX,
  VERIFY_CONTRACT_PRODUCER_LOSS_MAX,
  VERIFY_CONTRACT_SPEC_CHANGES,
  VERIFY_CONTRACT_SPEC_REASONS,
  type ContractsCheckResult,
  type VerifyCheckName,
  type VerifyContractDriftEntry,
  type VerifyContractLink,
  type VerifyContractSpecEntry,
} from "./types.js";
import { deriveContractLinks } from "./verify-contract-links.js";
import { cmp, invalid, sortedUnique } from "./verify-inputs.js";

/** Fixed statement every evaluated contracts check carries (what the records can and cannot say). */
const COMPATIBILITY_LIMITATION =
  "the contracts check reflects contract drift records; actual compatibility can differ by framework, serializer, or runtime, so cases that cannot be decided statically are reported as unknown";

const NOTHING_COMPARED_LIMITATION =
  "no changed contract spec files and no contract links from changed code were found; nothing was compared";

const SPEC_REASONS: ReadonlySet<string> = new Set(VERIFY_CONTRACT_SPEC_REASONS);
const SPEC_CHANGES: ReadonlySet<string> = new Set(VERIFY_CONTRACT_SPEC_CHANGES);

/** Longest drift summary a record carries. */
const MAX_SUMMARY_CHARS = 1000;

const COMPATIBILITY_RANK: Readonly<Record<VerifyContractDriftEntry["compatibility"], number>> = {
  breaking_candidate: 0,
  risk: 1,
  unknown: 2,
};

/** D3 ContractDriftResult kabuk doğrulaması (array alanları). */
function assertDriftResult(drift: ContractDriftResult): void {
  const arrayFields = [
    "contractChanges",
    "breakingCandidates",
    "risks",
    "unknowns",
    "impactedEdges",
    "unconsumedChanges",
    "unattachedFindings",
    "evaluations",
  ] as const;
  for (const field of arrayFields) {
    if (!Array.isArray(drift[field])) {
      throw invalid(
        `contractDrift input failed validation: the ${field} array is required (expects detectContractDrift output)`,
      );
    }
  }
  if (!Array.isArray(drift.rationale)) {
    throw invalid(
      "contractDrift input failed validation: the rationale array is required",
    );
  }
}

/**
 * Spec-derived text reaches the report only printable and bounded: control characters (and the Unicode line
 * separators) become U+FFFD, and text over `max` UTF-16 units is cut with an ellipsis, never in the middle of a
 * surrogate pair. Text that is already fine is returned unchanged, so existing reports keep their bytes.
 */
function printable(value: string, max: number): string {
  const text = replaceControlCharacters(value);
  if (text.length <= max) return text;
  const end = max - 1;
  const cut = /[\ud800-\udbff]/u.test(text.charAt(end - 1)) ? end - 1 : end;
  return `${text.slice(0, cut)}…`;
}

function driftEntryOf(
  item: ContractDriftItem,
  compatibility: VerifyContractDriftEntry["compatibility"],
): VerifyContractDriftEntry {
  return {
    matchKey: printable(item.matchKey, MAX_QUALIFIED_NAME_CHARS),
    contractId: item.contractId,
    name: printable(item.name, MAX_QUALIFIED_NAME_CHARS),
    changeKind: item.changeKind,
    compatibility,
    summary: printable(item.summary, MAX_SUMMARY_CHARS),
  };
}

/** A drift record from the link derivation (its text comes from snapshot nodes) gets the same output bounds. */
function clipEntry(entry: VerifyContractDriftEntry): VerifyContractDriftEntry {
  return {
    ...entry,
    matchKey: printable(entry.matchKey, MAX_QUALIFIED_NAME_CHARS),
    name: printable(entry.name, MAX_QUALIFIED_NAME_CHARS),
    summary: printable(entry.summary, MAX_SUMMARY_CHARS),
  };
}

function compareDrift(a: VerifyContractDriftEntry, b: VerifyContractDriftEntry): number {
  return cmp(a.matchKey, b.matchKey) || cmp(a.contractId, b.contractId) || cmp(a.compatibility, b.compatibility);
}

function normalizeSpecs(specs: readonly VerifyContractSpecEntry[]): VerifyContractSpecEntry[] {
  const seen = new Set<string>();
  const normalized: VerifyContractSpecEntry[] = [];
  for (const spec of specs) {
    if (typeof spec.relativePath !== "string" || spec.relativePath.length === 0) {
      throw invalid("contractSpecs entry must name a relativePath");
    }
    if (seen.has(spec.relativePath)) {
      throw invalid(`contractSpecs lists the same spec twice (duplicate path): ${spec.relativePath}`);
    }
    seen.add(spec.relativePath);
    if (!SPEC_CHANGES.has(spec.change)) {
      throw invalid(`contractSpecs entry ${spec.relativePath} has an unknown change`);
    }
    if (spec.classification === "unclassified") {
      if (spec.reason === undefined || !SPEC_REASONS.has(spec.reason)) {
        throw invalid(`contractSpecs entry ${spec.relativePath} is unclassified and needs a known reason`);
      }
    } else if (spec.reason !== undefined) {
      throw invalid(`contractSpecs entry ${spec.relativePath} is classified and must not carry a reason`);
    }
    normalized.push({
      relativePath: spec.relativePath,
      change: spec.change,
      classification: spec.classification,
      ...(spec.reason === undefined ? {} : { reason: spec.reason }),
    });
  }
  return normalized.sort((a, b) => cmp(a.relativePath, b.relativePath));
}

/** At most `VERIFY_CONTRACT_LIST_MAX` entries; every unclassified file is kept first, the list stays in path order. */
function cutSpecs(specs: readonly VerifyContractSpecEntry[]): VerifyContractSpecEntry[] {
  if (specs.length <= VERIFY_CONTRACT_LIST_MAX) return [...specs];
  const unclassified = specs.filter((spec) => spec.classification === "unclassified");
  const classified = specs.filter((spec) => spec.classification === "classified");
  return [...unclassified, ...classified].slice(0, VERIFY_CONTRACT_LIST_MAX).sort((a, b) => cmp(a.relativePath, b.relativePath));
}

function reasonCounts(specs: readonly VerifyContractSpecEntry[]): string {
  const counts = new Map<string, number>();
  for (const spec of specs) {
    if (spec.reason !== undefined) counts.set(spec.reason, (counts.get(spec.reason) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => cmp(a, b))
    .map(([reason, count]) => `${reason}: ${String(count)}`)
    .join(", ");
}

/**
 * The drift records the output lists: all of them under the cap, otherwise the most severe ones (breaking
 * candidates, then risks, then unknowns), still in the standard order. `cut` is what was left out.
 */
function cutDrift(entries: readonly VerifyContractDriftEntry[]): {
  readonly listed: VerifyContractDriftEntry[];
  readonly cut: VerifyContractDriftEntry[];
} {
  if (entries.length <= VERIFY_CONTRACT_DRIFT_LIST_MAX) return { listed: [...entries], cut: [] };
  const ranked = [...entries].sort(
    (a, b) => COMPATIBILITY_RANK[a.compatibility] - COMPATIBILITY_RANK[b.compatibility] || compareDrift(a, b),
  );
  return {
    listed: ranked.slice(0, VERIFY_CONTRACT_DRIFT_LIST_MAX).sort(compareDrift),
    cut: ranked.slice(VERIFY_CONTRACT_DRIFT_LIST_MAX),
  };
}

function compareChanges(a: ContractChangeRecord, b: ContractChangeRecord): number {
  return cmp(a.contractId, b.contractId) || cmp(a.changeKind, b.changeKind) || cmp(a.summary, b.summary);
}

export interface ContractsCheckInput {
  readonly requested: ReadonlySet<VerifyCheckName>;
  readonly contractDrift: ContractDriftResult | undefined;
  readonly specs: readonly VerifyContractSpecEntry[] | undefined;
  readonly notes: readonly string[] | undefined;
  readonly coverageGaps: readonly string[] | undefined;
  /** The two snapshots without the derived Package/Module layer (the contract links are read from them). */
  readonly baseView: SnapshotGraph;
  readonly targetView: SnapshotGraph;
}

export interface ContractsEvaluation {
  readonly contracts: ContractsCheckResult;
  /** The drift records the report lists (cut at {@link VERIFY_CONTRACT_DRIFT_LIST_MAX}). */
  readonly contractDriftEntries: VerifyContractDriftEntry[];
  /** Every drift record, uncut: the verdict is computed from this list, never from the listed one. */
  readonly allDriftEntries: VerifyContractDriftEntry[];
  /** Verdict detail of a `partial` check (undefined when the check is not partial). */
  readonly partialDetail: string | undefined;
}

/** 8) contracts denetimi: D2/D3 kayıtlarının sınıflama eşlemesi + indeksli kontrat bağlantıları. */
export function evaluateContractsCheck(
  input: ContractsCheckInput,
  unknowns: string[],
  evidence: Set<string>,
): ContractsEvaluation {
  const { requested, contractDrift } = input;
  if (!requested.has("contracts")) {
    return {
      contracts: {
        status: "not_requested",
        drift: [],
        unconsumedChanges: [],
        evidenceIds: [],
        limitations: [`"contracts" check not requested (checks parameter)`],
      },
      contractDriftEntries: [],
      allDriftEntries: [],
      partialDetail: undefined,
    };
  }
  // Text from the host (notes, gaps, spec paths) is neutralised where it is written out, like every other string.
  const notes = sortedUnique((input.notes ?? []).map(replaceControlCharacters));
  if (contractDrift === undefined) {
    const note =
      "contracts check not evaluated: no contract drift result provided (expects detectContractDrift output)";
    unknowns.push(note);
    return {
      contracts: {
        status: "not_evaluated",
        drift: [],
        unconsumedChanges: [],
        evidenceIds: [],
        limitations: [note, ...notes],
      },
      contractDriftEntries: [],
      allDriftEntries: [],
      partialDetail: undefined,
    };
  }
  assertDriftResult(contractDrift);

  const specs = input.specs === undefined ? undefined : normalizeSpecs(input.specs);
  const coverageGaps = sortedUnique((input.coverageGaps ?? []).map(replaceControlCharacters));
  const derivation = deriveContractLinks(input.baseView, input.targetView);
  const limitations: string[] = [COMPATIBILITY_LIMITATION];

  // Drift records. The verdict sees every record; the report lists a bounded, most-severe-first selection.
  const engineEntries: VerifyContractDriftEntry[] = [
    ...contractDrift.breakingCandidates.map((item) => driftEntryOf(item, "breaking_candidate")),
    ...contractDrift.risks.map((item) => driftEntryOf(item, "risk")),
    ...contractDrift.unknowns.map((item) => driftEntryOf(item, "unknown")),
  ];
  const lostProducers = derivation.lostProducerRisks.map(clipEntry);
  const listedLostProducers = lostProducers.slice(0, VERIFY_CONTRACT_PRODUCER_LOSS_MAX);
  const allDriftEntries = [...engineEntries, ...lostProducers].sort(compareDrift);
  const { listed: contractDriftEntries, cut: cutEntries } = cutDrift(
    [...engineEntries, ...listedLostProducers].sort(compareDrift),
  );
  if (cutEntries.length > 0) {
    limitations.push(
      `contract drift list truncated to ${String(VERIFY_CONTRACT_DRIFT_LIST_MAX)} of ${String(contractDriftEntries.length + cutEntries.length)} record(s) (breaking candidates first); the verdict counts every record`,
    );
  }
  if (lostProducers.length > listedLostProducers.length) {
    limitations.push(
      `${String(lostProducers.length - listedLostProducers.length)} more contracts lost their last producer`,
    );
  }
  for (const entry of contractDriftEntries) {
    if (entry.compatibility === "unknown") {
      unknowns.push(
        `contract "${entry.contractId}" (${entry.matchKey}): classification unknown — ${entry.summary}`,
      );
    }
  }
  const cutUnknown = cutEntries.filter((entry) => entry.compatibility === "unknown").length;
  if (cutUnknown > 0) {
    unknowns.push(
      `${String(cutUnknown)} more contract drift record(s) classified unknown are not listed individually (the drift list is cut at ${String(VERIFY_CONTRACT_DRIFT_LIST_MAX)})`,
    );
  }

  const allUnconsumed = [...contractDrift.unconsumedChanges].sort(compareChanges);
  const unconsumedChanges = allUnconsumed
    .slice(0, VERIFY_CONTRACT_DRIFT_LIST_MAX)
    .map((change) => ({ ...change, summary: printable(change.summary, MAX_SUMMARY_CHARS) }));
  if (allUnconsumed.length > unconsumedChanges.length) {
    limitations.push(
      `unconsumed contract change list truncated to ${String(VERIFY_CONTRACT_DRIFT_LIST_MAX)} of ${String(allUnconsumed.length)} change(s)`,
    );
    unknowns.push(
      `${String(allUnconsumed.length - unconsumedChanges.length)} more contract change(s) have no consumer edge and are not listed individually`,
    );
  }
  for (const change of unconsumedChanges) {
    unknowns.push(
      `contract "${change.contractId}": no consumer edge found; impact could not be evaluated (unresolved consumers)`,
    );
  }

  const links: VerifyContractLink[] = derivation.links.slice(0, VERIFY_CONTRACT_LIST_MAX);
  if (derivation.links.length > VERIFY_CONTRACT_LIST_MAX) {
    limitations.push(
      `contract link list truncated to ${String(VERIFY_CONTRACT_LIST_MAX)} of ${String(derivation.links.length)} link(s) (lost first, then added, then retained)`,
    );
  }
  const linkEvidence = sortedUnique(links.flatMap((link) => [...link.evidenceIds]));
  for (const id of linkEvidence) evidence.add(id);

  let listedSpecs: VerifyContractSpecEntry[] = [];
  let partialDetail: string | undefined;
  if (specs !== undefined) {
    listedSpecs = cutSpecs(specs).map((spec) => ({ ...spec, relativePath: replaceControlCharacters(spec.relativePath) }));
    if (specs.length > VERIFY_CONTRACT_LIST_MAX) {
      limitations.push(
        `contract spec list truncated to ${String(VERIFY_CONTRACT_LIST_MAX)} of ${String(specs.length)} changed file(s) (unclassified files first)`,
      );
    }
    // With a coverage gap on record the statement "nothing changed" would be untrue: the gap says what was missed.
    if (specs.length === 0 && derivation.links.length === 0 && coverageGaps.length === 0) {
      limitations.push(NOTHING_COMPARED_LIMITATION);
    }
    const unclassified = specs.filter((spec) => spec.classification === "unclassified");
    const parts: string[] = [];
    if (unclassified.length > 0) {
      parts.push(
        `${String(unclassified.length)} changed contract spec file(s) could not be classified (${reasonCounts(unclassified)})`,
      );
    }
    if (coverageGaps.length > 0) {
      parts.push(`${String(coverageGaps.length)} contract coverage gap(s) were reported (see the check limitations)`);
    }
    if (parts.length > 0) partialDetail = parts.join("; ");
  } else if (coverageGaps.length > 0) {
    partialDetail = `${String(coverageGaps.length)} contract coverage gap(s) were reported (see the check limitations)`;
  }
  limitations.push(...coverageGaps, ...notes);

  const contracts: ContractsCheckResult = {
    status: partialDetail === undefined ? "evaluated" : "partial",
    drift: contractDriftEntries,
    unconsumedChanges,
    evidenceIds: linkEvidence,
    limitations,
    ...(listedSpecs.length === 0 ? {} : { specs: listedSpecs }),
    ...(links.length === 0 ? {} : { links }),
  };
  return { contracts, contractDriftEntries, allDriftEntries, partialDetail };
}
