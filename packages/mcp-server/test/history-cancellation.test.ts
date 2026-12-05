import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  acquireHistoryAnalysisSlot,
  setHistoryAnalysisWorkerEntryForTesting,
} from "../src/history-commit-analysis.js";
import { createCausorynContext, createCausorynMcpServer } from "../src/index.js";

/**
 * D15 — cancelling a history call stops its analysis worker promptly, gives
 * the process-wide analysis slot back and keeps no partial state (no cache
 * entry for the commit that was being analyzed). The worker never finishes on
 * its own here (it spins), so the only thing that can end the call is the
 * cancellation: a pass proves the cancel reached the worker.
 */

const DEADLINE_ENV_NAMES = ["CAUSORYN_HISTORY_MAX_ANALYSIS_MS", "CAUSORYN_HISTORY_MAX_REQUEST_MS"] as const;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setHistoryAnalysisWorkerEntryForTesting(undefined);
  for (const name of DEADLINE_ENV_NAMES) delete process.env[name];
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function makeRepo(): string {
  const root = makeTempDir("causoryn-history-cancel-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, stdio: "pipe", encoding: "utf8" });
  const write = (relativePath: string, content: string): void => {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  };
  git("init", "-b", "main");
  git("config", "user.email", "fixture@causoryn.local");
  git("config", "user.name", "Causoryn Fixture");
  git("config", "commit.gpgsign", "false");
  write("src/a.ts", "export function alpha(): number {\n  return 1;\n}\n");
  git("add", "-A");
  git("commit", "-m", "t1");
  git("tag", "t1");
  write("src/b.ts", "export function beta(): number {\n  return 2;\n}\n");
  git("add", "-A");
  git("commit", "-m", "t2");
  git("tag", "t2");
  return root;
}

describe("D15 — history call cancellation", () => {
  it("a cancelled timeline call terminates its analysis worker, frees the slot and caches nothing", async () => {
    const root = makeRepo();
    const dataDir = makeTempDir("causoryn-history-cancel-data-");
    const logs: string[] = [];
    const waiters: Array<{ pattern: RegExp; resolve: (line: string) => void }> = [];
    const context = createCausorynContext(
      {
        workspaceId: "history-cancel",
        allowRoots: [root],
        autoIndex: false,
        storage: { dataDbPath: path.join(dataDir, "graph.sqlite") },
      },
      {
        logger: (message) => {
          logs.push(message);
          for (const waiter of [...waiters]) {
            if (waiter.pattern.test(message)) {
              waiters.splice(waiters.indexOf(waiter), 1);
              waiter.resolve(message);
            }
          }
        },
      },
    );
    const logSeen = (pattern: RegExp): Promise<string> => {
      const seen = logs.find((line) => pattern.test(line));
      if (seen !== undefined) return Promise.resolve(seen);
      return new Promise((resolve) => {
        waiters.push({ pattern, resolve });
      });
    };
    const server = createCausorynMcpServer(context, { toolProfile: "history" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "history-cancel-test", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await server.close();
      context.close();
    });

    const entryDir = makeTempDir("causoryn-history-cancel-entry-");
    const entry = path.join(entryDir, "busy.mjs");
    writeFileSync(entry, "for (;;) {}\n", "utf8");
    setHistoryAnalysisWorkerEntryForTesting(entry);
    // Far beyond the 60 s slot wait below: only the cancel can end the worker in time.
    for (const name of DEADLINE_ENV_NAMES) process.env[name] = "600000";

    const controller = new AbortController();
    const call = client.callTool(
      { name: "causoryn_architecture_timeline", arguments: { refs: ["t1", "t2"] } },
      undefined,
      { signal: controller.signal },
    );
    call.catch(() => undefined);
    await logSeen(/^history: analyzing commit [0-9a-f]{40,64} in a worker thread /);

    controller.abort();
    await expect(call).rejects.toBeDefined();

    // The terminated worker released its slot: waiting for it succeeds long before
    // the analysis deadline (default minutes) could have ended the busy worker.
    const release = await acquireHistoryAnalysisSlot(1, 60_000);
    expect(release, "the analysis slot was not released after the cancel").toBeDefined();
    release?.();

    await logSeen(/tool causoryn_architecture_timeline cancelled/);
    const historyDir = path.join(dataDir, "history");
    expect(existsSync(historyDir) ? readdirSync(historyDir) : []).toEqual([]);
    // The cancelled commit was not turned into an "unanalyzed" cached point either.
    expect(logs.some((line) => /could not be analyzed from its git objects/.test(line))).toBe(false);
  }, 120_000);
});
