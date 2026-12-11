import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";

import { createCausorynContext } from "../../src/index.js";
import { createDynamicCausorynContext } from "../../src/runtime/dynamic-context.js";
import { createStdioWire } from "../../src/runtime/process-lifecycle.js";
import { createRootsWorkspaceBinder } from "../../src/runtime/roots-binder.js";
import { createCausorynServerFactory, createServerRuntime } from "../../src/runtime/server-runtime.js";
import { createTempRoot } from "../support/era-harness.js";

/**
 * A client that has negotiated 2026-07-28 may still send the 2025-era
 * `notifications/roots/list_changed`, which carries no per-request envelope.
 * The connection must stay on 2026-07-28 whether the notification arrives
 * before the discover request, right after its answer, or later: the era is
 * decided by the opening exchange, not by a stray notification.
 */

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "stray-notification-test", version: "0.0.0" },
  "io.modelcontextprotocol/clientCapabilities": { roots: { listChanged: true } },
};

type Quirk = "none" | "before" | "early" | "late";
type Message = Record<string, unknown> & {
  readonly id?: number;
  readonly method?: string;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: number; readonly message?: string };
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Rig {
  readonly projectDir: string;
  readonly received: Message[];
  readonly stdoutText: string[];
  readonly stderr: string[];
  /** The stderr lines that come from the wire filter. */
  readonly filterNotes: string[];
  /** How many server-to-client `roots/list` requests a 2025-era connection sent. */
  rootsListRequests(): number;
  allowRoots(): readonly string[];
  send(message: unknown): void;
  request(method: string, params: Record<string, unknown>): Promise<Message>;
  waitFor(predicate: (message: Message) => boolean, what: string): Promise<Message>;
}

function createRig(): Rig {
  const temp = createTempRoot("causoryn-stray-note-");
  cleanups.push(() => temp.cleanup());
  const fakeHome = path.join(temp.root, "home");
  const dataDir = path.join(temp.root, "data");
  const projectDir = path.join(fakeHome, "projects", "alpha-service");
  mkdirSync(path.join(projectDir, "src"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    path.join(projectDir, "src", "alpha.ts"),
    "export function computeAlphaScore(seed: number): number { return seed + 1; }\n",
    "utf8",
  );

  const stderr: string[] = [];
  const filterNotes: string[] = [];
  let rootsListRequests = 0;
  const dynamicContext = createDynamicCausorynContext(
    createCausorynContext({ allowRoots: [], autoIndex: true }, { logger: () => {} }),
  );
  cleanups.push(() => dynamicContext.close());
  const binder = createRootsWorkspaceBinder(dynamicContext, {
    allowCwd: true,
    cwd: fakeHome, // refused: the home directory is not a project root
    autoDataDir: true,
    dataDir,
    homeDir: fakeHome,
    env: {},
    logger: (message) => stderr.push(message),
  });
  const runtime = createServerRuntime(
    dynamicContext,
    { outputSchemaProfile: "omit", beforeToolCall: (toolName, hookContext) => binder.beforeToolCall(toolName, hookContext) },
    { rootsBinder: binder },
  );

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const received: Message[] = [];
  const stdoutText: string[] = [];
  let buffered = "";
  stdout.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line.length === 0) continue;
      stdoutText.push(line);
      const message = JSON.parse(line) as Message;
      received.push(message);
      if (message.method === "roots/list") {
        // A 2025-era client answers the server's roots request.
        rootsListRequests += 1;
        send({ jsonrpc: "2.0", id: message.id, result: { roots: [{ uri: pathToFileURL(projectDir).href }] } });
      }
    }
  });
  const send = (message: unknown): void => {
    stdin.write(`${JSON.stringify(message)}\n`);
  };
  const handle = serveStdio(createCausorynServerFactory(runtime), {
    legacy: "serve",
    transport: createStdioWire(stdin, stdout, {
      logger: (line) => {
        filterNotes.push(line);
        stderr.push(line);
      },
    }),
    onerror: (error) => stderr.push(error.message),
  });
  cleanups.push(() => handle.close());

  let nextId = 0;
  const waitFor = async (predicate: (message: Message) => boolean, what: string): Promise<Message> => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const found = received.find(predicate);
      if (found !== undefined) return found;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; stderr: ${stderr.join(" | ")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return {
    projectDir,
    received,
    stdoutText,
    stderr,
    filterNotes,
    rootsListRequests: () => rootsListRequests,
    allowRoots: () => dynamicContext.config.allowRoots,
    send,
    request: async (method, params) => {
      nextId += 1;
      const id = nextId;
      send({ jsonrpc: "2.0", id, method, params: { ...params, _meta: ENVELOPE } });
      return waitFor((message) => message.id === id, `the answer to ${method}`);
    },
    waitFor,
  };
}

