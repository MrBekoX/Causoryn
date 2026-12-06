import { IndexingError, type IndexJobRecord } from "@causoryn/indexing";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import {
  coverageFromSummaryMeta,
  coverageOf,
  envelopeStatusFromState,
  envelopeStatusOf,
  staleWarningFromState,
  staleWarningOf,
} from "../shared/coverage.js";
import {
  indexingErrorToToolError,
  requireAuthorizedWorkspace,
  type ServiceDeps,
} from "../shared/service-deps.js";

/** Warning of an index status answer before any snapshot exists (the consolidated status tool queues the job). */
const NO_SNAPSHOT_WARNING =
  'no published snapshot yet; start a snapshot job with causoryn_status (action "refresh")';

export const IndexStatusInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  jobId: z.string().min(1).optional(),
});

export const IndexJobRecordSchema = z.strictObject({
  jobId: z.string(),
  mode: z.enum(["full", "incremental"]),
  scope: z.string().nullable(),
  status: z.enum(["queued", "running", "done", "reused", "failed"]),
  outcome: z.enum(["published", "unchanged", "reused_peer", "peer_busy", "failed"]).nullable(),
  published: z.boolean(),
  progressPercent: z.number().int().min(0).max(100),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  snapshotId: z.string().nullable(),
  snapshotState: z.enum(["ready", "partial"]).nullable(),
  stale: z.boolean(),
  fileCount: z.number().int().nonnegative().nullable(),
  tsFileCount: z.number().int().nonnegative().nullable(),
  diagnostics: z.array(
    z.strictObject({
      relativePath: z.string(),
      code: z.string(),
      message: z.string(),
      line: z.number().int(),
    }),
  ),
  warnings: z.array(z.string()),
  error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
});

export const LatestSnapshotSchema = z.strictObject({
  snapshotId: z.string(),
  state: z.string(),
  stale: z.boolean(),
  nodeCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative(),
  evidenceCount: z.number().int().nonnegative(),
});

export const IndexStatusDataSchema = z.strictObject({
  workspaceId: z.string(),
  jobId: z.string().nullable(),
  job: IndexJobRecordSchema.nullable(),
  latestSnapshot: LatestSnapshotSchema.nullable(),
});

const MAX_JOB_DIAGNOSTICS_IN_RESPONSE = 50;
const MAX_JOB_WARNINGS_IN_RESPONSE = 50;

function jobRecordOf(job: IndexJobRecord): z.infer<typeof IndexJobRecordSchema> {
  const truncatedDiagnostics = Math.max(0, job.diagnostics.length - MAX_JOB_DIAGNOSTICS_IN_RESPONSE);
  const truncatedWarnings = Math.max(0, job.warnings.length - MAX_JOB_WARNINGS_IN_RESPONSE);
  const warnings = job.warnings.slice(0, MAX_JOB_WARNINGS_IN_RESPONSE);
  if (truncatedDiagnostics > 0 || truncatedWarnings > 0) {
    warnings.push(
      `[truncated] ${String(truncatedDiagnostics)} more diagnostic(s) and ${String(truncatedWarnings)} more warning(s) omitted due to the response budget (max ${String(MAX_JOB_DIAGNOSTICS_IN_RESPONSE)})`,
    );
  }
  return {
    jobId: job.jobId,
    mode: job.mode,
    scope: job.scope,
    status: job.status,
    outcome: job.outcome,
    published: job.published,
    progressPercent: job.progressPercent,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    snapshotId: job.snapshotId,
    snapshotState: job.snapshotState,
    stale: job.stale,
    fileCount: job.fileCount,
    tsFileCount: job.tsFileCount,
    diagnostics: job.diagnostics.slice(0, MAX_JOB_DIAGNOSTICS_IN_RESPONSE).map((item) => ({
      relativePath: item.relativePath,
      code: item.code,
      message: item.message,
      line: item.line,
    })),
    warnings,
    error: job.error === null ? null : { code: job.error.code, message: job.error.message },
  };
}

