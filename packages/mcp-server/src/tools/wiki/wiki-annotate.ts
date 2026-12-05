import { canonicalJson, sha256Hex, utf8Encode } from "@causoryn/domain";
import type { SqliteWikiStore, WikiAnnotation } from "@causoryn/storage-sqlite";
import { AnnotationOverlayEngine, type AnnotationAuthorKind } from "@causoryn/wiki";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import {
  requireAuthorizedWorkspace,
  type ServiceDeps,
} from "../shared/service-deps.js";
import { requireWikiStoreForWrite, runWiki } from "./shared.js";
import {
  PLAIN_TEXT_RULE,
  WIKI_ALIAS_MAX,
  WIKI_ANNOTATE_ACTIONS,
  WIKI_MANUAL_ALIASES_PER_PAGE_MAX,
  WIKI_NOTES_PER_PAGE_MAX,
  WIKI_NOTES_PER_WORKSPACE_MAX,
  WIKI_NOTE_BODY_MAX,
  WIKI_NOTE_SECTION_KEY_PATTERN,
  WIKI_ORPHAN_BODY_PREVIEW_MAX,
  WIKI_ORPHAN_LIST_LIMIT,
  plainTextViolation,
  type WikiAnnotateAction,
} from "./wiki-annotate-limits.js";
import {
  aliasOf,
  noteOf,
  WikiPageAliasSchema,
  WikiPageNoteSchema,
} from "./wiki-overlay.js";

/**
 * `causoryn_wiki_annotate` — the ONLY wiki tool that writes notes and
 * aliases (WP4, B9; TŞ §16A.6).
 *
 * Contract:
 * - writes only to the declared Causoryn data root (the wiki overlay tables
 *   `wiki_annotations` / `wiki_aliases`), never to the workspace;
 * - every note written through this tool is a HOST MODEL PROPOSAL
 *   (`authorKind=host_model_proposal`, `verified=false`, rendered with the
 *   AI PROPOSAL label). The caller cannot choose the author: a human-authored
 *   note needs a flow the model cannot drive, which this release does not
 *   ship (TŞ §16A.6/§16A.8). `update_note` / `remove_note` refuse notes a
 *   human wrote;
 * - `userApproved: true` is a host-side confirmation flag the model sets
 *   itself; it is NOT proof that the user consented;
 * - notes are optimistic-concurrency controlled (`expectedVersion` ↔
 *   `annotationVersion`; a stale value is WIKI_NOTE_CONFLICT);
 * - bodies are plain text (bounded; control, invisible and direction-changing
 *   characters rejected), stored verbatim and escaped when rendered; ids are
 *   deterministic and an identical add is idempotent;
 * - `list_orphans` lists notes whose page is gone so they can be removed.
 */

const DEFAULT_SECTION_KEY = "notes";
const MANUAL_ALIAS_SOURCE = "manual";
/** The only author an MCP caller can produce (see the contract above). */
const HOST_AUTHOR: AnnotationAuthorKind = "host_model_proposal";

export const WikiOrphanNoteSchema = z.strictObject({
  noteId: z.string(),
  pageId: z.string(),
  sectionKey: z.string(),
  annotationVersion: z.number().int().nonnegative(),
  /** Reported as stored (a listing never throws on an unexpected value). */
  authorKind: z.string(),
  updatedAt: z.string(),
  /** Always true here: the note's page is not part of the newest WikiSnapshot. */
  orphan: z.literal(true),
  bodyPreview: z.string(),
});

export const WikiAnnotateDataSchema = z.strictObject({
  action: z.enum(WIKI_ANNOTATE_ACTIONS),
  /** False when the call was an idempotent repeat (or a listing) that changed nothing. */
  changed: z.boolean(),
  wikiSnapshotId: z.string().nullable(),
  note: WikiPageNoteSchema.optional(),
  removedNoteId: z.string().optional(),
  alias: WikiPageAliasSchema.optional(),
  removedAlias: z.strictObject({ pageId: z.string(), alias: z.string() }).optional(),
  /** `list_orphans`: notes whose page is gone, ordered by (page, section, id). */
  orphans: z.array(WikiOrphanNoteSchema).optional(),
  /** `list_orphans`: the true number of orphaned notes (the list is bounded). */
  orphanCount: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
});

