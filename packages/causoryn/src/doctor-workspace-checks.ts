/**
 * Read-only workspace data-directory inspections for `causoryn doctor`:
 * data-root discovery, legacy per-host index file scanning, and ignore
 * discovery budget notice checks.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  type Dirent,
} from "node:fs";
import path from "node:path";

import type {
  DoctorIgnoreDiscoveryCheck,
  DoctorIgnoreDiscoveryNotice,
  DoctorLegacyIndexCheck,
  DoctorLegacyIndexFile,
  IgnoreDiscoveryBudgetName,
} from "./types.js";

/** Legacy per-host index name written by earlier versions: `graph-<client>.sqlite`. */
const LEGACY_INDEX_FILE_PATTERN = /^graph-[a-z0-9._-]+\.sqlite$/i;
const SHARED_INDEX_FILE_NAME = "graph.sqlite";
const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The data roots doctor inspects: the default `~/.causoryn` and, when the
 * environment applies, `ZCODE_PLUGIN_DATA` (deduplicated, in that order).
 */
export function resolveDataDirRoots(
  homeDir: string,
  explicitHomeProvided: boolean,
  env: NodeJS.ProcessEnv,
): string[] {
  const roots = [path.join(homeDir, ".causoryn")];
  if (!explicitHomeProvided || env !== process.env) {
    const zcodeDataDir = env["ZCODE_PLUGIN_DATA"]?.trim();
    if (
      zcodeDataDir !== undefined &&
      zcodeDataDir.length > 0 &&
      !zcodeDataDir.includes("\0") &&
      path.isAbsolute(zcodeDataDir)
    ) {
      roots.push(path.resolve(zcodeDataDir));
    }
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const root of roots) {
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(root);
    }
  }
  return unique;
}

/**
 * `workspaces/` directories that may hold per-workspace data dirs: the default
 * `~/.causoryn` data root and, when the environment applies, `ZCODE_PLUGIN_DATA`.
 */
export function resolveLegacyIndexScanDirs(
  homeDir: string,
  explicitHomeProvided = false,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return resolveDataDirRoots(homeDir, explicitHomeProvided, env).map((root) => path.join(root, "workspaces"));
}

export function readDirEntries(dir: string): Dirent[] | null {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
}

/**
 * Read-only scan for legacy `graph-<client>.sqlite` files next to (or instead of)
 * the shared `graph.sqlite` in each workspace data directory.
 */
