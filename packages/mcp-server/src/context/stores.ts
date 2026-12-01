import Database from "better-sqlite3";
import { realpathSync } from "node:fs";
import path from "node:path";

import {
  GraphRepositoryError,
  type GraphRepository,
  type SymbolSearchStore,
  type WorkspaceRecord,
} from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import {
  hardenSqliteConnection,
  SqliteGraphRepository,
  SqliteWikiStore,
  WikiStoreError,
} from "@causoryn/storage-sqlite";
import { WikiSearchStore } from "@causoryn/wiki";
import {
  findWindowsUnsafePathSegment,
  inspectLinkTargets,
  isUncOrDevicePath,
  LINK_TARGET_INSPECTION_ENABLED,
} from "@causoryn/workspace";

import { CausorynConfigError, type CausorynServerConfig } from "../config.js";
import {
  errorText,
  stripWin32DevicePrefix,
  validateDataDbPath,
} from "./data-db-validation.js";
import type { ContextOverrides } from "./types.js";

function extractSymbolSearch(repository: GraphRepository): SymbolSearchStore | null {
  if (
    "searchSymbols" in repository &&
    typeof (repository as { searchSymbols?: unknown }).searchSymbols === "function"
  ) {
    return repository as unknown as SymbolSearchStore;
  }
  return null;
}

/**
 * Whether `root` may be resolved on disk. A recorded root is read back from a
 * database, so it gets the same pre-filesystem checks as a declared allowRoot:
 * resolving a UNC/device path, or a link whose target is one, would open an
 * outbound SMB session on Windows.
 */
function isResolvableRoot(root: string): boolean {
  if (!path.isAbsolute(root) || root.includes("\0") || isUncOrDevicePath(root)) return false;
  if (process.platform === "win32" && findWindowsUnsafePathSegment(root) !== undefined) return false;
  return !LINK_TARGET_INSPECTION_ENABLED || inspectLinkTargets(root).ok;
}

/**
 * Canonical form of a workspace root: the real path when it resolves (native
 * realpath first, so Windows 8.3 short names and letter case resolve to the
 * on-disk name), otherwise the lexically resolved path. A root that is not
 * absolute stays as given, so it never equals an authorized root.
 */
function canonicalWorkspaceRoot(root: string): string {
  if (!path.isAbsolute(root)) return root;
  const resolved = path.resolve(root);
  if (isResolvableRoot(root)) {
    const resolvers: ReadonlyArray<(target: string) => string> = [
      (target) => realpathSync.native(target),
      (target) => realpathSync(target),
    ];
    for (const resolve of resolvers) {
      try {
        return stripWin32DevicePrefix(resolve(resolved));
      } catch {
        // Missing root, or a native call the platform does not support: try the next form.
      }
    }
  }
  return stripWin32DevicePrefix(resolved);
}