type AnnotateData = z.infer<typeof WikiAnnotateDataSchema>;

/** The validated tool input (the advertised schema lives in `schemas.ts`). */
export interface WikiAnnotateInput {
  readonly workspaceId?: string | undefined;
  readonly action: WikiAnnotateAction;
  readonly userApproved?: true | undefined;
  readonly pageId?: string | undefined;
  readonly sectionKey?: string | undefined;
  readonly body?: string | undefined;
  readonly noteId?: string | undefined;
  readonly expectedVersion?: number | undefined;
  readonly alias?: string | undefined;
}

interface AnnotateContext {
  readonly deps: ServiceDeps;
  readonly store: SqliteWikiStore;
  readonly workspaceId: string;
  /** Newest published WikiSnapshot id, looked up once per call (no payload load). */
  readonly wikiSnapshotId: string | null;
}

function invalid(message: string): CausorynToolError {
  return new CausorynToolError("INVALID_ARGUMENT", message);
}

function need<T>(value: T | undefined, field: string, action: string): T {
  if (value === undefined) throw invalid(`${field} is required for action ${action}`);
  return value;
}

function requireSectionKey(sectionKey: string): string {
  if (!WIKI_NOTE_SECTION_KEY_PATTERN.test(sectionKey)) {
    throw invalid("sectionKey must match [a-z0-9-] and be 1-64 characters long");
  }
  return sectionKey;
}

function requireBody(body: string | undefined, action: string): string {
  const value = need(body, "body", action);
  if (value.trim().length === 0) throw invalid("body must not be empty");
  if (value.length > WIKI_NOTE_BODY_MAX) {
    throw invalid(`body exceeds the maximum of ${String(WIKI_NOTE_BODY_MAX)} characters`);
  }
  if (plainTextViolation(value, true) !== undefined) {
    throw invalid(`body must be ${PLAIN_TEXT_RULE} (tabs and line breaks are allowed)`);
  }
  return value;
}

function requireAlias(alias: string | undefined, action: string): string {
  const raw = need(alias, "alias", action);
  // Validate BEFORE trimming: String.trim() would silently drop a leading or
  // trailing BOM / line separator instead of rejecting it.
  if (plainTextViolation(raw, false) !== undefined) {
    throw invalid(`alias must be a single line of ${PLAIN_TEXT_RULE}`);
  }
  const value = raw.trim();
  if (value.length === 0) throw invalid("alias must not be empty");
  if (value.length > WIKI_ALIAS_MAX) {
    throw invalid(`alias exceeds the maximum of ${String(WIKI_ALIAS_MAX)} characters`);
  }
  return value;
}

/** Deterministic note id (same page, section, author and body → same id). */
export function wikiNoteId(
  workspaceId: string,
  pageId: string,
  sectionKey: string,
  authorKind: AnnotationAuthorKind,
  body: string,
): string {
  return `note:${sha256Hex(utf8Encode(canonicalJson([workspaceId, pageId, sectionKey, authorKind, body])))}`;
}

function requirePageInLatestSnapshot(ctx: AnnotateContext, pageId: string): void {
  if (ctx.wikiSnapshotId === null) {
    throw new CausorynToolError(
      "INDEX_NOT_READY",
      "no published WikiSnapshot exists for this workspace; build one with causoryn_wiki_build before annotating pages",
    );
  }
  if (!ctx.store.latestPublishedWikiHasPage(ctx.workspaceId, pageId)) {
    throw new CausorynToolError(
      "WIKI_PAGE_NOT_FOUND",
      `wiki page not found in the latest WikiSnapshot: ${pageId}; use pageId values from wiki_get_tree output`,
    );
  }
}

/** A human-authored note is never rewritten or removed through this tool. */
function refuseHumanNote(note: WikiAnnotation | undefined, action: string): void {
  if (note !== undefined && note.authorKind !== HOST_AUTHOR) {
    throw invalid(
      `note ${note.id} was written by a human; action ${action} only changes notes this tool wrote as host proposals`,
    );
  }
}

