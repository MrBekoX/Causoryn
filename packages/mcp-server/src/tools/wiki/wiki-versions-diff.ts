import { canonicalJson } from "@causoryn/domain";
import {
  WIKI_SNAPSHOT_RETENTION_LIMIT,
  type WikiSnapshotRead,
} from "@causoryn/storage-sqlite";
import {
  computeWikiContractChanges,
  computeWikiCoverageDeltas,
  CoverageStatusSchema,
  wikiChildPageId,
  wikiContractSurfaceOf,
  WikiLinkSchema,
} from "@causoryn/wiki";
import { assertValidGitRef, runGit, WORKING_TREE_REF } from "@causoryn/workspace/git";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import {
  requireAuthorizedWorkspace,
  type ServiceDeps,
} from "../shared/service-deps.js";
import {
  errorText,
  pageWindow,
  projectionViewOf,
  requireLimit,
  requirePublishedWiki,
  requireWikiStore,
  runWiki,
  WIKI_TOOL_MAX_LIMIT,
  wikiEnvelopeStatus,
  wikiStaleOf,
  wikiWarnings,
} from "./shared.js";
import { resolveRetainedSnapshot } from "./wiki-history.js";

export const WikiGetVersionsInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  pageId: z.string().min(1).optional(),
  refs: z.array(z.string().min(1)).min(1).max(WIKI_TOOL_MAX_LIMIT).optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});

export const WikiVersionEntrySchema = z.strictObject({
  pageId: z.string().nullable(),
  revisionRef: z.string(),
  wikiSnapshotId: z.string().nullable(),
  builtAt: z.string().nullable(),
  availability: z.enum(["available", "not_available"]),
  notAvailableReason: z.string().optional(),
  contentHash: z.string().optional(),
  linkSetHash: z.string().optional(),
  templateVersion: z.string().optional(),
  coverage: z.strictObject({ status: CoverageStatusSchema }).optional(),
  /** Retained-snapshot metadata (WP4); absent for not_available entries. */
  graphSnapshotId: z.string().optional(),
  status: z.enum(["ready", "partial"]).optional(),
  latest: z.boolean().optional(),
});

export const WikiGetVersionsDataSchema = z.strictObject({
  wikiSnapshotId: z.string(),
  stale: z.boolean(),
  versions: z.array(WikiVersionEntrySchema),
  /** Bounded retention: the newest `keepLatest` published snapshots are kept. */
  retention: z.strictObject({
    keepLatest: z.number().int().positive(),
    retained: z.number().int().nonnegative(),
  }),
  nextCursor: z.string().nullable(),
});

async function resolveRevisionAlias(
  repoRoot: string,
  ref: string,
): Promise<{ resolved: true; kind: string } | { resolved: false; reason: string }> {
  try {
    assertValidGitRef(ref);
  } catch (error) {
    return { resolved: false, reason: errorText(error) };
  }
  if (ref === WORKING_TREE_REF) {
    return { resolved: true, kind: "working-tree" };
  }
  try {
    const output = await runGit(repoRoot, ["cat-file", "-t", ref]);
    const kind = output.trim();
    if (kind.length === 0) {
      return { resolved: false, reason: `git cat-file -t returned empty output: ${ref}` };
    }
    return { resolved: true, kind };
  } catch (error) {
    return { resolved: false, reason: errorText(error) };
  }
}

