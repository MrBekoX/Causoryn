import { PassThrough } from "node:stream";

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";

import { createCausorynContext, type CausorynContext } from "../../src/index.js";
import { bindStdioLifecycle, createStdioWire } from "../../src/runtime/process-lifecycle.js";
import {
  createCausorynServerFactory,
  createServerRuntime,
  type CausorynServerRuntime,
} from "../../src/runtime/server-runtime.js";
import type { BeforeToolCallContext } from "../../src/server-types.js";

/**
 * The stdio wire can close for a reason other than stdin ending: a stdout write
 * failure (a closed pipe) or a read buffer overflow. The SDK then pauses stdin and
 * removes its own listeners, so stdin never reads an end, and the context still
 * has to be closed exactly once.
 */

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "wire-close-test", version: "0.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
const FIND_CALL = {
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name: "causoryn_find_symbols", arguments: { query: "orders" }, _meta: ENVELOPE },
};

async function waitUntil(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface Rig {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly runtime: CausorynServerRuntime;
  readonly closes: () => number;
  readonly entered: () => boolean;
  readonly sawAbort: () => boolean;
  readonly stderr: string[];
  readonly handle: ReturnType<typeof serveStdio>;
}

/** The real wiring of the stdio entries over in-memory streams; one call is held until its signal aborts. */
function createRig(maxBufferSize?: number): Rig {
  const context: CausorynContext = createCausorynContext(
    { workspaceId: "default", allowRoots: [], autoIndex: false },
    { logger: () => {} },
  );
  cleanups.push(() => context.close());
  let entered = false;
  let sawAbort = false;
  const runtime = createServerRuntime(context, {
    callLimits: { maxConcurrent: 1, maxQueued: 1, queueWaitMs: 5_000, callBudgetMs: 600_000 },
    beforeToolCall: async (_toolName: string, hookContext?: BeforeToolCallContext) => {
      if (hookContext === undefined) return;
      entered = true;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          sawAbort = hookContext.signal.aborted;
          resolve();
        };
        if (hookContext.signal.aborted) done();
        else hookContext.signal.addEventListener("abort", done, { once: true });
        // A backstop so a missed abort fails the assertions instead of hanging the test.
        setTimeout(done, 8_000).unref();
      });
    },
  });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdout.resume();
  const stderr: string[] = [];
  const wire = createStdioWire(stdin, stdout, maxBufferSize === undefined ? {} : { maxBufferSize });
  const handle = serveStdio(createCausorynServerFactory(runtime), {
    legacy: "serve",
    transport: wire,
    onerror: (error) => stderr.push(error.message),
  });
  let closes = 0;
  bindStdioLifecycle(
    handle,
    () => {
      closes += 1;
    },
    { wire, stdin, processSignals: false },
  );
  cleanups.push(() => handle.close());
  return {
    stdin,
    stdout,
    runtime,
    closes: () => closes,
    entered: () => entered,
    sawAbort: () => sawAbort,
    stderr,
    handle,
  };
}

async function startHeldCall(rig: Rig): Promise<void> {
  rig.stdin.write(`${JSON.stringify(FIND_CALL)}\n`);
  await waitUntil(() => rig.entered(), "the call to reach the before-call hook");
  expect(rig.runtime.limiter.snapshot().running).toBe(1);
}

describe("the context is closed once when the stdio wire closes for any reason", () => {
  it("closes it when a line is longer than the read buffer allows", async () => {
    const rig = createRig(1_024);
    await startHeldCall(rig);

    // No newline: the buffer grows past its limit, the wire reports an error and closes itself.
    rig.stdin.write("x".repeat(4_096));
    await waitUntil(() => rig.closes() > 0, "the context to be closed");
    await waitUntil(() => rig.runtime.limiter.snapshot().running === 0, "the limiter slot to be released");
    expect(rig.sawAbort()).toBe(true);
    expect(rig.closes()).toBe(1);
    expect(rig.stderr.join("\n")).toMatch(/buffer|exceed|large/i);
  });

  it("closes it when stdout fails (a closed pipe)", async () => {
    const rig = createRig();
    await startHeldCall(rig);

    rig.stdout.destroy(new Error("write EPIPE"));
    await waitUntil(() => rig.closes() > 0, "the context to be closed");
    await waitUntil(() => rig.runtime.limiter.snapshot().running === 0, "the limiter slot to be released");
    expect(rig.sawAbort()).toBe(true);
    expect(rig.closes()).toBe(1);
  });

  it("closes it once when stdin ends and the wire closes together", async () => {
    const rig = createRig();
    await startHeldCall(rig);

    rig.stdin.end();
    await waitUntil(() => rig.closes() > 0, "the context to be closed");
    await waitUntil(() => rig.runtime.limiter.snapshot().running === 0, "the limiter slot to be released");
    await rig.handle.close();
    expect(rig.closes()).toBe(1);
  });

  it("closes it once when the handle is closed", async () => {
    const rig = createRig();
    await rig.handle.close();
    await rig.handle.close();
    expect(rig.closes()).toBe(1);
  });
});