export function indexStatus(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof IndexStatusInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);

  let job: IndexJobRecord | undefined;
  if (input.jobId !== undefined) {
    job = deps.jobManager.status(input.jobId);
    if (job === undefined) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `unknown jobId: ${input.jobId}; the record was evicted (maxJobs) or no such job was started; call without jobId to get the latest job`,
      );
    }
  } else {
    job = deps.jobManager.latest();
  }

  if (deps.repository.getLatestWorkspaceSummaryMeta !== undefined) {
    const summaryMeta = deps.repository.getLatestWorkspaceSummaryMeta(workspaceId);
    const warnings =
      summaryMeta === undefined
        ? [NO_SNAPSHOT_WARNING]
        : staleWarningFromState(summaryMeta.state, summaryMeta.stale);

    return buildEnvelope({
      requestId,
      workspaceId,
      snapshotId: summaryMeta?.snapshotId ?? job?.snapshotId ?? null,
      status: summaryMeta === undefined ? "ok" : envelopeStatusFromState(summaryMeta.state),
      coverage: summaryMeta === undefined ? null : coverageFromSummaryMeta(summaryMeta),
      warnings,
      data: {
        workspaceId,
        jobId: job?.jobId ?? null,
        job: job === undefined ? null : jobRecordOf(job),
        latestSnapshot:
          summaryMeta === undefined
            ? null
            : {
                snapshotId: summaryMeta.snapshotId,
                state: summaryMeta.state,
                stale: summaryMeta.stale,
                nodeCount: summaryMeta.nodeCount,
                edgeCount: summaryMeta.edgeCount,
                evidenceCount: summaryMeta.evidenceCount,
              },
      },
    });
  }

  const read = deps.repository.getLatestPublished(workspaceId);
  const warnings =
    read === undefined ? [NO_SNAPSHOT_WARNING] : staleWarningOf(read);

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: read?.snapshot.meta.id ?? job?.snapshotId ?? null,
    status: read === undefined ? "ok" : envelopeStatusOf(read),
    coverage: read === undefined ? null : coverageOf(read.snapshot),
    warnings,
    data: {
      workspaceId,
      jobId: job?.jobId ?? null,
      job: job === undefined ? null : jobRecordOf(job),
      latestSnapshot:
        read === undefined
          ? null
          : {
              snapshotId: read.snapshot.meta.id,
              state: read.snapshot.meta.state,
              stale: read.stale,
              nodeCount: read.snapshot.nodes.length,
              edgeCount: read.snapshot.edges.length,
              evidenceCount: read.snapshot.evidence.length,
            },
    },
  });
}

export const RefreshIndexInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  mode: z.enum(["full", "incremental"]),
  scope: z.string().min(1).optional(),
});

export const RefreshIndexDataSchema = z.strictObject({
  jobId: z.string(),
  mode: z.enum(["full", "incremental"]),
  scope: z.string().nullable(),
  status: z.enum(["queued", "running", "done", "reused", "failed"]),
  progressPercent: z.number().int().min(0).max(100),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
});

export function refreshIndex(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof RefreshIndexInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const canonicalRoot = requireAuthorizedWorkspace(deps, workspaceId);
  if (input.scope !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `scoped re-indexing is not supported by this tool (${input.scope}); use mode=full|incremental for a full or incremental re-index`,
    );
  }

  let started: IndexJobRecord;
  try {
    started = deps.jobManager.refreshIndex(canonicalRoot, { mode: input.mode });
  } catch (error) {
    if (error instanceof IndexingError) {
      throw indexingErrorToToolError(error, requestId);
    }
    throw error;
  }

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: null,
    status: "ok",
    coverage: null,
    warnings:
      started.coalescedRequests === undefined
        ? []
        : [
            `refresh request coalesced into queued job ${started.jobId} (${String(started.coalescedRequests)} merged request(s)); no new job was created`,
          ],
    data: {
      jobId: started.jobId,
      mode: started.mode,
      scope: started.scope,
      status: started.status,
      progressPercent: started.progressPercent,
      createdAt: started.createdAt,
      startedAt: started.startedAt,
    },
  });
}
