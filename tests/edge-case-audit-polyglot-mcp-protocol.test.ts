import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";

import {
  CORE_TOOL_NAMES,
  EnvelopeSchema,
  createCausorynContext,
  createCausorynServerFactory,
  createServerRuntime,
  type CallLimits,
} from "@causoryn/mcp-server";

import { createDynamicCausorynContext } from "../packages/mcp-server/src/runtime/dynamic-context.js";
import { createStdioWire } from "../packages/mcp-server/src/runtime/process-lifecycle.js";
import { createRootsWorkspaceBinder } from "../packages/mcp-server/src/runtime/roots-binder.js";
import { buildServerInstructions } from "../packages/mcp-server/src/server-instructions.js";
import type { BeforeToolCallContext } from "../packages/mcp-server/src/server-types.js";
import {
  connectLegacy,
  connectModern,
  spawnStdio,
  type ClientEra,
} from "../packages/mcp-server/test/support/era-harness.js";
import {
  BUILT_MCP_BUNDLE,
  createTempWorkspace,
} from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * MCP Protocol Audit (Group 5):
 * Spec sources:
 * - raw/context-inject/tech/mcp-spec-2026-07-28-changes-stdio-mrtr-roots-2026-12.md
 * - raw/context-inject/tech/mcp-typescript-sdk-v2.4.0-migration-and-serving-2026-12.md
 * - docs/en/tool-contracts.md (§Server Instructions, Cancellation & Call Limits, §Cross-mode)
 * - CHANGELOG.md [0.6.0] (both eras, stray roots/list_changed, -32602 unknown tool, budgets)
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const SAMPLE_WS = {
  "package.json": JSON.stringify({ name: "mcp-proto-fixture", version: "1.0.0", type: "module" }),
  "src/orders.ts": "export function createOrder(id: string): string { return id; }\n",
};

