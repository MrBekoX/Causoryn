import { PassThrough } from "node:stream";

import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";

import type { CallLimits } from "../../src/call-limiter.js";
import { CallCancelledError } from "../../src/call-scope.js";
import { createCausorynContext, type CausorynContext } from "../../src/index.js";
import {
  createCausorynServerFactory,
  createServerRuntime,
  type CausorynServerRuntime,
} from "../../src/runtime/server-runtime.js";
import type { BeforeToolCallContext } from "../../src/server-types.js";
import { connectLegacy, connectModern, type HarnessConnection } from "../support/era-harness.js";

/**
 * Errors, cancellation and progress through the 2026-era handler context, in
 * both protocol eras. A call is held inside the before-call hook, which sees the
 * same per-call AbortSignal the handler runs under, so every step is driven by
 * promises instead of timing.
 */

type Era = "legacy" | "modern";
const ERAS: readonly Era[] = ["legacy", "modern"];

const SAFE_LIMITS: CallLimits = { maxConcurrent: 1, maxQueued: 1, queueWaitMs: 5_000, callBudgetMs: 600_000 };
const FIND = { name: "causoryn_find_symbols", arguments: { query: "orders" } } as const;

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

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Hook = (toolName: string, hook: BeforeToolCallContext) => Promise<void>;

interface Rig {
  readonly runtime: CausorynServerRuntime;
  readonly logs: string[];
  connect(era: Era): Promise<HarnessConnection>;
}

function createRig(limits: CallLimits, hook?: Hook): Rig {
  const logs: string[] = [];
  const context: CausorynContext = createCausorynContext(
    { workspaceId: "default", allowRoots: [], autoIndex: false },
    { logger: (message) => logs.push(message) },
  );
  cleanups.push(() => context.close());
  const runtime = createServerRuntime(context, {
    callLimits: limits,
    ...(hook === undefined
      ? {}
      : {
          beforeToolCall: async (toolName: string, hookContext?: BeforeToolCallContext) => {
            if (hookContext !== undefined) await hook(toolName, hookContext);
          },
        }),
  });
  return {
    runtime,
    logs,
    connect: async (era) => {
      const connection =
        era === "legacy"
          ? await connectLegacy(createCausorynServerFactory(runtime)({ era: "legacy" }))
          : await connectModern(createCausorynServerFactory(runtime));
      cleanups.push(() => connection.close());
      return connection;
    },
  };
}

/** Holds the first call that is not `causoryn_status` until its signal aborts or `release()` runs. */
function createHold(): {
  readonly hook: Hook;
  readonly entered: Deferred;
  readonly sawAbort: Deferred;
  readonly release: () => void;
  readonly signal: () => AbortSignal | undefined;
} {
  const entered = deferred();
  const sawAbort = deferred();
  const released = deferred();
  let held: AbortSignal | undefined;
  let holding = false;
  const hook: Hook = async (toolName, hookContext) => {
    if (toolName === "causoryn_status" || holding) return;
    holding = true;
    held = hookContext.signal;
    entered.resolve();
    await new Promise<void>((resolve) => {
      const done = (): void => {
        if (hookContext.signal.aborted) sawAbort.resolve();
        resolve();
      };
      if (hookContext.signal.aborted) done();
      else hookContext.signal.addEventListener("abort", done, { once: true });
      void released.promise.then(done);
    });
  };
  cleanups.push(() => released.resolve());
  return { hook, entered, sawAbort, release: released.resolve, signal: () => held };
}

