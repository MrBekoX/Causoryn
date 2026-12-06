import path from "node:path";

import {
  findGuardWarnings,
  findOrphanSuppressions,
  findViolations,
  parseArchitectureBaseline,
  parseArchitecturePolicy,
} from "@causoryn/graph";
import {
  readOptionalBoundedTextFile,
  type BoundedTextReadResult,
} from "@causoryn/workspace/io";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import {
  GuardFindingSchema,
  runGraphAsync,
  SuppressionEntrySchema,
} from "../shared/graph-errors.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";

export const CheckArchitectureInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  policyId: z.string().min(1).optional(),
  scope: z.string().min(1).optional(),
});

export const CheckArchitectureDataSchema = z.strictObject({
  policyPath: z.string(),
  baselinePath: z.string().nullable(),
  evaluatedRules: z.number().int().nonnegative(),
  findings: z.array(GuardFindingSchema),
  orphanSuppressions: z.array(SuppressionEntrySchema),
  summary: z.strictObject({
    findings: z.number().int().nonnegative(),
    suppressed: z.number().int().nonnegative(),
    bySeverity: z.strictObject({
      error: z.number().int().nonnegative(),
      warning: z.number().int().nonnegative(),
      info: z.number().int().nonnegative(),
    }),
  }),
});

const POLICY_RELATIVE_PATH = ".causoryn/architecture.rules.yaml";
const BASELINE_RELATIVE_PATH = ".causoryn/architecture.baseline.yaml";

function readOptionalTextFile(
  absolutePath: string,
  maxBytes: number,
): Promise<BoundedTextReadResult> {
  return readOptionalBoundedTextFile(absolutePath, maxBytes);
}

export async function checkArchitecture(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof CheckArchitectureInputSchema>,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const canonicalRoot = requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);

  if (input.policyId !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "policyId is not supported by this tool yet; only .causoryn/architecture.rules.yaml at the workspace root is evaluated",
    );
  }
  if (input.scope !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `a narrowed guard evaluation scope is not supported by this tool (${input.scope}); define scope per rule in the policy file (scope: modules|files|all)`,
    );
  }

  const maxPolicyBytes = deps.config.maxFileBytes;
  const policyRead = await readOptionalTextFile(
    path.join(canonicalRoot, ".causoryn", "architecture.rules.yaml"),
    maxPolicyBytes,
  );
  if (policyRead.status === "too-large") {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `${POLICY_RELATIVE_PATH} exceeds the config.maxFileBytes ceiling (${String(maxPolicyBytes)} bytes) for a single file; shrink the policy file or split its rules`,
    );
  }
  if (policyRead.status !== "ok") {
    throw new CausorynToolError(
      "POLICY_INVALID",
      `policy file not found: ${POLICY_RELATIVE_PATH} (relative to the workspace root); create the rules file to run the guard evaluation`,
    );
  }
  const policyText = policyRead.text;
  const baselineRead = await readOptionalTextFile(
    path.join(canonicalRoot, ".causoryn", "architecture.baseline.yaml"),
    maxPolicyBytes,
  );
  if (baselineRead.status === "too-large") {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `${BASELINE_RELATIVE_PATH} exceeds the config.maxFileBytes ceiling (${String(maxPolicyBytes)} bytes) for a single file; shrink the baseline file`,
    );
  }
  const baselineText = baselineRead.status === "ok" ? baselineRead.text : null;

  const findings = await runGraphAsync(deps.logger, async () => {
    const policy = parseArchitecturePolicy(policyText);
    const baseline =
      baselineText === null
        ? { version: 1 as const, suppressions: [] }
        : parseArchitectureBaseline(baselineText);
    const violations = findViolations(read.snapshot, policy, baseline);
    const orphans = findOrphanSuppressions(policy, baseline);
    const scopeWarnings = findGuardWarnings(read.snapshot, policy);
    return { policy, violations, orphans, scopeWarnings };
  });

  const bySeverity = { error: 0, warning: 0, info: 0 };
  let suppressed = 0;
  for (const finding of findings.violations) {
    bySeverity[finding.severity] += 1;
    if (finding.suppressed) suppressed += 1;
  }

  const warnings = [...staleWarningOf(read)];
  // A rule whose scope holds no node was not evaluated: say so, and never present the empty
  // finding set as a clean pass.
  for (const scopeWarning of findings.scopeWarnings) warnings.push(scopeWarning.message);
  if (findings.violations.length === 0 && findings.scopeWarnings.length === 0) {
    warnings.push(
      "guard evaluation completed; no rule violations found (an empty finding set is a reported result, not an error)",
    );
  }

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: read.snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(read.snapshot),
    warnings,
    data: {
      policyPath: POLICY_RELATIVE_PATH,
      baselinePath: baselineText === null ? null : BASELINE_RELATIVE_PATH,
      evaluatedRules: findings.policy.rules.length,
      findings: findings.violations,
      orphanSuppressions: findings.orphans,
      summary: {
        findings: findings.violations.length,
        suppressed,
        bySeverity,
      },
    },
  });
}
