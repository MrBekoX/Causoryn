import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  diffContentSets,
  readTimelinePointFromGit,
  TIMELINE_SNAPSHOT_BLOB_PATH,
  type TimelineTrustWarning,
} from "@causoryn/graph";
import { WORKING_TREE_REF } from "@causoryn/workspace/git";
import { z } from "zod";

import { createGitReader } from "../../composition/index.js";
import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError, type CausorynToolErrorCode, type ErrorGuidance } from "../../errors.js";
import {
  DEFAULT_COMPARE_FRESH_ANALYSES,
  resolveHistoryAnalysisBudget,
} from "../../history-commit-analysis.js";
import {
  createTrustedHistorySources,
  type HistoryPointLimitCode,
  type TrustedHistorySources,
} from "../../trusted-history.js";
import { runGraphAsync } from "../shared/graph-errors.js";
import {
  requireAuthorizedWorkspace,
  type ServiceDeps,
} from "../shared/service-deps.js";

export const CompareArchitectureInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  baseRef: z.string().min(1),
  targetRef: z.string().min(1),
});

const CompareIdentitySchema = z.strictObject({
  kind: z.string(),
  qualifiedName: z.string(),
  relativePath: z.string().optional(),
});

const NodeChangeSchema = z.strictObject({
  classification: z.enum(["added", "removed", "changed"]),
  node: CompareIdentitySchema,
  changeType: z.string().optional(),
  changedAttributeKeys: z.array(z.string()).optional(),
});

const RenameMatchSchema = z.strictObject({
  from: CompareIdentitySchema,
  to: CompareIdentitySchema,
  confidence: z.enum(["high", "medium", "low"]),
  score: z.number(),
  components: z.strictObject({
    baseName: z.number(),
    signature: z.number().nullable(),
    path: z.number().nullable(),
  }),
  reason: z.string(),
});

const UncertainMatchSchema = z.strictObject({
  from: CompareIdentitySchema,
  to: CompareIdentitySchema,
  score: z.number(),
  reason: z.string(),
});

const EdgeChangeSchema = z.strictObject({
  changeType: z.enum(["added", "removed", "resolution-changed"]),
  kind: z.string(),
  from: CompareIdentitySchema,
  to: CompareIdentitySchema,
  baseResolution: z.enum(["verified", "heuristic", "unresolved"]).optional(),
  targetResolution: z.enum(["verified", "heuristic", "unresolved"]).optional(),
});

