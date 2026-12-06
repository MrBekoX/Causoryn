import type { SqliteWikiStore, WikiSnapshotRead } from "@causoryn/storage-sqlite";
import {
  deriveWikiSnapshotId,
  projectWiki,
  projectWikiIncremental,
  resolveWikiExtras,
  resolveWikiLinks,
  type WikiPageKind,
  type WikiProjection,
  type WikiProjectionExtrasInput,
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
import { finalizeWikiBuild } from "./build-finalize.js";
import { writeAndPublishWikiProjection, type WikiCopyForwardSource } from "./build-helpers.js";
import { buildWikiExtras } from "./extras-builder.js";
import { buildLinkDrafts } from "./link-drafts.js";
import {
  projectionViewOf,
  requireWikiStoreForWrite,
  runWiki,
  wikiEnvelopeStatus,
  wikiWarnings,
} from "./shared.js";
import { wikiSupportedPageKinds } from "./supported-kinds.js";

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
  /** Link rows written fresh (rows copied from the previous snapshot are not counted). */
  linksRegenerated: z.number().int().nonnegative(),
  /** Narrow incremental persist: pages whose rows were copied from the previous snapshot. */
  pagesCopiedForward: z.number().int().nonnegative(),
  linksCopiedForward: z.number().int().nonnegative(),
  /** Older snapshots pruned by the retention limit during this build. */
  snapshotsPruned: z.number().int().nonnegative(),
  /** Rename candidates recorded as wiki aliases during this build. */
  aliasesRecorded: z.number().int().nonnegative(),
  brokenLinks: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});

type BuildInput = z.infer<typeof WikiBuildInputSchema>;
type GraphRead = ReturnType<typeof requireSnapshot>;

interface BuildContext {
  readonly deps: ServiceDeps;
  readonly requestId: string;
  readonly input: BuildInput;
  readonly workspaceId: string;
  readonly graphRead: GraphRead;
  readonly wikiStore: SqliteWikiStore;
  readonly extras: WikiProjectionExtrasInput;
  readonly extrasDigest: string | undefined;
  readonly supportedPageKinds: readonly WikiPageKind[];
}

function incrementalFallbackWarning(reason: string): string {
  return `incremental build not possible; performed a full rebuild (full-rebuild) instead: ${reason}`;
}

function brokenLinkWarning(brokenLinks: number): string[] {
  return brokenLinks > 0
    ? [
        `${String(brokenLinks)} wiki link target(s) could not be resolved; the records were kept with toPageId=null and brokenLinkDiagnostics were produced`,
      ]
    : [];
}

/** Idempotent no-op: the deterministic snapshot already exists as the latest one. */
function idempotentEnvelope(
  context: BuildContext,
  existing: WikiSnapshotRead,
  mode: "full" | "incremental",
  fallbackReason: string | undefined,
): Envelope {
  const brokenExisting = existing.links.filter((link) => link.toPageId === null).length;
  const warnings = [
    ...(fallbackReason === undefined ? [] : [incrementalFallbackWarning(fallbackReason)]),
    `a WikiSnapshot is already published for this graph snapshot (${existing.snapshot.id}); idempotent no-op, pages were not regenerated (derivation is deterministic)`,
    ...wikiWarnings(context.deps, existing),
  ];
  return buildEnvelope({
    requestId: context.requestId,
    workspaceId: context.workspaceId,
    snapshotId: existing.snapshot.id,
    status: wikiEnvelopeStatus(existing),
    coverage: coverageOf(context.graphRead.snapshot),
    warnings,
    data: {
      wikiSnapshotId: existing.snapshot.id,
      graphSnapshotId: existing.snapshot.graphSnapshotId,
      revisionRef: existing.snapshot.revisionRef,
      status: existing.snapshot.status,
      mode,
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
      pagesRegenerated: 0,
      sectionsRegenerated: 0,
      linksRegenerated: 0,
      pagesCopiedForward: 0,
      linksCopiedForward: 0,
      snapshotsPruned: 0,
      aliasesRecorded: 0,
      brokenLinks: brokenExisting,
      warnings,
    },
  });
}

