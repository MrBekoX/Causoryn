import path from "node:path";

import type { SnapshotGraph } from "@causoryn/domain";
import {
  buildEvidenceChain,
  GuardError,
  parseArchitectureBaseline,
  parseArchitecturePolicy,
  resolveFindingById,
  type EvidenceChain,
  type EvidenceChainRecord,
  type GuardFinding,
} from "@causoryn/graph";
import {
  readOptionalBoundedTextFileSync,
  type BoundedTextReadResult,
} from "@causoryn/workspace/io";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";
import { EvidenceRecordSchema } from "../shared/symbol-resolve.js";

export const GetEvidenceInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  id: z.string().min(1),
});

export const GetEvidenceFindingSchema = z.strictObject({
  id: z.string(),
  ruleId: z.string(),
  ruleType: z.string(),
  severity: z.string(),
  from: z.string(),
  to: z.string(),
  suppressed: z.boolean(),
  cycle: z.array(z.string()).optional(),
});

export const EvidenceChainSummarySchema = z.strictObject({
  targetKind: z.enum(["node", "edge", "evidence", "finding"]),
  targetId: z.string(),
  order: z.literal("evidence-id-asc"),
  recordCount: z.number().int().nonnegative(),
  partialCount: z.number().int().nonnegative(),
  empty: z.boolean(),
});

export const GetEvidenceDataSchema = z.strictObject({
  id: z.string(),
  idKind: z.enum(["node", "edge", "evidence", "finding"]),
  node: z
    .strictObject({
      id: z.string(),
      kind: z.string(),
      qualifiedName: z.string(),
    })
    .optional(),
  edge: z
    .strictObject({
      id: z.string(),
      from: z.string(),
      to: z.string(),
      kind: z.string(),
      resolution: z.string(),
    })
    .optional(),
  finding: GetEvidenceFindingSchema.optional(),
  evidence: z.array(EvidenceRecordSchema),
  chain: EvidenceChainSummarySchema,
});

const FINDING_ID_PREFIX = "finding:";
const EVIDENCE_POLICY_DIR = ".causoryn";
const EVIDENCE_POLICY_FILE = "architecture.rules.yaml";
const EVIDENCE_BASELINE_FILE = "architecture.baseline.yaml";

function readOptionalPolicyTextSync(
  absolutePath: string,
  maxBytes: number,
): BoundedTextReadResult {
  return readOptionalBoundedTextFileSync(absolutePath, maxBytes);
}

function resolveFindingFromWorkspace(
  deps: ServiceDeps,
  canonicalRoot: string,
  snapshot: SnapshotGraph,
  findingId: string,
): GuardFinding {
  const maxPolicyBytes = deps.config.maxFileBytes;
  const policyRead = readOptionalPolicyTextSync(
    path.join(canonicalRoot, EVIDENCE_POLICY_DIR, EVIDENCE_POLICY_FILE),
    maxPolicyBytes,
  );
  if (policyRead.status === "too-large") {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `${EVIDENCE_POLICY_DIR}/${EVIDENCE_POLICY_FILE} exceeds the config.maxFileBytes ceiling (${String(maxPolicyBytes)} bytes) for a single file; shrink the policy file or split its rules`,
    );
  }
  if (policyRead.status !== "ok") {
    throw new CausorynToolError(
      "POLICY_INVALID",
      `finding ID could not be resolved: policy file not found: ${EVIDENCE_POLICY_DIR}/${EVIDENCE_POLICY_FILE} (relative to the workspace root); finding IDs are derived from the workspace policy, so create the rules file or take IDs from causoryn_verify_change output`,
    );
  }
  const baselineRead = readOptionalPolicyTextSync(
    path.join(canonicalRoot, EVIDENCE_POLICY_DIR, EVIDENCE_BASELINE_FILE),
    maxPolicyBytes,
  );
  if (baselineRead.status === "too-large") {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `${EVIDENCE_POLICY_DIR}/${EVIDENCE_BASELINE_FILE} exceeds the config.maxFileBytes ceiling (${String(maxPolicyBytes)} bytes) for a single file; shrink the baseline file`,
    );
  }
  let finding: GuardFinding;
  try {
    const policy = parseArchitecturePolicy(policyRead.text);
    const baseline =
      baselineRead.status === "ok"
        ? parseArchitectureBaseline(baselineRead.text)
        : { version: 1 as const, suppressions: [] };
    const resolved = resolveFindingById({
      snapshot,
      policy,
      baseline,
      findingId,
    });
    if (resolved === undefined) {
      throw new CausorynToolError(
        "EVIDENCE_NOT_FOUND",
        `finding ID does not match any finding derived from the workspace policy: ${findingId}; take finding IDs from causoryn_verify_change output (the policy file may have changed since the findings were produced)`,
      );
    }
    finding = resolved;
  } catch (error) {
    if (error instanceof CausorynToolError) throw error;
    if (error instanceof GuardError) {
      throw new CausorynToolError("POLICY_INVALID", error.message);
    }
    throw error;
  }
  return finding;
}

