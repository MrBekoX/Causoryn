import {
  OBSERVED_TEST_RUN_SCHEMA,
  TEST_RUN_STATUS_SCHEMA,
  UNTRUSTED_RULES_TRUST_WARNING,
  VERIFY_CONTRACT_LIST_MAX,
  VERIFY_CONTRACT_SPEC_CHANGES,
  VERIFY_CONTRACT_SPEC_REASONS,
  type VerificationError,
} from "@causoryn/verification";
import { z } from "zod";

import { CausorynToolError } from "../../errors.js";
import { GuardFindingSchema } from "../shared/graph-errors.js";

export function verificationErrorToToolError(error: VerificationError): CausorynToolError {
  switch (error.code) {
    case "verification/invalid-input":
    case "verification/preflight-not-found":
      return new CausorynToolError("INVALID_ARGUMENT", error.message);
    case "verification/file-not-authorized":
      return new CausorynToolError("PATH_DENIED", error.message);
    case "verification/snapshot-state":
      return new CausorynToolError("INDEX_NOT_READY", error.message);
  }
}

const MAX_ID_LENGTH = 512;
const MAX_GIT_REF_LENGTH = 200;

export const VerifyChangeInputSchema = z.strictObject({
  workspaceId: z.string().min(1).max(MAX_ID_LENGTH).optional(),
  preflightId: z.string().min(1).max(MAX_ID_LENGTH).optional(),
  baseSnapshot: z.string().min(1).max(MAX_ID_LENGTH).optional(),
  baseRef: z.string().min(1).max(MAX_GIT_REF_LENGTH).optional(),
  targetRevision: z.literal("working-tree").optional(),
  checks: z
    .enum(["architecture", "contracts", "graph-diff", "test-plan"])
    .array()
    .min(1)
    .max(4)
    .optional(),
  observedTestRun: OBSERVED_TEST_RUN_SCHEMA.optional(),
});

const VerifyCheckStatusSchema = z.enum([
  "evaluated",
  "partial",
  "not_evaluated",
  "not_requested",
]);

const VerifyVerdictRuleSchema = z.strictObject({
  rule: z.enum([
    "blocking-finding",
    "missing-input",
    "untrusted-rules",
    "suppressed-finding",
    "unresolved-target",
    "warning-finding",
    "contract-risk",
    "api-surface",
    "clean-and-resolved",
  ]),
  detail: z.string(),
});

const VerifyContractDriftEntrySchema = z.strictObject({
  matchKey: z.string(),
  contractId: z.string(),
  name: z.string(),
  changeKind: z.enum(["added", "removed", "modified"]),
  compatibility: z.enum(["breaking_candidate", "risk", "unknown"]),
  summary: z.string(),
});

const TestPlanCandidateSchema = z.strictObject({
  candidateId: z.string(),
  testNodeId: z.string(),
  testQualifiedName: z.string(),
  testKind: z.string(),
  changedNodeId: z.string(),
  changedQualifiedName: z.string(),
  matchLevel: z.enum(["direct", "naming", "call-site"]),
  resolution: z.enum(["verified", "heuristic", "unresolved"]),
  depth: z.number().int().nonnegative(),
  reason: z.string(),
  evidenceIds: z.array(z.string()),
  edges: z.array(
    z.strictObject({
      edgeId: z.string(),
      kind: z.string(),
      from: z.string(),
      to: z.string(),
      resolution: z.enum(["verified", "heuristic", "unresolved"]),
      evidenceIds: z.array(z.string()),
    }),
  ),
});

const ArchitectureCheckResultSchema = z.strictObject({
  status: VerifyCheckStatusSchema,
  findings: z.array(GuardFindingSchema),
  suppressedCount: z.number().int().nonnegative(),
  evidenceIds: z.array(z.string()),
  limitations: z.array(z.string()),
});

const VerifyContractSpecEntrySchema = z.strictObject({
  relativePath: z.string(),
  change: z.enum(VERIFY_CONTRACT_SPEC_CHANGES),
  classification: z.enum(["classified", "unclassified"]),
  reason: z.enum(VERIFY_CONTRACT_SPEC_REASONS).optional(),
});

const VerifyContractLinkSchema = z.strictObject({
  contractId: z.string(),
  contractName: z.string(),
  specPath: z.string(),
  edgeKind: z.enum(["PRODUCES_CONTRACT", "CONSUMES_CONTRACT"]),
  from: z.strictObject({
    nodeId: z.string(),
    kind: z.string(),
    qualifiedName: z.string(),
    relativePath: z.string().optional(),
  }),
  state: z.enum(["retained", "added", "lost"]),
  resolution: z.enum(["verified", "heuristic"]),
  evidenceIds: z.array(z.string()),
});

