import type { SqliteWikiStore } from "@causoryn/storage-sqlite";
import {
  deriveWikiSnapshotId,
  projectWiki,
  projectWikiIncremental,
  resolveWikiLinks,
} from "@causoryn/wiki";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf } from "../shared/coverage.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";
import { buildLinkDrafts, writeAndPublishWikiProjection } from "./build-helpers.js";
import {
  projectionViewOf,
  requireWikiStoreForWrite,
  runWiki,
  wikiEnvelopeStatus,
  wikiWarnings,
} from "./shared.js";

export const WikiBuildInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  mode: z.enum(["full", "incremental"]),
  scope: z.string().min(1).optional(),
  revision: z.string().min(1).optional(),
});

export const WikiBuildDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  graphSnapshotId: z.string(),
  revisionRef: z.string(),
  status: z.enum(["ready", "partial"]),
  mode: z.enum(["full", "incremental"]),
  fallbackReason: z.string().optional(),
  pagesRegenerated: z.number().int().nonnegative(),
  sectionsRegenerated: z.number().int().nonnegative(),
  linksRegenerated: z.number().int().nonnegative(),
  brokenLinks: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});

function incrementalFallbackWarning(reason: string): string {
  return `incremental build not possible; performed a full rebuild (full-rebuild) instead: ${reason}`;
}

export async function wikiBuild(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiBuildInputSchema>,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);

  if (input.scope !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `a scoped wiki build is not supported by this tool (${input.scope}); the wiki is currently built for the whole published snapshot`,
    );
  }

  const graphRead = requireSnapshot(deps, workspaceId);
  const wikiStore = requireWikiStoreForWrite(deps);

  if (input.mode === "incremental") {
    return wikiBuildIncremental(deps, requestId, input, workspaceId, graphRead, wikiStore);
  }
  return wikiBuildFull(deps, requestId, input, workspaceId, graphRead, wikiStore, undefined);
}

async function wikiBuildIncremental(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiBuildInputSchema>,
  workspaceId: string,
  graphRead: Awaited<ReturnType<typeof requireSnapshot>>,
  wikiStore: SqliteWikiStore,
): Promise<Envelope> {
  const existing = wikiStore.getLatestPublishedWiki(workspaceId);
  if (existing === undefined) {
    return wikiBuildFull(
      deps,
      requestId,
      input,
      workspaceId,
      graphRead,
      wikiStore,
      "mode=incremental was requested but the workspace has no published WikiSnapshot; the first build ran as a full build",
    );
  }

  const previousGraphRead = deps.repository.getSnapshot(existing.snapshot.graphSnapshotId);
  if (previousGraphRead === undefined) {
    return wikiBuildFull(
      deps,
      requestId,
      input,
      workspaceId,
      graphRead,
      wikiStore,
      `the previous WikiSnapshot's source graph snapshot cannot be read (${existing.snapshot.graphSnapshotId}); a full rebuild is required`,
    );
  }

  const deterministicWikiId = deriveWikiSnapshotId(graphRead.snapshot.meta.id);
  if (existing.snapshot.id === deterministicWikiId) {
    const brokenExisting = existing.links.filter((link) => link.toPageId === null).length;
    const idempotentWarnings = [
      `a WikiSnapshot is already published for this graph snapshot (${existing.snapshot.id}); idempotent no-op, pages were not regenerated (derivation is deterministic)`,
      ...wikiWarnings(deps, existing),
    ];
    return buildEnvelope({
      requestId,
      workspaceId,
      snapshotId: existing.snapshot.id,
      status: wikiEnvelopeStatus(existing),
      coverage: coverageOf(graphRead.snapshot),
      warnings: idempotentWarnings,
      data: {
        wikiSnapshotId: existing.snapshot.id,
        graphSnapshotId: existing.snapshot.graphSnapshotId,
        revisionRef: existing.snapshot.revisionRef,
        status: existing.snapshot.status,
        mode: "incremental",
        pagesRegenerated: 0,
        sectionsRegenerated: 0,
        linksRegenerated: 0,
        brokenLinks: brokenExisting,
        warnings: idempotentWarnings,
      },
    });
  }

  const engine = runWiki(deps, () =>
    projectWikiIncremental({
      previous: projectionViewOf(existing),
      previousGraph: previousGraphRead.snapshot,
      nextGraph: graphRead.snapshot,
      builtAt: deps.clock(),
      ...(input.revision === undefined ? {} : { revisionRef: input.revision }),
    }),
  );
  if (engine.report.mode === "full-rebuild") {
    return wikiBuildFull(
      deps,
      requestId,
      input,
      workspaceId,
      graphRead,
      wikiStore,
      engine.report.reason,
    );
  }

  const downgradeWarnings: string[] = [];
  const drafts = buildLinkDrafts(graphRead.snapshot, engine.projection, downgradeWarnings);
  const resolution = runWiki(deps, () =>
    resolveWikiLinks(drafts, {
      wikiSnapshotId: engine.projection.snapshot.id,
      pages: engine.projection.pages.map((page) => ({
        id: page.id,
        slug: page.slug,
        route: page.route,
      })),
    }),
  );

  const builtAt = deps.clock();
  const { published, brokenLinks } = writeAndPublishWikiProjection({
    deps,
    wikiStore,
    workspaceId,
    projection: engine.projection,
    resolution,
    builtAt,
  });

  const regeneratedSet = new Set(engine.report.regeneratedPageIds);
  const sectionsRegenerated = engine.projection.sections.filter((section) =>
    regeneratedSet.has(section.pageId),
  ).length;
  const warnings: string[] = [...engine.projection.warnings, ...downgradeWarnings];
  if (brokenLinks > 0) {
    warnings.push(
      `${String(brokenLinks)} wiki link target(s) could not be resolved; the records were kept with toPageId=null and brokenLinkDiagnostics were produced`,
    );
  }

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: published.snapshot.id,
    status: published.snapshot.status === "partial" ? "partial" : "ok",
    coverage: coverageOf(graphRead.snapshot),
    warnings,
    data: {
      wikiSnapshotId: published.snapshot.id,
      graphSnapshotId: published.snapshot.graphSnapshotId,
      revisionRef: published.snapshot.revisionRef,
      status: published.snapshot.status,
      mode: "incremental",
      pagesRegenerated: engine.report.regeneratedPageIds.length,
      sectionsRegenerated,
      linksRegenerated: published.links.length,
      brokenLinks,
      warnings: [...warnings],
    },
  });
}