function chainRecordToOutput(
  record: EvidenceChainRecord,
): z.infer<typeof EvidenceRecordSchema> {
  return {
    id: record.id,
    kind: record.kind,
    ...(record.span === undefined ? {} : { span: { ...record.span } }),
    analyzerId: record.analyzerId,
    analyzerVersion: record.analyzerVersion,
    rationale: record.rationale,
    partial: record.partial,
    missingFields: [...record.missingFields],
    contextRefs: record.contextRefs.map((ref) => ({
      kind: ref.kind,
      id: ref.id,
      label: ref.label,
      ...(ref.location === undefined ? {} : { location: { ...ref.location } }),
    })),
  };
}

function chainSummaryToOutput(chain: EvidenceChain): z.infer<typeof EvidenceChainSummarySchema> {
  return {
    targetKind: chain.targetKind,
    targetId: chain.targetId,
    order: chain.order,
    recordCount: chain.recordCount,
    partialCount: chain.partialCount,
    empty: chain.empty,
  };
}

function requireChain(chain: EvidenceChain | undefined): EvidenceChain {
  if (chain === undefined) {
    throw new CausorynToolError(
      "EVIDENCE_NOT_FOUND",
      "evidence chain could not be built: the target ID was not found in the published snapshot",
    );
  }
  return chain;
}

export function getEvidence(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof GetEvidenceInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const canonicalRoot = requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);
  const snapshot = read.snapshot;
  const id = input.id;

  const envelopeBase = {
    requestId,
    workspaceId,
    snapshotId: snapshot.meta.id,
    coverage: coverageOf(snapshot),
    warnings: staleWarningOf(read),
  };

  const node = snapshot.nodes.find((candidate) => candidate.id === id);
  if (node !== undefined) {
    const chain = requireChain(
      buildEvidenceChain({ snapshot, target: { kind: "node", id } }),
    );
    return buildEnvelope({
      ...envelopeBase,
      status: envelopeStatusOf(read),
      data: {
        id,
        idKind: "node",
        node: {
          id: node.id,
          kind: node.kind,
          qualifiedName: node.qualifiedName,
        },
        evidence: chain.records.map(chainRecordToOutput),
        chain: chainSummaryToOutput(chain),
      },
    });
  }

  const edge = snapshot.edges.find((candidate) => candidate.id === id);
  if (edge !== undefined) {
    const chain = requireChain(
      buildEvidenceChain({ snapshot, target: { kind: "edge", id } }),
    );
    return buildEnvelope({
      ...envelopeBase,
      status: envelopeStatusOf(read),
      data: {
        id,
        idKind: "edge",
        edge: {
          id: edge.id,
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
          resolution: edge.resolution,
        },
        evidence: chain.records.map(chainRecordToOutput),
        chain: chainSummaryToOutput(chain),
      },
    });
  }

  const record = snapshot.evidence.find((item) => item.id === id);
  if (record !== undefined) {
    const chain = requireChain(
      buildEvidenceChain({ snapshot, target: { kind: "evidence", id } }),
    );
    return buildEnvelope({
      ...envelopeBase,
      status: envelopeStatusOf(read),
      data: {
        id,
        idKind: "evidence",
        evidence: chain.records.map(chainRecordToOutput),
        chain: chainSummaryToOutput(chain),
      },
    });
  }

  if (id.startsWith(FINDING_ID_PREFIX)) {
    const finding = resolveFindingFromWorkspace(deps, canonicalRoot, snapshot, id);
    const chain = requireChain(
      buildEvidenceChain({ snapshot, target: { kind: "finding", finding } }),
    );
    return buildEnvelope({
      ...envelopeBase,
      status: envelopeStatusOf(read),
      data: {
        id,
        idKind: "finding",
        finding: {
          id: finding.id,
          ruleId: finding.ruleId,
          ruleType: finding.ruleType,
          severity: finding.severity,
          from: finding.from,
          to: finding.to,
          suppressed: finding.suppressed,
          ...(finding.cycle === undefined ? {} : { cycle: [...finding.cycle] }),
        },
        evidence: chain.records.map(chainRecordToOutput),
        chain: chainSummaryToOutput(chain),
      },
    });
  }

  throw new CausorynToolError(
    "EVIDENCE_NOT_FOUND",
    `ID not found in the published snapshot: ${id}; take node/edge IDs from causoryn_map_system or causoryn_find_symbols and finding IDs from causoryn_verify_change output`,
  );
}
