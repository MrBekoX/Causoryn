import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";

import {
  attachMcpRootsWorkspaceBinder,
  createCausorynContext,
  createCausorynMcpServer,
  createDynamicCausorynContext,
  type BeforeToolCallContext,
} from "../src/index.js";

/**
 * With both `--allow-cwd` and `--bind-codex-sandbox-cwd` (no shipped manifest
 * passes both), a roots/list sync and a Codex sandbox-state binding may run at
 * the same time. They used to have separate single-flight queues, so a
 * roots/list_changed that arrived while the sandbox binding awaited its
 * database preparation (`rebindRootAsync`) bound its own root in between,
 * and the sandbox binding then overwrote it: the binder's bookkeeping
 * (`currentBoundRoot`, `sandboxBoundRoot`) and the log no longer described
 * the order in which the bindings happened. Both now go through one queue.
 *
 * The sandbox rebind is held open deterministically: the legacy-database
 * migration it awaits (`prepareWorkspaceDatabase` →
 * `migrateLegacyWorkspaceDatabase`) waits for the test to release it.
 */

const gate = vi.hoisted(() => ({
  armed: false,
  calls: [] as string[],
  onEnter: undefined as (() => void) | undefined,
  release: undefined as Promise<void> | undefined,
}));

vi.mock("@causoryn/storage-sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@causoryn/storage-sqlite")>();
  return {
    ...actual,
    migrateLegacyWorkspaceDatabase: async (target: string) => {
      gate.calls.push(target);
      if (gate.armed) {
        gate.armed = false;
        gate.onEnter?.();
        await gate.release;
      }
      return actual.migrateLegacyWorkspaceDatabase(target);
    },
  };
});

const SANDBOX_STATE_KEY = "codex/sandbox-state";
const SANDBOX_BOUND = "[causoryn] bound workspace via Codex sandbox state:";
const ROOTS_BOUND = "[causoryn] bound workspace via MCP roots/list:";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("attachMcpRootsWorkspaceBinder — roots/list and sandbox-state bindings are serialized", { timeout: 120_000 }, () => {
  it("a roots/list_changed during a pending sandbox rebind binds only after it, in order, with matching bookkeeping", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "causoryn-binder-queue-"));
    try {
      const fakeHome = path.join(rootDir, "home");
      const dataDir = path.join(rootDir, "data");
      const projectA = path.join(fakeHome, "projects", "alpha-service");
      const projectB = path.join(fakeHome, "projects", "beta-billing");
      const projectC = path.join(fakeHome, "projects", "gamma-ledger");
      for (const dir of [path.join(projectA, "src"), path.join(projectB, "src"), path.join(projectC, "src"), dataDir]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(path.join(projectA, "src", "alpha.ts"), "export const alpha = 1;\n");
      writeFileSync(path.join(projectB, "src", "beta.ts"), "export const beta = 2;\n");

      const dynamicContext = createDynamicCausorynContext(
        createCausorynContext({ allowRoots: [], autoIndex: false }, { logger: () => {} }),
      );
      const hookRef: { current?: (toolName: string, hookContext?: BeforeToolCallContext) => Promise<void> } = {};
      const server = createCausorynMcpServer(dynamicContext, {
        outputSchemaProfile: "omit",
        beforeToolCall: async (toolName, hookContext) => {
          await hookRef.current?.(toolName, hookContext);
        },
      });
      const logs: string[] = [];
      const binder = attachMcpRootsWorkspaceBinder(server, dynamicContext, {
        allowCwd: true,
        bindCodexSandboxCwd: true,
        cwd: fakeHome, // refused: the binder waits for roots/list or the sandbox state
        autoDataDir: true,
        dataDir,
        client: "codex",
        homeDir: fakeHome,
        env: {},
        logger: (message) => logs.push(message),
      });
      hookRef.current = binder.beforeToolCall;

      let advertised: readonly string[] = [];
      let listRootsCalls = 0;
      const client = new Client({ name: "both-flags-client", version: "0.0.0" }, { capabilities: { roots: { listChanged: true } } });
      client.setRequestHandler(ListRootsRequestSchema, async () => {
        listRootsCalls += 1;
        return { roots: advertised.map((dir) => ({ uri: pathToFileURL(dir).href })) };
      });
      const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTx);
      await client.connect(clientTx);
      const release = deferred();
      let sandboxCall: Promise<unknown> | undefined;
      try {
        await binder.syncFromClientRoots(); // the initial (empty) roots/list
        expect(dynamicContext.config.allowRoots).toEqual([]);

        // Hold the next database preparation open: the sandbox binding's.
        const entered = deferred();
        gate.onEnter = entered.resolve;
        gate.release = release.promise;
        gate.armed = true;
        const meta = { [SANDBOX_STATE_KEY]: { sandboxCwd: pathToFileURL(projectA).href } };
        sandboxCall = client.callTool({ name: "causoryn_status", arguments: {}, _meta: meta });
        await entered.promise;
        const callsWhileHeld = gate.calls.length;
        const listRootsWhileHeld = listRootsCalls;

        // The host reports another root while the sandbox rebind is pending.
        advertised = [projectB];
        const rootsSync = binder.syncFromClientRoots(true);
        // Give a concurrent sync every chance to run before the sandbox rebind ends.
        await Promise.race([rootsSync, new Promise((resolve) => setTimeout(resolve, 1_000))]);
        expect(gate.calls.length, JSON.stringify(logs)).toBe(callsWhileHeld);
        expect(listRootsCalls, JSON.stringify(logs)).toBe(listRootsWhileHeld);
        expect(logs.filter((line) => line.startsWith(ROOTS_BOUND)), JSON.stringify(logs)).toEqual([]);

        release.resolve();
        const sandboxResult = (await sandboxCall) as CallToolResult;
        expect(sandboxResult.isError ?? false, JSON.stringify(sandboxResult)).toBe(false);
        await rootsSync;

        // Both bindings happened, one after the other, each logged with its own workspace.
        const bound = logs.filter((line) => line.startsWith(SANDBOX_BOUND) || line.startsWith(ROOTS_BOUND));
        expect(bound, JSON.stringify(logs)).toEqual([
          `${SANDBOX_BOUND} ${realpathSync(projectA)} (workspaceId=alpha-service, client=codex)`,
          `${ROOTS_BOUND} ${realpathSync(projectB)} (workspaceId=beta-billing, client=codex)`,
        ]);
        expect(dynamicContext.config.allowRoots).toEqual([realpathSync(projectB)]);

        // The bookkeeping matches the bound context: a sandbox state naming a
        // third project is reported against the root actually bound (B).
        await client.callTool({
          name: "causoryn_status",
          arguments: {},
          _meta: { [SANDBOX_STATE_KEY]: { sandboxCwd: pathToFileURL(projectC).href } },
        });
        const kept = logs.filter((line) => line.includes("Codex sandbox state names another directory"));
        expect(kept, JSON.stringify(logs)).toHaveLength(1);
        expect(kept[0]?.endsWith(`keeping the bound workspace ${realpathSync(projectB)}`), kept[0]).toBe(true);
        expect(dynamicContext.config.allowRoots).toEqual([realpathSync(projectB)]);
      } finally {
        gate.armed = false;
        release.resolve();
        await sandboxCall?.catch(() => undefined);
        await client.close();
        await server.close();
        dynamicContext.close();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
