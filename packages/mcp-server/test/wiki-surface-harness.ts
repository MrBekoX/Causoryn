import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect } from "vitest";

import { EnvelopeSchema, createCausorynContext, createCausorynMcpServer } from "../src/index.js";
import type { CausorynContext } from "../src/index.js";

/**
 * Shared harness for the WP4 wiki surface tests: one temp directory per test
 * (data-root SQLite files and fixture copies live there, the example fixture
 * is never written), an in-memory MCP client/server pair on the `wiki`
 * profile, and envelope helpers. Evidence: TŞ v2.1 §16A.1, §16A.6, ADR-008.
 */

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");
export const FIXED_NOW = "2026-12-05T10:00:00.000Z";

export interface WikiPair {
  readonly client: Client;
  readonly context: CausorynContext;
  readonly root: string;
}

export interface ConnectOptions {
  readonly root?: string;
  readonly dbName?: string;
  readonly dataRoot?: boolean;
  readonly allowedOutputDirs?: string[];
  /** Tool profile of the in-memory server (default: `wiki`). */
  readonly toolProfile?: "wiki" | "full";
  /** Receives the server's stderr log lines (default: the context's own logger). */
  readonly logger?: (message: string) => void;
}

export function envelopeOf(result: CallToolResult): Record<string, unknown> {
  expect(result.structuredContent).toBeDefined();
  const parsed = EnvelopeSchema.safeParse(result.structuredContent);
  expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  return (parsed as { success: true; data: Record<string, unknown> }).data;
}

export function dataOf(result: CallToolResult): Record<string, unknown> {
  expect(result.isError).toBeFalsy();
  return envelopeOf(result).data as Record<string, unknown>;
}

export function errorOf(result: CallToolResult): { code: string; message: string; userAction: string } {
  const envelope = envelopeOf(result);
  expect(envelope.status).toBe("error");
  return envelope.error as { code: string; message: string; userAction: string };
}

export function warningsOf(result: CallToolResult): string[] {
  return [...((envelopeOf(result).warnings as string[] | undefined) ?? [])];
}

export async function call(
  pair: WikiPair,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallToolResult> {
  return (await pair.client.callTool({ name, arguments: args })) as CallToolResult;
}

/** Registers per-test temp-dir and connection cleanup; returns the helpers. */
export function useWikiHarness(prefix: string) {
  let tempRoot = "";
  const open: { close: () => Promise<void> }[] = [];

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), prefix));
  });

  afterEach(async () => {
    for (const entry of open.splice(0)) await entry.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  async function connect(options: ConnectOptions = {}): Promise<WikiPair> {
    const root = options.root ?? FIXTURE_ROOT;
    const context = createCausorynContext(
      {
        workspaceId: "default",
        allowRoots: [root],
        results: { maxNodes: 250, maxSymbols: 100 },
        autoIndex: true,
        ...(options.dataRoot === false
          ? {}
          : { wiki: { dataDbPath: path.join(tempRoot, options.dbName ?? "wiki-data.sqlite") } }),
        ...(options.allowedOutputDirs === undefined
          ? {}
          : { output: { allowedOutputDirs: options.allowedOutputDirs } }),
      },
      {
        clock: () => FIXED_NOW,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
    );
    const server = createCausorynMcpServer(context, {
      toolProfile: options.toolProfile ?? "wiki",
      outputSchemaProfile: "full",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "vitest-wiki-surface", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    open.push({
      close: async () => {
        await client.close();
        await server.close();
        context.close();
      },
    });
    return { client, context, root };
  }

  function copyFixture(name: string): string {
    const copyRoot = path.join(tempRoot, name);
    cpSync(FIXTURE_ROOT, copyRoot, { recursive: true });
    return copyRoot;
  }

  async function buildWiki(pair: WikiPair, args: Record<string, unknown> = { mode: "full" }) {
    return dataOf(await call(pair, "causoryn_wiki_build", args));
  }

  async function firstPageId(pair: WikiPair, kind: string): Promise<string> {
    const tree = dataOf(await call(pair, "causoryn_wiki_get_tree", { limit: 200 }));
    const node = (tree.nodes as { pageId: string; kind: string }[]).find((entry) => entry.kind === kind);
    expect(node, `no ${kind} page in the tree`).toBeDefined();
    return (node as { pageId: string }).pageId;
  }

  return {
    get tempRoot(): string {
      return tempRoot;
    },
    connect,
    copyFixture,
    buildWiki,
    firstPageId,
  };
}
