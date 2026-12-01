import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import {
  compareLanguageOrder,
  countEdgesByKind,
  coverageFromSummaryMeta,
  coverageOf,
  envelopeStatusFromState,
  envelopeStatusOf,
  staleWarningFromState,
  staleWarningOf,
} from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";

export const WorkspaceSummaryInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
});

export const WorkspaceSummaryDataSchema = z.strictObject({
  workspaceId: z.string(),
  revision: z.strictObject({ id: z.string(), sequence: z.number().int() }),
  snapshotState: z.string(),
  rootPath: z.string(),
  nodeCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative(),
  evidenceCount: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  languages: z.array(
    z.strictObject({ language: z.string(), files: z.number().int().nonnegative() }),
  ),
  frameworks: z.array(z.string()),
  entrypoints: z.array(z.string()),
  edgesByKind: z.record(z.string(), z.number().int().nonnegative()),
  resolutions: z.strictObject({
    verified: z.number().int().nonnegative(),
    heuristic: z.number().int().nonnegative(),
    unresolved: z.number().int().nonnegative(),
  }),
});

export function workspaceSummary(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WorkspaceSummaryInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const rootPath = requireAuthorizedWorkspace(deps, workspaceId);

  if (deps.repository.getLatestWorkspaceSummaryMeta !== undefined) {
    const summaryMeta = deps.repository.getLatestWorkspaceSummaryMeta(workspaceId);
    if (summaryMeta === undefined) {
      throw new CausorynToolError(
        "INDEX_NOT_READY",
        `no published snapshot for workspace: ${workspaceId}; queries are unavailable until indexing completes`,
      );
    }
    const languages = [...summaryMeta.languages]
      .sort((a, b) => compareLanguageOrder(a.language, b.language))
      .map((entry) => ({
        language: entry.language,
        files: entry.files,
      }));
    const edgesByKind: Record<string, number> = {};
    for (const key of Object.keys(summaryMeta.edgesByKind).sort()) {
      edgesByKind[key] = summaryMeta.edgesByKind[key] ?? 0;
    }
    return buildEnvelope({
      requestId,
      workspaceId,
      snapshotId: summaryMeta.snapshotId,
      status: envelopeStatusFromState(summaryMeta.state),
      coverage: coverageFromSummaryMeta(summaryMeta),
      warnings: staleWarningFromState(summaryMeta.state, summaryMeta.stale),
      data: {
        workspaceId,
        revision: {
          id: summaryMeta.revisionId,
          sequence: summaryMeta.revisionSequence,
        },
        snapshotState: summaryMeta.state,
        rootPath,
        nodeCount: summaryMeta.nodeCount,
        edgeCount: summaryMeta.edgeCount,
        evidenceCount: summaryMeta.evidenceCount,
        fileCount: summaryMeta.fileCount,
        languages,
        frameworks: [...summaryMeta.frameworks],
        entrypoints: [...summaryMeta.entrypoints],
        edgesByKind,
        resolutions: {
          verified: summaryMeta.resolutions.verified,
          heuristic: summaryMeta.resolutions.heuristic,
          unresolved: summaryMeta.resolutions.unresolved,
        },
      },
    });
  }

  const read = requireSnapshot(deps, workspaceId);
  const snapshot = read.snapshot;
  const fileNodes = snapshot.nodes.filter((node) => node.kind === "File");
  const languageCounts = new Map<string, number>();
  for (const node of fileNodes) {
    if (typeof node.language === "string" && node.language.length > 0) {
      languageCounts.set(node.language, (languageCounts.get(node.language) ?? 0) + 1);
    }
  }
  const entrypoints = snapshot.nodes
    .filter((node) => node.kind === "Endpoint" || node.kind === "Handler")
    .map((node) => node.qualifiedName)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const languages = [...languageCounts.keys()]
    .sort(compareLanguageOrder)
    .map((language) => ({
      language,
      files: languageCounts.get(language) ?? 0,
    }));
  const frameworks = [
    ...new Set(
      snapshot.nodes
        .filter((node) => node.kind === "Endpoint")
        .map((node) => node.attributes.framework)
        .filter((value): value is string => typeof value === "string"),
    ),
  ].sort((a, b) => (a < b ? -1 : 1));

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(snapshot),
    warnings: staleWarningOf(read),
    data: {
      workspaceId,
      revision: { id: snapshot.meta.revision.id, sequence: snapshot.meta.revision.sequence },
      snapshotState: snapshot.meta.state,
      rootPath,
      nodeCount: snapshot.nodes.length,
      edgeCount: snapshot.edges.length,
      evidenceCount: snapshot.evidence.length,
      fileCount: fileNodes.length,
      languages,
      frameworks,
      entrypoints,
      edgesByKind: countEdgesByKind(snapshot),
      resolutions: {
        verified: snapshot.edges.filter((edge) => edge.resolution === "verified").length,
        heuristic: snapshot.edges.filter((edge) => edge.resolution === "heuristic").length,
        unresolved: snapshot.edges.filter((edge) => edge.resolution === "unresolved").length,
      },
    },
  });
}
