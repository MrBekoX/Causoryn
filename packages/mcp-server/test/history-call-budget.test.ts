import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_CALL_LIMITS, type CallLimits } from "../src/call-limiter.js";
import {
  DEFAULT_HISTORY_RESOURCE_LIMITS,
  HISTORY_CALL_BUDGET_MARGIN_MS,
  historyCallBudgetMs,
  setHistoryAnalysisWorkerEntryForTesting,
} from "../src/history-commit-analysis.js";
import { EnvelopeSchema, createCausorynContext, createCausorynMcpServer } from "../src/index.js";

/**
 * C3 — the server-wide call budget must not pre-empt the history tools' own,
 * longer, partial-result-producing budgets: a call whose fresh analyses run
 * into CAUSORYN_HISTORY_MAX_ANALYSIS_MS / CAUSORYN_HISTORY_MAX_REQUEST_MS
 * answers with its partial timeline (unanalyzed points), not with a
 * wall-clock LIMIT_EXCEEDED. Other tools keep the plain call budget.
 */

const ENV_NAMES = [
  "CAUSORYN_HISTORY_MAX_ANALYSIS_MS",
  "CAUSORYN_HISTORY_MAX_REQUEST_MS",
  "CAUSORYN_HISTORY_BUSY_WAIT_MS",
  "CAUSORYN_HISTORY_MAX_CONCURRENT",
] as const;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setHistoryAnalysisWorkerEntryForTesting(undefined);
  for (const name of ENV_NAMES) delete process.env[name];
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function makeRepo(): string {
  const root = makeTempDir("causoryn-history-budget-");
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

describe("historyCallBudgetMs", () => {
  it("covers the call deadline, the slot wait and a margin, so the default call budget is shorter than it", () => {
    const limits = DEFAULT_HISTORY_RESOURCE_LIMITS;
    expect(historyCallBudgetMs(limits)).toBe(limits.maxRequestMs + limits.busyWaitMs + HISTORY_CALL_BUDGET_MARGIN_MS);
    // The reason for the derivation: the plain default would stop a legitimate history call early.
    expect(DEFAULT_CALL_LIMITS.callBudgetMs).toBeLessThan(historyCallBudgetMs(limits));
  });

  it("follows CAUSORYN_HISTORY_MAX_REQUEST_MS", () => {
    const longer = { ...DEFAULT_HISTORY_RESOURCE_LIMITS, maxRequestMs: 600_000 };
    expect(historyCallBudgetMs(longer)).toBe(600_000 + longer.busyWaitMs + HISTORY_CALL_BUDGET_MARGIN_MS);
  });

  it("includes the first-index wait the call spends before the history clock starts (L2)", () => {
    const limits = DEFAULT_HISTORY_RESOURCE_LIMITS;
    expect(historyCallBudgetMs(limits, 45_000)).toBe(
      limits.maxRequestMs + limits.busyWaitMs + 45_000 + HISTORY_CALL_BUDGET_MARGIN_MS,
    );
    // A nonsensical wait never shrinks the budget.
    expect(historyCallBudgetMs(limits, -5)).toBe(historyCallBudgetMs(limits, 0));
    expect(historyCallBudgetMs(limits, Number.NaN)).toBe(historyCallBudgetMs(limits, 0));
  });
});

interface Session {
  readonly timeline: () => Promise<Record<string, unknown>>;
}

/**
 * A history-profile server over a two-commit repository whose analysis worker
 * never finishes: only the history deadlines (`analysisMs`) end an analysis.
 */
async function openSession(callLimits: CallLimits, analysisMs: number): Promise<Session> {
  const root = makeRepo();
  const dataDir = makeTempDir("causoryn-history-budget-data-");
  const context = createCausorynContext(
    {
      workspaceId: "history-budget",
      allowRoots: [root],
      autoIndex: false,
      storage: { dataDbPath: path.join(dataDir, "graph.sqlite") },
    },
    { logger: () => undefined },
  );
  const server = createCausorynMcpServer(context, { toolProfile: "history", callLimits });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "history-call-budget-test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    context.close();
  });

  const entryDir = makeTempDir("causoryn-history-budget-entry-");
  const entry = path.join(entryDir, "busy.mjs");
  writeFileSync(entry, "for (;;) {}\n", "utf8");
  setHistoryAnalysisWorkerEntryForTesting(entry);
  process.env["CAUSORYN_HISTORY_MAX_ANALYSIS_MS"] = String(analysisMs);
  process.env["CAUSORYN_HISTORY_MAX_REQUEST_MS"] = "60000";
  process.env["CAUSORYN_HISTORY_BUSY_WAIT_MS"] = "0";
  process.env["CAUSORYN_HISTORY_MAX_CONCURRENT"] = "1";

  return {
    timeline: async () => {
      const result = (await client.callTool({
        name: "causoryn_architecture_timeline",
        arguments: { refs: ["t1", "t2"] },
      })) as CallToolResult;
      const parsed = EnvelopeSchema.safeParse(result.structuredContent);
      expect(parsed.success, JSON.stringify(parsed.error?.issues ?? result.content)).toBe(true);
      return (parsed as { success: true; data: Record<string, unknown> }).data;
    },
  };
}

function pointsOf(envelope: Record<string, unknown>): Array<Record<string, unknown>> {
  const timeline = (envelope["data"] as Record<string, unknown>)["timeline"] as Record<string, unknown>;
  return timeline["points"] as Array<Record<string, unknown>>;
}

describe("a history call under a call budget shorter than its own deadlines", () => {
  it("answers with its partial timeline instead of a wall-clock LIMIT_EXCEEDED", async () => {
    // 1 s of call budget against a 2.5 s analysis deadline: the history budget must win.
    const session = await openSession({ ...DEFAULT_CALL_LIMITS, callBudgetMs: 1_000 }, 2_500);
    const envelope = await session.timeline();
    expect(envelope["error"], JSON.stringify(envelope["error"])).toBeNull();
    const points = pointsOf(envelope);
    expect(points.length).toBe(2);
    for (const point of points) {
      expect(point["status"]).toBe("unanalyzed");
      expect(String(point["unanalyzedReason"])).toMatch(/^analysis-deadline-exceeded: /);
    }
  }, 120_000);
});

describe("AC-10 — a call queued behind the limiter consumes no history budget", () => {
  it("a second history call waits in the call queue, then runs with a free analysis slot (never analysis-busy)", async () => {
    // One call at a time: B waits in the call queue while A holds the only analysis slot. Were B
    // admitted at once it would meet the busy slot (CAUSORYN_HISTORY_BUSY_WAIT_MS=0: analysis-busy).
    const session = await openSession(
      { maxConcurrent: 1, maxQueued: 4, queueWaitMs: 60_000, callBudgetMs: 120_000 },
      1_000,
    );
    const [a, b] = await Promise.all([session.timeline(), session.timeline()]);
    for (const envelope of [a, b]) {
      expect(envelope["error"], JSON.stringify(envelope["error"])).toBeNull();
      for (const point of pointsOf(envelope)) {
        expect(String(point["unanalyzedReason"])).toMatch(/^analysis-deadline-exceeded: /);
      }
    }
  }, 120_000);
});
