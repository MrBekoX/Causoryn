import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createCausorynContext, createCausorynMcpServer, type CausorynContext } from "../../src/index.js";
import {
  buildCausorynMcpServer,
  createCausorynServerFactory,
  createServerRuntime,
} from "../../src/runtime/server-runtime.js";
import type { BeforeToolCallContext, BeforeToolCallOutcome } from "../../src/server-types.js";
import { MODERN_PROTOCOL_VERSION, connectLegacy, connectModern } from "../support/era-harness.js";

/**
 * Process-level state lives in the runtime, never in a server instance. A
 * 2026-07-28 request handler builds a fresh instance per request and a 2025
 * connection may be built more than once in a process, so the call limiter and
 * the before-call hook must be shared by every instance of one runtime.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");

const ONE_AT_A_TIME = { maxConcurrent: 1, maxQueued: 0, queueWaitMs: 5_000, callBudgetMs: 60_000 };
const FIND_SYMBOLS = { name: "causoryn_find_symbols", arguments: { query: "createOrder" } } as const;

interface Gate {
  readonly promise: Promise<void>;
  open(): void;
}

function createGate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function errorCodeOf(structured: unknown): unknown {
  const error = (structured as { error?: { code?: unknown } } | undefined)?.error;
  return error?.code;
}

describe("process-level runtime shared by every server instance", () => {
  let context: CausorynContext;

  beforeAll(() => {
    context = createCausorynContext(
      {
        workspaceId: "default",
        allowRoots: [FIXTURE_ROOT],
        results: { maxNodes: 250, maxSymbols: 100 },
        autoIndex: false,
      },
      { logger: () => {} },
    );
  });

  afterAll(() => {
    context.close();
  });

  it("gives two instances of one runtime the same call limiter (2025 connections)", async () => {
    const gate = createGate();
    let hookCalls = 0;
    const runtime = createServerRuntime(context, {
      callLimits: ONE_AT_A_TIME,
      beforeToolCall: async () => {
        hookCalls += 1;
        if (hookCalls === 1) await gate.promise;
      },
    });
    const first = await connectLegacy(buildCausorynMcpServer(runtime, { era: "legacy" }));
    const second = await connectLegacy(buildCausorynMcpServer(runtime, { era: "legacy" }));
    try {
      const held = first.client.callTool(FIND_SYMBOLS);
      await vi.waitFor(() => {
        expect(runtime.limiter.snapshot().running).toBe(1);
      });

      const refused = await second.client.callTool(FIND_SYMBOLS);
      expect(errorCodeOf(refused.structuredContent)).toBe("LIMIT_EXCEEDED");
      expect(hookCalls).toBe(1);

      gate.open();
      const finished = await held;
      expect(errorCodeOf(finished.structuredContent)).not.toBe("LIMIT_EXCEEDED");
      expect(runtime.limiter.snapshot()).toEqual({ running: 0, queued: 0 });
    } finally {
      gate.open();
      await first.close();
      await second.close();
    }
  });

  it("keeps one limiter and one hook state across the per-request instances of a 2026 handler", async () => {
    const gate = createGate();
    const seenTools: string[] = [];
    const runtime = createServerRuntime(context, {
      callLimits: ONE_AT_A_TIME,
      beforeToolCall: async (toolName) => {
        seenTools.push(toolName);
        if (seenTools.length === 1) await gate.promise;
      },
    });
    const factory = createCausorynServerFactory(runtime);
    let instancesBuilt = 0;
    const modern = await connectModern((connection) => {
      instancesBuilt += 1;
      return factory(connection);
    });
    try {
      const held = modern.client.callTool(FIND_SYMBOLS);
      await vi.waitFor(() => {
        expect(runtime.limiter.snapshot().running).toBe(1);
      });
      const builtWhileHeld = instancesBuilt;

      const refused = await modern.client.callTool(FIND_SYMBOLS);
      expect(errorCodeOf(refused.structuredContent)).toBe("LIMIT_EXCEEDED");
      // The refused call was served by another, freshly built instance.
      expect(instancesBuilt).toBeGreaterThan(builtWhileHeld);

      gate.open();
      await held;
      await modern.client.callTool({ name: "causoryn_find_symbols", arguments: { query: "other" } });
      // One counter saw both calls that reached the hook, whatever instance served them.
      expect(seenTools).toEqual(["causoryn_find_symbols", "causoryn_find_symbols"]);
      expect(runtime.limiter.snapshot()).toEqual({ running: 0, queued: 0 });
    } finally {
      gate.open();
      await modern.close();
    }
  });

  it("keeps createCausorynMcpServer as the 2025-era entry point with its own runtime", async () => {
    const server = createCausorynMcpServer(context, {});
    const connection = await connectLegacy(server);
    try {
      const { tools } = await connection.client.listTools();
      expect(tools).toHaveLength(11);
    } finally {
      await connection.close();
    }
  });
});

describe("the before-call hook and roots inside a call", () => {
  let context: CausorynContext;

  beforeAll(() => {
    context = createCausorynContext(
      { workspaceId: "default", allowRoots: [FIXTURE_ROOT], autoIndex: false },
      { logger: () => {} },
    );
  });

  afterAll(() => {
    context.close();
  });

  const ROOT_FILE_URI = "file:///workspace/example";

  async function connectModernClient(
    factory: ReturnType<typeof createCausorynServerFactory>,
    withRoots: boolean,
    listRoots: () => void,
  ): Promise<{ client: Client; close(): Promise<void> }> {
    const handler = createMcpHandler(factory);
    const transport = new StreamableHTTPClientTransport(new URL("http://runtime-test.invalid/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    const client = new Client(
      { name: "runtime-shared-state-client", version: "0.0.0" },
      {
        ...(withRoots ? { capabilities: { roots: {} } } : {}),
        versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } },
      },
    );
    if (withRoots) {
      client.setRequestHandler("roots/list", async () => {
        listRoots();
        return { roots: [{ uri: ROOT_FILE_URI, name: "example" }] };
      });
    }
    await client.connect(transport);
    return {
      client,
      close: async () => {
        await client.close();
        await handler.close();
      },
    };
  }

  it("asks a roots-declaring modern client for its roots inside the call and re-enters with the answer", async () => {
    const hookContexts: BeforeToolCallContext[] = [];
    const runtime = createServerRuntime(context, {
      beforeToolCall: async (_toolName, hookContext): Promise<BeforeToolCallOutcome> => {
        if (hookContext === undefined) return undefined;
        hookContexts.push(hookContext);
        if (hookContext.rootsAnswer === undefined && hookContext.clientDeclaresRoots) {
          return { kind: "need_roots" };
        }
        return undefined;
      },
    });
    let rootsListed = 0;
    const modern = await connectModernClient(createCausorynServerFactory(runtime), true, () => {
      rootsListed += 1;
    });
    try {
      const result = await modern.client.callTool({ name: "causoryn_status", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(rootsListed).toBe(1);
      expect(hookContexts).toHaveLength(2);
      expect(hookContexts[0]).toMatchObject({ era: "modern", clientDeclaresRoots: true });
      expect(hookContexts[0]?.rootsAnswer).toBeUndefined();
      expect(hookContexts[1]?.rootsAnswer?.roots).toEqual([{ uri: ROOT_FILE_URI, name: "example" }]);
    } finally {
      await modern.close();
    }
  });

  it("does not loop when the hook asks for roots again after an answer", async () => {
    let hookCalls = 0;
    const runtime = createServerRuntime(context, {
      beforeToolCall: async (): Promise<BeforeToolCallOutcome> => {
        hookCalls += 1;
        return { kind: "need_roots" };
      },
    });
    let rootsListed = 0;
    const modern = await connectModernClient(createCausorynServerFactory(runtime), true, () => {
      rootsListed += 1;
    });
    try {
      const result = await modern.client.callTool({ name: "causoryn_status", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(rootsListed).toBe(1);
      expect(hookCalls).toBe(2);
    } finally {
      await modern.close();
    }
  });

  it("reports that a modern client without the roots capability declares none", async () => {
    const hookContexts: BeforeToolCallContext[] = [];
    const runtime = createServerRuntime(context, {
      beforeToolCall: async (_toolName, hookContext): Promise<void> => {
        if (hookContext !== undefined) hookContexts.push(hookContext);
      },
    });
    const modern = await connectModernClient(createCausorynServerFactory(runtime), false, () => {});
    try {
      await modern.client.callTool({ name: "causoryn_status", arguments: {} });
      expect(hookContexts).toHaveLength(1);
      expect(hookContexts[0]).toMatchObject({ era: "modern", clientDeclaresRoots: false });
    } finally {
      await modern.close();
    }
  });

  it.each([
    { declares: true, capabilities: { roots: {} } },
    { declares: false, capabilities: {} },
  ])(
    "reports clientDeclaresRoots=$declares from the 2025 handshake",
    async ({ declares, capabilities }) => {
      const hookContexts: BeforeToolCallContext[] = [];
      const runtime = createServerRuntime(context, {
        beforeToolCall: async (_toolName, hookContext): Promise<void> => {
          if (hookContext !== undefined) hookContexts.push(hookContext);
        },
      });
      const server = buildCausorynMcpServer(runtime, { era: "legacy" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "legacy-roots-client", version: "0.0.0" }, { capabilities });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        await client.callTool({ name: "causoryn_status", arguments: {} });
        expect(hookContexts).toHaveLength(1);
        expect(hookContexts[0]).toMatchObject({ era: "legacy", clientDeclaresRoots: declares });
      } finally {
        await client.close();
        await server.close();
      }
    },
  );
});
