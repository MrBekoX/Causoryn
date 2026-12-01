import { startIndexWorker } from "@causoryn/indexing";
import { SqliteGraphRepository } from "@causoryn/storage-sqlite";

import { createDefaultIndexingAdapters } from "./composition/create-default-adapters.js";

/**
 * Bundled off-thread indexing worker entrypoint.
 * Statically binds `SqliteGraphRepository` and the default language adapters
 * from the explicit composition root so `esbuild` bundles the storage and
 * adapter layers into `dist/index-worker.mjs` with zero dynamic specifier
 * imports at runtime (only native `better-sqlite3` remains external).
 */
startIndexWorker(SqliteGraphRepository, createDefaultIndexingAdapters());