async function waitUntil(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe.each(ERAS)("%s era", (era) => {
  it("(a) rejects an unknown tool as a protocol error with InvalidParams (-32602), not an isError result", async () => {
    const rig = createRig(SAFE_LIMITS);
    const { client } = await rig.connect(era);
    const failure = await client.callTool({ name: "causoryn_does_not_exist", arguments: {} }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ProtocolError);
    expect(failure).toMatchObject({ code: ProtocolErrorCode.InvalidParams });
    expect((failure as ProtocolError).code).toBe(-32602);
  });

  it("(b) rejects an invalid argument as an isError result without a structured envelope", async () => {
    const rig = createRig(SAFE_LIMITS);
    const { client } = await rig.connect(era);
    const result = await client.callTool({ name: "causoryn_find_symbols", arguments: { query: "" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    expect(text.length).toBeGreaterThan(0);
    // The v1 SDK prefixed this text with "MCP error -32602:"; it is a tool result now, not a protocol error.
    expect(text).not.toMatch(/^MCP error/);
  });

  it("(c) a client abort reaches the call signal, skips the handler and frees the limiter slot", async () => {
    const hold = createHold();
    const rig = createRig(SAFE_LIMITS, hold.hook);
    const { client } = await rig.connect(era);
    const controller = new AbortController();
    const first = client.callTool(FIND, { signal: controller.signal });
    first.catch(() => undefined);
    await hold.entered.promise;
    expect(hold.signal()?.aborted).toBe(false);
    expect(rig.runtime.limiter.snapshot().running).toBe(1);

    controller.abort();
    await hold.sawAbort.promise;
    expect(hold.signal()?.aborted).toBe(true);
    await expect(first).rejects.toBeDefined();

    await waitUntil(() => rig.runtime.limiter.snapshot().running === 0, "the limiter slot to be released");
    // The only slot is free again: a second call is served, not refused as saturated.
    const second = await client.callTool(FIND);
    const envelope = second.structuredContent as { error: { code: string } | null };
    expect(envelope.error?.code).not.toBe("LIMIT_EXCEEDED");
    expect(rig.logs.some((line) => /tool causoryn_find_symbols cancelled/.test(line))).toBe(true);
  });

  it("(d) a CallCancelledError thrown by the call yields no envelope and is not swallowed", async () => {
    const rig = createRig(SAFE_LIMITS, async (toolName) => {
      if (toolName === "causoryn_find_symbols") throw new CallCancelledError();
    });
    const { client } = await rig.connect(era);
    const outcome = await client.callTool(FIND).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    // The error is logged as a cancellation, and no Causoryn envelope was built for it.
    expect(rig.logs.some((line) => /tool causoryn_find_symbols cancelled/.test(line))).toBe(true);
    expect(rig.logs.some((line) => /envelope error|unexpected error/.test(line))).toBe(false);
    if ("result" in outcome) {
      expect(outcome.result.structuredContent).toBeUndefined();
      expect(outcome.result.isError).toBe(true);
    } else {
      expect(outcome.error).toBeDefined();
    }
    expect(rig.runtime.limiter.snapshot().running).toBe(0);
  });

  it("(f) forwards at least one progress notification for a call that carries a progress token", async () => {
    const rig = createRig(SAFE_LIMITS, async (toolName, hookContext) => {
      if (toolName === "causoryn_find_symbols") {
        await hookContext.sendProgress({ progress: 1, total: 2, message: "halfway" });
      }
    });
    const { client } = await rig.connect(era);
    const updates: Array<{ progress: number; total?: number; message?: string }> = [];
    await client.callTool(FIND, {
      onprogress: (progress) => {
        updates.push({
          progress: progress.progress,
          ...(progress.total === undefined ? {} : { total: progress.total }),
          ...(progress.message === undefined ? {} : { message: progress.message }),
        });
      },
    });
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates[0]).toEqual({ progress: 1, total: 2, message: "halfway" });
  });
});

describe("(e) stdin end-of-file", () => {
  /** Serves the runtime over a pair of in-memory streams through the real `serveStdio`. */
  function serveOverStreams(rig: Rig): { readonly stdin: PassThrough; readonly stdout: PassThrough } {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdout.resume();
    const handle = serveStdio(createCausorynServerFactory(rig.runtime), {
      legacy: "serve",
      transport: new StdioServerTransport(stdin, stdout),
    });
    cleanups.push(() => handle.close());
    return { stdin, stdout };
  }

  const MODERN_ENVELOPE = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "eof-test", version: "0.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };

  function send(stdin: PassThrough, message: unknown): void {
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  it.each([
    ["legacy", [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "eof-test", version: "0.0.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { ...FIND } },
    ]],
    ["modern", [
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { ...FIND, _meta: MODERN_ENVELOPE } },
    ]],
  ] as const)("%s era: a call in flight when stdin ends is aborted and gives its slot back", async (_era, messages) => {
    const hold = createHold();
    const rig = createRig(SAFE_LIMITS, hold.hook);
    const { stdin } = serveOverStreams(rig);
    for (const message of messages) send(stdin, message);
    await hold.entered.promise;
    expect(rig.runtime.limiter.snapshot().running).toBe(1);

    stdin.end();
    await hold.sawAbort.promise;
    expect(hold.signal()?.aborted).toBe(true);
    await waitUntil(() => rig.runtime.limiter.snapshot().running === 0, "the limiter slot to be released");
  });
});
