import {
  canonicalJson,
  sha256Hex,
  utf8Encode,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type SnapshotGraph,
} from "@causoryn/domain";
import type {
  SqliteWikiStore,
  WikiFtsDocInput,
  WikiLinkInput,
  WikiPageInput,
  WikiPageSectionInput,
  WikiPageVersionInput,
} from "@causoryn/storage-sqlite";
import {
  WIKI_TEMPLATE_VERSION,
  type resolveWikiLinks,
  type WikiLinkDraft,
  type WikiPageKind,
  type WikiProjection,
} from "@causoryn/wiki";

import { CausorynToolError } from "../../errors.js";
import type { ServiceDeps } from "../shared/service-deps.js";
import { errorText, runWiki, wikiErrorToToolError } from "./shared.js";

const EDGE_TO_LINK_KIND: ReadonlyMap<string, "DEPENDS_ON" | "CALLS"> = new Map([
  ["DEPENDS_ON", "DEPENDS_ON"],
  ["CALLS", "CALLS"],
]);

const NODE_PAGE_KIND: ReadonlyMap<string, WikiPageKind> = new Map([
  ["Module", "module"],
  ["Endpoint", "api"],
  ["Event", "event"],
  ["Topic", "event"],
  ["Queue", "event"],
  ["Table", "data"],
  ["ApiContract", "contract"],
  ["EventContract", "contract"],
  ["SchemaContract", "contract"],
  ["ContractVersion", "contract"],
]);

function wikiLinkId(kind: string, fromPageId: string, toRef: string): string {
  return `wikilink:${sha256Hex(utf8Encode(canonicalJson([kind, fromPageId, toRef])))}`;
}

