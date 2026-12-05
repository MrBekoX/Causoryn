import type { SqliteWikiStore, WikiAlias, WikiSnapshotRead } from "@causoryn/storage-sqlite";
import {
  AnnotationAuthorKindSchema,
  AnnotationOriginSchema,
  AnnotationOverlayEngine,
  buildAnnotationOverlay,
  type WikiAnnotation,
} from "@causoryn/wiki";
import { z } from "zod";

/**
 * Page-level overlay (notes and aliases) for `wiki_get_page` (WP4, B9).
 *
 * The overlay is a SEPARATE layer from the generated wiki (TŞ §16A.6):
 * notes and aliases live in the data root, survive every wiki rebuild, and
 * are composed with the generated markdown only at read time through
 * `renderWikiPageWithOverlay`. Host-model proposals are labelled
 * "AI PROPOSAL" with verified=false by the renderer; no note body is ever
 * interpreted as markup (the renderer escapes it).
 */

export const WikiPageNoteSchema = z.strictObject({
  id: z.string(),
  sectionKey: z.string(),
  authorKind: AnnotationAuthorKindSchema,
  origin: AnnotationOriginSchema.optional(),
  verified: z.boolean().optional(),
  body: z.string(),
  annotationVersion: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type WikiPageNote = z.infer<typeof WikiPageNoteSchema>;

export const WikiPageAliasSchema = z.strictObject({
  alias: z.string(),
  source: z.string(),
  /** The page the alias was recorded for (the old id after a rename). */
  pageId: z.string(),
  candidateNewPageId: z.string().optional(),
  matchConfidence: z.number().min(0).max(1).optional(),
});
export type WikiPageAlias = z.infer<typeof WikiPageAliasSchema>;

export interface WikiPageOverlay {
  readonly annotations: readonly WikiPageNote[];
  /** Rendered overlay blocks (already escaped); empty without notes. */
  readonly overlayMarkdown: string;
  readonly aliases: readonly WikiPageAlias[];
}

export function noteOf(annotation: WikiAnnotation): WikiPageNote {
  return {
    id: annotation.id,
    sectionKey: annotation.sectionKey,
    authorKind: annotation.authorKind,
    ...(annotation.origin === undefined ? {} : { origin: annotation.origin }),
    ...(annotation.verified === undefined ? {} : { verified: annotation.verified }),
    body: annotation.body,
    annotationVersion: annotation.annotationVersion,
    updatedAt: annotation.updatedAt,
  };
}

export function aliasOf(alias: WikiAlias): WikiPageAlias {
  return {
    alias: alias.alias,
    source: alias.source,
    pageId: alias.pageId,
    ...(alias.candidateNewPageId === undefined || alias.candidateNewPageId === null
      ? {}
      : { candidateNewPageId: alias.candidateNewPageId }),
    ...(alias.matchConfidence === undefined || alias.matchConfidence === null
      ? {}
      : { matchConfidence: alias.matchConfidence }),
  };
}

/** Aliases that name this page, or redirect (after a rename) to it. */
export function aliasesForPage(
  aliases: readonly WikiAlias[],
  pageId: string,
): readonly WikiPageAlias[] {
  return aliases
    .filter((alias) => alias.pageId === pageId || alias.candidateNewPageId === pageId)
    .map(aliasOf);
}

/**
 * Loads the notes attached to `pageId` (orphaned notes of other pages are
 * not shown here) and the aliases that name or redirect to it. The result is
 * deterministic: notes are ordered by (sectionKey, id), aliases by the
 * store's insertion order.
 */
export function loadPageOverlay(
  wikiStore: SqliteWikiStore,
  workspaceId: string,
  wiki: WikiSnapshotRead,
  pageId: string,
): WikiPageOverlay {
  const engine = new AnnotationOverlayEngine(wikiStore);
  const report = buildAnnotationOverlay(wiki.pages, engine.listAnnotations(workspaceId));
  const attached = report.pages.find((entry) => entry.pageId === pageId);
  return {
    annotations: (attached?.attached ?? []).map(noteOf),
    overlayMarkdown: attached?.renderedMarkdown ?? "",
    aliases: aliasesForPage(wikiStore.listAliases(workspaceId), pageId),
  };
}
