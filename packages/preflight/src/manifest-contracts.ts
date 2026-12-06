import { canonicalJson, type SnapshotGraph } from "@causoryn/domain";

import { deriveContractLinks, type ContractScan } from "./contract-links.js";
import { PreflightError } from "./errors.js";
import { cmp } from "./graph-order.js";
import {
  PREFLIGHT_MANIFEST_LIMITS,
  type PreflightContractCheck,
  type PreflightContractCheckInput,
  type PreflightContractClassification,
  type PreflightContractStatus,
  type PreflightIdentifiedTarget,
} from "./manifest-types.js";
import { requireNonBlankString } from "./manifest-validation.js";

/**
 * The `contractChecks` section of the manifest: the link records derived from the snapshot
 * merged with the records a caller passes, de-duplicated and sorted.
 *
 * PURE like the rest of the core; the only side effect is pushing notes onto `limitations`.
 */

const CLASSIFICATION_SET: ReadonlySet<string> = new Set([
  "backward-safe",
  "risk",
  "breaking_candidate",
  "unknown",
]);

/** TŞ §10.3 status mapping (deterministic; the source classification is kept). */
function statusOf(classification: PreflightContractClassification): PreflightContractStatus {
  switch (classification) {
    case "backward-safe":
      return "backward_safe";
    case "unknown":
      return "unknown";
    case "risk":
    case "breaking_candidate":
      return "at_risk";
  }
}

/**
 * De-duplication key of a contract check. `relation` joins the key only when present, so the key
 * of a record a caller passes is the one it always was.
 */
function contractCheckKey(check: PreflightContractCheck): string {
  const base = [check.contractId, check.classification, check.summary ?? null];
  return canonicalJson(check.relation === undefined ? base : [...base, check.relation]);
}

function mapCallerCheck(check: PreflightContractCheckInput): PreflightContractCheck {
  const contractId = requireNonBlankString("contractChecks.contractId", check.contractId);
  if (typeof check.classification !== "string" || !CLASSIFICATION_SET.has(check.classification)) {
    throw new PreflightError(
      "preflight/invalid-input",
      `contractChecks.classification is invalid (${contractId}): ${String(check.classification)}; expected one of: backward-safe|risk|breaking_candidate|unknown`,
    );
  }
  const classification = check.classification as PreflightContractClassification;
  if (typeof check.summary !== "undefined") {
    requireNonBlankString(`contractChecks.summary (${contractId})`, check.summary);
  }
  return {
    contractId,
    status: statusOf(classification),
    classification,
    ...(check.summary === undefined ? {} : { summary: check.summary }),
  };
}

function compareChecks(a: PreflightContractCheck, b: PreflightContractCheck): number {
  const idGap = cmp(a.contractId, b.contractId);
  if (idGap !== 0) return idGap;
  const classGap = cmp(a.classification, b.classification);
  if (classGap !== 0) return classGap;
  const summaryGap = cmp(a.summary ?? "", b.summary ?? "");
  return summaryGap !== 0 ? summaryGap : cmp(a.relation ?? "", b.relation ?? "");
}

export interface AssembleContractChecksInput {
  readonly snapshot: SnapshotGraph;
  readonly scan: ContractScan;
  readonly targets: readonly PreflightIdentifiedTarget[];
  readonly authorizedPaths: readonly string[];
  readonly callerChecks: readonly PreflightContractCheckInput[] | undefined;
}

/** The sorted, de-duplicated records; the notes about them go onto `limitations`. */
export function assembleContractChecks(
  input: AssembleContractChecksInput,
  limitations: string[],
): PreflightContractCheck[] {
  const links = deriveContractLinks(input.snapshot, input.scan, {
    targets: input.targets,
    authorizedPaths: input.authorizedPaths,
    maxContractChecks: PREFLIGHT_MANIFEST_LIMITS.maxContractChecks,
    maxCounterparts: PREFLIGHT_MANIFEST_LIMITS.maxCounterparts,
  });
  if (links.checks.length > 0) {
    limitations.push(
      "contractChecks lists the contracts the targets produce, consume or define and the other side of each link; classification is unknown by design: a preflight has no after-spec, so no compatibility verdict is made (evaluate compatibility with causoryn_contracts after the edit)",
    );
  }
  if (links.omittedChecks > 0) {
    limitations.push(
      `contractChecks truncated: ${String(links.omittedChecks)} contract link record(s) omitted; the cap is ${String(PREFLIGHT_MANIFEST_LIMITS.maxContractChecks)}`,
    );
  }
  const checks: PreflightContractCheck[] = [];
  const seen = new Set<string>();
  for (const check of links.checks) {
    seen.add(contractCheckKey(check));
    checks.push(check);
  }
  for (const callerCheck of input.callerChecks ?? []) {
    const mapped = mapCallerCheck(callerCheck);
    const key = contractCheckKey(mapped);
    if (seen.has(key)) continue;
    seen.add(key);
    checks.push(mapped);
  }
  return checks.sort(compareChecks);
}
