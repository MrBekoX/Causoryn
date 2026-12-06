import { INDEX_TRUNCATED_CODE, compareStrings } from "@causoryn/contracts";
import { GraphRepositoryError, type GraphRepository } from "@causoryn/domain/ports";
import type { IndexDiagnostic } from "@causoryn/indexing";

/**
 * Coverage gaps of the contracts check, read from the STRUCTURED diagnostics of the working-tree
 * projection (never from warning text, which echoes file names).
 *
 * The contract index of the projection reports what it could not read: a spec over a parser limit, a spec
 * that is not valid, an index cut by its caps, an index that failed. A changed spec that the index could not
 * read has no contract node in either snapshot, so the changed-spec comparison cannot see it; these
 * diagnostics are the only signal. They become a fixed-text gap: the diagnostic CODE and a COUNT, never a
 * path or a message, because both can echo spec content.
 *
 * Which diagnostics count:
 * - every `contracts/*` code (a failure code the index adds later is counted without a code change here);
 * - one with a file path only when that file's inventory content hash differs between the base inventory
 *   and the working tree, so a spec that failed to parse in both states and did not change does not make
 *   every later run partial;
 * - one without a path (the whole index was cut or failed) always, because it says nothing about which
 *   files it concerns.
 * When the base inventory is not known (the base snapshot is not the latest published one), every path
 * diagnostic counts: not knowing what changed is never read as "nothing changed".
 *
 * The base inventory is a THUNK: it is read only when a diagnostic with a `contracts/*` code and a file path
 * exists, so a run with no such diagnostic never touches the files table.
 */

const CONTRACT_CODE_PREFIX = "contracts/";

/** Hashes by workspace-relative path; the base is read on demand and is `undefined` when it cannot be trusted. */
export interface InventoryHashes {
  readonly base: () => ReadonlyMap<string, string> | undefined;
  readonly target: ReadonlyMap<string, string>;
}

/**
 * Inventory hashes of the BASE state, from the workspace files table (the table the last index run synced).
 * They are used only when the base snapshot IS the latest published snapshot; otherwise, or when the table
 * cannot be read, the answer is `undefined` and the caller fails closed.
 *
 * Known limit (a residual, not hidden): a non-cancelled index run syncs the files table BEFORE it publishes,
 * and a failed build does not revert the sync. Between the sync and the publish (or after a failed build) the
 * table can be ahead of the latest published snapshot, so a spec edited in that window can look unchanged
 * since the base. The latest published snapshot id is read from the lightweight metadata when the repository
 * has it, so the check does not hydrate a whole graph for one id.
 */
export function baseInventoryHashes(
  repository: GraphRepository,
  workspaceId: string,
  baseSnapshotId: string,
): ReadonlyMap<string, string> | undefined {
  try {
    const latestId =
      repository.getLatestSnapshotMeta?.(workspaceId)?.snapshotId ??
      repository.getLatestPublished(workspaceId)?.snapshot.meta.id;
    if (latestId !== baseSnapshotId) return undefined;
    return new Map(repository.listFiles(workspaceId).map((file) => [file.relativePath, file.contentHash]));
  } catch (error) {
    if (error instanceof GraphRepositoryError) return undefined;
    throw error;
  }
}

const TRUNCATION_GAP =
  `the contract index of the working tree hit its caps (${INDEX_TRUNCATED_CODE}), so changed specs beyond the caps were not compared`;
const BASE_UNKNOWN_GAP =
  "the base inventory is not the one of the latest published snapshot, so every contract spec file the working-tree index could not read was counted, changed or not";

function isChangedSinceBase(
  relativePath: string,
  base: ReadonlyMap<string, string> | undefined,
  target: ReadonlyMap<string, string>,
): boolean {
  if (base === undefined) return true;
  return base.get(relativePath) !== target.get(relativePath);
}

function fileGap(count: number, code: string, what: string): string {
  return `the contract index of the working tree reported ${code} for ${String(count)} ${what}; the contracts they hold were not compared`;
}

/** Fixed-text gaps (code and count only), in code order. */
export function contractCoverageGaps(
  diagnostics: readonly IndexDiagnostic[],
  hashes: InventoryHashes,
): string[] {
  const pathlessByCode = new Map<string, number>();
  const filesByCode = new Map<string, Set<string>>();
  let base: ReadonlyMap<string, string> | undefined;
  let baseRead = false;
  let truncated = false;
  for (const diagnostic of diagnostics) {
    if (!diagnostic.code.startsWith(CONTRACT_CODE_PREFIX)) continue;
    if (diagnostic.code === INDEX_TRUNCATED_CODE) {
      truncated = true;
      continue;
    }
    if (diagnostic.relativePath === "") {
      pathlessByCode.set(diagnostic.code, (pathlessByCode.get(diagnostic.code) ?? 0) + 1);
      continue;
    }
    if (!baseRead) {
      base = hashes.base();
      baseRead = true;
    }
    if (!isChangedSinceBase(diagnostic.relativePath, base, hashes.target)) continue;
    const files = filesByCode.get(diagnostic.code) ?? new Set<string>();
    files.add(diagnostic.relativePath);
    filesByCode.set(diagnostic.code, files);
  }

  const gaps: string[] = [];
  if (truncated) gaps.push(TRUNCATION_GAP);
  for (const [code, count] of [...pathlessByCode.entries()].sort(([a], [b]) => compareStrings(a, b))) {
    gaps.push(
      `the contract index of the working tree reported ${code} ${String(count)} time(s) without a file path; contract coverage is incomplete`,
    );
  }
  for (const [code, files] of [...filesByCode.entries()].sort(([a], [b]) => compareStrings(a, b))) {
    gaps.push(fileGap(files.size, code, "spec file(s) that changed since the base snapshot"));
  }
  if (base === undefined && filesByCode.size > 0) gaps.push(BASE_UNKNOWN_GAP);
  return gaps;
}
