import {
  WIKI_SNAPSHOT_RETENTION_LIMIT,
  type SqliteWikiStore,
  type WikiSnapshotRead,
} from "@causoryn/storage-sqlite";
import { detectWikiRenames } from "@causoryn/wiki";

import type { ServiceDeps } from "../shared/service-deps.js";
import { errorText } from "./shared.js";

/**
 * Post-publish steps of a wiki build (WP4). Both steps run AFTER the new
 * snapshot is published and are best-effort: a failure here never un-publishes
 * a good snapshot, it is reported as a warning.
 *
 * - Rename detection (TŞ §16A.1): a page id that vanished while exactly one
 *   new id of the same kind appeared with the same evidence files is recorded
 *   as a `wiki_aliases` redirect CANDIDATE (source "rename", confidence 0.9;
 *   never a silent mapping). Idempotent for the same candidate; when the same
 *   old id vanishes again with a different successor, the existing rename
 *   alias is re-pointed at the newest candidate (a manual alias is kept).
 * - Retention: only the newest `WIKI_SNAPSHOT_RETENTION_LIMIT` published
 *   snapshots of the workspace are kept; older ones (and stale failed build
 *   rows) are pruned from the data root.
 */

export interface WikiFinalizeResult {
  readonly aliasesRecorded: number;
  readonly snapshotsPruned: number;
  readonly warnings: readonly string[];
}

function recordRenameAliases(
  wikiStore: SqliteWikiStore,
  workspaceId: string,
  previous: WikiSnapshotRead,
  published: WikiSnapshotRead,
): number {
  const candidates = detectWikiRenames(previous, published);
  if (candidates.length === 0) return 0;
  const aliases = wikiStore.listAliases(workspaceId);
  let recorded = 0;
  for (const candidate of candidates) {
    // The newest detection wins (round 2, item 3): when the same old page id
    // vanishes again with a different successor, every rename alias it already
    // has is re-pointed at the new candidate (one UPDATE each) instead of the
    // first recorded one staying. A manual alias with the same text is the
    // host's own and is never replaced; detection runs once per build and its
    // candidates come sorted by old page id, so the result is deterministic.
    let changed = false;
    let present = false;
    for (const alias of aliases) {
      if (alias.pageId !== candidate.oldPageId) continue;
      if (alias.alias === candidate.oldSlug) present = true;
      if (alias.source !== "rename" || alias.candidateNewPageId === candidate.newPageId) continue;
      wikiStore.retargetRenameAlias(workspaceId, {
        pageId: alias.pageId,
        alias: alias.alias,
        candidateNewPageId: candidate.newPageId,
        matchConfidence: candidate.matchConfidence,
      });
      changed = true;
    }
    if (!present) {
      wikiStore.writeAlias(workspaceId, {
        pageId: candidate.oldPageId,
        alias: candidate.oldSlug,
        source: "rename",
        candidateNewPageId: candidate.newPageId,
        matchConfidence: candidate.matchConfidence,
      });
      changed = true;
    }
    if (changed) recorded += 1;
  }
  return recorded;
}

export function finalizeWikiBuild(options: {
  readonly deps: ServiceDeps;
  readonly wikiStore: SqliteWikiStore;
  readonly workspaceId: string;
  readonly previous: WikiSnapshotRead | undefined;
  readonly published: WikiSnapshotRead;
}): WikiFinalizeResult {
  const { deps, wikiStore, workspaceId, previous, published } = options;
  const warnings: string[] = [];
  let aliasesRecorded = 0;
  let snapshotsPruned = 0;

  if (previous !== undefined) {
    try {
      aliasesRecorded = recordRenameAliases(wikiStore, workspaceId, previous, published);
      if (aliasesRecorded > 0) {
        warnings.push(
          `${String(aliasesRecorded)} renamed page(s) recorded as alias redirect candidates (confidence below 1): causoryn_wiki_get_page and causoryn_wiki_get_links resolve the old page id to the new page and say so in a warning; the mapping is a heuristic candidate, not verified`,
        );
      }
    } catch (error) {
      // SEC-7: the raw message goes to the stderr log only; the response carries a fixed reason.
      deps.logger(`wiki_build: rename alias recording failed: ${errorText(error)}`);
      warnings.push(
        "rename alias recording failed (the build itself succeeded); details are in the server log (stderr)",
      );
    }
  }

  try {
    snapshotsPruned = wikiStore.pruneWikiSnapshots(workspaceId, WIKI_SNAPSHOT_RETENTION_LIMIT).length;
    if (snapshotsPruned > 0) {
      warnings.push(
        `${String(snapshotsPruned)} older wiki snapshot(s) pruned (the newest ${String(WIKI_SNAPSHOT_RETENTION_LIMIT)} published snapshots are retained)`,
      );
    }
  } catch (error) {
    deps.logger(`wiki_build: retention prune failed: ${errorText(error)}`);
    warnings.push(
      "wiki snapshot retention prune failed (the build itself succeeded); details are in the server log (stderr)",
    );
  }
  return { aliasesRecorded, snapshotsPruned, warnings };
}
