import type { SqliteWikiStore, WikiSnapshotRead } from "@causoryn/storage-sqlite";

import { CausorynToolError } from "../../errors.js";

/**
 * Wiki version history over the retained published snapshots (WP4, B11).
 *
 * Retention is bounded and documented: after every successful publish the
 * newest `WIKI_SNAPSHOT_RETENTION_LIMIT` (20) published snapshots of a
 * workspace are kept and older ones are pruned (storage-sqlite
 * `pruneWikiSnapshots`). A token that names a snapshot or revision which is
 * not retained therefore fails with the fixed `WIKI_REVISION_NOT_AVAILABLE`
 * code when it LOOKS like a snapshot id or a commit id (so a pruned or
 * never-built revision is distinguishable from a malformed token), and with
 * `INVALID_REVISION` for anything else.
 */

/** `wiki:` + sha256 hex (the deterministic WikiSnapshot id format). */
const WIKI_SNAPSHOT_ID_PATTERN = /^wiki:[0-9a-f]{64}$/;
/** Abbreviated or full git object id (7..64 hex digits). */
const COMMIT_ID_PATTERN = /^[0-9a-f]{7,64}$/;

/** True when the token has the shape of a (possibly abbreviated) git commit id. */
export function looksLikeCommitId(token: string): boolean {
  return COMMIT_ID_PATTERN.test(token);
}

/** True when the token has the shape of a snapshot id or a commit id. */
export function looksLikeRetainableRevision(token: string): boolean {
  return WIKI_SNAPSHOT_ID_PATTERN.test(token) || looksLikeCommitId(token);
}

export function revisionNotAvailableError(token: string): CausorynToolError {
  return new CausorynToolError(
    "WIKI_REVISION_NOT_AVAILABLE",
    `no retained WikiSnapshot matches ${token}; it was pruned by the retention limit or never built in this data root`,
  );
}

/**
 * Resolves a wikiSnapshotId or a revisionRef to a RETAINED published
 * snapshot of the workspace. A revisionRef that several retained snapshots
 * share resolves to the newest one.
 */
export function resolveRetainedSnapshot(
  wikiStore: SqliteWikiStore,
  workspaceId: string,
  token: string,
  role: string,
): WikiSnapshotRead {
  const byId = wikiStore.readWikiSnapshot(token);
  if (byId !== undefined && byId.snapshot.workspaceId === workspaceId) {
    return byId;
  }
  const byRevision = wikiStore.findPublishedWikiSnapshotByRevision(workspaceId, token);
  if (byRevision !== undefined) {
    return byRevision;
  }
  if (looksLikeRetainableRevision(token)) {
    throw revisionNotAvailableError(token);
  }
  throw new CausorynToolError(
    "INVALID_REVISION",
    `wiki ${role} could not be resolved: ${token} — it must be a wikiSnapshotId or a revisionRef of a retained published WikiSnapshot of this workspace (list them with causoryn_wiki_get_versions)`,
  );
}
