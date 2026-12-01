import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  attachMcpRootsWorkspaceBinder,
  buildWorkspaceAutoConfig,
  createCausorynContext,
  createCausorynMcpServer,
  createDynamicCausorynContext,
  EnvelopeSchema,
  type BeforeToolCallContext,
  type CausorynContext,
} from "../src/index.js";
import type { IgnoreDiscoveryBudgets } from "../src/workspace-ignore-discovery.js";

/**
 * An ignore discovery that runs out of one of its total work budgets (F46 / F49)
 * used to be reported only on stderr. Its outcome now travels with the
 * configuration: the context's startup warnings, causoryn_status `warnings`
 * (the status data schema is unchanged) and every index job's warnings. A
 * configuration built again for another root (a roots/list rebind) carries its
 * own outcome, so a stale warning disappears with the old binding.
 */

const cleanups: string[] = [];
const contexts: CausorynContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.close();
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeBase(): string {
  const base = mkdtempSync(path.join(tmpdir(), "causoryn-discovery-warning-"));
  cleanups.push(base);
  return base;
}

function writeFile(root: string, relative: string, content = "x\n"): void {
  const target = path.join(root, ...relative.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** A small repository: nested .gitignore files, a negated rule and a few directories. */
function seedRepo(repo: string): void {
  writeFile(repo, ".gitignore", "*.log\n!keep.log\nbuild/\ntmp-*/\n");
  writeFile(repo, "src/app.ts", "export const a = 1;\n");
  for (const name of ["alpha", "beta", "gamma", "delta"]) {
    writeFile(repo, `pkg-${name}/.gitignore`, "out/\n");
    writeFile(repo, `pkg-${name}/index.ts`, `export const ${name} = 1;\n`);
  }
}

function contextFor(repo: string, budgets?: IgnoreDiscoveryBudgets): { context: CausorynContext; logs: string[] } {
  const logs: string[] = [];
  const config = buildWorkspaceAutoConfig({
    roots: [repo],
    autoDataDir: false,
    rawBaseConfig: { autoIndex: false },
    logger: (message) => logs.push(message),
    ...(budgets === undefined ? {} : { ignoreDiscoveryBudgets: budgets }),
  });
  const context = createCausorynContext(config, { logger: () => {} });
  contexts.push(context);
  return { context, logs };
}

async function statusWarnings(context: CausorynContext): Promise<readonly string[]> {
  const server = createCausorynMcpServer(context, { toolProfile: "core", outputSchemaProfile: "full" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = (await client.callTool({ name: "causoryn_status", arguments: {} })) as CallToolResult;
    const parsed = EnvelopeSchema.safeParse(result.structuredContent);
    expect(parsed.success).toBe(true);
    const envelope = (parsed as { success: true; data: { status: string; warnings: string[] } }).data;
    expect(envelope.status).not.toBe("error");
    return envelope.warnings;
  } finally {
    await client.close();
    await server.close();
  }
}

const isDiscoveryWarning = (warning: string): boolean => warning.startsWith("ignore discovery ");

describe("ignore discovery budget — surfaced beyond stderr", () => {
  it("reports a spent directory-entries budget in the startup warnings, causoryn_status and every index job", async () => {
    const repo = path.join(makeBase(), "repo");
    seedRepo(repo);
    const { context, logs } = contextFor(repo, { maxDirectoryEntries: 2 });
    expect(logs.some((line) => line.includes("directory-entries budget"))).toBe(true);
    expect(context.startupWarnings).toHaveLength(1);
    expect(context.startupWarnings?.[0]).toMatch(/^ignore discovery stopped at its directory-entries budget/);
    // No local path in a tool-facing warning.
    expect(context.startupWarnings?.[0]).not.toContain(repo);

    const warnings = await statusWarnings(context);
    expect(warnings.filter(isDiscoveryWarning)).toEqual(context.startupWarnings);

    const queued = context.jobManager.refreshIndex(repo, { mode: "full" });
    expect(queued.warnings[0]).toBe(context.startupWarnings?.[0]);
    const finished = await context.jobManager.waitForJob(queued.jobId);
    expect(finished.warnings[0]).toBe(context.startupWarnings?.[0]);
  });

  it("names the negation-work budget when that one ran out", async () => {
    const repo = path.join(makeBase(), "repo");
    seedRepo(repo);
    const { context } = contextFor(repo, { maxNegationWork: 1 });
    expect(context.startupWarnings).toHaveLength(1);
    expect(context.startupWarnings?.[0]).toMatch(/^ignore discovery reached its negation-work budget/);
    expect((await statusWarnings(context)).filter(isDiscoveryWarning)).toEqual(context.startupWarnings);
  });

  it("reports nothing for an ordinary repository", async () => {
    const repo = path.join(makeBase(), "repo");
    seedRepo(repo);
    const { context, logs } = contextFor(repo);
    expect(logs.filter((line) => line.includes("ignore discovery"))).toEqual([]);
    expect(context.startupWarnings).toEqual([]);
    expect((await statusWarnings(context)).filter(isDiscoveryWarning)).toEqual([]);
    const queued = context.jobManager.refreshIndex(repo, { mode: "full" });
    expect(queued.warnings.filter(isDiscoveryWarning)).toEqual([]);
    await context.jobManager.waitForJob(queued.jobId);
  });

  it("follows the binding: a rebind replaces or clears the warning", async () => {
    const base = makeBase();
    const spent = path.join(base, "spent");
    const ordinary = path.join(base, "ordinary");
    seedRepo(spent);
    seedRepo(ordinary);
    const dynamic = createDynamicCausorynContext(contextFor(spent, { maxDirectoryEntries: 2 }).context);
    expect(dynamic.startupWarnings).toHaveLength(1);
    dynamic.rebind(contextFor(ordinary).context);
    expect(dynamic.startupWarnings).toEqual([]);
    expect((await statusWarnings(dynamic)).filter(isDiscoveryWarning)).toEqual([]);
    dynamic.rebind(contextFor(spent, { maxNegationWork: 1 }).context);
    expect(dynamic.startupWarnings?.[0]).toMatch(/negation-work budget/);
  });

  it("clears it when roots/list binds another root", { timeout: 120_000 }, async () => {
    const base = makeBase();
    const fakeHome = path.join(base, "home");
    const dataDir = path.join(base, "data");
    const spent = path.join(fakeHome, "projects", "spent-service");
    const ordinary = path.join(fakeHome, "projects", "ordinary-service");
    seedRepo(spent);
    seedRepo(ordinary);
    mkdirSync(dataDir, { recursive: true });
    const initial = contextFor(spent, { maxDirectoryEntries: 2 }).context;
    expect(initial.startupWarnings).toHaveLength(1);
    const dynamic = createDynamicCausorynContext(initial);
    const hookRef: { current?: (toolName: string, hookContext?: BeforeToolCallContext) => Promise<void> } = {};
    const server = createCausorynMcpServer(dynamic, {
      toolProfile: "core",
      outputSchemaProfile: "full",
      beforeToolCall: async (toolName, hookContext) => {
        await hookRef.current?.(toolName, hookContext);
      },
    });
    const binder = attachMcpRootsWorkspaceBinder(server, dynamic, {
      allowCwd: true,
      cwd: fakeHome, // refused: the binder waits for roots/list
      autoDataDir: true,
      dataDir,
      homeDir: fakeHome,
      env: {},
      rawBaseConfig: { autoIndex: false },
      logger: () => {},
    });
    hookRef.current = binder.beforeToolCall;
    const client = new Client({ name: "roots-client", version: "0.0.0" }, { capabilities: { roots: { listChanged: true } } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(ordinary).href }] }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      await binder.syncFromClientRoots(true);
      expect(dynamic.config.allowRoots).toHaveLength(1);
      expect(dynamic.startupWarnings).toEqual([]);
      const result = (await client.callTool({ name: "causoryn_status", arguments: {} })) as CallToolResult;
      const envelope = EnvelopeSchema.parse(result.structuredContent);
      expect(envelope.warnings.filter(isDiscoveryWarning)).toEqual([]);
    } finally {
      await client.close();
      await server.close();
      dynamic.close();
    }
  });
});