const ContractsCheckResultSchema = z.strictObject({
  status: VerifyCheckStatusSchema,
  drift: z.array(VerifyContractDriftEntrySchema),
  unconsumedChanges: z.array(
    z.strictObject({
      contractId: z.string(),
      changeKind: z.enum(["added", "removed", "modified"]),
      summary: z.string(),
    }),
  ),
  evidenceIds: z.array(z.string()),
  limitations: z.array(z.string()),
  specs: z.array(VerifyContractSpecEntrySchema).max(VERIFY_CONTRACT_LIST_MAX).optional(),
  links: z.array(VerifyContractLinkSchema).max(VERIFY_CONTRACT_LIST_MAX).optional(),
});

const GraphDiffCheckResultSchema = z.strictObject({
  status: VerifyCheckStatusSchema,
  diffSummary: z.strictObject({
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    changed: z.number().int().nonnegative(),
    renamed: z.number().int().nonnegative(),
    uncertain: z.number().int().nonnegative(),
    unchangedNodes: z.number().int().nonnegative(),
    edgeAdded: z.number().int().nonnegative(),
    edgeRemoved: z.number().int().nonnegative(),
    edgeChanged: z.number().int().nonnegative(),
    edgeUnchanged: z.number().int().nonnegative(),
    apiSurfaceChanges: z.number().int().nonnegative(),
  }),
  apiSurfaceChanges: z.number().int().nonnegative(),
  evidenceIds: z.array(z.string()),
  limitations: z.array(z.string()),
});

const TestPlanCheckResultSchema = z.strictObject({
  status: VerifyCheckStatusSchema,
  run: TEST_RUN_STATUS_SCHEMA,
  derivedFrom: z.enum(["scope", "graph-diff"]),
  recommendedCount: z.number().int().nonnegative(),
  candidates: z.array(TestPlanCandidateSchema),
  candidateStatuses: z.array(
    z.strictObject({
      candidateId: z.string(),
      testNodeId: z.string(),
      testQualifiedName: z.string(),
      status: z.enum(["not_run", "host_asserted"]),
    }),
  ),
  missingCoverageCandidates: z.array(
    z.strictObject({
      nodeId: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
      reason: z.string(),
    }),
  ),
  unresolvedTargets: z.array(
    z.strictObject({ target: z.string(), reason: z.string() }),
  ),
  evidenceIds: z.array(z.string()),
  limitations: z.array(z.string()),
});

export const VerifyChangeDataSchema = z.strictObject({
  reportId: z.string(),
  baseSnapshotId: z.string(),
  targetSnapshotId: z.string(),
  targetRevision: z.literal("working-tree"),
  preflightId: z.string().optional(),
  requestedChecks: z.array(z.enum(["architecture", "contracts", "graph-diff", "test-plan"])),
  verdict: z.enum(["no_findings", "review_required", "blocking_findings", "inconclusive"]),
  verdictNote: z.string(),
  verdictRationale: z.array(VerifyVerdictRuleSchema),
  incompleteChecks: z.array(z.enum(["architecture", "contracts", "graph-diff", "test-plan"])),
  disclaimers: z.array(z.string()),
  architectureFindings: z.array(GuardFindingSchema),
  contractDrift: z.array(VerifyContractDriftEntrySchema),
  tests: TEST_RUN_STATUS_SCHEMA,
  unknowns: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  checks: z.strictObject({
    architecture: ArchitectureCheckResultSchema,
    contracts: ContractsCheckResultSchema,
    graphDiff: GraphDiffCheckResultSchema,
    testPlan: TestPlanCheckResultSchema,
  }),
  preflightAlignment: z
    .strictObject({
      preflightId: z.string(),
      targets: z.array(
        z.strictObject({
          target: z.string(),
          origin: z.enum(["symbol", "file"]),
          observedInDiff: z.boolean(),
        }),
      ),
      anyObserved: z.boolean(),
    })
    .optional(),
  limitations: z.array(z.string()),
  rulesProvenance: z
    .strictObject({
      source: z.enum(["git-ref", "working-tree"]),
      ref: z.string().optional(),
      commit: z.string().optional(),
      refOrigin: z.enum(["explicit", "preflight-manifest", "default-head"]).optional(),
      fallbackReason: z.enum(["rules-not-in-ref", "ref-unreadable"]).optional(),
    })
    .optional(),
  trustWarning: z.literal(UNTRUSTED_RULES_TRUST_WARNING).optional(),
});

export const VERIFICATION_TOOL_ERROR_CODES_USED = [
  "WORKSPACE_NOT_AUTHORIZED",
  "PATH_DENIED",
  "INDEX_NOT_READY",
  "LIMIT_EXCEEDED",
  "INVALID_ARGUMENT",
  "INVALID_REVISION",
  "POLICY_INVALID",
  "INTERNAL_ERROR",
] as const;
