/**
 * Locates the tree-sitter worker bundle. The bundle and its assets directory always travel
 * together: the worker finds its runtime and grammar files in a `tree-sitter/` directory next to
 * its own bundle (it takes no argument, environment variable or option for that), and the host
 * grants read access to the bundle's directory only. So the assets directory is never chosen
 * separately: an explicit `assetsDir` is accepted only when it is that directory.
 *
 * Candidates, in order:
 *  1. an explicit `options.workerPath`;
 *  2. the packaged bundle `tree-sitter-worker.mjs` in the directory of the running adapter code
 *     (the distributed `dist/` folder, with `tree-sitter/` beside it);
 *  3. the development build `native/tree-sitter-worker/dist/worker.mjs` of the repository, reached
 *     from `adapters/jvm-php/{src,dist}`.
 */
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isFullyQualifiedPath } from "@causoryn/sidecar-ipc";

/** File name of the packaged bundle. */
export const PACKAGED_WORKER_FILE = "tree-sitter-worker.mjs";

/** Name of the assets directory beside the bundle (fixed by the worker). */
export const WORKER_ASSETS_DIR_NAME = "tree-sitter";

/** Location of the development bundle inside the repository. */
const DEV_WORKER_SEGMENTS = ["native", "tree-sitter-worker", "dist", "worker.mjs"] as const;

export type WorkerLocation = { readonly workerPath: string } | { readonly detail: string };

export interface LocateWorkerOptions {
  readonly workerPath?: string | undefined;
  readonly assetsDir?: string | undefined;
}

function isRegularFile(file: string): boolean {
  try {
    return lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/** The real path of a regular file, or a reason. Symlinked directories are resolved. */
function resolveBundle(file: string, label: string): WorkerLocation {
  let real: string;
  try {
    real = realpathSync.native(file);
  } catch {
    return { detail: `worker process was not started: the ${label} does not exist` };
  }
  if (!isRegularFile(real)) {
    return { detail: `worker process was not started: the ${label} is not a regular file` };
  }
  return { workerPath: real };
}

function samePath(left: string, right: string): boolean {
  return path.relative(path.resolve(left), path.resolve(right)) === "";
}

function discoverBundle(moduleUrl: string): string | undefined {
  let moduleDir: string;
  try {
    moduleDir = path.dirname(fileURLToPath(moduleUrl));
  } catch {
    return undefined;
  }
  const packaged = path.join(moduleDir, PACKAGED_WORKER_FILE);
  if (isRegularFile(packaged)) return packaged;
  // Development tree: adapters/jvm-php/{src,dist} -> repository root.
  const adapterDir = path.dirname(moduleDir);
  if (path.basename(adapterDir) === "jvm-php" && path.basename(path.dirname(adapterDir)) === "adapters") {
    const repoRoot = path.dirname(path.dirname(adapterDir));
    const dev = path.join(repoRoot, ...DEV_WORKER_SEGMENTS);
    if (isRegularFile(dev)) return dev;
  }
  return undefined;
}

/**
 * Finds the worker bundle and checks the optional `assetsDir` against it. Never throws; a
 * failure is a `detail` that the adapter turns into an unavailable worker.
 */
export function locateWorker(
  options: LocateWorkerOptions,
  moduleUrl: string = import.meta.url,
): WorkerLocation {
  let located: WorkerLocation;
  if (options.workerPath !== undefined) {
    if (!isFullyQualifiedPath(options.workerPath)) {
      return { detail: "worker process was not started: the worker bundle path must be absolute" };
    }
    located = resolveBundle(options.workerPath, "worker bundle");
  } else {
    const found = discoverBundle(moduleUrl);
    if (found === undefined) {
      return {
        detail:
          "worker process was not started: the worker bundle was not found next to the adapter or in the development build directory",
      };
    }
    located = resolveBundle(found, "worker bundle");
  }
  if ("detail" in located) return located;

  if (options.assetsDir !== undefined) {
    const expected = path.join(path.dirname(located.workerPath), WORKER_ASSETS_DIR_NAME);
    if (!samePath(options.assetsDir, expected) && !samePath(safeRealpath(options.assetsDir), expected)) {
      return {
        detail: `worker process was not started: the assets directory must be the ${WORKER_ASSETS_DIR_NAME} directory next to the worker bundle (the worker reads no other location)`,
      };
    }
  }
  return located;
}

function safeRealpath(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch {
    return directory;
  }
}