/** Resolve links, persist (narrow when `copyForward` is given), finalize, build the envelope. */
function persistAndRespond(
  context: BuildContext,
  options: {
    readonly projection: WikiProjection;
    readonly previous: WikiSnapshotRead | undefined;
    readonly mode: "full" | "incremental";
    readonly fallbackReason: string | undefined;
    readonly regeneratedPageIds: ReadonlySet<string> | undefined;
    readonly copyForward: WikiCopyForwardSource | undefined;
  },
): Envelope {
  const { deps, wikiStore, workspaceId, graphRead } = context;
  const { projection } = options;
  const downgradeWarnings: string[] = [];
  const drafts = buildLinkDrafts(graphRead.snapshot, projection, downgradeWarnings);
  const resolution = runWiki(deps, () =>
    resolveWikiLinks(drafts, {
      wikiSnapshotId: projection.snapshot.id,
      pages: projection.pages.map((page) => ({ id: page.id, slug: page.slug, route: page.route })),
    }),
  );
  const persisted = writeAndPublishWikiProjection({
    deps,
    wikiStore,
    workspaceId,
    projection,
    resolution,
    builtAt: deps.clock(),
    ...(options.copyForward === undefined ? {} : { copyForward: options.copyForward }),
  });
  const { published } = persisted;
  const finalized = finalizeWikiBuild({
    deps,
    wikiStore,
    workspaceId,
    previous: options.previous,
    published,
  });

  const regenerated = options.regeneratedPageIds;
  const pagesRegenerated = regenerated === undefined ? published.pages.length : regenerated.size;
  const sectionsRegenerated =
    regenerated === undefined
      ? published.sections.length
      : projection.sections.filter((section) => regenerated.has(section.pageId)).length;
  const warnings: string[] = [
    ...(options.fallbackReason === undefined
      ? []
      : [incrementalFallbackWarning(options.fallbackReason)]),
    ...projection.warnings,
    ...downgradeWarnings,
    ...brokenLinkWarning(persisted.brokenLinks),
    ...finalized.warnings,
  ];
  return buildEnvelope({
    requestId: context.requestId,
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
      mode: options.mode,
      ...(options.fallbackReason === undefined ? {} : { fallbackReason: options.fallbackReason }),
      pagesRegenerated,
      sectionsRegenerated,
      linksRegenerated: published.links.length - persisted.linksCopiedForward,
      pagesCopiedForward: persisted.pagesCopiedForward,
      linksCopiedForward: persisted.linksCopiedForward,
      snapshotsPruned: finalized.snapshotsPruned,
      aliasesRecorded: finalized.aliasesRecorded,
      brokenLinks: persisted.brokenLinks,
      warnings: [...warnings],
    },
  });
}

function wikiBuildFull(context: BuildContext, fallbackReason: string | undefined): Envelope {
  const { deps, input, wikiStore, workspaceId, graphRead } = context;
  const projection = runWiki(deps, () =>
    projectWiki(graphRead.snapshot, {
      builtAt: deps.clock(),
      supportedPageKinds: context.supportedPageKinds,
      extras: context.extras,
      ...(input.revision === undefined ? {} : { revisionRef: input.revision }),
    }),
  );
  const existing = wikiStore.getLatestPublishedWiki(workspaceId);
  if (existing !== undefined && existing.snapshot.id === projection.snapshot.id) {
    return idempotentEnvelope(context, existing, "full", fallbackReason);
  }
  return persistAndRespond(context, {
    projection,
    previous: existing,
    mode: "full",
    fallbackReason,
    regeneratedPageIds: undefined,
    copyForward: undefined,
  });
}

function wikiBuildIncremental(context: BuildContext): Envelope {
  const { deps, input, wikiStore, workspaceId, graphRead } = context;
  const existing = wikiStore.getLatestPublishedWiki(workspaceId);
  if (existing === undefined) {
    return wikiBuildFull(
      context,
      "mode=incremental was requested but the workspace has no published WikiSnapshot; the first build ran as a full build",
    );
  }
  const previousGraphRead = deps.repository.getSnapshot(existing.snapshot.graphSnapshotId);
  if (previousGraphRead === undefined) {
    return wikiBuildFull(
      context,
      `the previous WikiSnapshot's source graph snapshot cannot be read (${existing.snapshot.graphSnapshotId}); a full rebuild is required`,
    );
  }
  if (
    existing.snapshot.id === deriveWikiSnapshotId(graphRead.snapshot.meta.id, context.extrasDigest)
  ) {
    return idempotentEnvelope(context, existing, "incremental", undefined);
  }

  const engine = runWiki(deps, () =>
    projectWikiIncremental({
      previous: projectionViewOf(existing),
      previousGraph: previousGraphRead.snapshot,
      nextGraph: graphRead.snapshot,
      builtAt: deps.clock(),
      supportedPageKinds: context.supportedPageKinds,
      extras: context.extras,
      ...(input.revision === undefined ? {} : { revisionRef: input.revision }),
    }),
  );
  if (engine.report.mode === "full-rebuild") {
    return wikiBuildFull(context, engine.report.reason);
  }
  return persistAndRespond(context, {
    projection: engine.projection,
    previous: existing,
    mode: "incremental",
    fallbackReason: undefined,
    regeneratedPageIds: new Set(engine.report.regeneratedPageIds),
    copyForward: { read: existing, preservedPageIds: new Set(engine.report.preservedPageIds) },
  });
}

export async function wikiBuild(
  deps: ServiceDeps,
  requestId: string,
  input: BuildInput,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const canonicalRoot = requireAuthorizedWorkspace(deps, workspaceId);

  if (input.scope !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `a scoped wiki build is not supported by this tool (${input.scope}); the wiki is currently built for the whole published snapshot`,
    );
  }

  const graphRead = requireSnapshot(deps, workspaceId);
  const wikiStore = requireWikiStoreForWrite(deps);

  // Graph-outside inputs (flows, onboarding, timeline, policy) and the adapter
  // capability set are computed once; the extras digest joins the snapshot id
  // so a different outcome is a different, honestly identified snapshot.
  const extras = await buildWikiExtras({
    deps,
    workspaceId,
    canonicalRoot,
    snapshot: graphRead.snapshot,
    currentRevision: input.revision ?? graphRead.snapshot.meta.revision.id,
  });
  const context: BuildContext = {
    deps,
    requestId,
    input,
    workspaceId,
    graphRead,
    wikiStore,
    extras,
    extrasDigest: runWiki(deps, () => resolveWikiExtras(extras)).digest,
    supportedPageKinds: wikiSupportedPageKinds(graphRead.snapshot),
  };
  return input.mode === "incremental"
    ? wikiBuildIncremental(context)
    : wikiBuildFull(context, undefined);
}
