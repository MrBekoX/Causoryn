import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

import {
  hasIndexWorkerStarted,
  isInventoryAnalysisWorkerData,
  isWorkerTaskPayload,
  markIndexWorkerStarted,
  startIndexWorker,
  type IndexWorkerMessage,
  type InventoryAnalysisWorkerMessage,
} from "./index-worker-core.js";

/**
 * Composition-boundary guard for direct `worker_threads` startup of
 * `@causoryn/indexing`.
 *
 * `@causoryn/indexing` is a Ring 1 core package with ZERO direct imports of
 * concrete language adapter packages or `@causoryn/storage-sqlite`. Production callers must
 * supply `workerEntryPath` pointing to a Ring 3 composition wrapper (e.g.
 * `packages/mcp-server/src/index-worker-entry.ts` / bundled `dist/index-worker.mjs`)
 * or a test helper wrapper that statically injects `SqliteGraphRepository` and
 * `IndexingAdaptersPort` into `startIndexWorker(SqliteRepoCtor, adapters)`.
 */

export { startIndexWorker };

const DIRECT_START_ERROR_MESSAGE =
  "@causoryn/indexing/index-worker cannot auto-start without injected SQLite repository and language adapters; supply workerEntryPath pointing to a composition-root wrapper (or test helper) that calls startIndexWorker(SqliteRepoCtor, adapters)";

function isSameFileUrl(urlA: string, urlB: string): boolean {
  try {
    const pathA = path.resolve(fileURLToPath(urlA));
    const pathB = path.resolve(fileURLToPath(urlB));
    return process.platform === "win32"
      ? pathA.toLowerCase() === pathB.toLowerCase()
      : pathA === pathB;
  } catch {
    return urlA === urlB;
  }
}

interface DirectBootstrapWorkerData {
  readonly __causorynBootstrap?: unknown;
  readonly __workerEntryUrl?: unknown;
}

function shouldAutoStartDirectWorker(): boolean {
  if (
    isMainThread ||
    parentPort === null ||
    (!isWorkerTaskPayload(workerData) && !isInventoryAnalysisWorkerData(workerData))
  ) {
    return false;
  }
  const raw = workerData as DirectBootstrapWorkerData;
  if (raw.__causorynBootstrap === true) {
    return (
      typeof raw.__workerEntryUrl === "string" &&
      isSameFileUrl(raw.__workerEntryUrl, import.meta.url)
    );
  }
  return import.meta.url.endsWith("/index-worker.js");
}

if (shouldAutoStartDirectWorker()) {
  const port = parentPort;
  queueMicrotask(() => {
    if (hasIndexWorkerStarted() || port === null) return;
    markIndexWorkerStarted();
    if (isInventoryAnalysisWorkerData(workerData)) {
      port.on("message", (raw: unknown) => {
        const taskId = (raw as { readonly taskId?: unknown } | null)?.taskId;
        const msg: InventoryAnalysisWorkerMessage = {
          type: "error",
          taskId: typeof taskId === "number" ? taskId : -1,
          code: "indexing/internal",
          message: DIRECT_START_ERROR_MESSAGE,
        };
        port.postMessage(msg);
      });
      return;
    }
    const errorMsg: IndexWorkerMessage = {
      type: "error",
      code: "indexing/internal",
      message: DIRECT_START_ERROR_MESSAGE,
    };
    port.postMessage(errorMsg);
  });
}
