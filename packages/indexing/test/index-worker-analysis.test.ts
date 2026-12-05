import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { sha256Hex, utf8Encode } from "@causoryn/domain";
import { SqliteGraphRepository } from "@causoryn/storage-sqlite";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexingError } from "../src/errors.js";
import { IndexJobManager, IndexService } from "../src/index.js";
import {
  InventoryAnalysisWorkerError,
  runInventoryAnalysisInWorker,
  type InventoryAnalysisWorkerInput,
} from "../src/index-worker-analysis.js";
import {
  TEST_INDEXING_ADAPTERS,
  TEST_WORKER_ENTRY_PATH,
} from "./helpers/default-adapters.js";

/**
 * runInventoryAnalysisInWorker (the index worker's inventory analysis mode,
 * main-thread side): a worker that answered is reused for the next run with
 * the same entry and heap limit, it sees the current process environment,
 * an analysis error keeps it usable, and an aborted run terminates it.
 * The worker entries here are small protocol stubs written per test.
 */

const ENV_NAME = "CAUSORYN_TEST_ANALYSIS_WORKER_ENV";

const cleanups: Array<() => void> = [];
afterEach(() => {
  delete process.env[ENV_NAME];
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/**
 * A stub analysis worker: appends a line to `starts` when it loads; answers
 * `analyze` requests with an empty content set whose fingerprint carries
 * the environment variable, or with an error when the root is "fail".
 */
function stubWorker(): { readonly entry: string; readonly starts: () => number } {
  const dir = makeTempDir("causoryn-analysis-worker-stub-");
  const starts = path.join(dir, "starts.log");
  writeFileSync(starts, "", "utf8");
  const entry = path.join(dir, "stub-worker.mjs");
  writeFileSync(
    entry,
    [
      'import { appendFileSync } from "node:fs";',
      'import { parentPort } from "node:worker_threads";',
      `appendFileSync(${JSON.stringify(starts)}, "start\\n");`,
      'parentPort.on("message", (request) => {',
      '  if (request.task.rootPath === "fail") {',
      '    parentPort.postMessage({ type: "error", taskId: request.taskId, code: "indexing/limit-exceeded", message: "stub limit" });',
      "    return;",
      "  }",
      '  if (request.task.rootPath === "hang") return;',
      '  if (request.task.rootPath === "late-crash") {',
      '    parentPort.postMessage({ type: "analysis-done", taskId: request.taskId, result: { contentSetJson: "{}", state: "ready", analyzerFingerprint: "late", fileCount: 0, warningCount: 0, buildInputNotes: [] } });',
      '    throw new Error("stub crash after its answer");',
      "  }",
      '  parentPort.postMessage({ type: "progress", taskId: request.taskId, phase: "analyzing", completed: 0, total: 1, message: "stub" });',
      "  parentPort.postMessage({",
      '    type: "analysis-done",',
      "    taskId: request.taskId,",
      `    result: { contentSetJson: "{\\"nodes\\":[],\\"edges\\":[]}", state: "ready", analyzerFingerprint: String(process.env[${JSON.stringify(ENV_NAME)}]), fileCount: 0, warningCount: 0, buildInputNotes: [] },`,
      "  });",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    entry,
    starts: () => readFileSync(starts, "utf8").split("\n").filter((line) => line === "start").length,
  };
}

function input(rootPath: string): InventoryAnalysisWorkerInput {
  return {
    workspaceId: "stub",
    rootPath,
    policyConfig: WorkspaceAccessPolicy.create({ allowRoots: [] }).config,
    limits: { maxFiles: 10 },
    entries: [],
    fixedClockIso: "2026-01-01T00:00:00.000Z",
  };
}

describe("runInventoryAnalysisInWorker", () => {
  it("reuses the worker that answered for the next run, which sees the current environment", async () => {
    const stub = stubWorker();
    const progress: string[] = [];
    process.env[ENV_NAME] = "first";
    const first = await runInventoryAnalysisInWorker(input("ok"), {
      maxHeapMb: 64,
      workerEntryPath: stub.entry,
      onProgress: (event) => progress.push(event.message),
    });
    expect(first.analyzerFingerprint).toBe("first");
    expect(progress).toEqual(["stub"]);

    process.env[ENV_NAME] = "second";
    const second = await runInventoryAnalysisInWorker(input("ok"), { maxHeapMb: 64, workerEntryPath: stub.entry });
    expect(second.analyzerFingerprint).toBe("second");
    expect(stub.starts()).toBe(1);

    // Another heap limit is another worker.
    await runInventoryAnalysisInWorker(input("ok"), { maxHeapMb: 72, workerEntryPath: stub.entry });
    expect(stub.starts()).toBe(2);
  });

  it("an analysis error inside the worker is an IndexingError and keeps the worker usable", async () => {
    const stub = stubWorker();
    await expect(
      runInventoryAnalysisInWorker(input("fail"), { maxHeapMb: 64, workerEntryPath: stub.entry }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof IndexingError && error.code === "indexing/limit-exceeded" && error.message === "stub limit",
    );
    const after = await runInventoryAnalysisInWorker(input("ok"), { maxHeapMb: 64, workerEntryPath: stub.entry });
    expect(after.state).toBe("ready");
    expect(stub.starts()).toBe(1);
  });

  it("an aborted run terminates its worker and rejects with the abort reason; the next run starts a new worker", async () => {
    const stub = stubWorker();
    await runInventoryAnalysisInWorker(input("ok"), { maxHeapMb: 64, workerEntryPath: stub.entry });
    const controller = new AbortController();
    const reason = new Error("stub deadline");
    const pending = runInventoryAnalysisInWorker(input("hang"), {
      maxHeapMb: 64,
      workerEntryPath: stub.entry,
      signal: controller.signal,
    });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await runInventoryAnalysisInWorker(input("ok"), { maxHeapMb: 64, workerEntryPath: stub.entry });
    expect(stub.starts()).toBe(2);
  });

  it("an idle worker that crashes after its answer does not throw on the calling thread", async () => {
    const stub = stubWorker();
    const result = await runInventoryAnalysisInWorker(input("late-crash"), { maxHeapMb: 64, workerEntryPath: stub.entry });
    expect(result.analyzerFingerprint).toBe("late");
    // Give the worker's error event time to arrive: without a listener it
    // would be an uncaught exception of this thread (an unhandled error here).
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  it("a missing worker entry is unavailable", async () => {
    const dir = makeTempDir("causoryn-analysis-worker-missing-");
    await expect(
      runInventoryAnalysisInWorker(input("ok"), { maxHeapMb: 64, workerEntryPath: path.join(dir, "missing.mjs") }),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof InventoryAnalysisWorkerError && error.failure === "unavailable",
    );
  });

  it("test-worker-entry executes startIndexWorker(SqliteGraphRepository, adapters) in both inventory-analysis and index-job modes", async () => {
    const root = makeTempDir("causoryn-worker-entry-e2e-");
    const source = "export function greet(name: string): string { return name; }\n";
    writeFileSync(path.join(root, "app.ts"), source, "utf8");
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });

    const analysis = await runInventoryAnalysisInWorker(
      {
        workspaceId: "worker-entry-analysis",
        rootPath: root,
        policyConfig: policy.config,
        limits: { maxFiles: 10 },
        entries: [
          {
            relativePath: "app.ts",
            sizeBytes: Buffer.byteLength(source, "utf8"),
            contentHash: sha256Hex(utf8Encode(source)),
            content: source,
          },
        ],
        fixedClockIso: "2026-01-01T00:00:00.000Z",
      },
      { maxHeapMb: 256, workerEntryPath: TEST_WORKER_ENTRY_PATH },
    );
    expect(analysis.state).toBe("ready");
    expect(analysis.fileCount).toBe(1);
    expect(analysis.contentSetJson).toContain("greet");

    const dataDir = makeTempDir("causoryn-worker-entry-db-");
    const dbPath = path.join(dataDir, "index.sqlite");
    const repository = new SqliteGraphRepository(dbPath);
    cleanups.push(() => repository.close());
    const indexService = new IndexService({
      workspaceId: "worker-entry-job",
      policy,
      repository,
      adapters: TEST_INDEXING_ADAPTERS,
      clock: () => "2026-01-01T00:00:00.000Z",
      limits: { maxFiles: 10 },
    });
    const manager = new IndexJobManager({
      indexService,
      policy,
      clock: () => "2026-01-01T00:00:00.000Z",
      workerDbPath: dbPath,
      workerEntryPath: TEST_WORKER_ENTRY_PATH,
    });
    cleanups.push(() => manager.close());
    const job = manager.refreshIndex(root, { mode: "full" });
    const done = await manager.waitForJob(job.jobId);
    expect(done.status).toBe("done");
    expect(done.executionMode).toBe("worker");
    expect(done.published).toBe(true);
  }, 60_000);

  it("direct auto-start of src/index-worker.ts without a composition wrapper fails clearly", async () => {
    const directWorkerPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "index-worker.ts",
    );
    await expect(
      runInventoryAnalysisInWorker(input("ok"), { maxHeapMb: 128, workerEntryPath: directWorkerPath }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof IndexingError &&
        error.code === "indexing/internal" &&
        error.message.includes("workerEntryPath"),
    );
  }, 30_000);
});