function linkSetHashOf(
  links: readonly {
    readonly id: string;
    readonly kind: string;
    readonly toPageId: string | null;
    readonly resolution: string;
  }[],
): string {
  const payload = [...links]
    .map((link) => ({
      id: link.id,
      kind: link.kind,
      toPageId: link.toPageId,
      resolution: link.resolution,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sha256Hex(utf8Encode(canonicalJson(payload)));
}

export function buildLinkDrafts(
  graph: SnapshotGraph,
  projection: WikiProjection,
  downgradeWarnings: string[],
): readonly WikiLinkDraft[] {
  const drafts: WikiLinkDraft[] = [];
  for (const page of projection.pages) {
    if (page.parentId === null) continue;
    drafts.push({
      id: wikiLinkId("PARENT_OF", page.parentId, page.id),
      fromPageId: page.parentId,
      toRef: page.id,
      kind: "PARENT_OF",
      resolution: "heuristic",
      evidenceRefs: [],
    });
  }

  const pageIdByNodeKey = new Map<string, string>();
  for (const page of projection.pages) {
    if (page.parentId === null) continue;
    pageIdByNodeKey.set(`${page.kind}|${page.title}`, page.id);
  }
  const pageKeyOf = (node: GraphNode): string | undefined => {
    const kind = NODE_PAGE_KIND.get(node.kind);
    return kind === undefined ? undefined : `${kind}|${node.qualifiedName}`;
  };
  const nodesById = new Map<string, GraphNode>(graph.nodes.map((node) => [node.id, node]));
  const evidenceById = new Map<string, Evidence>(graph.evidence.map((item) => [item.id, item]));
  const sortedEdges: GraphEdge[] = [...graph.edges].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  for (const edge of sortedEdges) {
    const linkKind = EDGE_TO_LINK_KIND.get(edge.kind);
    if (linkKind === undefined) continue;
    const fromNode = nodesById.get(edge.from);
    const toNode = nodesById.get(edge.to);
    if (fromNode === undefined || toNode === undefined) continue;
    const fromKey = pageKeyOf(fromNode);
    const toKey = pageKeyOf(toNode);
    if (fromKey === undefined || toKey === undefined) continue;
    const fromPageId = pageIdByNodeKey.get(fromKey);
    const toPageId = pageIdByNodeKey.get(toKey);
    if (fromPageId === undefined || toPageId === undefined) continue;

    const refs: {
      evidenceId: string;
      relativePath: string;
      startLine: number;
      endLine: number;
      sourceHash: string;
    }[] = [];
    for (const evidenceId of edge.evidenceIds) {
      const evidence = evidenceById.get(evidenceId);
      if (evidence?.span === undefined) continue;
      if (refs.some((ref) => ref.evidenceId === evidence.id)) continue;
      refs.push({
        evidenceId: evidence.id,
        relativePath: evidence.span.relativePath,
        startLine: evidence.span.startLine,
        endLine: evidence.span.endLine,
        sourceHash: evidence.span.sourceHash,
      });
    }
    refs.sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0));

    let resolution = edge.resolution;
    if (resolution === "verified" && refs.length === 0) {
      resolution = "heuristic";
      downgradeWarnings.push(
        `Wiki link ${linkKind} (${fromNode.qualifiedName} → ${toNode.qualifiedName}): the verified edge has no span-backed evidence, so the link was downgraded to heuristic (it is not presented as verified)`,
      );
    }
    drafts.push({
      id: wikiLinkId(linkKind, fromPageId, toPageId),
      fromPageId,
      toRef: toPageId,
      kind: linkKind,
      resolution,
      evidenceRefs: refs,
    });
  }

  drafts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const unique: WikiLinkDraft[] = [];
  for (const draft of drafts) {
    if (unique.some((entry) => entry.id === draft.id)) continue;
    unique.push(draft);
  }
  return unique;
}

function buildFtsDocs(projection: WikiProjection): WikiFtsDocInput[] {
  const sectionsByPage = new Map<string, string[]>();
  for (const section of projection.sections) {
    const list = sectionsByPage.get(section.pageId) ?? [];
    if (section.generatedMarkdown.length > 0) list.push(section.generatedMarkdown);
    sectionsByPage.set(section.pageId, list);
  }
  return projection.pages.map((page) => {
    const body = (sectionsByPage.get(page.id) ?? []).join("\n\n");
    return {
      pageId: page.id,
      title: page.title,
      qualifiedSymbol: page.parentId === null ? null : page.title,
      apiRoute: page.kind === "api" ? page.title : null,
      module: page.kind === "module" ? page.title : null,
      tags: null,
      body: body.length > 0 ? body : null,
    };
  });
}

function toWikiPageInput(page: WikiProjection["pages"][number]): WikiPageInput {
  return {
    id: page.id,
    kind: page.kind,
    parentId: page.parentId,
    title: page.title,
    slug: page.slug,
    route: page.route,
    contentHash: page.contentHash,
    freshness: page.freshness,
    coverage:
      page.coverage.detail === undefined
        ? { status: page.coverage.status }
        : { status: page.coverage.status, detail: page.coverage.detail },
  };
}

export function writeAndPublishWikiProjection(options: {
  readonly deps: ServiceDeps;
  readonly wikiStore: SqliteWikiStore;
  readonly workspaceId: string;
  readonly projection: WikiProjection;
  readonly resolution: ReturnType<typeof resolveWikiLinks>;
  readonly builtAt: string;
}): {
  readonly published: ReturnType<SqliteWikiStore["publishWiki"]>;
  readonly brokenLinks: number;
} {
  const { deps, wikiStore, workspaceId, projection, resolution, builtAt } = options;
  const sid = runWiki(deps, () =>
    wikiStore.beginWikiBuild({
      workspaceId,
      graphSnapshotId: projection.snapshot.graphSnapshotId,
      revisionRef: projection.snapshot.revisionRef,
      templateVersion: WIKI_TEMPLATE_VERSION,
      createdAt: builtAt,
    }),
  );

  try {
    for (const page of projection.pages) {
      wikiStore.addWikiPage(sid, toWikiPageInput(page));
    }
    for (const section of projection.sections) {
      const sectionInput: WikiPageSectionInput = {
        id: section.id,
        pageId: section.pageId,
        sectionKey: section.sectionKey,
        generatedMarkdown: section.generatedMarkdown,
        evidenceRefs: section.evidenceRefs.map((ref) => ({ ...ref })),
        status: section.status,
      };
      wikiStore.addWikiPageSection(sid, sectionInput);
    }
    for (const link of resolution.links) {
      const linkInput: WikiLinkInput = {
        id: link.id,
        fromPageId: link.fromPageId,
        toPageId: link.toPageId,
        kind: link.kind,
        resolution: link.resolution,
        evidenceRefs: link.evidenceRefs.map((ref) => ({ ...ref })),
      };
      wikiStore.addWikiLink(sid, linkInput);
    }
    const linksByPage = new Map<
      string,
      { id: string; kind: string; toPageId: string | null; resolution: string }[]
    >();
    for (const link of resolution.links) {
      const list = linksByPage.get(link.fromPageId) ?? [];
      list.push(link);
      linksByPage.set(link.fromPageId, list);
    }
    for (const page of projection.pages) {
      const pageLinks = linksByPage.get(page.id) ?? [];
      const versionInput: WikiPageVersionInput = {
        pageId: page.id,
        revisionRef: projection.snapshot.revisionRef,
        contentHash: page.contentHash,
        linkSetHash: linkSetHashOf(pageLinks),
        templateVersion: WIKI_TEMPLATE_VERSION,
        coverage: { status: page.coverage.status },
      };
      wikiStore.addWikiPageVersion(sid, versionInput);
    }
    wikiStore.indexWikiFts(sid, buildFtsDocs(projection));

    const publishStatus = projection.snapshot.status;
    if (publishStatus !== "ready" && publishStatus !== "partial") {
      throw new CausorynToolError(
        "INDEX_NOT_READY",
        `wiki projection cannot be published in state ${publishStatus} (only ready or partial projections are published)`,
      );
    }
    const published = runWiki(deps, () =>
      wikiStore.publishWiki(sid, projection.snapshot.id, publishStatus, deps.clock()),
    );
    return {
      published,
      brokenLinks: resolution.brokenLinkDiagnostics.length,
    };
  } catch (error) {
    try {
      wikiStore.failWikiBuild(sid, errorText(error));
    } catch (failError) {
      deps.logger(`wiki_build: failWikiBuild failed: ${errorText(failError)}`);
    }
    if (error instanceof CausorynToolError) throw error;
    throw wikiErrorToToolError(error, deps);
  }
}
