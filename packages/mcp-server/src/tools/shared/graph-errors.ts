import { GraphRepositoryError } from "@causoryn/domain/ports";
import { GuardError } from "@causoryn/graph";
import { z } from "zod";

import { CausorynToolError } from "../../errors.js";

export const GuardFindingSchema = z.strictObject({
  id: z.string(),
  ruleId: z.string(),
  ruleType: z.enum(["no-cycles", "forbidden-dependency"]),
  severity: z.enum(["error", "warning", "info"]),
  from: z.string(),
  to: z.string(),
  fromPath: z.string().optional(),
  toPath: z.string().optional(),
  evidenceIds: z.array(z.string()),
  cycle: z.array(z.string()).optional(),
  suppressed: z.boolean(),
  suppression: z
    .strictObject({ reason: z.string(), owner: z.string(), date: z.string() })
    .optional(),
  snapshotId: z.string(),
});

export const SuppressionEntrySchema = z.strictObject({
  ruleId: z.string(),
  reason: z.string(),
  owner: z.string(),
  date: z.string(),
});

/**
 * Single-point mapping from @causoryn/graph contract errors to stable MCP
 * tool error codes. Environmental failures log original details to stderr
 * and return a generic INTERNAL_ERROR message to clients.
 */
export function graphErrorToToolError(
  error: {
    readonly code: string;
    readonly message: string;
  },
  log?: (message: string) => void,
): CausorynToolError {
  const code = error.code;
  if (
    code === "graph/impact-invalid-input" ||
    code === "graph/agent-context-invalid-input" ||
    code === "graph/onboarding-invalid-input" ||
    code === "compare/invalid-ref" ||
    code === "compare/invalid-blob-path" ||
    code === "timeline/invalid-input" ||
    code === "timeline/insufficient-points" ||
    code === "timeline/duplicate-ref" ||
    code === "timeline/invalid-limit" ||
    code === "timeline/trend-invalid-input" ||
    code === "export/invalid-format" ||
    code === "export/invalid-view" ||
    code === "export/invalid-options" ||
    code === "export/invalid-annotations"
  ) {
    return new CausorynToolError("INVALID_ARGUMENT", error.message);
  }
  if (
    code === "graph/impact-snapshot-state" ||
    code === "graph/agent-context-snapshot-state" ||
    code === "graph/onboarding-snapshot-state"
  ) {
    return new CausorynToolError("INDEX_NOT_READY", error.message);
  }
  if (code.startsWith("guard/")) {
    return new CausorynToolError("POLICY_INVALID", error.message);
  }
  if (
    code === "compare/ref-not-found" ||
    code === "compare/blob-not-found" ||
    code === "compare/unknown-node-kind" ||
    code === "compare/unknown-edge-kind" ||
    code === "compare/unknown-resolution" ||
    code === "compare/non-json-attribute" ||
    code === "compare/empty-qualified-name" ||
    code === "compare/invalid-node-field" ||
    code === "compare/duplicate-node" ||
    code === "compare/duplicate-edge" ||
    code === "compare/dangling-edge" ||
    code === "compare/tree-too-large" ||
    code === "compare/git-unexpected-output" ||
    code === "timeline/invalid-range"
  ) {
    return new CausorynToolError("INVALID_REVISION", error.message);
  }
  if (code === "export/output-not-authorized") {
    return new CausorynToolError("EXPORT_NOT_ALLOWED", error.message);
  }
  if (code === "export/output-path-denied") {
    return new CausorynToolError("PATH_DENIED", error.message);
  }
  if (code === "compare/repository-refused") {
    log?.(`graph contract error ${code} mapped to PATH_DENIED: ${error.message}`);
    return new CausorynToolError(
      "PATH_DENIED",
      "the git repository layout at the analyzed root is refused: only a .git directory, a .git file " +
        "pointing inside the root, or a linked worktree or submodule git directory that points back to " +
        "the root is read (the reason is in the server log)",
    );
  }
  log?.(`graph contract error ${code} mapped to INTERNAL_ERROR: ${error.message}`);
  return new CausorynToolError(
    "INTERNAL_ERROR",
    "Unexpected internal error; see the server logs for details",
  );
}

export function runGraph<T>(logger: (message: string) => void, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof GraphRepositoryError || error instanceof GuardError) {
      throw graphErrorToToolError(error, logger);
    }
    throw error;
  }
}

export async function runGraphAsync<T>(
  logger: (message: string) => void,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GraphRepositoryError || error instanceof GuardError) {
      throw graphErrorToToolError(error, logger);
    }
    throw error;
  }
}