const ArchitectureDiffSchema = z.strictObject({
  added: z.array(NodeChangeSchema),
  removed: z.array(NodeChangeSchema),
  changed: z.array(NodeChangeSchema),
  renamed: z.array(RenameMatchSchema),
  uncertain: z.array(UncertainMatchSchema),
  unchangedNodeCount: z.number().int().nonnegative(),
  edges: z.strictObject({
    added: z.array(EdgeChangeSchema),
    removed: z.array(EdgeChangeSchema),
    changed: z.array(EdgeChangeSchema),
    unchangedCount: z.number().int().nonnegative(),
  }),
  apiSurface: z.strictObject({
    added: z.array(NodeChangeSchema),
    removed: z.array(NodeChangeSchema),
    changed: z.array(NodeChangeSchema),
    renamed: z.array(RenameMatchSchema),
    uncertain: z.array(UncertainMatchSchema),
  }),
  summary: z.strictObject({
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
});

export const CompareArchitectureDataSchema = z.strictObject({
  baseRef: z.string(),
  targetRef: z.string(),
  diff: ArchitectureDiffSchema,
});

function untrustedSnapshotWarning(
  trustWarning: TimelineTrustWarning,
  side: "baseRef" | "targetRef",
  ref: string,
): string {
  const source =
    ref === WORKING_TREE_REF
      ? `the working-tree file ${TIMELINE_SNAPSHOT_BLOB_PATH}`
      : `the committed git blob ${TIMELINE_SNAPSHOT_BLOB_PATH}`;
  return `${trustWarning}: ${side} '${ref}' was loaded from ${source}, which this engine did not produce or verify; index the workspace (or check out that commit and index it) for a verified point`;
}

const HISTORY_LIMIT_TOOL_CODES: Readonly<Record<HistoryPointLimitCode, CausorynToolErrorCode>> = {
  "analysis-budget-exceeded": "LIMIT_EXCEEDED",
  "commit-byte-budget-exceeded": "LIMIT_EXCEEDED",
  "request-byte-budget-exceeded": "LIMIT_EXCEEDED",
  "analysis-deadline-exceeded": "LIMIT_EXCEEDED",
  "request-deadline-exceeded": "LIMIT_EXCEEDED",
  "analysis-memory-exceeded": "LIMIT_EXCEEDED",
  "analysis-busy": "INDEX_NOT_READY",
  "analysis-worker-failed": "INTERNAL_ERROR",
};

const HISTORY_LIMIT_GUIDANCE: Readonly<Partial<Record<HistoryPointLimitCode, ErrorGuidance>>> = {
  "analysis-deadline-exceeded": {
    retryable: false,
    userAction:
      "Raise CAUSORYN_HISTORY_MAX_ANALYSIS_MS (or compare against a smaller commit / pre-indexed snapshot) and retry",
  },
  "request-deadline-exceeded": {
    retryable: false,
    userAction: "Run the tool again (cached points are reused) or raise CAUSORYN_HISTORY_MAX_REQUEST_MS",
  },
  "commit-byte-budget-exceeded": {
    retryable: false,
    userAction: "Raise CAUSORYN_HISTORY_MAX_COMMIT_BYTES or compare a smaller commit",
  },
  "request-byte-budget-exceeded": {
    retryable: false,
    userAction: "Run the tool again (cached points are reused) or raise CAUSORYN_HISTORY_MAX_REQUEST_BYTES",
  },
  "analysis-memory-exceeded": {
    retryable: false,
    userAction: "Raise CAUSORYN_HISTORY_MAX_COMMIT_BYTES to increase the analysis worker heap limit",
  },
  "analysis-budget-exceeded": {
    retryable: false,
    userAction: "Run the tool again (analyzed commits are cached) or raise CAUSORYN_HISTORY_MAX_ANALYSES",
  },
};

function unanalyzedCompareSideError(
  trusted: TrustedHistorySources,
  side: "baseRef" | "targetRef",
  ref: string,
  reason: string,
): Error {
  const message = `${side} '${ref}' could not be analyzed: ${reason}`;
  const limit = trusted.limitCodeOf(ref);
  if (limit === undefined) {
    return new GraphRepositoryError("compare/blob-not-found", message);
  }
  const code = HISTORY_LIMIT_TOOL_CODES[limit];
  const guidance = HISTORY_LIMIT_GUIDANCE[limit];
  return guidance === undefined
    ? new CausorynToolError(code, message)
    : CausorynToolError.withGuidance({ code, message, guidance });
}

export async function compareArchitecture(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof CompareArchitectureInputSchema>,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const canonicalRoot = requireAuthorizedWorkspace(deps, workspaceId);
  const trusted = createTrustedHistorySources(deps, workspaceId, canonicalRoot, {
    maxFreshAnalyses: resolveHistoryAnalysisBudget(deps, DEFAULT_COMPARE_FRESH_ANALYSES),
  });
  const pointOptions = {
    gitReader: createGitReader(),
    snapshotLookup: trusted.snapshotLookup,
    reconstructFromGitTree: trusted.reconstructFromGitTree,
  };
  const trustWarnings: string[] = [];

  const diff = await runGraphAsync(deps.logger, async () => {
    const basePoint = await readTimelinePointFromGit(canonicalRoot, input.baseRef, pointOptions);
    if (basePoint.status !== "analyzed") {
      throw unanalyzedCompareSideError(trusted, "baseRef", input.baseRef, basePoint.reason);
    }
    if (basePoint.trustWarning !== undefined) {
      trustWarnings.push(untrustedSnapshotWarning(basePoint.trustWarning, "baseRef", input.baseRef));
    }
    const targetPoint = await readTimelinePointFromGit(
      canonicalRoot,
      input.targetRef,
      pointOptions,
    );
    if (targetPoint.status !== "analyzed") {
      throw unanalyzedCompareSideError(trusted, "targetRef", input.targetRef, targetPoint.reason);
    }
    if (targetPoint.trustWarning !== undefined) {
      trustWarnings.push(
        untrustedSnapshotWarning(targetPoint.trustWarning, "targetRef", input.targetRef),
      );
    }
    return diffContentSets(basePoint.contentSet, targetPoint.contentSet, {
      onWarning: (warning) => trustWarnings.push(warning),
    });
  });

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: null,
    status: "ok",
    coverage: null,
    warnings: [...trustWarnings, ...trusted.notes()],
    data: {
      baseRef: input.baseRef,
      targetRef: input.targetRef,
      diff,
    },
  });
}
