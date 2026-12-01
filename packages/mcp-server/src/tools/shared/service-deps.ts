import type { GraphNode } from "@causoryn/domain";
import type {
  GraphRepository,
  SnapshotRead,
  SymbolSearchStore,
} from "@causoryn/domain/ports";
import { IndexingError, type IndexJobManager } from "@causoryn/indexing";
import type { SqliteWikiStore } from "@causoryn/storage-sqlite";
import type { WikiSearchStore } from "@causoryn/wiki";
import type { OutputAccessPolicy, WorkspaceAccessPolicy } from "@causoryn/workspace";

import type { CausorynServerConfig } from "../../config.js";
import { CausorynToolError } from "../../errors.js";
import type { PreflightManifestStore } from "../../preflight-store.js";

/**
 * Shared dependencies injected into MCP tool handlers (authorization,
 * snapshot/wiki repositories, indexing job manager, output policy, clock, logger).
 */
export interface ServiceDeps {
  readonly config: CausorynServerConfig;
  readonly policy: WorkspaceAccessPolicy;
  readonly repository: GraphRepository;
  /** Agent GPS FTS5 symbol search surface (SQLite symbol_fts; null degrades cleanly). */
  readonly symbolSearch?: SymbolSearchStore | null;
  /** Background indexing job manager for refresh_index / index_status. */
  readonly jobManager: IndexJobManager;
  /**
   * Export output authorization policy. Null (default deny) when no
   * output.allowedOutputDirs are declared.
   */
  readonly outputPolicy: OutputAccessPolicy | null;
  /**
   * Living Wiki SQLite projection store and FTS search surface. Null (default deny)
   * when wiki.dataDbPath is not configured.
   */
  readonly wikiStore: SqliteWikiStore | null;
  readonly wikiSearch: WikiSearchStore | null;
  /** Injected clock matching CausorynContext.clock. */
  readonly clock: () => string;
  /** stderr logger receiving original internal error details before generic client mapping. */
  readonly logger: (message: string) => void;
  /**
   * Fresh commit analyses one history tool call may run. Undefined falls back
   * to CAUSORYN_HISTORY_MAX_ANALYSES, then the tool default; 0 disables fresh analysis.
   */
  readonly historyMaxFreshAnalyses?: number;
}

/** Verification and preflight service dependencies: ServiceDeps + in-memory preflight store. */
export interface VerificationServiceDeps extends ServiceDeps {
  /** In-memory FIFO store populated by preflight_change for verify_change / derive_test_plan. */
  readonly preflightStore?: PreflightManifestStore;
}

export const WORKSPACE_DEFINITION_KINDS: ReadonlySet<string> = new Set([
  "Function",
  "Class",
  "Method",
  "Interface",
  "Type",
  "TypeAlias",
  "Variable",
  "Enum",
  "Module",
  "Namespace",
  "Struct",
  "Trait",
  "Endpoint",
  "Handler",
  "Test",
]);

/**
 * Explicit workspace authorization: workspaceId must match config.workspaceId
 * and allowRoots[0] is re-verified against WorkspaceAccessPolicy on every call.
 */
export function requireAuthorizedWorkspace(deps: ServiceDeps, workspaceId: string): string {
  if (workspaceId !== deps.config.workspaceId) {
    throw new CausorynToolError(
      "WORKSPACE_NOT_AUTHORIZED",
      `workspaceId is not an authorized workspace: ${workspaceId}`,
    );
  }
  const declaredRoot = deps.config.allowRoots[0];
  if (declaredRoot === undefined) {
    throw new CausorynToolError(
      "WORKSPACE_NOT_AUTHORIZED",
      "the server configuration declares no allowRoot (explicit authorization is required)",
    );
  }
  const decision = deps.policy.authorizeRoot(declaredRoot);
  if (!decision.allowed) {
    throw new CausorynToolError(
      "WORKSPACE_NOT_AUTHORIZED",
      `workspace root not authorized (${decision.code}): ${decision.reason}`,
    );
  }
  return decision.canonicalRoot;
}

/** Requires a published snapshot for workspaceId, else throws INDEX_NOT_READY. */
export function requireSnapshot(deps: ServiceDeps, workspaceId: string): SnapshotRead {
  const read = deps.repository.getLatestPublished(workspaceId);
  if (read === undefined) {
    throw new CausorynToolError(
      "INDEX_NOT_READY",
      `no published snapshot for workspace: ${workspaceId}; queries are unavailable until indexing completes`,
    );
  }
  return read;
}

/** Resolves an optional explicit snapshotId (must belong to workspaceId), else latest published. */
export function resolveEnvelopeSnapshot(
  deps: ServiceDeps,
  workspaceId: string,
  snapshotId: string | undefined,
): SnapshotRead {
  if (snapshotId === undefined) {
    return requireSnapshot(deps, workspaceId);
  }
  const read = deps.repository.getSnapshot(snapshotId);
  if (read === undefined || read.snapshot.meta.workspaceId !== workspaceId) {
    throw new CausorynToolError(
      "INVALID_REVISION",
      `snapshotId could not be resolved: ${snapshotId} — it must be a snapshot ID published for this workspace`,
    );
  }
  return read;
}

/** Single-source mapping from IndexingError codes to stable MCP tool error codes. */
export function indexingErrorToToolError(
  error: IndexingError,
  requestId: string,
): CausorynToolError {
  switch (error.code) {
    case "indexing/root-not-authorized":
      return new CausorynToolError("WORKSPACE_NOT_AUTHORIZED", error.message);
    case "indexing/path-denied":
      return new CausorynToolError("PATH_DENIED", error.message);
    case "indexing/limit-exceeded":
      return new CausorynToolError("LIMIT_EXCEEDED", error.message);
    case "indexing/unsupported-mode":
      return new CausorynToolError("INVALID_ARGUMENT", error.message);
    case "indexing/internal":
      return new CausorynToolError(
        "INTERNAL_ERROR",
        `Unexpected internal error; see the server logs for details (requestId: ${requestId})`,
      );
  }
}

export function nodeIdentityRelativePath(node: GraphNode): string | undefined {
  if (typeof node.attributes.relativePath === "string") {
    return node.attributes.relativePath;
  }
  return node.location === undefined ? undefined : node.location.relativePath;
}
