import { ContractDiscoveryError } from "@causoryn/contracts";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import { PreflightError } from "@causoryn/preflight";

import { CausorynToolError, type CausorynToolErrorCode } from "../../errors.js";
import { contractErrorToToolError } from "../contracts/shared.js";
import { graphErrorToToolError } from "../shared/graph-errors.js";

export function preflightErrorToToolError(error: {
  readonly code: string;
  readonly message: string;
}): CausorynToolError {
  const code = error.code;
  if (code === "preflight/invalid-input") {
    return new CausorynToolError("INVALID_ARGUMENT", error.message);
  }
  if (code === "preflight/snapshot-state") {
    return new CausorynToolError("INDEX_NOT_READY", error.message);
  }
  if (code === "preflight/file-not-authorized") {
    return new CausorynToolError("PATH_DENIED", error.message);
  }
  return new CausorynToolError(
    "INTERNAL_ERROR",
    "Unexpected internal error; see the server logs for details",
  );
}

export function runPreflight<T>(logger: (message: string) => void, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof ContractDiscoveryError) {
      throw contractErrorToToolError(error, logger);
    }
    if (error instanceof GraphRepositoryError) {
      throw graphErrorToToolError(error, logger);
    }
    if (error instanceof PreflightError) {
      throw preflightErrorToToolError(error);
    }
    throw error;
  }
}

export const DIFFERENTIATION_TOOL_ERROR_CODES_USED: readonly CausorynToolErrorCode[] = [
  "WORKSPACE_NOT_AUTHORIZED",
  "PATH_DENIED",
  "INDEX_NOT_READY",
  "AMBIGUOUS_SYMBOL",
  "LIMIT_EXCEEDED",
  "INVALID_ARGUMENT",
  "SYMBOL_NOT_FOUND",
  "INVALID_REVISION",
  "CONTRACT_PARSE_FAILED",
  "INTERNAL_ERROR",
];
