import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import type { CallLimits } from "../src/call-limiter.js";
import { CallCancelledError, runWithCallScope } from "../src/call-scope.js";
import { createDeferredIndexController } from "../src/context/deferred-index.js";
import { projectWorkingTree } from "../src/tools/verify/guard-inputs.js";
import {
  createCausorynContext,
  createCausorynMcpServer,
  type CausorynContext,
} from "../src/index.js";
import type { BeforeToolCallContext } from "../src/server-types.js";

/**
 * D15 (cancellation) and gate 12 (server-wide call limits), end to end over
 * the in-memory MCP transport. The tool call is held inside the
 * `beforeToolCall` hook, which receives the same per-call AbortSignal the
 * handler runs under, so every step is driven by promises, not by timing.
 */

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const SAFE_LIMITS: CallLimits = { maxConcurrent: 1, maxQueued: 1, queueWaitMs: 5_000, callBudgetMs: 600_000 };

interface Harness {
  readonly client: Client;
  readonly logs: string[];
  /** Resolves when the first held call has entered the hook. */
  readonly entered: Deferred;
  /** Resolves once the held call's signal aborted (inside the hook). */
  readonly sawAbort: Deferred;
  /** Lets the held call return from the hook without aborting. */
  readonly release: () => void;
  readonly heldSignal: () => AbortSignal | undefined;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Connects a client to a server whose FIRST non-status tool call is held in
 * the hook until its signal aborts or `release()` is called; later calls pass.
 */
async function connect(limits: CallLimits): Promise<Harness> {
  const logs: string[] = [];
  const context: CausorynContext = createCausorynContext(
    { workspaceId: "default", allowRoots: [], autoIndex: false },
    { logger: (message) => logs.push(message) },
  );
  const entered = deferred();
  const sawAbort = deferred();
  const released = deferred();
  let held: AbortSignal | undefined;
  let holding = false;
  const server = createCausorynMcpServer(context, {
    toolProfile: "full",
    callLimits: limits,
    beforeToolCall: async (toolName: string, hook?: BeforeToolCallContext) => {
      if (hook === undefined || toolName === "causoryn_status" || holding) return;
      holding = true;
      held = hook.signal;
      entered.resolve();
      await new Promise<void>((resolve) => {
        const done = (): void => {
          if (hook.signal.aborted) sawAbort.resolve();
          resolve();
        };
        if (hook.signal.aborted) done();
        else hook.signal.addEventListener("abort", done, { once: true });
        void released.promise.then(done);
      });
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "cancellation-test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(async () => {
    released.resolve();
    await client.close();
    await server.close();
    context.close();
  });
  return { client, logs, entered, sawAbort, release: released.resolve, heldSignal: () => held };
}

const FIND = { name: "causoryn_find_symbols", arguments: { query: "orders" } } as const;

async function envelopeOf(call: Promise<unknown>): Promise<{
  readonly status: string;
  readonly error: { readonly code: string; readonly retryable: boolean; readonly userAction: string } | null;
}> {
  const result = (await call) as CallToolResult;
  return result.structuredContent as never;
}

describe("D15 — a cancelled call stops and frees its slot", () => {
  it("client cancel aborts the call signal, the call never reaches its handler and the slot is reusable", async () => {
    const h = await connect(SAFE_LIMITS);
    const controller = new AbortController();
    const first = h.client.callTool(FIND, undefined, { signal: controller.signal });
    first.catch(() => undefined);
    await h.entered.promise;
    expect(h.heldSignal()?.aborted).toBe(false);

    controller.abort();
    await h.sawAbort.promise;
    expect(h.heldSignal()?.aborted).toBe(true);
    await expect(first).rejects.toBeDefined();

    // The single slot is free again: a second call is served (no LIMIT_EXCEEDED).
    const second = await envelopeOf(h.client.callTool(FIND));
    expect(second.error?.code).not.toBe("LIMIT_EXCEEDED");
    expect(h.logs.some((line) => /tool causoryn_find_symbols cancelled/.test(line))).toBe(true);
    expect(h.logs.some((line) => /envelope error/.test(line) && /LIMIT_EXCEEDED/.test(line))).toBe(false);
  });

  it("closing the connection aborts the in-flight call", async () => {
    const h = await connect(SAFE_LIMITS);
    const first = h.client.callTool(FIND);
    first.catch(() => undefined);
    await h.entered.promise;
    await h.client.close();
    await h.sawAbort.promise;
    expect(h.heldSignal()?.aborted).toBe(true);
  });
});

describe("AC-8 — cancellation inside the index wait and the verify projection", () => {
  it("waitForInitialIndex returns as soon as the call signal aborts, long before its timeout, and never cancels the job", async () => {
    let waits = 0;
    const jobManager = {
      refreshIndex: () => ({ jobId: "job-1", status: "queued", progressPercent: 0, mode: "full" }),
      status: () => ({ jobId: "job-1", status: "running", progressPercent: 10 }),
      jobs: () => [],
      waitForJob: () => {
        waits += 1;
        return new Promise(() => undefined);
      },
      subscribeProgress: () => () => undefined,
    };
    const controller = createDeferredIndexController({
      config: { workspaceId: "w", autoIndex: true, allowRoots: ["/placeholder-root"], storage: {} } as never,
      overrides: { deferAutoIndex: true },
      repository: { getLatestPublished: () => undefined } as never,
      indexService: {} as never,
      jobManager: jobManager as never,
      logger: () => undefined,
    });
    const abort = new AbortController();
    const started = Date.now();
    const wait = controller.waitForInitialIndex({ timeoutMs: 60_000, signal: abort.signal });
    setTimeout(() => abort.abort(), 50);
    await wait;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(waits).toBe(1);
  });

  it("the verify projection stops at its first progress step when the call is cancelled, and a live call is not affected", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-ac8-")));
    cleanups.push(async () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    writeFileSync(path.join(root, "a.ts"), "export function alpha(): number {\n  return 1;\n}\n", "utf8");
    const context = createCausorynContext(
      { workspaceId: "ac8", allowRoots: [root], autoIndex: false },
      { logger: () => undefined },
    );
    cleanups.push(async () => context.close());
    const deps = context as Parameters<typeof projectWorkingTree>[0];

    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      runWithCallScope(cancelled.signal, () => projectWorkingTree(deps, root)),
    ).rejects.toBeInstanceOf(CallCancelledError);

    const live = await runWithCallScope(new AbortController().signal, () => projectWorkingTree(deps, root));
    expect(live.snapshot.nodes.length).toBeGreaterThan(0);
  });
});

describe("Gate 12 — server-wide limiter over MCP", () => {
  it("answers a saturated server with a retryable LIMIT_EXCEEDED envelope while status stays available", async () => {
    const h = await connect({ ...SAFE_LIMITS, maxQueued: 0 });
    const held = h.client.callTool(FIND);
    held.catch(() => undefined);
    await h.entered.promise;

    const refused = await envelopeOf(h.client.callTool(FIND));
    expect(refused.status).toBe("error");
    expect(refused.error?.code).toBe("LIMIT_EXCEEDED");
    expect(refused.error?.retryable).toBe(true);
    expect(refused.error?.userAction).toContain("CAUSORYN_MAX_CONCURRENT_CALLS");

    // Status-type tools bypass the queue: an operator can still see why it is busy.
    const status = await envelopeOf(h.client.callTool({ name: "causoryn_status", arguments: {} }));
    expect(status.error).toBeNull();

    h.release();
    await held;
    // After the held call finished the slot is free again.
    const after = await envelopeOf(h.client.callTool(FIND));
    expect(after.error?.code).not.toBe("LIMIT_EXCEEDED");
  });

  it("stops a call that exceeds its wall-clock budget with a non-retryable LIMIT_EXCEEDED envelope", async () => {
    const h = await connect({ ...SAFE_LIMITS, callBudgetMs: 30 });
    const envelope = await envelopeOf(h.client.callTool(FIND));
    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("LIMIT_EXCEEDED");
    expect(envelope.error?.retryable).toBe(false);
    expect(envelope.error?.userAction).toContain("CAUSORYN_CALL_BUDGET_MS");
    await h.sawAbort.promise;
    expect(h.heldSignal()?.aborted).toBe(true);
    // The slot was released: the next call is not refused as saturated.
    const next = await envelopeOf(h.client.callTool({ name: "causoryn_status", arguments: {} }));
    expect(next.error).toBeNull();
  });

  it("refuses a queued call whose slot never frees within queueWaitMs, then serves later calls", async () => {
    const h = await connect({ ...SAFE_LIMITS, queueWaitMs: 30 });
    const held = h.client.callTool(FIND);
    held.catch(() => undefined);
    await h.entered.promise;
    const waited = await envelopeOf(h.client.callTool(FIND));
    expect(waited.error?.code).toBe("LIMIT_EXCEEDED");
    expect(waited.error?.retryable).toBe(true);
    h.release();
    await held;
    const after = await envelopeOf(h.client.callTool(FIND));
    expect(after.error?.code).not.toBe("LIMIT_EXCEEDED");
  });
});
