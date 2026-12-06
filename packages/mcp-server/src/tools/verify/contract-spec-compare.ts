import {
  DEFAULT_CONTRACT_INDEX_LIMITS,
  detectContractDrift,
  discoverContractsFromTexts,
  readContractFileOutcome,
  type ContractCandidate,
  type ContractDiagnostic,
  type ContractDriftResult,
  type ContractEdgeCandidate,
} from "@causoryn/contracts";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import type {
  VerifyContractSpecChange,
  VerifyContractSpecEntry,
  VerifyContractSpecReason,
} from "@causoryn/verification";

import type { VerificationServiceDeps } from "../shared/service-deps.js";
import { skipOverlongNames } from "./contract-identity.js";
import { refIsBaseState } from "./contract-ref-base.js";
import type { ChangedSpecPath } from "./contract-snapshot-view.js";
import { readTrustedGitBlob } from "./trusted-git.js";

/**
 * Comparison of ONE changed contract spec file for the contracts check of causoryn_verify_change: read the
 * before side (a blob of the trusted commit, by SHA) and the after side (the working-tree file, through the
 * workspace access policy), run the bounded discovery on both, and classify the pair with the compatibility
 * engine. Each spec is its own `detectContractDrift` call, with its own edges: specs that define the same
 * route or topic must never be paired with each other.
 *
 * A spec that cannot be compared is never guessed: the entry is `unclassified` with a fixed reason.
 *
 * The before side is a git ref, and the base snapshot is what the change is measured from. Unless the user
 * named the ref (`baseRef`), the check asks whether the ref holds the base snapshot's state of the spec (the
 * inventory hash of the base snapshot against the hash of the blob, see contract-ref-base.ts):
 * - it does: the comparison is exact, whatever the line endings are;
 * - it does not, and the ref text equals the working tree: `unchanged-at-ref` (the change was committed after
 *   the base snapshot, so the state it started from cannot be read from the ref);
 * - it does not, and the texts differ: the spec is compared against the ref and the drift is reported, but the
 *   entry is marked `refMismatch` so the check says its result is relative to a ref that is not the base.
 */

/** Spec text compared per run, before and after together: the contract index's own `maxSpecBytes`. */
export const MAX_CONTRACT_SPEC_TEXT_BYTES = DEFAULT_CONTRACT_INDEX_LIMITS.maxSpecBytes;

/** One side (before or after) of a changed spec file. */
export type SpecSide =
  | { readonly status: "none" }
  | { readonly status: "text"; readonly text: string }
  | { readonly status: "unavailable" };

export interface SpecCompareParams {
  readonly deps: VerificationServiceDeps;
  readonly canonicalRoot: string;
  /** SHA of the trusted commit, or undefined when the ref could not be resolved. */
  readonly trustedCommit: string | undefined;
  /** True when the caller named the ref (`baseRef`): the user chose the before state, so it is not gated. */
  readonly explicitBaseRef: boolean;
  /** Edge candidates of each snapshot by spec path, built once per snapshot (see contractEdgeIndex). */
  readonly baseEdges: ReadonlyMap<string, readonly ContractEdgeCandidate[]>;
  readonly targetEdges: ReadonlyMap<string, readonly ContractEdgeCandidate[]>;
}

export interface ComparedSpec {
  readonly entry: VerifyContractSpecEntry;
  /** The drift of this spec alone; present only when the entry is classified. */
  readonly drift: ContractDriftResult | undefined;
  /** Spec text bytes that were READ for this spec, whatever the outcome (they are charged to the budget). */
  readonly bytes: number;
  /** Discovery ids of the contracts skipped for an over-long name. */
  readonly skippedIds: readonly string[];
  /** True when the spec was compared against a ref that is not the base snapshot's state of it. */
  readonly refMismatch: boolean;
}

/** What one text of a spec discovers: its contracts and the diagnostics the discovery raised. */
export interface DiscoveredSpec {
  readonly contracts: readonly ContractCandidate[];
  readonly diagnostics: readonly ContractDiagnostic[];
}

export function unclassified(
  relativePath: string,
  change: VerifyContractSpecChange,
  reason: VerifyContractSpecReason,
): VerifyContractSpecEntry {
  return { relativePath, change, classification: "unclassified", reason };
}

/**
 * How the file changed. A spec that no longer parses has no contracts in the working-tree projection but
 * is still a modified file, so the working-tree read (when there was one) decides between modified and
 * removed; without it the two snapshots do.
 */
export function changeOf(spec: ChangedSpecPath, after?: SpecSide): VerifyContractSpecChange {
  if (!spec.inBase) return "added";
  if (after === undefined) return spec.inTarget ? "modified" : "removed";
  return after.status === "none" ? "removed" : "modified";
}

/**
 * The contracts of one spec text and the diagnostics of its discovery, or undefined when the text is not a
 * readable spec. Never throws: whatever the discovery raises (a parser limit, a malformed document, a bug)
 * is the same fixed answer, "could not be read", and nothing of the error reaches the output.
 *
 * The diagnostics are part of the answer because the compatibility engine reads the TARGET ones: SQL change
 * events (DROP COLUMN, RENAME COLUMN, RENAME TO) exist only as diagnostics, not as contract properties.
 * Their messages are handed to the engine and never copied into the report.
 */