/** Comparison key of an already canonical root: no trailing separator, case-folded on win32. */
function comparisonKey(canonical: string): string {
  const fsRoot = path.parse(canonical).root;
  const trimmed =
    canonical.length > fsRoot.length && canonical.endsWith(path.sep)
      ? canonical.slice(0, -1)
      : canonical;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** Comparison key of a root: canonical form, no trailing separator, case-folded on win32. */
function comparableWorkspaceRoot(root: string): string {
  return comparisonKey(canonicalWorkspaceRoot(root));
}

/**
 * Binds the persisted workspace record to the authorized primary root. Data in
 * a graph/wiki database is keyed by workspace id only, so a database recorded
 * for another root under the same id would otherwise be served once tool
 * authorization passes for the new root. A new record stores the canonical
 * root, marked `rootCanonical`; an existing record must name the same
 * directory, or the database is refused before any of its rows are read. The
 * refusal does not repeat the recorded root, and the record is left unchanged.
 *
 * A marked record is compared as recorded (comparison key only, no link is
 * followed): resolving it again would follow a recorded path, or a parent of
 * it, that later became a link to whatever directory it names then, so the
 * old data would be served for that directory.
 *
 * An unmarked record (stored verbatim in older versions) is resolved once and
 * must name the same directory canonically; it is then upgraded to the
 * canonical root it matched and marked (compare-and-set), so later opens
 * compare it as recorded.
 */
function bindWorkspaceRecord(
  repository: SqliteGraphRepository,
  fieldName: "storage.dataDbPath" | "wiki.dataDbPath",
  workspaceId: string,
  declaredRoot: string,
  clock: () => string,
): void {
  // Resolved once: the root that is compared is the root that is recorded.
  const canonicalRoot = canonicalWorkspaceRoot(declaredRoot);
  const declaredKey = comparisonKey(canonicalRoot);
  const mismatch = (): CausorynConfigError =>
    new CausorynConfigError([
      `${fieldName} holds workspace "${workspaceId}" recorded for a different root than allowRoots[0]; refusing to open it so data indexed for another directory is not served. Use a separate ${fieldName} for this root, or a different workspaceId.`,
    ]);
  const recordedKey = (record: WorkspaceRecord): string =>
    record.rootCanonical === true ? comparisonKey(record.rootPath) : comparableWorkspaceRoot(record.rootPath);
  let existing = repository.getWorkspace(workspaceId);
  if (existing === undefined) {
    try {
      repository.registerWorkspace({
        id: workspaceId,
        rootPath: canonicalRoot,
        createdAt: clock(),
        rootCanonical: true,
      });
      return;
    } catch (error) {
      if (!(error instanceof GraphRepositoryError && error.code === "graph/duplicate-workspace")) {
        throw error;
      }
      // Another process registered the id between the read and the insert:
      // check the root it recorded like any existing record.
      existing = repository.getWorkspace(workspaceId);
      if (existing === undefined) throw error;
    }
  }
  if (recordedKey(existing) !== declaredKey) throw mismatch();
  if (existing.rootCanonical === true) return;
  if (repository.updateWorkspaceRootPath(workspaceId, existing.rootPath, canonicalRoot)) return;
  // The row changed between the read and the update (another process
  // upgraded or replaced it): check the root it holds now like any existing record.
  const current = repository.getWorkspace(workspaceId);
  if (current === undefined || recordedKey(current) !== declaredKey) throw mismatch();
}

export function openStorageRepository(
  config: CausorynServerConfig,
  overrides: ContextOverrides,
  clock: () => string,
  logger: (message: string) => void,
): {
  readonly repository: GraphRepository;
  readonly symbolSearch: SymbolSearchStore | null;
  readonly close: () => void;
} {
  if (overrides.repository !== undefined) {
    return {
      repository: overrides.repository,
      symbolSearch: extractSymbolSearch(overrides.repository),
      close: (): void => {},
    };
  }
  const declared = config.storage.dataDbPath;
  if (declared === undefined) {
    return {
      repository: new InMemoryGraphRepository(),
      symbolSearch: null,
      close: (): void => {},
    };
  }
  const resolvedStoragePath = validateDataDbPath(
    "storage.dataDbPath",
    declared,
    config.allowRoots,
  );
  let sqliteRepo: SqliteGraphRepository;
  try {
    sqliteRepo = new SqliteGraphRepository(resolvedStoragePath);
  } catch (error) {
    throw new CausorynConfigError([
      `storage.dataDbPath could not be opened: ${errorText(error)}`,
    ]);
  }
  const declaredRoot = config.allowRoots[0];
  if (declaredRoot !== undefined) {
    try {
      bindWorkspaceRecord(sqliteRepo, "storage.dataDbPath", config.workspaceId, declaredRoot, clock);
    } catch (error) {
      sqliteRepo.close();
      if (error instanceof CausorynConfigError) throw error;
      throw new CausorynConfigError([
        `storage.dataDbPath workspace record could not be written: ${errorText(error)}`,
      ]);
    }
  }
  logger(`storage data root ready: ${resolvedStoragePath}`);
  return {
    repository: sqliteRepo,
    symbolSearch: sqliteRepo,
    close: (): void => {
      try {
        sqliteRepo.close();
      } catch (error) {
        logger(`could not close the storage data root: ${errorText(error)}`);
      }
    },
  };
}

/**
 * Validates `wiki.dataDbPath` and synchronously opens `SqliteWikiStore` plus a
 * separate read-only `WikiSearchStore` connection when declared. Fails closed
 * with `CausorynConfigError` if validation or opening fails.
 */
export function openWikiStores(
  config: CausorynServerConfig,
  clock: () => string,
  logger: (message: string) => void,
): {
  readonly store: SqliteWikiStore | null;
  readonly search: WikiSearchStore | null;
  readonly close: () => void;
} {
  const declared = config.wiki.dataDbPath;
  if (declared === undefined) {
    return { store: null, search: null, close: (): void => {} };
  }
  const declaredResolved = validateDataDbPath(
    "wiki.dataDbPath",
    declared,
    config.allowRoots,
  );

  let store: SqliteWikiStore;
  try {
    store = new SqliteWikiStore(declaredResolved);
  } catch (error) {
    const detail =
      error instanceof WikiStoreError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    throw new CausorynConfigError([`wiki.dataDbPath could not be opened: ${detail}`]);
  }

  // SqliteWikiStore foreign-key constraints require a workspace row; ensure
  // config.workspaceId is registered and canonically bound to allowRoots[0].
  const declaredRoot = config.allowRoots[0];
  if (declaredRoot !== undefined) {
    let graphStore: SqliteGraphRepository | undefined;
    try {
      graphStore = new SqliteGraphRepository(declaredResolved);
      bindWorkspaceRecord(graphStore, "wiki.dataDbPath", config.workspaceId, declaredRoot, clock);
    } catch (error) {
      store.close();
      if (error instanceof CausorynConfigError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new CausorynConfigError([
        `wiki.dataDbPath workspace record could not be written: ${detail}`,
      ]);
    } finally {
      graphStore?.close();
    }
  }

  // Separate read-only WAL connection for WikiSearchStore so committed writes
  // published by SqliteWikiStore are visible immediately.
  let search: WikiSearchStore;
  let readDb: Database.Database;
  try {
    readDb = new Database(declaredResolved, { readonly: true });
    try {
      // Same connection hardening as the writing stores (trusted_schema = OFF).
      hardenSqliteConnection(readDb);
      search = new WikiSearchStore(readDb);
    } catch (error) {
      readDb.close();
      throw error;
    }
  } catch (error) {
    store.close();
    const detail = error instanceof Error ? error.message : String(error);
    throw new CausorynConfigError([`wiki search connection could not be opened: ${detail}`]);
  }
  logger(`wiki data root ready: ${declaredResolved}`);
  return {
    store,
    search,
    close: (): void => {
      try {
        readDb.close();
      } catch (error) {
        logger(`could not close the wiki search connection: ${errorText(error)}`);
      }
      try {
        store.close();
      } catch (error) {
        logger(`could not close the wiki data root: ${errorText(error)}`);
      }
    },
  };
}