export function inspectLegacyIndexFiles(scanDirs: readonly string[]): DoctorLegacyIndexCheck {
  const files: DoctorLegacyIndexFile[] = [];
  for (const workspacesDir of scanDirs) {
    const workspaceEntries = readDirEntries(workspacesDir);
    if (workspaceEntries === null) continue;
    for (const workspaceEntry of workspaceEntries) {
      if (!workspaceEntry.isDirectory()) continue;
      const workspaceDataDir = path.join(workspacesDir, workspaceEntry.name);
      const children = readDirEntries(workspaceDataDir);
      if (children === null) continue;
      const fileNames = new Set(
        children.filter((child) => child.isFile()).map((child) => child.name),
      );
      const sharedIndexPresent = fileNames.has(SHARED_INDEX_FILE_NAME);
      for (const name of fileNames) {
        if (!LEGACY_INDEX_FILE_PATTERN.test(name)) continue;
        files.push({
          path: path.join(workspaceDataDir, name),
          workspaceDataDir,
          sharedIndexPresent,
          sidecars: SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${name}${suffix}`)
            .filter((sidecar) => fileNames.has(sidecar))
            .map((sidecar) => path.join(workspaceDataDir, sidecar)),
        });
      }
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  if (files.length === 0) {
    return {
      status: "ok",
      scannedDirs: [...scanDirs],
      files,
      detail: "No legacy per-host index files (graph-<client>.sqlite) found.",
    };
  }

  const redundant = files.filter((file) => file.sharedIndexPresent).length;
  const pending = files.length - redundant;
  const parts = [
    `Found ${String(files.length)} legacy per-host index file(s) (graph-<client>.sqlite) from an earlier Causoryn version; the server now keeps one shared ${SHARED_INDEX_FILE_NAME} per workspace.`,
  ];
  if (redundant > 0) {
    parts.push(
      `${String(redundant)} of them sit next to an existing ${SHARED_INDEX_FILE_NAME} and can be deleted, together with their -wal/-shm sidecar files.`,
    );
  }
  if (pending > 0) {
    parts.push(
      `${String(pending)} of them have no ${SHARED_INDEX_FILE_NAME} yet: start the MCP server once in that workspace so it migrates the index, then delete them (deleting them earlier only forces a re-index).`,
    );
  }
  parts.push("Doctor never deletes files.");
  return {
    status: "warn",
    scannedDirs: [...scanDirs],
    files,
    detail: parts.join(" "),
  };
}

const IGNORE_DISCOVERY_NOTICE_FILE = "ignore-discovery-notice.json";
const IGNORE_DISCOVERY_NOTICE_FORMAT = "causoryn-ignore-discovery-notice";
const MAX_IGNORE_DISCOVERY_NOTICE_BYTES = 16 * 1024;
const MAX_NOTICE_ROOT_LENGTH = 4_096;
const IGNORE_DISCOVERY_BUDGET_NAMES: ReadonlySet<string> = new Set<IgnoreDiscoveryBudgetName>([
  "directory-entries",
  "match-work",
  "negation-work",
]);
const OPEN_READ_NOFOLLOW =
  fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

function readSmallRegularFile(file: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = openSync(file, OPEN_READ_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length <= maxBytes) {
      const read = readSync(fd, buffer, length, maxBytes + 1 - length, null);
      if (read === 0) break;
      length += read;
    }
    return length > maxBytes ? null : buffer.subarray(0, length).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function parseIgnoreDiscoveryNotice(text: string): { root: string; limitReached: IgnoreDiscoveryBudgetName } | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(value)) return null;
  const { format, version, limitReached, root } = value;
  if (format !== IGNORE_DISCOVERY_NOTICE_FORMAT || version !== 1) return null;
  if (typeof limitReached !== "string" || !IGNORE_DISCOVERY_BUDGET_NAMES.has(limitReached)) return null;
  if (typeof root !== "string" || root.length === 0 || root.length > MAX_NOTICE_ROOT_LENGTH || root.includes("\0")) {
    return null;
  }
  return { root, limitReached: limitReached as IgnoreDiscoveryBudgetName };
}

/**
 * Read-only scan of the workspace data directories for workspaces whose last
 * ignore discovery ran out of a work budget.
 */
export function inspectIgnoreDiscoveryNotices(scanDirs: readonly string[]): DoctorIgnoreDiscoveryCheck {
  const workspaces: DoctorIgnoreDiscoveryNotice[] = [];
  for (const workspacesDir of scanDirs) {
    const workspaceEntries = readDirEntries(workspacesDir);
    if (workspaceEntries === null) continue;
    for (const workspaceEntry of workspaceEntries) {
      if (!workspaceEntry.isDirectory()) continue;
      const workspaceDataDir = path.join(workspacesDir, workspaceEntry.name);
      const text = readSmallRegularFile(
        path.join(workspaceDataDir, IGNORE_DISCOVERY_NOTICE_FILE),
        MAX_IGNORE_DISCOVERY_NOTICE_BYTES,
      );
      const notice = text === null ? null : parseIgnoreDiscoveryNotice(text);
      if (notice !== null) workspaces.push({ workspaceDataDir, ...notice });
    }
  }
  workspaces.sort((a, b) => (a.workspaceDataDir < b.workspaceDataDir ? -1 : a.workspaceDataDir > b.workspaceDataDir ? 1 : 0));
  if (workspaces.length === 0) {
    return {
      status: "ok",
      workspaces,
      detail: "No workspace data directory records an ignore discovery that ran out of a work budget.",
    };
  }
  return {
    status: "warn",
    workspaces,
    detail:
      `${String(workspaces.length)} workspace(s) ran out of an ignore discovery work budget when the MCP server last built their configuration, so their ignore rules may be incomplete: ` +
      "after the directory-entries or match-work budget later nested .gitignore files were not read (files they ignore may be indexed); " +
      'after the negation-work budget files a "!" rule re-includes may be left out of the index. ' +
      "causoryn_status shows the same warning while the server runs; add the missing patterns to extraIgnore, or reduce very large ignore files or very wide directories.",
  };
}
