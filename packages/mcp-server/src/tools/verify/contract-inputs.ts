import {
  MAX_QUALIFIED_NAME_CHARS,
  detectContractDrift,
  type ContractDriftResult,
} from "@causoryn/contracts";
import type { SnapshotGraph } from "@causoryn/domain";
import type { IndexDiagnostic } from "@causoryn/indexing";
import { VERIFY_CONTRACT_LIST_MAX, type VerifyContractSpecEntry } from "@causoryn/verification";

import { hasContractLayer } from "../shared/contract-layer.js";
import type { VerificationServiceDeps } from "../shared/service-deps.js";
import { baseInventoryHashes, contractCoverageGaps } from "./contract-coverage.js";
import {
  MAX_CONTRACT_SPEC_TEXT_BYTES,
  changeOf,
  compareSpec,
  unclassified,
  type ComparedSpec,
  type SpecCompareParams,
} from "./contract-spec-compare.js";
import { changedSpecPaths, contractEdgeIndex } from "./contract-snapshot-view.js";

/**
 * Inputs of the contracts check of causoryn_verify_change. All I/O of the check lives here;
 * the verification core stays pure.
 *
 * The check compares each contract spec file that changed (by the content hash the two snapshots
 * recorded) in two states: the BEFORE state is the file at the trusted git commit, read as a blob by
 * SHA; the AFTER state is the working-tree file, read through the workspace access policy. Both go
 * through the same bounded discovery the index uses and then through the compatibility engine, one spec
 * at a time. A spec that cannot be compared is never guessed: it becomes an `unclassified` entry with a
 * fixed reason, so the check reports `partial` instead of a clean pass. Nothing from a parser, git or the
 * file system reaches the output except fixed codes and counts.
 */

const NO_BASE_INDEX_NOTE =
  "base snapshot has no contract index (it was indexed before the contract layer existed); re-index the workspace so contract specs can be compared";
const NO_TARGET_INDEX_NOTE =
  "the working-tree projection has no contract index; contract specs could not be compared";
const NO_INDEX_WARNING =
  "contracts check could not be evaluated: the base snapshot has no contract index; re-index the workspace and run causoryn_verify_change again (verdict is inconclusive)";
const BOUNDS_NOTE =
  `contract spec comparison is bounded to ${String(VERIFY_CONTRACT_LIST_MAX)} changed files and ${String(MAX_CONTRACT_SPEC_TEXT_BYTES / (1024 * 1024))} MiB of spec text per run`;
const COMMITTED_CHANGE_LIMITATION =
  "a spec change that was committed after the base snapshot is not seen as a change (the ref holds the same text as the working tree), and one that was committed and then edited again is compared against the committed text, so only the later edit is seen; pass baseRef (the commit the change started from) or preflightId to compare against the state before the change";

export interface ContractVerifyInputs {
  readonly contractDrift: ContractDriftResult | undefined;
  readonly contractSpecs: readonly VerifyContractSpecEntry[] | undefined;
  readonly contractNotes: readonly string[];
  readonly contractCoverageGaps: readonly string[];
  /** Envelope warning for the case the check cannot run at all. */
  readonly warning: string | undefined;
}

/** What the working-tree projection said about the contract specs it indexed. */
export interface ProjectionCoverage {
  readonly diagnostics: readonly IndexDiagnostic[];
  /** Content hash of every inventory file of the projection, by workspace-relative path. */
  readonly fileHashes: ReadonlyMap<string, string>;
}

export interface ContractInputParams {
  readonly deps: VerificationServiceDeps;
  readonly canonicalRoot: string;
  readonly baseSnapshot: SnapshotGraph;
  readonly targetSnapshot: SnapshotGraph;
  readonly projection: ProjectionCoverage;
  /** The ref the commit came from (explicit baseRef, manifest head or HEAD); only used in notes. */
  readonly trustedBaseRef: string;
  /** True when the caller passed `baseRef`: the user chose the before state, so it is not checked against the base snapshot. */
  readonly explicitBaseRef: boolean;
  /** SHA of the trusted commit, or undefined when the ref could not be resolved. */
  readonly trustedCommit: string | undefined;
}

function refNotes(
  params: ContractInputParams,
  hasChangedSpecs: boolean,
  hasBaseSpecs: boolean,
  committedChangeSeen: boolean,
): string[] {
  if (!hasChangedSpecs) return [];
  const { trustedCommit, trustedBaseRef } = params;
  if (trustedCommit === undefined) {
    return hasBaseSpecs
      ? [
          `no git commit could be resolved for ref ${trustedBaseRef}, so the before side of changed contract specs could not be read`,
        ]
      : [];
  }
  return [
    `contract specs were compared at git ref ${trustedBaseRef} (commit ${trustedCommit.slice(0, 12)}) against the working tree; the before side of a changed spec is read from that commit, not from the base snapshot`,
    "if the base snapshot was indexed from a working tree that differed from that commit, spec edits already present then are reported as drift against the commit, and a spec unchanged since the base snapshot is not compared even when it differs from the commit",
    // The caveat is true only for a spec whose ref is not the base state; a run that compared every spec exactly
    // (or against a ref the user named) does not carry it.
    ...(committedChangeSeen ? [COMMITTED_CHANGE_LIMITATION] : []),
  ];
}

