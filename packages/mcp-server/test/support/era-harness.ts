import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";

/**
 * Test harness that connects a v2 `Client` to a Causoryn server in each of the
 * two protocol eras the server speaks.
 *
 * - `connectLegacy`: a 2025-era connection over an in-memory transport pair.
 *   `InMemoryTransport.createLinkedPair()` only pairs 2025-era instances.
 * - `connectModern`: a 2026-07-28 connection served in-process through
 *   `createMcpHandler`, with the client pinned to that revision. The handler
 *   builds a fresh server per request, so anything that must survive across
 *   requests has to live outside the factory.
 * - `spawnStdio`: a real child process over stdio, in a chosen negotiation
 *   mode. This is the only way to cover the full stack (indexing start,
 *   roots, stdin end-of-file) in the 2026 era.
 */

export type ServerEra = "legacy" | "modern";

/** Client-side handshake: the 2025 `initialize`, a `server/discover` probe, or a pin to 2026-07-28. */
export type ClientEra = "legacy" | "auto" | "pin2026";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/** What a test client may add to the default (capability-free) client: declared capabilities and request handlers. */
export interface ClientSetup {
  readonly capabilities?: NonNullable<ConstructorParameters<typeof Client>[1]>["capabilities"];
  /** Runs after the capabilities are declared and before the client connects (register request handlers here). */
  readonly configure?: (client: Client) => void;
}

export interface HarnessConnection {
  readonly client: Client;
  close(): Promise<void>;
}

export interface StdioHarnessConnection extends HarnessConnection {
  /** Everything the child process has written to stderr so far. */
  stderr(): string;
}

export interface SpawnStdioOptions {
  /** Script the child runs: a bundled `.mjs` file, or a TypeScript entry together with `execArgv`. */
  readonly entry: string;
  /** Arguments after the entry script. */
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly era: ClientEra;
  readonly client?: ClientSetup;
  /** Node options placed before the entry script, for example a TypeScript loader. */
  readonly execArgv?: readonly string[];
  readonly cwd?: string;
}

const CLIENT_INFO = { name: "era-harness-client", version: "0.0.0" } as const;
const STDERR_CAP_BYTES = 1_048_576;

export async function connectLegacy(
  server: McpServer,
  setup: ClientSetup = {},
): Promise<HarnessConnection> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(CLIENT_INFO, setup.capabilities === undefined ? {} : { capabilities: setup.capabilities });
  setup.configure?.(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

export async function connectModern(
  factory: (connection: { readonly era: ServerEra }) => McpServer,
  setup: ClientSetup = {},
): Promise<HarnessConnection> {
  const handler = createMcpHandler(factory);
  const transport = new StreamableHTTPClientTransport(new URL("http://era-harness.invalid/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(CLIENT_INFO, {
    ...(setup.capabilities === undefined ? {} : { capabilities: setup.capabilities }),
    versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } },
  });
  setup.configure?.(client);
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    },
  };
}

function negotiationFor(era: ClientEra) {
  switch (era) {
    case "legacy":
      return { mode: "legacy" } as const;
    case "auto":
      return { mode: "auto" } as const;
    case "pin2026":
      return { mode: { pin: MODERN_PROTOCOL_VERSION } } as const;
  }
}

function definedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export async function spawnStdio(options: SpawnStdioOptions): Promise<StdioHarnessConnection> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...(options.execArgv ?? []), options.entry, ...options.args],
    env: definedEnvironment({ ...process.env, ...options.env }),
    stderr: "pipe",
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  });
  let stderrText = "";
  transport.stderr?.on("data", (chunk: Buffer | string) => {
    if (stderrText.length < STDERR_CAP_BYTES) stderrText += chunk.toString();
  });
  const setup = options.client ?? {};
  const client = new Client(CLIENT_INFO, {
    ...(setup.capabilities === undefined ? {} : { capabilities: setup.capabilities }),
    versionNegotiation: negotiationFor(options.era),
  });
  setup.configure?.(client);
  try {
    await client.connect(transport);
  } catch (error) {
    await transport.close().catch(() => {});
    throw error;
  }
  return {
    client,
    stderr: () => stderrText,
    close: () => client.close(),
  };
}

/** A private temporary directory whose path is already the real (non-8.3, non-symlink) path. */
export function createTempRoot(prefix: string): { readonly root: string; cleanup(): void } {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
