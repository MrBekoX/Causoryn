import { SqliteGraphRepository } from "@causoryn/storage-sqlite";

import { startIndexWorker } from "../../src/index-worker-core.js";
import { createTestIndexingAdapters } from "./default-adapters.js";

startIndexWorker(SqliteGraphRepository, createTestIndexingAdapters());