export function discoverOne(
  workspaceId: string,
  relativePath: string,
  text: string,
): DiscoveredSpec | undefined {
  try {
    const result = discoverContractsFromTexts(workspaceId, [{ relativePath, text }]);
    // A file that is no recognised spec (no marker, unsupported content) yields diagnostics and no
    // contract: treating that as "every contract removed" would be a guess, so it stays unclassified.
    if (result.contracts.length === 0 && result.diagnostics.length > 0) return undefined;
    return { contracts: result.contracts, diagnostics: result.diagnostics };
  } catch {
    return undefined;
  }
}

async function readBefore(params: SpecCompareParams, spec: ChangedSpecPath): Promise<SpecSide> {
  if (!spec.inBase) return { status: "none" };
  if (params.trustedCommit === undefined) return { status: "unavailable" };
  try {
    const read = await readTrustedGitBlob(
      params.canonicalRoot,
      params.trustedCommit,
      spec.relativePath,
      params.deps.config.maxFileBytes,
    );
    return read.status === "ok" ? { status: "text", text: read.text } : { status: "unavailable" };
  } catch (error) {
    // A path git refuses to name (for example one with a colon) is a spec we cannot read from the commit.
    if (error instanceof GraphRepositoryError) return { status: "unavailable" };
    throw error;
  }
}

async function readAfter(params: SpecCompareParams, spec: ChangedSpecPath): Promise<SpecSide> {
  const outcome = await readContractFileOutcome(
    params.canonicalRoot,
    params.deps.policy,
    spec.relativePath,
  );
  if (outcome.status === "ok") return { status: "text", text: outcome.file.text };
  if (outcome.status === "missing") {
    // A spec that was indexed in the working tree and is gone now cannot be told from a race: not a clean removal.
    return spec.inTarget ? { status: "unavailable" } : { status: "none" };
  }
  return { status: "unavailable" };
}

function textBytes(side: SpecSide): number {
  return side.status === "text" ? Buffer.byteLength(side.text, "utf8") : 0;
}

/** Line endings are not a content difference: a CRLF checkout of the same text is the same text. */
function sameContent(before: string, after: string): boolean {
  const normalise = (text: string): string => text.replace(/\r\n?/g, "\n");
  return normalise(before) === normalise(after);
}

/**
 * Reads and classifies one changed spec. `usedBytes` is what the run has read so far; the caller has already
 * checked that the budget is not spent, so this spec is always read, and its bytes are charged afterwards even
 * when it could not be compared (a spec that failed to parse still cost its read).
 */
export async function compareSpec(
  params: SpecCompareParams,
  spec: ChangedSpecPath,
  usedBytes: number,
): Promise<ComparedSpec> {
  const workspaceId = params.deps.config.workspaceId;
  const before = await readBefore(params, spec);
  const after = await readAfter(params, spec);
  const change = changeOf(spec, after);
  const bytes = textBytes(before) + textBytes(after);
  const skipped = (reason: VerifyContractSpecReason): ComparedSpec => ({
    entry: unclassified(spec.relativePath, change, reason),
    drift: undefined,
    bytes,
    skippedIds: [],
    refMismatch: false,
  });

  if (before.status === "unavailable") return skipped("before-unavailable");
  if (after.status === "unavailable") return skipped("after-unavailable");
  // Does the ref hold the state the base snapshot was indexed from? A named ref is the user's own choice of
  // before state and is not asked; a spec with no before text has no ref state to ask about.
  const refMismatch =
    !params.explicitBaseRef && before.status === "text" && !refIsBaseState(spec.baseHash, before.text);
  // The snapshots say the file changed, but the ref is not the base state and already holds the working-tree
  // text: the change was committed after the base snapshot, so the state it started from cannot be read.
  if (refMismatch && after.status === "text" && before.status === "text" && sameContent(before.text, after.text)) {
    return skipped("unchanged-at-ref");
  }
  if (usedBytes + bytes > MAX_CONTRACT_SPEC_TEXT_BYTES) return skipped("over-cap");

  const beforeSpec: DiscoveredSpec | undefined =
    before.status === "text"
      ? discoverOne(workspaceId, spec.relativePath, before.text)
      : { contracts: [], diagnostics: [] };
  const afterSpec: DiscoveredSpec | undefined =
    after.status === "text"
      ? discoverOne(workspaceId, spec.relativePath, after.text)
      : { contracts: [], diagnostics: [] };
  if (beforeSpec === undefined || afterSpec === undefined) return skipped("parse-failed");

  const boundedBefore = skipOverlongNames(beforeSpec.contracts);
  const boundedAfter = skipOverlongNames(afterSpec.contracts);
  try {
    const drift = detectContractDrift({
      base: { contracts: boundedBefore.contracts, diagnostics: beforeSpec.diagnostics },
      target: { contracts: boundedAfter.contracts, diagnostics: afterSpec.diagnostics },
      baseEdges: params.baseEdges.get(spec.relativePath) ?? [],
      targetEdges: params.targetEdges.get(spec.relativePath) ?? [],
    });
    return {
      entry: { relativePath: spec.relativePath, change, classification: "classified" },
      drift,
      bytes,
      skippedIds: [...boundedBefore.skippedIds, ...boundedAfter.skippedIds],
      refMismatch,
    };
  } catch {
    // The engine refused this pair (for example, an input it validates): same answer as an unreadable spec.
    return skipped("parse-failed");
  }
}