export async function wikiGetVersions(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiGetVersionsInputSchema>,
): Promise<Envelope> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const canonicalRoot = requireAuthorizedWorkspace(deps, workspaceId);
  const wiki = requirePublishedWiki(deps, workspaceId);
  const limit = requireLimit(input.limit);

  let resolvedRefs: readonly { ref: string; kind: string }[] = [];
  if (input.refs !== undefined) {
    const resolved: { ref: string; kind: string }[] = [];
    for (const ref of input.refs) {
      const resolution = await resolveRevisionAlias(canonicalRoot, ref);
      if (!resolution.resolved) {
        throw new CausorynToolError(
          "INVALID_REVISION",
          `ref could not be resolved: ${ref} — ${resolution.reason}`,
        );
      }
      resolved.push({ ref, kind: resolution.kind });
    }
    resolvedRefs = resolved;
  }

  const wikiStore = requireWikiStore(deps);
  const retained = runWiki(deps, () =>
    wikiStore.listPublishedWikiSnapshots(workspaceId, WIKI_SNAPSHOT_RETENTION_LIMIT),
  );
  const latestId = wiki.snapshot.id;

  const versions: z.infer<typeof WikiVersionEntrySchema>[] = [];
  if (input.pageId !== undefined) {
    const pageId = input.pageId;
    const history = runWiki(deps, () => wikiStore.listWikiPageVersions(workspaceId, pageId));
    if (history.length === 0) {
      throw new CausorynToolError(
        "WIKI_PAGE_NOT_FOUND",
        `page version not found in any retained WikiSnapshot: ${pageId}`,
      );
    }
    const graphByWikiId = new Map(retained.map((entry) => [entry.id, entry]));
    for (const version of history) {
      const summary = graphByWikiId.get(version.wikiSnapshotId);
      versions.push({
        pageId,
        revisionRef: version.revisionRef,
        wikiSnapshotId: version.wikiSnapshotId,
        builtAt: version.builtAt,
        availability: "available",
        contentHash: version.contentHash,
        linkSetHash: version.linkSetHash,
        templateVersion: version.templateVersion,
        coverage: { status: version.coverage.status },
        ...(summary === undefined
          ? {}
          : { graphSnapshotId: summary.graphSnapshotId, status: summary.status }),
        latest: version.wikiSnapshotId === latestId,
      });
    }
  } else {
    for (const entry of retained) {
      versions.push({
        pageId: null,
        revisionRef: entry.revisionRef,
        wikiSnapshotId: entry.id,
        builtAt: entry.builtAt,
        availability: "available",
        templateVersion: entry.templateVersion,
        graphSnapshotId: entry.graphSnapshotId,
        status: entry.status,
        latest: entry.id === latestId,
      });
    }
  }

  for (const entry of resolvedRefs) {
    if (retained.some((snapshot) => snapshot.revisionRef === entry.ref)) continue;
    versions.push({
      pageId: null,
      revisionRef: entry.ref,
      wikiSnapshotId: null,
      builtAt: null,
      availability: "not_available",
      notAvailableReason: `no retained WikiSnapshot for the resolved revision (git ${entry.kind}); it was never built in this data root or was pruned (the newest ${String(WIKI_SNAPSHOT_RETENTION_LIMIT)} published snapshots are kept)`,
    });
  }

  const { window, nextCursor } = pageWindow({ items: versions, limit, cursor: input.cursor });

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: wiki.snapshot.id,
    status: wikiEnvelopeStatus(wiki),
    coverage: null,
    warnings: wikiWarnings(deps, wiki),
    nextCursor,
    data: {
      wikiSnapshotId: wiki.snapshot.id,
      stale: wikiStaleOf(deps, wiki),
      versions: window,
      retention: { keepLatest: WIKI_SNAPSHOT_RETENTION_LIMIT, retained: retained.length },
      nextCursor,
    },
  });
}

export const WikiDiffInputSchema = z.strictObject({
  workspaceId: z.string().min(1).optional(),
  base: z.string().min(1),
  target: z.string().min(1),
  pageId: z.string().min(1).optional(),
});

export const WikiContractChangeSchema = z.strictObject({
  contractId: z.string(),
  changeKind: z.enum(["added", "removed", "modified"]),
  summary: z.string(),
});

export const WikiDiffDataSchema = z.strictObject({
  base: z.string(),
  target: z.string(),
  baseWikiSnapshotId: z.string(),
  targetWikiSnapshotId: z.string(),
  addedPages: z.array(z.string()),
  removedPages: z.array(z.string()),
  changedSections: z.array(
    z.strictObject({ pageId: z.string(), sectionKey: z.string() }),
  ),
  addedLinks: z.array(WikiLinkSchema),
  removedLinks: z.array(WikiLinkSchema),
  contractChanges: z.array(WikiContractChangeSchema),
  coverageDelta: z.array(
    z.strictObject({
      pageId: z.string(),
      previous: CoverageStatusSchema,
      current: CoverageStatusSchema,
      reason: z.string().optional(),
    }),
  ),
  unresolvedDifferences: z.array(
    z.strictObject({ pageId: z.string(), reason: z.string() }),
  ),
});

