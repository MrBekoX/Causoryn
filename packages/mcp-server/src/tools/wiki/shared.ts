import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  SqliteWikiStore,
  WikiStoreError,
  type WikiSnapshotRead,
} from "@causoryn/storage-sqlite";
import {
  AnnotationOverlayError,
  WikiProjectionError,
  WikiSearchError,
  type WikiProjection,
} from "@causoryn/wiki";

import { decodeCursor, encodeCursor } from "../../cursor.js";
import { CausorynToolError, type CausorynToolErrorCode } from "../../errors.js";
import type { ServiceDeps } from "../shared/service-deps.js";

export const WIKI_TOOL_DEFAULT_LIMIT = 50;
export const WIKI_TOOL_MAX_LIMIT = 200;

export const WIKI_TOOL_ERROR_CODES_USED: readonly CausorynToolErrorCode[] = [
  "WORKSPACE_NOT_AUTHORIZED",
  "PATH_DENIED",
  "INDEX_NOT_READY",
  "EVIDENCE_NOT_FOUND",
  "LIMIT_EXCEEDED",
  "INVALID_ARGUMENT",
  "INVALID_REVISION",
  "WIKI_PAGE_NOT_FOUND",
  "WIKI_REVISION_NOT_AVAILABLE",
  "WIKI_NOTE_CONFLICT",
  "EXPORT_NOT_ALLOWED",
  "INTERNAL_ERROR",
];

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Locale-independent code-unit comparison: the one canonical sort order of the wiki tools. */
export function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function requireWikiStore(deps: ServiceDeps): SqliteWikiStore {
  if (deps.wikiStore === null) {
    throw new CausorynToolError(
      "INDEX_NOT_READY",
      "no wiki data root is configured (config wiki.dataDbPath is not set); wiki read tools are unavailable until a WikiSnapshot is built and published",
    );
  }
  return deps.wikiStore;
}

export function requireWikiStoreForWrite(deps: ServiceDeps): SqliteWikiStore {
  if (deps.wikiStore === null) {
    throw new CausorynToolError(
      "PATH_DENIED",
      "no authorized wiki data root is declared (config wiki.dataDbPath); wiki_build can only write to a declared Causoryn data root (default deny) and NEVER writes to workspace source files",
    );
  }
  return deps.wikiStore;
}

export function requirePublishedWiki(
  deps: ServiceDeps,
  workspaceId: string,
  snapshotId?: string,
): WikiSnapshotRead {
  const wikiStore = requireWikiStore(deps);
  if (snapshotId !== undefined) {
    const read = wikiStore.readWikiSnapshot(snapshotId);
    if (read === undefined || read.snapshot.workspaceId !== workspaceId) {
      throw new CausorynToolError(
        "EVIDENCE_NOT_FOUND",
        `WikiSnapshot not found in this workspace: ${snapshotId}; use wikiSnapshotId values from wiki_get_tree or wiki_search output`,
      );
    }
    return read;
  }
  const latest = wikiStore.getLatestPublishedWiki(workspaceId);
  if (latest === undefined) {
    throw new CausorynToolError(
      "INDEX_NOT_READY",
      `no published WikiSnapshot for workspace: ${workspaceId}; build one with causoryn_wiki_build`,
    );
  }
  return latest;
}

export function wikiStaleOf(deps: ServiceDeps, wiki: WikiSnapshotRead): boolean {
  const latestGraph = deps.repository.getLatestPublished(wiki.snapshot.workspaceId);
  return (
    latestGraph !== undefined &&
    latestGraph.snapshot.meta.id !== wiki.snapshot.graphSnapshotId
  );
}

export function wikiWarnings(deps: ServiceDeps, wiki: WikiSnapshotRead): string[] {
  const warnings: string[] = [];
  if (wikiStaleOf(deps, wiki)) {
    warnings.push(
      `WikiSnapshot is stale (stale=true): its source graph snapshot ${wiki.snapshot.graphSnapshotId} is not the workspace's latest published snapshot; re-running wiki_build is recommended`,
    );
  }
  if (wiki.snapshot.status === "partial") {
    warnings.push("WikiSnapshot is partial; coverage may be incomplete");
  }
  return warnings;
}

export function wikiEnvelopeStatus(wiki: WikiSnapshotRead): "ok" | "partial" {
  return wiki.snapshot.status === "partial" ? "partial" : "ok";
}

export function requireCursorOffset(cursor: string): number {
  const offset = decodeCursor(cursor);
  if (offset === null) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      "cursor could not be decoded; pass the nextCursor value from the previous response unchanged",
    );
  }
  return offset;
}

export function requireLimit(limit: number | undefined): number {
  const effective = limit ?? WIKI_TOOL_DEFAULT_LIMIT;
  if (effective > WIKI_TOOL_MAX_LIMIT) {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `limit ${String(effective)} exceeds the maximum of ${String(WIKI_TOOL_MAX_LIMIT)}; lower the limit`,
    );
  }
  return effective;
}