function addNote(ctx: AnnotateContext, input: WikiAnnotateInput): AnnotateData {
  const { deps, store, workspaceId, wikiSnapshotId } = ctx;
  const pageId = need(input.pageId, "pageId", "add_note");
  const body = requireBody(input.body, "add_note");
  const sectionKey = requireSectionKey(input.sectionKey ?? DEFAULT_SECTION_KEY);
  requirePageInLatestSnapshot(ctx, pageId);
  const id = wikiNoteId(workspaceId, pageId, sectionKey, HOST_AUTHOR, body);
  const engine = new AnnotationOverlayEngine(store);

  const existing = engine.getAnnotation(workspaceId, id);
  if (existing !== undefined) {
    return { action: "add_note", changed: false, wikiSnapshotId, note: noteOf(existing) };
  }
  const all = engine.listAnnotations(workspaceId);
  if (all.length >= WIKI_NOTES_PER_WORKSPACE_MAX) {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `the workspace already holds ${String(WIKI_NOTES_PER_WORKSPACE_MAX)} notes; list notes whose page is gone with action list_orphans and remove notes with action remove_note first`,
    );
  }
  if (all.filter((note) => note.stablePageId === pageId).length >= WIKI_NOTES_PER_PAGE_MAX) {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `the page already holds ${String(WIKI_NOTES_PER_PAGE_MAX)} notes; remove notes with action remove_note first`,
    );
  }
  const created = runWiki(deps, () =>
    engine.addAnnotation(
      workspaceId,
      {
        id,
        stablePageId: pageId,
        sectionKey,
        authorKind: HOST_AUTHOR,
        origin: "host_model_proposal",
        // TŞ §16A.6: a host proposal stays verified=false.
        verified: false,
        body,
      },
      deps.clock(),
    ),
  );
  return { action: "add_note", changed: true, wikiSnapshotId, note: noteOf(created) };
}

function updateNote(ctx: AnnotateContext, input: WikiAnnotateInput): AnnotateData {
  const { deps, store, workspaceId, wikiSnapshotId } = ctx;
  const noteId = need(input.noteId, "noteId", "update_note");
  const expectedVersion = need(input.expectedVersion, "expectedVersion", "update_note");
  const body = requireBody(input.body, "update_note");
  const sectionKey = input.sectionKey === undefined ? undefined : requireSectionKey(input.sectionKey);
  refuseHumanNote(store.getAnnotation(workspaceId, noteId), "update_note");
  const engine = new AnnotationOverlayEngine(store);
  const updated = runWiki(deps, () =>
    engine.updateAnnotation(
      workspaceId,
      {
        id: noteId,
        expectedAnnotationVersion: expectedVersion,
        body,
        ...(sectionKey === undefined ? {} : { sectionKey }),
      },
      deps.clock(),
    ),
  );
  return { action: "update_note", changed: true, wikiSnapshotId, note: noteOf(updated) };
}

function removeNote(ctx: AnnotateContext, input: WikiAnnotateInput): AnnotateData {
  const { deps, store, workspaceId, wikiSnapshotId } = ctx;
  const noteId = need(input.noteId, "noteId", "remove_note");
  const expectedVersion = need(input.expectedVersion, "expectedVersion", "remove_note");
  refuseHumanNote(store.getAnnotation(workspaceId, noteId), "remove_note");
  // Works for an orphaned note too: the page does not have to exist.
  runWiki(deps, () => {
    store.deleteAnnotationIfVersion(workspaceId, noteId, expectedVersion);
  });
  return { action: "remove_note", changed: true, wikiSnapshotId, removedNoteId: noteId };
}

function addAlias(ctx: AnnotateContext, input: WikiAnnotateInput): AnnotateData {
  const { deps, store, workspaceId, wikiSnapshotId } = ctx;
  const pageId = need(input.pageId, "pageId", "add_alias");
  const alias = requireAlias(input.alias, "add_alias");
  requirePageInLatestSnapshot(ctx, pageId);
  const aliases = store.listAliases(workspaceId);
  const existing = aliases.find((entry) => entry.pageId === pageId && entry.alias === alias);
  if (existing !== undefined) {
    return { action: "add_alias", changed: false, wikiSnapshotId, alias: aliasOf(existing) };
  }
  const manual = aliases.filter(
    (entry) => entry.pageId === pageId && entry.source === MANUAL_ALIAS_SOURCE,
  ).length;
  if (manual >= WIKI_MANUAL_ALIASES_PER_PAGE_MAX) {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `the page already has ${String(WIKI_MANUAL_ALIASES_PER_PAGE_MAX)} manual aliases; remove one with action remove_alias first`,
    );
  }
  runWiki(deps, () => {
    store.writeAlias(workspaceId, { pageId, alias, source: MANUAL_ALIAS_SOURCE });
  });
  return {
    action: "add_alias",
    changed: true,
    wikiSnapshotId,
    alias: { alias, source: MANUAL_ALIAS_SOURCE, pageId },
  };
}

