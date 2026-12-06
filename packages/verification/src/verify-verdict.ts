import { VerificationError } from "./errors.js";
import type { TestPlanCheckResult } from "./test-status-schema.js";
import {
  NO_FINDINGS_CORE_DISCLAIMER,
  VERIFY_VERDICT_RULES,
  type ArchitectureCheckResult,
  type ContractsCheckResult,
  type GraphDiffCheckResult,
  type VerifyCheckName,
  type VerifyCheckStatus,
  type VerifyContractDriftEntry,
  type VerifyRulesProvenance,
  type VerifyVerdict,
  type VerifyVerdictRule,
} from "./types.js";
import { cmp, type NormalizedObservedRun } from "./verify-inputs.js";

/**
 * Öncelik zincirindeki ilk kuralı verdict'e eşler (E2 geçiş kuralları —
 * types.ts VERIFY_VERDICT_RULES belgesindeki 1..8 sırası).
 */
function verdictOfFirstRule(first: VerifyVerdictRule): VerifyVerdict {
  switch (first.rule) {
    case VERIFY_VERDICT_RULES.blockingFinding:
      return "blocking_findings";
    case VERIFY_VERDICT_RULES.missingInput:
      return "inconclusive";
    case VERIFY_VERDICT_RULES.untrustedRules:
    case VERIFY_VERDICT_RULES.suppressedFinding:
    case VERIFY_VERDICT_RULES.unresolvedTarget:
    case VERIFY_VERDICT_RULES.warningFinding:
    case VERIFY_VERDICT_RULES.contractRisk:
    case VERIFY_VERDICT_RULES.apiSurface:
      return "review_required";
    case VERIFY_VERDICT_RULES.cleanResolved:
      return "no_findings";
  }
}

export interface VerdictEvaluationInput {
  readonly requestedChecks: readonly VerifyCheckName[];
  readonly architecture: ArchitectureCheckResult;
  readonly contracts: ContractsCheckResult;
  readonly graphDiff: GraphDiffCheckResult;
  readonly testPlan: TestPlanCheckResult;
  readonly contractDriftEntries: readonly VerifyContractDriftEntry[];
  /**
   * Why the contracts check is `partial` (changed spec files that could not be classified, coverage gaps).
   * A partial check is a signal of the existing contract-risk rule, not a rule of its own: the rule's
   * meaning is "the contract side needs a human look".
   */
  readonly contractsPartialDetail?: string | undefined;
  readonly scopeUnresolved: number;
  readonly untrustedRulesEvaluated: boolean;
  readonly rulesProvenance: VerifyRulesProvenance | undefined;
  readonly observedRun: NormalizedObservedRun | undefined;
}

export interface VerdictEvaluationResult {
  readonly verdict: VerifyVerdict;
  readonly verdictRationale: VerifyVerdictRule[];
  readonly incompleteChecks: VerifyCheckName[];
  readonly disclaimers: string[];
}

/**
 * Deterministik kural zinciri (E2; öncelik sırası — ilk uygulanan kural karar
 * verir, kalan uygulanmış kurallar rationale'a bilgi amacıyla yazılır).
 */
