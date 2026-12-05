import type { WikiSnapshotRead } from "@causoryn/storage-sqlite";

import { DEFAULT_INDEXED_ADAPTERS } from "../../composition/index.js";
import { CausorynToolError } from "../../errors.js";
import type { ServiceDeps } from "../shared/service-deps.js";
import { requirePublishedWiki, requireWikiStore, runWiki } from "./shared.js";
import { resolveRetainedSnapshot } from "./wiki-history.js";

/**
 * Resolves the snapshot- and language-level parts of `wiki_search` filters
 * (WP4). `revision` selects a retained published snapshot; `language`
 * becomes a deterministic page-id allow-list derived from the source files
 * each page cites as evidence and the language the graph recorded for them.
 * Pages without source evidence (taxonomy roots, no_data pages) have no
 * language and are therefore excluded when a language filter is set.
 */

export interface WikiSearchSelectionInput {
  readonly snapshotId?: string | undefined;
  readonly revision?: string | undefined;
  readonly language?: string | undefined;
}

export interface WikiSearchSelection {
  readonly wiki: WikiSnapshotRead;
  readonly snapshotIdGiven: boolean;
  readonly languagePageIds?: ReadonlySet<string>;
}

function knownLanguages(): readonly string[] {
  return DEFAULT_INDEXED_ADAPTERS.map((adapter) => adapter.language);
}

/** Pages whose evidence files were indexed with `language` (by the graph). */
function pageIdsForLanguage(
  deps: ServiceDeps,
  wiki: WikiSnapshotRead,
  language: string,
): ReadonlySet<string> {
  const graphRead = deps.repository.getSnapshot(wiki.snapshot.graphSnapshotId);
  if (graphRead === undefined) {
    throw new CausorynToolError(
      "INDEX_NOT_READY",
      `the language filter needs the backing graph snapshot of the WikiSnapshot (${wiki.snapshot.graphSnapshotId}), which cannot be read; run causoryn_wiki_build or search without language`,
    );
  }
  const languageByPath = new Map<string, string>();
  for (const node of graphRead.snapshot.nodes) {
    const path = node.location?.relativePath;
    if (path !== undefined && node.language !== undefined) {
      languageByPath.set(path, node.language.toLowerCase());
    }
  }
  const pageIds = new Set<string>();
  for (const section of wiki.sections) {
    if (pageIds.has(section.pageId)) continue;
    if (section.evidenceRefs.some((ref) => languageByPath.get(ref.relativePath) === language)) {
      pageIds.add(section.pageId);
    }
  }
  return pageIds;
}

/**
 * Language page-id sets per (WikiSnapshot id, language), kept per repository
 * instance (SEC-8). Deriving a set loads the whole backing graph snapshot, so
 * it is done once: a WikiSnapshot id is content-addressed (graph snapshot +
 * template + extras), hence the set for an id never changes. Bounded; the
 * oldest entry is dropped first.
 */
const LANGUAGE_SET_CACHE_LIMIT = 32;
const languageSetCache = new WeakMap<object, Map<string, ReadonlySet<string>>>();

function cachedPageIdsForLanguage(
  deps: ServiceDeps,
  wiki: WikiSnapshotRead,
  language: string,
): ReadonlySet<string> {
  let perRepository = languageSetCache.get(deps.repository);
  if (perRepository === undefined) {
    perRepository = new Map();
    languageSetCache.set(deps.repository, perRepository);
  }
  const key = `${wiki.snapshot.id}\u0000${language}`;
  const cached = perRepository.get(key);
  if (cached !== undefined) return cached;
  const derived = pageIdsForLanguage(deps, wiki, language);
  if (perRepository.size >= LANGUAGE_SET_CACHE_LIMIT) {
    const oldest = perRepository.keys().next();
    if (oldest.done !== true) perRepository.delete(oldest.value);
  }
  perRepository.set(key, derived);
  return derived;
}

export function resolveWikiSearchSelection(
  deps: ServiceDeps,
  workspaceId: string,
  input: WikiSearchSelectionInput,
): WikiSearchSelection {
  let snapshotId = input.snapshotId;
  if (input.revision !== undefined) {
    const revision = input.revision;
    const resolved = runWiki(deps, () =>
      resolveRetainedSnapshot(requireWikiStore(deps), workspaceId, revision, "search revision"),
    );
    if (snapshotId !== undefined && snapshotId !== resolved.snapshot.id) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `snapshotId (${snapshotId}) and revision (${revision}) select different WikiSnapshots; pass only one of them`,
      );
    }
    snapshotId = resolved.snapshot.id;
  }
  const wiki = requirePublishedWiki(deps, workspaceId, snapshotId);

  if (input.language === undefined) {
    return { wiki, snapshotIdGiven: snapshotId !== undefined };
  }
  const language = input.language.toLowerCase();
  if (!knownLanguages().includes(language)) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `unknown language filter: ${input.language}; supported languages: ${knownLanguages().join(", ")}`,
    );
  }
  return {
    wiki,
    snapshotIdGiven: snapshotId !== undefined,
    languagePageIds: cachedPageIdsForLanguage(deps, wiki, language),
  };
}
