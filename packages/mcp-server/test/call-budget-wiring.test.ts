import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as callBudgets from "../src/call-budgets.js";
import { createCausorynContext, createCausorynMcpServer } from "../src/index.js";

/**
 * L2 wiring: the server hands the configured first-index wait
 * (CAUSORYN_INDEX_WAIT_MS / `indexWaitTimeoutMs`) to the per-tool budget, so the
 * history call budget covers the time the call spends waiting for the first index
 * before its own history deadlines start.
 */

vi.mock("../src/call-budgets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/call-budgets.js")>();
  return { ...actual, toolCallBudgetMs: vi.fn(actual.toolCallBudgetMs) };
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.mocked(callBudgets.toolCallBudgetMs).mockClear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function callStatus(indexWaitTimeoutMs: number | undefined): Promise<void> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-budget-wiring-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const context = createCausorynContext(
    { workspaceId: "budget-wiring", allowRoots: [root], autoIndex: false },
    { logger: () => undefined },
  );
  const server = createCausorynMcpServer(context, {
    toolProfile: "history",
    ...(indexWaitTimeoutMs === undefined ? {} : { indexWaitTimeoutMs }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "call-budget-wiring-test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    await server.close();
    context.close();
  });
  await client.callTool({ name: "causoryn_status", arguments: {} });
}

describe("the server passes the first-index wait to the per-tool call budget (L2)", () => {
  it("uses the configured indexWaitTimeoutMs", async () => {
    await callStatus(45_000);
    const calls = vi.mocked(callBudgets.toolCallBudgetMs).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call[3]).toBe(45_000);
  });

  it("uses the 15 s server default when none is configured", async () => {
    await callStatus(undefined);
    const calls = vi.mocked(callBudgets.toolCallBudgetMs).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call[3]).toBe(15_000);
  });
});
