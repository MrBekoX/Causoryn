import {
  canonicalJson,
  sha256Hex,
  utf8Encode,
  type JsonValue,
} from "@causoryn/domain";

import type {
  PreflightContractCheck,
  PreflightContractCounterpart,
  PreflightDisambiguationCandidate,
  PreflightDisambiguationEntry,
  PreflightIdentifiedTarget,
  PreflightImpactCandidate,
  PreflightManifest,
  PreflightSourceRevision,
} from "./manifest-types.js";

/* ------------------------------------------------------------------ */
/* Kimlik gövdesi: canonical JSON için explicit JsonValue kurucuları   */
/* (domain snapshot.ts metaJsonValue örüntüsü; tip güvenli, cast yok). */
/* ------------------------------------------------------------------ */

function targetJsonValue(target: PreflightIdentifiedTarget): JsonValue {
  return {
    nodeId: target.nodeId,
    kind: target.kind,
    qualifiedName: target.qualifiedName,
    origin: target.origin,
  };
}

function candidateJsonValue(candidate: PreflightImpactCandidate): JsonValue {
  return {
    id: candidate.id,
    kind: candidate.kind,
    qualifiedName: candidate.qualifiedName,
    certainty: candidate.certainty,
    resolution: candidate.resolution,
    minDepth: candidate.minDepth,
    pathCount: candidate.pathCount,
    pathEvidenceIds: [...candidate.pathEvidenceIds],
    targetNodeIds: [...candidate.targetNodeIds],
  };
}

function counterpartJsonValue(counterpart: PreflightContractCounterpart): JsonValue {
  return {
    nodeId: counterpart.nodeId,
    kind: counterpart.kind,
    qualifiedName: counterpart.qualifiedName,
    ...(counterpart.relativePath === undefined ? {} : { relativePath: counterpart.relativePath }),
    relation: counterpart.relation,
    resolution: counterpart.resolution,
  };
}

/**
 * The link fields are written only when present: a record without them (one a caller passes,
 * or a manifest with no contract link) hashes exactly as before the feature.
 */
function contractCheckJsonValue(check: PreflightContractCheck): JsonValue {
  return {
    contractId: check.contractId,
    status: check.status,
    classification: check.classification,
    ...(check.summary === undefined ? {} : { summary: check.summary }),
    ...(check.relation === undefined ? {} : { relation: check.relation }),
    ...(check.contractName === undefined ? {} : { contractName: check.contractName }),
    ...(check.resolution === undefined ? {} : { resolution: check.resolution }),
    ...(check.counterparts === undefined
      ? {}
      : { counterparts: check.counterparts.map(counterpartJsonValue) }),
    ...(check.counterpartsOmitted === undefined
      ? {}
      : { counterpartsOmitted: check.counterpartsOmitted }),
  };
}

function disambiguationCandidateJsonValue(
  candidate: PreflightDisambiguationCandidate,
): JsonValue {
  return {
    nodeId: candidate.nodeId,
    kind: candidate.kind,
    qualifiedName: candidate.qualifiedName,
    matchBasis: candidate.matchBasis,
  };
}

function disambiguationEntryJsonValue(entry: PreflightDisambiguationEntry): JsonValue {
  return {
    target: entry.target,
    reason: entry.reason,
    candidates: entry.candidates.map(disambiguationCandidateJsonValue),
  };
}

function sourceRevisionJsonValue(revision: PreflightSourceRevision): JsonValue {
  return {
    kind: revision.kind,
    head: revision.head,
    ...(revision.dirty === undefined ? {} : { dirty: revision.dirty }),
  };
}

/** preflightId karmasına giren gövde (kimlik alanı hariç tüm manifest). */
export function manifestBodyJsonValue(manifest: PreflightManifest): JsonValue {
  return {
    baseSnapshotId: manifest.baseSnapshotId,
    intentLabel: manifest.intentLabel,
    identifiedTargets: manifest.identifiedTargets.map(targetJsonValue),
    impactCandidates: manifest.impactCandidates.map(candidateJsonValue),
    contractChecks: manifest.contractChecks.map(contractCheckJsonValue),
    testPlanId: manifest.testPlanId ?? null,
    requiresDisambiguation: manifest.requiresDisambiguation,
    candidateTargets: manifest.candidateTargets.map(disambiguationEntryJsonValue),
    limitations: [...manifest.limitations],
    sourceRevision:
      manifest.sourceRevision === undefined
        ? null
        : sourceRevisionJsonValue(manifest.sourceRevision),
  };
}

/** Canonical JSON SHA-256 preflight manifest identifier. */
export function computePreflightManifestId(manifest: PreflightManifest): string {
  const contentHash = sha256Hex(
    utf8Encode(canonicalJson(manifestBodyJsonValue(manifest))),
  );
  return `preflight:${contentHash}`;
}