describe("MCP both protocol eras (2025-11-25 initialize & 2026-07-28 server/discover) on built bundle", { timeout: 90_000 }, () => {
  it.each(["legacy", "auto"] as const satisfies readonly ClientEra[])(
    "serves identical 11 core tools, tools/list budget <= 15,000, instructions <= 4,096, 10-field envelope, and -32602 unknown tool (%s)",
    async (era) => {
      const ws = createTempWorkspace("causoryn-audit-mcp-ws-", SAMPLE_WS);
      cleanups.push(ws.cleanup);

      const conn = await spawnStdio({
        entry: BUILT_MCP_BUNDLE,
        args: ["--root", ws.root],
        era,
      });
      cleanups.push(() => conn.close());

      if (era === "auto") {
        expect(conn.client.getProtocolEra()).toBe("modern");
      } else {
        expect(conn.client.getProtocolEra()).toBe("legacy");
      }

      // 1. tools/list surface & size budget
      const { tools } = await conn.client.listTools();
      expect(tools.map((t) => t.name)).toEqual([...CORE_TOOL_NAMES]);
      expect(tools.every((t) => t.outputSchema === undefined)).toBe(true);
      expect(JSON.stringify(tools).length).toBeLessThanOrEqual(15_000);
      const exportTool = tools.find((t) => t.name === "causoryn_export_documentation");
      expect(JSON.stringify(exportTool).length).toBeLessThanOrEqual(1_800);
      const instructions = buildServerInstructions(CORE_TOOL_NAMES);
      expect(instructions.length).toBeLessThanOrEqual(4_096);

      // 2. causoryn_status returns strict 10-field schemaVersion 2.0 envelope + fixed protocol.revision 2025-11-25
      const statusRes = (await conn.client.callTool({ name: "causoryn_status", arguments: {} })) as CallToolResult;
      expect(statusRes.isError).toBeFalsy();
      const parsed = EnvelopeSchema.safeParse(statusRes.structuredContent);
      expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
      const env = (parsed as { success: true; data: Record<string, unknown> }).data;
      expect(env["schemaVersion"]).toBe("2.0");
      expect(Object.keys(env).sort()).toEqual([
        "coverage",
        "data",
        "error",
        "nextCursor",
        "requestId",
        "schemaVersion",
        "snapshotId",
        "status",
        "warnings",
        "workspaceId",
      ]);
      const caps = (env["data"] as { capabilities: { protocol: { revision: string } } }).capabilities;
      expect(caps.protocol.revision).toBe("2025-11-25");

      // 3. Unknown tool name MUST throw JSON-RPC -32602 (InvalidParams) in BOTH eras!
      let unknownErr: unknown;
      try {
        await conn.client.callTool({ name: "causoryn_nonexistent_tool", arguments: {} });
      } catch (err) {
        unknownErr = err;
      }
      expect(unknownErr).toBeInstanceOf(ProtocolError);
      expect((unknownErr as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams); // -32602

      // 4. Schema-invalid args return isError: true without structuredContent
      const badSchema = (await conn.client.callTool({
        name: "causoryn_find_symbols",
        arguments: { query: "" },
      })) as CallToolResult;
      expect(badSchema.isError).toBe(true);
      expect(badSchema.structuredContent).toBeUndefined();
    },
  );
});

describe("MCP stray notifications/roots/list_changed on 2026-07-28 connection", { timeout: 60_000 }, () => {
  const ENVELOPE_2026 = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "audit-stray-client", version: "0.0.0" },
    "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
  };
  const STRAY_NOTE = { jsonrpc: "2.0", method: "notifications/roots/list_changed" };

  it.each(["before", "after-discover"] as const)(
    "drops stray claim-less roots/list_changed (%s) without pinning 2026-07-28 connection to 2025 era",
    async (timing) => {
      const temp = createTempWorkspace("causoryn-audit-stray-", {});
      cleanups.push(temp.cleanup);
      const fakeHome = path.join(temp.root, "home");
      const dataDir = path.join(temp.root, "data");
      const projectDir = path.join(fakeHome, "projects", "demo");
      mkdirSync(path.join(projectDir, "src"), { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(path.join(projectDir, "src", "a.ts"), "export const x = 1;\n", "utf8");

      const filterStderr: string[] = [];
      const dynamicCtx = createDynamicCausorynContext(
        createCausorynContext({ allowRoots: [], autoIndex: false }, { logger: () => {} }),
      );
      cleanups.push(() => dynamicCtx.close());
      const binder = createRootsWorkspaceBinder(dynamicCtx, {
        allowCwd: true,
        cwd: fakeHome,
        autoDataDir: true,
        dataDir,
        homeDir: fakeHome,
        env: {},
        logger: () => {},
      });
      const runtime = createServerRuntime(
        dynamicCtx,
        { outputSchemaProfile: "omit", beforeToolCall: (t, ctx) => binder.beforeToolCall(t, ctx) },
        { rootsBinder: binder },
      );

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const messages: Array<Record<string, unknown>> = [];
      let buf = "";
      stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        for (let idx = buf.indexOf("\n"); idx >= 0; idx = buf.indexOf("\n")) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.length > 0) messages.push(JSON.parse(line) as Record<string, unknown>);
        }
      });

      const handle = serveStdio(createCausorynServerFactory(runtime), {
        legacy: "serve",
        transport: createStdioWire(stdin, stdout, { logger: (line) => filterStderr.push(line) }),
      });
      cleanups.push(() => handle.close());

      const send = (msg: unknown): void => {
        stdin.write(`${JSON.stringify(msg)}\n`);
      };
      const waitMsg = async (id: number): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + 15_000;
        for (;;) {
          const found = messages.find((m) => m["id"] === id);
          if (found !== undefined) return found;
          if (Date.now() > deadline) throw new Error(`timeout waiting for id=${String(id)}`);
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      if (timing === "before") {
        send(STRAY_NOTE);
        await new Promise((r) => setTimeout(r, 50));
      }
      send({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: ENVELOPE_2026 } });
      const disc = await waitMsg(1);
      expect((disc["result"] as Record<string, unknown>)?.["supportedVersions"]).toBeDefined();

      if (timing === "after-discover") {
        send(STRAY_NOTE);
        await new Promise((r) => setTimeout(r, 50));
      }

      // A 2026-07-28 call to causoryn_status must ask for roots via MRTR input_required (not fail with -32601)!
      send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "causoryn_status", arguments: {}, _meta: ENVELOPE_2026 },
      });
      const call1 = await waitMsg(2);
      const res1 = call1["result"] as { resultType?: string; inputRequests?: Record<string, unknown> };
      expect(res1.resultType).toBe("input_required");
      expect(Object.keys(res1.inputRequests ?? {})).toEqual(["roots"]);

      // Supply root via MCP 2026-07-28 MRTR inputResponses
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "causoryn_status",
          arguments: {},
          inputResponses: {
            roots: { roots: [{ uri: pathToFileURL(projectDir).href }] },
          },
          _meta: ENVELOPE_2026,
        },
      });
      const call2 = await waitMsg(3);
      const structured = (call2["result"] as { structuredContent?: Record<string, unknown> })?.structuredContent;
      expect((structured?.["data"] as { authorized?: boolean })?.authorized).toBe(true);
      expect(filterStderr.length).toBeGreaterThanOrEqual(1);
    },
  );
});