export function evaluateVerdict(input: VerdictEvaluationInput): VerdictEvaluationResult {
  const {
    requestedChecks,
    architecture,
    contracts,
    graphDiff,
    testPlan,
    contractDriftEntries,
    contractsPartialDetail,
    scopeUnresolved,
    untrustedRulesEvaluated,
    rulesProvenance,
    observedRun,
  } = input;

  const unsuppressedErrors = architecture.findings.filter(
    (finding) => !finding.suppressed && finding.severity === "error",
  ).length;
  const unsuppressedNonErrors = architecture.findings.filter(
    (finding) => !finding.suppressed && finding.severity !== "error",
  ).length;
  const suppressedFindings = architecture.suppressedCount;
  const breakingCount = contractDriftEntries.filter(
    (entry) => entry.compatibility === "breaking_candidate",
  ).length;
  const reviewContractCount = contractDriftEntries.filter(
    (entry) => entry.compatibility !== "breaking_candidate",
  ).length;
  const notEvaluatedNames = requestedChecks.filter((name) => {
    if (name === "architecture") return architecture.status === "not_evaluated";
    if (name === "contracts") return contracts.status === "not_evaluated";
    return false;
  });

  const rationale: VerifyVerdictRule[] = [];
  if (unsuppressedErrors > 0 || breakingCount > 0) {
    rationale.push({
      rule: VERIFY_VERDICT_RULES.blockingFinding,
      detail:
        `${String(unsuppressedErrors)} unsuppressed error guard finding(s)` +
        ` and/or ${String(breakingCount)} breaking_candidate drift record(s)` +
        `${architecture.findings.some((finding) => !finding.suppressed && finding.severity === "error") ? ` (ruleId: ${[...new Set(architecture.findings.filter((finding) => !finding.suppressed && finding.severity === "error").map((finding) => finding.ruleId))].sort(cmp).join(", ")})` : ""}`,
    });
  }
  if (notEvaluatedNames.length > 0) {
    rationale.push({
      rule: VERIFY_VERDICT_RULES.missingInput,
      detail: `requested check(s) not evaluated: ${notEvaluatedNames.join(", ")} (missing input or rejected policy; the check could not run)`,
    });
  }
  if (untrustedRulesEvaluated) {
    rationale.push({
      rule: VERIFY_VERDICT_RULES.untrustedRules,
      detail:
        "architecture rules were read from the working tree instead of a trusted git ref" +
        `${rulesProvenance?.ref === undefined ? "" : ` (consulted ref: ${rulesProvenance.ref})`}` +
        "; review changes to .causoryn/architecture.rules.yaml and .causoryn/architecture.baseline.yaml before relying on this result",
    });
  }
  if (suppressedFindings > 0) {
    rationale.push({
      rule: VERIFY_VERDICT_RULES.suppressedFinding,
      detail: `${String(suppressedFindings)} finding(s) suppressed by the baseline; governance review required`,
    });
  }
  if (scopeUnresolved > 0) {
    rationale.push({
      rule: VERIFY_VERDICT_RULES.unresolvedTarget,
      detail: `${String(scopeUnresolved)} scope target(s) could not be resolved in the target snapshot; this part of the scope was not checked`,
    });
  }
  if (unsuppressedNonErrors > 0) {
    rationale.push({
      rule: VERIFY_VERDICT_RULES.warningFinding,
      detail: `${String(unsuppressedNonErrors)} unsuppressed warning/info guard finding(s)`,
    });
  }
  if (reviewContractCount > 0 || contractsPartialDetail !== undefined) {
    const parts: string[] = [];
    if (reviewContractCount > 0) {
      parts.push(`${String(reviewContractCount)} contract drift record(s) classified as risk/unknown`);
    }
    if (contractsPartialDetail !== undefined) parts.push(contractsPartialDetail);
    rationale.push({ rule: VERIFY_VERDICT_RULES.contractRisk, detail: parts.join("; ") });
  }
  if (graphDiff.apiSurfaceChanges > 0) {
    rationale.push({
      rule: VERIFY_VERDICT_RULES.apiSurface,
      detail: `${String(graphDiff.apiSurfaceChanges)} API surface change(s) (endpoint/contract kinds)`,
    });
  }

  let verdict: VerifyVerdict;
  if (rationale.length === 0) {
    verdict = "no_findings";
    rationale.push({
      rule: VERIFY_VERDICT_RULES.cleanResolved,
      detail: "no finding or uncertainty signals; all requested checks were evaluated",
    });
  } else {
    const primary = rationale[0];
    if (primary === undefined) {
      throw new VerificationError(
        "verification/invalid-input",
        "verdict rationale is empty: no decision rule can be derived (no rule ID is fabricated)",
      );
    }
    verdict = verdictOfFirstRule(primary);
  }

  const statusOfCheck = (name: VerifyCheckName): VerifyCheckStatus => {
    if (name === "architecture") return architecture.status;
    if (name === "contracts") return contracts.status;
    if (name === "graph-diff") return graphDiff.status;
    return testPlan.status;
  };
  const incompleteChecks = requestedChecks.filter((name) => {
    const status = statusOfCheck(name);
    return status === "not_evaluated" || status === "partial";
  });

  const disclaimers: string[] = [NO_FINDINGS_CORE_DISCLAIMER];
  if (observedRun === undefined) {
    disclaimers.push(
      `test-plan state is not_run: no tests were executed; recommendedCount (${String(testPlan.recommendedCount)}) is only a candidate list (Causoryn does not include a test runner)`,
    );
  } else {
    disclaimers.push(
      "test-plan state is host_asserted (engineVerified=false): test results were self-reported by the host and were NOT executed or independently verified by Causoryn",
    );
  }

  return {
    verdict,
    verdictRationale: rationale,
    incompleteChecks,
    disclaimers,
  };
}