function partialSectionCountByPage(read: WikiSnapshotRead): Map<string, number> {
  const counts = new Map<string, number>();
  for (const section of read.sections) {
    if (section.status !== "partial") continue;
    counts.set(section.pageId, (counts.get(section.pageId) ?? 0) + 1);
  }
  return counts;
}

export function wikiDiff(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof WikiDiffInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const wikiStore = requireWikiStore(deps);

  const base = runWiki(deps, () =>
    resolveRetainedSnapshot(wikiStore, workspaceId, input.base, "diff base"),
  );
  const target = runWiki(deps, () =>
    resolveRetainedSnapshot(wikiStore, workspaceId, input.target, "diff target"),
  );

  const pageScope = input.pageId;
  const touchesScope = (pageId: string): boolean => pageScope === undefined || pageId === pageScope;

  if (pageScope !== undefined) {
    const inBase = base.pages.some((page) => page.id === pageScope);
    const inTarget = target.pages.some((page) => page.id === pageScope);
    if (!inBase && !inTarget) {
      throw new CausorynToolError(
        "WIKI_PAGE_NOT_FOUND",
        `pageId not found in either WikiSnapshot: ${pageScope}`,
      );
    }
  }

  const basePageIds = new Set(
    base.pages.filter((page) => touchesScope(page.id)).map((page) => page.id),
  );
  const targetPageIds = new Set(
    target.pages.filter((page) => touchesScope(page.id)).map((page) => page.id),
  );

  const addedPages = [...targetPageIds].filter((pageId) => !basePageIds.has(pageId)).sort();
  const removedPages = [...basePageIds].filter((pageId) => !targetPageIds.has(pageId)).sort();

  const baseSectionsByPage = new Map<string, WikiSnapshotRead["sections"][number][]>();
  for (const section of base.sections) {
    if (!touchesScope(section.pageId)) continue;
    const list = baseSectionsByPage.get(section.pageId) ?? [];
    list.push(section);
    baseSectionsByPage.set(section.pageId, list);
  }
  const targetSectionsByPage = new Map<string, WikiSnapshotRead["sections"][number][]>();
  for (const section of target.sections) {
    if (!touchesScope(section.pageId)) continue;
    const list = targetSectionsByPage.get(section.pageId) ?? [];
    list.push(section);
    targetSectionsByPage.set(section.pageId, list);
  }
  const changedSections: { pageId: string; sectionKey: string }[] = [];
  for (const section of target.sections) {
    if (!touchesScope(section.pageId)) continue;
    if (!basePageIds.has(section.pageId)) continue;
    const counterpart = (baseSectionsByPage.get(section.pageId) ?? []).find(
      (entry) => entry.sectionKey === section.sectionKey,
    );
    if (counterpart === undefined) {
      changedSections.push({ pageId: section.pageId, sectionKey: section.sectionKey });
      continue;
    }
    const same =
      counterpart.generatedMarkdown === section.generatedMarkdown &&
      counterpart.status === section.status &&
      canonicalJson(
        counterpart.evidenceRefs as unknown as Parameters<typeof canonicalJson>[0],
      ) === canonicalJson(section.evidenceRefs as unknown as Parameters<typeof canonicalJson>[0]);
    if (!same) {
      changedSections.push({ pageId: section.pageId, sectionKey: section.sectionKey });
    }
  }
  for (const section of base.sections) {
    if (!touchesScope(section.pageId)) continue;
    if (!targetPageIds.has(section.pageId)) continue;
    const counterpart = (targetSectionsByPage.get(section.pageId) ?? []).find(
      (entry) => entry.sectionKey === section.sectionKey,
    );
    if (counterpart === undefined) {
      changedSections.push({ pageId: section.pageId, sectionKey: section.sectionKey });
    }
  }
  changedSections.sort(
    (a, b) =>
      (a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : 0) ||
      (a.sectionKey < b.sectionKey ? -1 : a.sectionKey > b.sectionKey ? 1 : 0),
  );

  const inDiffScope = (link: { fromPageId: string; toPageId: string | null }): boolean => {
    if (pageScope === undefined) return true;
    return link.fromPageId === pageScope || link.toPageId === pageScope;
  };
  const baseLinksById = new Map(base.links.filter(inDiffScope).map((link) => [link.id, link]));
  const targetLinksById = new Map(target.links.filter(inDiffScope).map((link) => [link.id, link]));
  const toLinkOutput = (link: (typeof target.links)[number]) => ({
    id: link.id,
    wikiSnapshotId: link.wikiSnapshotId,
    fromPageId: link.fromPageId,
    toPageId: link.toPageId,
    kind: link.kind,
    resolution: link.resolution,
    evidenceRefs: link.evidenceRefs.map((ref) => ({ ...ref })),
  });
  const addedLinks = [...targetLinksById.values()]
    .filter((link) => !baseLinksById.has(link.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(toLinkOutput);
  const removedLinks = [...baseLinksById.values()]
    .filter((link) => !targetLinksById.has(link.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(toLinkOutput);

  const coverageDelta = runWiki(deps, () =>
    computeWikiCoverageDeltas(projectionViewOf(base), projectionViewOf(target)),
  )
    .filter((entry) => touchesScope(entry.pageId))
    .map((entry) => ({
      pageId: entry.pageId,
      previous: entry.delta.previous,
      current: entry.delta.current,
      ...(entry.delta.reason === undefined ? {} : { reason: entry.delta.reason }),
    }));

  const basePartial = partialSectionCountByPage(base);
  const targetPartial = partialSectionCountByPage(target);
  const unresolvedDifferences: { pageId: string; reason: string }[] = [];
  for (const pageId of [...basePageIds].sort()) {
    if (!targetPageIds.has(pageId)) continue;
    const before = basePartial.get(pageId) ?? 0;
    const after = targetPartial.get(pageId) ?? 0;
    if (before !== after) {
      unresolvedDifferences.push({
        pageId,
        reason: `partial section count ${String(before)} → ${String(after)}`,
      });
    }
  }

  const contractWarnings: string[] = [];
  let contractChanges: {
    contractId: string;
    changeKind: "added" | "removed" | "modified";
    summary: string;
  }[] = [];
  const baseGraphRead = deps.repository.getSnapshot(base.snapshot.graphSnapshotId);
  const targetGraphRead = deps.repository.getSnapshot(target.snapshot.graphSnapshotId);
  if (baseGraphRead === undefined || targetGraphRead === undefined) {
    const missingSide =
      baseGraphRead === undefined
        ? `base (${base.snapshot.graphSnapshotId})`
        : `target (${target.snapshot.graphSnapshotId})`;
    contractWarnings.push(
      `contractChanges is empty: the backing graph snapshot of the ${missingSide} WikiSnapshot could not be resolved (no published ready or partial graph); the contract surface could not be compared`,
    );
  } else {
    const surfaceChanges = runWiki(deps, () =>
      computeWikiContractChanges(
        wikiContractSurfaceOf(baseGraphRead.snapshot),
        wikiContractSurfaceOf(targetGraphRead.snapshot),
      ),
    );
    if (pageScope === undefined) {
      contractChanges = [...surfaceChanges];
    } else {
      contractChanges = surfaceChanges
        .filter(
          (change) =>
            wikiChildPageId(workspaceId, "contract", change.contractId) === pageScope,
        )
        .map((change) => ({ ...change }));
    }
  }

  const warnings = [...contractWarnings];

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: target.snapshot.id,
    status: target.snapshot.status === "partial" || base.snapshot.status === "partial" ? "partial" : "ok",
    coverage: null,
    warnings,
    data: {
      base: input.base,
      target: input.target,
      baseWikiSnapshotId: base.snapshot.id,
      targetWikiSnapshotId: target.snapshot.id,
      addedPages,
      removedPages,
      changedSections,
      addedLinks,
      removedLinks,
      contractChanges,
      coverageDelta,
      unresolvedDifferences,
    },
  });
}