function refMismatchGap(count: number): string {
  return `${String(count)} spec(s) compared against a ref that is not the base snapshot state; drift is reported relative to the ref, so an edit that was already in the working tree when the base snapshot was taken, or was committed since, is reported or hidden relative to the ref and the result is incomplete`;
}

/** The per-spec drift results as one result; concatenation in spec path order keeps it deterministic. */
function mergeDrift(results: readonly ContractDriftResult[]): ContractDriftResult {
  if (results.length === 0) {
    return detectContractDrift({
      base: { contracts: [], diagnostics: [] },
      target: { contracts: [], diagnostics: [] },
      baseEdges: [],
      targetEdges: [],
    });
  }
  return {
    contractChanges: results.flatMap((result) => result.contractChanges),
    breakingCandidates: results.flatMap((result) => result.breakingCandidates),
    risks: results.flatMap((result) => result.risks),
    unknowns: results.flatMap((result) => result.unknowns),
    impactedEdges: results.flatMap((result) => result.impactedEdges),
    unconsumedChanges: results.flatMap((result) => result.unconsumedChanges),
    unattachedFindings: results.flatMap((result) => result.unattachedFindings),
    evaluations: results.flatMap((result) => result.evaluations),
    rationale: results.flatMap((result) => result.rationale),
  };
}

/** Builds the pure-core inputs of the contracts check; never throws for a spec it cannot read. */
export async function loadContractInputs(params: ContractInputParams): Promise<ContractVerifyInputs> {
  const { baseSnapshot, targetSnapshot } = params;
  const missingIndexNote = !hasContractLayer(baseSnapshot.meta.analyzerFingerprint)
    ? NO_BASE_INDEX_NOTE
    : !hasContractLayer(targetSnapshot.meta.analyzerFingerprint)
      ? NO_TARGET_INDEX_NOTE
      : undefined;
  if (missingIndexNote !== undefined) {
    return {
      contractDrift: undefined,
      contractSpecs: undefined,
      contractNotes: [missingIndexNote],
      contractCoverageGaps: [],
      warning: NO_INDEX_WARNING,
    };
  }

  const changed = changedSpecPaths(baseSnapshot, targetSnapshot);
  // One pass over each snapshot's edges, however many specs changed (not two passes per spec).
  const compareParams: SpecCompareParams = {
    deps: params.deps,
    canonicalRoot: params.canonicalRoot,
    trustedCommit: params.trustedCommit,
    explicitBaseRef: params.explicitBaseRef,
    baseEdges: changed.length === 0 ? new Map() : contractEdgeIndex(baseSnapshot),
    targetEdges: changed.length === 0 ? new Map() : contractEdgeIndex(targetSnapshot),
  };
  const entries: VerifyContractSpecEntry[] = [];
  const compared: ComparedSpec[] = [];
  const skippedNames = new Set<string>();
  let usedBytes = 0;
  let overCap = 0;
  let refMismatches = 0;
  let unchangedAtRef = 0;
  for (const [index, spec] of changed.entries()) {
    // The budget is checked BEFORE a spec is read: once it is spent, the rest are not read at all.
    if (index >= VERIFY_CONTRACT_LIST_MAX || usedBytes >= MAX_CONTRACT_SPEC_TEXT_BYTES) {
      entries.push(unclassified(spec.relativePath, changeOf(spec), "over-cap"));
      overCap += 1;
      continue;
    }
    const result = await compareSpec(compareParams, spec, usedBytes);
    usedBytes += result.bytes;
    if (result.refMismatch) refMismatches += 1;
    if (result.entry.reason === "unchanged-at-ref") unchangedAtRef += 1;
    entries.push(result.entry);
    if (result.entry.reason === "over-cap") overCap += 1;
    for (const id of result.skippedIds) skippedNames.add(id);
    if (result.drift !== undefined) compared.push(result);
  }

  const notes = refNotes(
    params,
    changed.length > 0,
    changed.some((spec) => spec.inBase),
    refMismatches > 0 || unchangedAtRef > 0,
  );
  if (overCap > 0) notes.push(BOUNDS_NOTE);
  const gaps = contractCoverageGaps(params.projection.diagnostics, {
    // Read on demand: only a contracts/* path diagnostic needs the base inventory.
    base: () => baseInventoryHashes(params.deps.repository, baseSnapshot.meta.workspaceId, baseSnapshot.meta.id),
    target: params.projection.fileHashes,
  });
  if (refMismatches > 0) gaps.push(refMismatchGap(refMismatches));
  if (skippedNames.size > 0) {
    gaps.push(
      `${String(skippedNames.size)} contract name(s) over ${String(MAX_QUALIFIED_NAME_CHARS)} characters were skipped; the contracts they name were not compared`,
    );
  }
  return {
    contractDrift: mergeDrift(compared.flatMap((item) => (item.drift === undefined ? [] : [item.drift]))),
    contractSpecs: entries,
    contractNotes: notes,
    contractCoverageGaps: gaps,
    warning: undefined,
  };
}