describe("MCP consolidated tools cross-mode INVALID_ARGUMENT, call limiter LIMIT_EXCEEDED, and cancellation", { timeout: 60_000 }, () => {
  it("rejects cross-mode parameters with INVALID_ARGUMENT across consolidated tools in core and insights profiles", async () => {
    const ws = createTempWorkspace("causoryn-audit-xmode-", SAMPLE_WS);
    cleanups.push(ws.cleanup);
    const ctx = createCausorynContext(
      { workspaceId: "xmode", allowRoots: [ws.root], autoIndex: true },
      { logger: () => {} },
    );
    cleanups.push(() => ctx.close());
    const runtime = createServerRuntime(ctx, { toolProfile: "core,insights" });
    const conn = await connectModern(createCausorynServerFactory(runtime));
    cleanups.push(() => conn.close());

    const badPairs: ReadonlyArray<[string, Record<string, unknown>, string]> = [
      ["causoryn_trace", { mode: "execution", entrypoint: "createOrder", maxHops: 2 }, "maxHops"],
      ["causoryn_trace", { mode: "business-flow", flowSeed: "createOrder", maxDepth: 2 }, "maxDepth"],
      ["causoryn_map_system", { profile: "onboarding", level: "L1" }, "level"],
      ["causoryn_map_system", { profile: "default", audience: "beginner" }, "audience"],
      ["causoryn_status", { action: "inspect", mode: "full" }, "mode"],
      ["causoryn_status", { action: "refresh", jobId: "j1" }, "jobId"],
      ["causoryn_contracts", { action: "check", contracts: [{ base: "a.yaml", target: "b.yaml" }], scope: ["key"] }, "scope"],
      ["causoryn_preflight_change", { include: ["impact"], targetSymbols: ["createOrder"], preflightId: "p1" }, "preflightId"],
      ["causoryn_insights", { mode: "dead_code", minCyclomatic: 5 }, "minCyclomatic"],
      ["causoryn_git_insights", { mode: "ownership", minRevisions: 2 }, "minRevisions"],
    ];

    for (const [tool, args, param] of badPairs) {
      const res = (await conn.client.callTool({ name: tool, arguments: args })) as CallToolResult;
      expect(res.isError, `${tool} (${param})`).toBeFalsy();
      const env = res.structuredContent as { status: string; error: { code: string; message: string } | null };
      expect(env.status, `${tool} (${param})`).toBe("error");
      expect(env.error?.code, `${tool} (${param})`).toBe("INVALID_ARGUMENT");
      expect(env.error?.message, `${tool} (${param})`).toContain(param);
    }
  });

  it("enforces call limiter LIMIT_EXCEEDED (queue saturation, status bypass) and frees slot on client cancellation in both eras", async () => {
    const limits: CallLimits = { maxConcurrent: 1, maxQueued: 1, queueWaitMs: 5_000, callBudgetMs: 30_000 };
    for (const era of ["legacy", "modern"] as const) {
      let releaseFirst: () => void = () => {};
      let firstEntered: () => void = () => {};
      const enteredPromise = new Promise<void>((r) => {
        firstEntered = r;
      });
      const holdPromise = new Promise<void>((r) => {
        releaseFirst = r;
      });
      let heldOnce = false;

      const ctx = createCausorynContext({ workspaceId: "lim", allowRoots: [], autoIndex: false }, { logger: () => {} });
      cleanups.push(() => ctx.close());
      const runtime = createServerRuntime(ctx, {
        callLimits: limits,
        beforeToolCall: async (toolName: string, hookCtx?: BeforeToolCallContext) => {
          if (toolName === "causoryn_status") return;
          if (!heldOnce) {
            heldOnce = true;
            firstEntered();
            await new Promise<void>((resolve, reject) => {
              const onAbort = (): void => reject(new Error("aborted"));
              hookCtx?.signal.addEventListener("abort", onAbort, { once: true });
              void holdPromise.then(() => {
                hookCtx?.signal.removeEventListener("abort", onAbort);
                resolve();
              });
            });
          }
        },
      });
      const conn =
        era === "legacy"
          ? await connectLegacy(createCausorynServerFactory(runtime)({ era: "legacy" }))
          : await connectModern(createCausorynServerFactory(runtime));
      cleanups.push(() => conn.close());

      const abortFirst = new AbortController();
      const c1 = conn.client
        .callTool({ name: "causoryn_find_symbols", arguments: { query: "a" } }, { signal: abortFirst.signal })
        .catch(() => "cancelled");
      await enteredPromise;

      // Second call occupies the 1 queue slot.
      const c2 = conn.client.callTool({ name: "causoryn_find_symbols", arguments: { query: "b" } });
      await new Promise((r) => setTimeout(r, 30));

      // Third call hits full queue => retryable LIMIT_EXCEEDED!
      const c3 = (await conn.client.callTool({
        name: "causoryn_find_symbols",
        arguments: { query: "c" },
      })) as CallToolResult;
      const env3 = c3.structuredContent as { error: { code: string; retryable: boolean } | null };
      expect(env3.error?.code, era).toBe("LIMIT_EXCEEDED");
      expect(env3.error?.retryable, era).toBe(true);

      // Status tool bypasses the saturated limiter and answers immediately!
      const status = (await conn.client.callTool({ name: "causoryn_status", arguments: {} })) as CallToolResult;
      expect((status.structuredContent as { status: string }).status, era).toBe("ok");

      // Cancel first call -> releases slot so queued c2 completes!
      abortFirst.abort();
      releaseFirst();
      await c1;
      const res2 = (await c2) as CallToolResult;
      expect(res2.structuredContent, era).toBeDefined();
    }
  });
});