async function wikiBuildFull(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiBuildInputSchema>,
  workspaceId: string,
  graphRead: Awaited<ReturnType<typeof requireSnapshot>>,
  wikiStore: SqliteWikiStore,
  fallbackReason: string | undefined,
): Promise<Envelope> {
  const projection = runWiki(deps, () =>
    projectWiki(graphRead.snapshot, {
      builtAt: deps.clock(),
      ...(input.revision === undefined ? {} : { revisionRef: input.revision }),
    }),
  );

  const existing = wikiStore.getLatestPublishedWiki(workspaceId);
  if (existing !== undefined && existing.snapshot.id === projection.snapshot.id) {
    const brokenExisting = existing.links.filter((link) => link.toPageId === null).length;
    const idempotentWarnings = [
      ...(fallbackReason === undefined
        ? []
        : [incrementalFallbackWarning(fallbackReason)]),
      `a WikiSnapshot is already published for this graph snapshot (${existing.snapshot.id}); idempotent no-op, pages were not regenerated (derivation is deterministic)`,
      ...wikiWarnings(deps, existing),
    ];
    return buildEnvelope({
      requestId,
      workspaceId,
      snapshotId: existing.snapshot.id,
      status: wikiEnvelopeStatus(existing),
      coverage: coverageOf(graphRead.snapshot),
      warnings: idempotentWarnings,
      data: {
        wikiSnapshotId: existing.snapshot.id,
        graphSnapshotId: existing.snapshot.graphSnapshotId,
        revisionRef: existing.snapshot.revisionRef,
        status: existing.snapshot.status,
        mode: "full",
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
        pagesRegenerated: 0,
        sectionsRegenerated: 0,
        linksRegenerated: 0,
        brokenLinks: brokenExisting,
        warnings: idempotentWarnings,
      },
    });
  }

  const downgradeWarnings: string[] = [];
  const drafts = buildLinkDrafts(graphRead.snapshot, projection, downgradeWarnings);
  const resolution = runWiki(deps, () =>
    resolveWikiLinks(drafts, {
      wikiSnapshotId: projection.snapshot.id,
      pages: projection.pages.map((page) => ({
        id: page.id,
        slug: page.slug,
        route: page.route,
      })),
    }),
  );

  const builtAt = deps.clock();
  const { published, brokenLinks } = writeAndPublishWikiProjection({
    deps,
    wikiStore,
    workspaceId,
    projection,
    resolution,
    builtAt,
  });

  const warnings: string[] = [
    ...(fallbackReason === undefined
      ? []
      : [incrementalFallbackWarning(fallbackReason)]),
    ...projection.warnings,
    ...downgradeWarnings,
  ];
  if (brokenLinks > 0) {
    warnings.push(
      `${String(brokenLinks)} wiki link target(s) could not be resolved; the records were kept with toPageId=null and brokenLinkDiagnostics were produced`,
    );
  }

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: published.snapshot.id,
    status: published.snapshot.status === "partial" ? "partial" : "ok",
    coverage: coverageOf(graphRead.snapshot),
    warnings,
    data: {
      wikiSnapshotId: published.snapshot.id,
      graphSnapshotId: published.snapshot.graphSnapshotId,
      revisionRef: published.snapshot.revisionRef,
      status: published.snapshot.status,
      mode: "full",
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
      pagesRegenerated: published.pages.length,
      sectionsRegenerated: published.sections.length,
      linksRegenerated: published.links.length,
      brokenLinks,
      warnings: [...warnings],
    },
  });
}