export function pageWindow<T>(options: {
  readonly items: readonly T[];
  readonly limit: number;
  readonly cursor?: string | undefined;
}): { readonly window: readonly T[]; readonly nextCursor: string | null } {
  const offset = options.cursor === undefined ? 0 : requireCursorOffset(options.cursor);
  const window = options.items.slice(offset, offset + options.limit);
  const nextCursor =
    offset + options.limit < options.items.length
      ? encodeCursor(offset + options.limit)
      : null;
  return { window, nextCursor };
}

export interface WikiErrorContext {
  readonly snapshotIdGiven?: boolean;
}

export function wikiErrorToToolError(
  error: unknown,
  deps: ServiceDeps,
  context: WikiErrorContext = {},
): CausorynToolError {
  const code =
    error instanceof WikiStoreError ||
    error instanceof WikiProjectionError ||
    error instanceof WikiSearchError ||
    error instanceof AnnotationOverlayError ||
    error instanceof GraphRepositoryError
      ? error.code
      : undefined;
  if (code !== undefined) {
    // Note CAS (TŞ §16A.6): a stale annotationVersion is the fixed
    // WIKI_NOTE_CONFLICT code (guidance: re-read the note and retry).
    if (code === "wiki/annotation-conflict") {
      return new CausorynToolError("WIKI_NOTE_CONFLICT", errorText(error));
    }
    if (
      code === "wiki/annotation-not-found" ||
      code === "wiki/annotation-invalid" ||
      code === "wiki/annotation-invalid-row" ||
      code === "wiki/duplicate-annotation" ||
      code === "wiki/alias-not-found" ||
      code === "wiki/duplicate-alias"
    ) {
      return new CausorynToolError("INVALID_ARGUMENT", errorText(error));
    }
    if (
      code === "wiki/invalid-field" ||
      code === "wiki/invalid-input" ||
      code === "wiki/empty-query" ||
      code === "wiki/invalid-cursor" ||
      code === "wiki/invalid-limit" ||
      code === "wiki/invalid-coverage-delta" ||
      code === "wiki/invalid-contract-surface"
    ) {
      return new CausorynToolError("INVALID_ARGUMENT", errorText(error));
    }
    if (code === "wiki/snapshot-not-found") {
      return context.snapshotIdGiven === true
        ? new CausorynToolError("EVIDENCE_NOT_FOUND", errorText(error))
        : new CausorynToolError("INDEX_NOT_READY", errorText(error));
    }
    if (code === "wiki/unknown-workspace") {
      return new CausorynToolError("WORKSPACE_NOT_AUTHORIZED", errorText(error));
    }
    if (code === "wiki/build-already-active") {
      return new CausorynToolError("INDEX_NOT_READY", errorText(error));
    }
    if (code === "wiki/snapshot-not-projectable") {
      return new CausorynToolError("INDEX_NOT_READY", errorText(error));
    }
    if (code === "wiki/output-not-authorized") {
      return new CausorynToolError("EXPORT_NOT_ALLOWED", errorText(error));
    }
    if (code === "wiki/output-path-denied") {
      return new CausorynToolError("PATH_DENIED", errorText(error));
    }
    if (
      code === "compare/invalid-ref" ||
      code === "compare/ref-not-found" ||
      code === "compare/git-command-failed"
    ) {
      return new CausorynToolError("INVALID_REVISION", errorText(error));
    }
    deps.logger(`wiki contract error ${code} mapped to INTERNAL_ERROR: ${errorText(error)}`);
    return new CausorynToolError(
      "INTERNAL_ERROR",
      "Unexpected internal error; see the server logs for details",
    );
  }
  throw error;
}

export function runWiki<T>(deps: ServiceDeps, work: () => T, context?: WikiErrorContext): T {
  try {
    return work();
  } catch (error) {
    if (
      error instanceof WikiStoreError ||
      error instanceof WikiProjectionError ||
      error instanceof WikiSearchError ||
      error instanceof AnnotationOverlayError ||
      error instanceof GraphRepositoryError
    ) {
      throw wikiErrorToToolError(error, deps, context);
    }
    throw error;
  }
}

export function projectionViewOf(read: WikiSnapshotRead): WikiProjection {
  return {
    snapshot: {
      id: read.snapshot.id,
      workspaceId: read.snapshot.workspaceId,
      graphSnapshotId: read.snapshot.graphSnapshotId,
      revisionRef: read.snapshot.revisionRef,
      status: read.snapshot.status,
      builtAt: read.snapshot.builtAt,
      templateVersion: read.snapshot.templateVersion,
    },
    pages: read.pages.map((page) => ({
      id: page.id,
      wikiSnapshotId: page.wikiSnapshotId,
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
    })),
    sections: read.sections.map((section) => ({
      id: section.id,
      pageId: section.pageId,
      sectionKey: section.sectionKey,
      generatedMarkdown: section.generatedMarkdown,
      evidenceRefs: section.evidenceRefs.map((ref) => ({ ...ref })),
      status: section.status,
    })),
    warnings: [],
  };
}