function removeAlias(ctx: AnnotateContext, input: WikiAnnotateInput): AnnotateData {
  const { deps, store, workspaceId, wikiSnapshotId } = ctx;
  const pageId = need(input.pageId, "pageId", "remove_alias");
  const alias = requireAlias(input.alias, "remove_alias");
  // Round 2, item 1: aliases the build recorded (source "rename") are what
  // wiki_get_page / wiki_get_links follow to redirect a vanished page id, so a
  // host must not be able to drop one silently. Only aliases a host added with
  // add_alias (source "manual") can be removed here.
  const existing = store
    .listAliases(workspaceId)
    .find((entry) => entry.pageId === pageId && entry.alias === alias);
  if (existing !== undefined && existing.source !== MANUAL_ALIAS_SOURCE) {
    throw invalid(
      `alias ${alias} of page ${pageId} was recorded by the build (source ${existing.source}) and drives page redirects; remove_alias only removes aliases added with add_alias`,
    );
  }
  runWiki(deps, () => {
    store.deleteAlias(workspaceId, pageId, alias);
  });
  return { action: "remove_alias", changed: true, wikiSnapshotId, removedAlias: { pageId, alias } };
}

function listOrphans(ctx: AnnotateContext): { data: AnnotateData; warnings: string[] } {
  const { deps, store, workspaceId, wikiSnapshotId } = ctx;
  const found = runWiki(deps, () => store.listOrphanedAnnotations(workspaceId, WIKI_ORPHAN_LIST_LIMIT));
  if (found === undefined) {
    throw new CausorynToolError(
      "INDEX_NOT_READY",
      "no published WikiSnapshot exists for this workspace, so orphaned notes cannot be decided; build one with causoryn_wiki_build first",
    );
  }
  const orphans = found.annotations.map((note) => ({
    noteId: note.id,
    pageId: note.stablePageId,
    sectionKey: note.sectionKey,
    annotationVersion: note.annotationVersion,
    authorKind: note.authorKind,
    updatedAt: note.updatedAt,
    orphan: true as const,
    bodyPreview: Array.from(note.body).slice(0, WIKI_ORPHAN_BODY_PREVIEW_MAX).join(""),
  }));
  const truncated = found.total > orphans.length;
  return {
    data: {
      action: "list_orphans",
      changed: false,
      wikiSnapshotId,
      orphans,
      orphanCount: found.total,
      truncated,
    },
    warnings: truncated
      ? [
          `${String(found.total)} notes belong to pages that are gone; the first ${String(orphans.length)} are listed. Remove some with action remove_note and list again.`,
        ]
      : [],
  };
}

export function wikiAnnotate(
  deps: ServiceDeps,
  requestId: string,
  input: WikiAnnotateInput,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  const store = requireWikiStoreForWrite(deps);
  if (input.action !== "list_orphans" && input.userApproved !== true) {
    throw invalid(
      `userApproved must be true for action ${input.action}: show the user the exact text and set it only after they approve (it is a confirmation flag, not proof of consent)`,
    );
  }
  const ctx: AnnotateContext = {
    deps,
    store,
    workspaceId,
    wikiSnapshotId: store.getLatestPublishedWikiSnapshotId(workspaceId) ?? null,
  };

  let data: AnnotateData;
  let warnings: string[] = [];
  switch (input.action) {
    case "add_note":
      data = addNote(ctx, input);
      break;
    case "update_note":
      data = updateNote(ctx, input);
      break;
    case "remove_note":
      data = removeNote(ctx, input);
      break;
    case "add_alias":
      data = addAlias(ctx, input);
      break;
    case "remove_alias":
      data = removeAlias(ctx, input);
      break;
    case "list_orphans": {
      const listed = listOrphans(ctx);
      data = listed.data;
      warnings = listed.warnings;
      break;
    }
  }

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: ctx.wikiSnapshotId,
    status: "ok",
    coverage: null,
    warnings,
    data,
  });
}