const NOTE = { jsonrpc: "2.0", method: "notifications/roots/list_changed" };

describe("a stray roots/list_changed on a 2026-07-28 connection", { timeout: 60_000 }, () => {
  it.each(["none", "before", "early", "late"] as const)(
    "keeps the connection on 2026-07-28 and still binds the workspace (%s)",
    async (quirk: Quirk) => {
      const rig = createRig();

      if (quirk === "before") {
        rig.send(NOTE);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const discovered = await rig.request("server/discover", {});
      expect(discovered.result?.supportedVersions).toBeDefined();
      if (quirk === "early") {
        rig.send(NOTE);
        rig.send(NOTE);
      }

      rig.send({ jsonrpc: "2.0", id: 900, method: "subscriptions/listen", params: { notifications: {}, _meta: ENVELOPE } });
      await rig.waitFor(
        (message) => message.method === "notifications/subscriptions/acknowledged" || message.id === 900,
        "the subscriptions/listen answer",
      );
      expect(rig.received.find((message) => message.id === 900)?.error).toBeUndefined();
      if (quirk === "late") {
        await new Promise((resolve) => setTimeout(resolve, 200));
        rig.send(NOTE);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }

      const call = { name: "causoryn_find_symbols", arguments: { query: "computeAlphaScore" } };
      const asked = await rig.request("tools/call", call);
      expect(asked.result?.resultType).toBe("input_required");
      expect(Object.keys((asked.result?.inputRequests ?? {}) as object)).toEqual(["roots"]);

      const answered = await rig.request("tools/call", {
        ...call,
        inputResponses: { roots: { roots: [{ uri: pathToFileURL(rig.projectDir).href }] } },
      });
      expect(answered.error).toBeUndefined();
      expect(rig.allowRoots()).toEqual([realpathSync.native(rig.projectDir)]);

      // A dropped notification is noted once, on stderr only, however often it repeats.
      expect(rig.filterNotes).toHaveLength(quirk === "none" ? 0 : 1);

      // stdout carries protocol frames only: every line parsed as a JSON-RPC message.
      for (const line of rig.stdoutText) expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
    },
  );
});

describe("a 2025-era connection keeps following roots/list_changed", { timeout: 60_000 }, () => {
  it("asks for the roots again on every roots/list_changed that follows initialize", async () => {
    const rig = createRig();
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: "stray-notification-test", version: "0.0.0" },
      },
    };
    rig.send(init);
    await rig.waitFor((message) => message.id === 1, "the initialize answer");
    rig.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await waitUntil(() => rig.rootsListRequests() === 1, "the handshake roots/list request");
    await waitUntil(() => rig.allowRoots().length === 1, "the handshake binding");

    rig.send(NOTE);
    await waitUntil(() => rig.rootsListRequests() === 2, "the roots/list request after roots/list_changed");
    rig.send(NOTE);
    await waitUntil(() => rig.rootsListRequests() === 3, "the second roots/list request");

    expect(rig.allowRoots()).toEqual([realpathSync.native(rig.projectDir)]);
    expect(rig.filterNotes).toEqual([]);
  });
});

async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
