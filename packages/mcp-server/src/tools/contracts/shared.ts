import {
  ContractDiscoveryError,
  type ContractCompatibilityFinding,
  type ContractPairEvaluation,
} from "@causoryn/contracts";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import { z } from "zod";

import { CausorynToolError } from "../../errors.js";
import { graphErrorToToolError } from "../shared/graph-errors.js";

/** Resource budget cap on spec/anchor arrays in contract tools. */
export const DIFFERENTIATION_TOOL_MAX_ITEMS = 25;

export const ContractClassificationSchema = z.enum([
  "backward-safe",
  "risk",
  "breaking_candidate",
  "unknown",
]);

export const ContractEvidenceSpanSchema = z.strictObject({
  relativePath: z.string(),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
});

export const CompatibilityFindingSchema = z.strictObject({
  ruleId: z.string(),
  classification: ContractClassificationSchema,
  summary: z.string(),
  property: z.string().optional(),
  evidence: z.array(ContractEvidenceSpanSchema),
});

export const PairEvaluationSchema = z.strictObject({
  matchKey: z.string(),
  sourceKind: z.string(),
  nodeKind: z.string(),
  name: z.string(),
  changeKind: z.enum(["added", "removed", "modified", "unchanged"]),
  baseContractId: z.string().optional(),
  targetContractId: z.string().optional(),
  classification: ContractClassificationSchema,
  findings: z.array(CompatibilityFindingSchema),
});

export const ContractChangeRecordSchema = z.strictObject({
  contractId: z.string(),
  changeKind: z.enum(["added", "removed", "modified"]),
  summary: z.string(),
});

export const DriftItemSchema = z.strictObject({
  matchKey: z.string(),
  contractId: z.string(),
  name: z.string(),
  changeKind: ContractChangeRecordSchema.shape.changeKind,
  summary: z.string(),
  findings: z.array(CompatibilityFindingSchema),
});

export const ImpactedEdgeSchema = z.strictObject({
  matchKey: z.string(),
  side: z.enum(["base", "target"]),
  changeKind: ContractChangeRecordSchema.shape.changeKind,
  classification: ContractClassificationSchema,
  edgeKind: z.enum(["PRODUCES_CONTRACT", "CONSUMES_CONTRACT"]),
  fromSymbol: z.string(),
  toContractId: z.string(),
  resolution: z.enum(["verified", "heuristic"]),
  matchBasis: z.enum(["route", "topic-id", "name-exact", "name-similarity", "route-any-method"]),
  evidence: z.array(ContractEvidenceSpanSchema),
});

export function contractErrorToToolError(
  error: { readonly code: string; readonly message: string },
  log?: (message: string) => void,
): CausorynToolError {
  const code = error.code;
  if (code === "contracts/invalid-input") {
    return new CausorynToolError("INVALID_ARGUMENT", error.message);
  }
  if (code === "contracts/file-not-authorized") {
    return new CausorynToolError("PATH_DENIED", error.message);
  }
  if (code === "contracts/limit-exceeded" || code === "contracts/depth-exceeded") {
    return new CausorynToolError("LIMIT_EXCEEDED", error.message);
  }
  if (
    code === "contracts/spec-yaml-invalid" ||
    code === "contracts/spec-json-invalid" ||
    code === "contracts/spec-invalid" ||
    code === "contracts/unsupported-spec"
  ) {
    return new CausorynToolError("CONTRACT_PARSE_FAILED", error.message);
  }
  log?.(`contract error code ${code} mapped to INTERNAL_ERROR: ${error.message}`);
  return new CausorynToolError(
    "INTERNAL_ERROR",
    "Unexpected internal error; see the server logs for details",
  );
}

export function runContractsSync<T>(logger: (message: string) => void, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof ContractDiscoveryError) {
      throw contractErrorToToolError(error, logger);
    }
    if (error instanceof GraphRepositoryError) {
      throw graphErrorToToolError(error, logger);
    }
    throw error;
  }
}

export async function runContractsAsync<T>(
  logger: (message: string) => void,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ContractDiscoveryError) {
      throw contractErrorToToolError(error, logger);
    }
    if (error instanceof GraphRepositoryError) {
      throw graphErrorToToolError(error, logger);
    }
    throw error;
  }
}

export function findingOf(
  finding: ContractCompatibilityFinding,
): z.infer<typeof CompatibilityFindingSchema> {
  return {
    ruleId: finding.ruleId,
    classification: finding.classification,
    summary: finding.summary,
    ...(finding.property === undefined ? {} : { property: finding.property }),
    evidence: finding.evidence.map((span) => ({ ...span })),
  };
}

export function evaluationOf(
  evaluation: ContractPairEvaluation,
): z.infer<typeof PairEvaluationSchema> {
  return {
    matchKey: evaluation.matchKey,
    sourceKind: evaluation.sourceKind,
    nodeKind: evaluation.nodeKind,
    name: evaluation.name,
    changeKind: evaluation.changeKind,
    ...(evaluation.baseContractId === undefined ? {} : { baseContractId: evaluation.baseContractId }),
    ...(evaluation.targetContractId === undefined
      ? {}
      : { targetContractId: evaluation.targetContractId }),
    classification: evaluation.classification,
    findings: evaluation.findings.map(findingOf),
  };
}
