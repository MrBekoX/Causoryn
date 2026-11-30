import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";

import {
  attachMcpRootsWorkspaceBinder,
  createCausorynContext,
  createCausorynMcpServer,
  createDynamicCausorynContext,
  parseMcpCliArgs,
  McpCliUsageError,
  type AttachMcpRootsBinderOptions,
  type BeforeToolCallContext,
  type DynamicCausorynContext,
  type McpRootsWorkspaceBinder,
} from "../src/index.js";

/**
 * `--bind-codex-sandbox-cwd`: Codex (0.172.0) starts the server in the plugin
 * root, sends no MCP roots (`roots/list` answers `{"roots":[]}`) and carries the
 * session directory only in `params._meta["codex/sandbox-state"].sandboxCwd` of
 * every tools/call — and only when the server declares
 * `capabilities.experimental["codex/sandbox-state"]`.
 *
 * These tests drive the real MCP server (InMemoryTransport and the real
 * cli-stdio.ts child process). Every directory lives under os.tmpdir() and the
 * analyzed project trees are never written to.
 */

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.dirname(TEST_DIR);
const STDIO_ENTRY = path.join(PKG_DIR, "src", "cli-stdio.ts");
const LOADER_ENTRY = path.join(TEST_DIR, "loader", "register-strip.mjs");
const READY_MARKER = "causoryn mcp server ready";
const SANDBOX_STATE_KEY = "codex/sandbox-state";
const SANDBOX_STATE_META_KEY = "codex/sandbox-state-meta";
const BOUND_LOG = "bound workspace via Codex sandbox state:";

interface Sandbox {
  readonly rootDir: string;
  readonly fakeHome: string;
  readonly dataDir: string;
  readonly projectADir: string;
  readonly projectBDir: string;
  readonly cleanup: () => void;
}

function createSandbox(): Sandbox {
  const rootDir = mkdtempSync(path.join(tmpdir(), "causoryn-codex-sandbox-"));
  const fakeHome = path.join(rootDir, "home");
  const dataDir = path.join(rootDir, "custom-data");
  const projectADir = path.join(fakeHome, "projects", "alpha-service");
  const projectBDir = path.join(fakeHome, "projects", "beta-billing");
  mkdirSync(path.join(projectADir, "src"), { recursive: true });
  mkdirSync(path.join(projectBDir, "src"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    path.join(projectADir, "src", "alpha.ts"),
    "export function computeAlphaScore(seed: number): number { return seed + 1; }\n",
    "utf8",
  );
  writeFileSync(
    path.join(projectBDir, "src", "beta.ts"),
    "export function settleBetaInvoice(amount: number): number { return amount * 2; }\n",
    "utf8",
  );
  return {
    rootDir,
    fakeHome,
    dataDir,
    projectADir,
    projectBDir,
    cleanup: () => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

function listTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      out.push(entry.isDirectory() ? `${rel}/` : rel);
      if (entry.isDirectory()) walk(path.join(current, entry.name), rel);
    }
  };
  walk(dir, "");
  return out.sort();
}

/** The `_meta` Codex 0.172.0 adds to every tools/call once the capability is declared. */
function codexMeta(
  sandboxCwd: string,
  keys: "both" | "meta-only" = "both",
): Record<string, unknown> {
  const state = {
    permissionProfile: { type: "workspace-write" },
    codexLinuxSandboxExe: null,
    sandboxCwd,
    useLegacyLandlock: false,
    useMxc: false,
  };
  return {
    ...(keys === "both" ? { [SANDBOX_STATE_KEY]: state } : {}),
    [SANDBOX_STATE_META_KEY]: { ...state },
    threadId: "0199c0de-0000-7000-8000-000000000001",
  };
}

interface Envelope {
  readonly status?: string;
  readonly workspaceId?: string;
  readonly error?: { readonly code?: string };
  readonly data?: {
    readonly hits?: readonly unknown[];
    readonly indexing?: boolean;
    readonly retryAfterMs?: number;
  };
}

function envelopeOf(result: unknown): Envelope {
  return ((result as CallToolResult).structuredContent ?? {}) as Envelope;
}

interface InMemoryHarness {
  readonly client: Client;
  readonly dynamicContext: DynamicCausorynContext;
  readonly binder: McpRootsWorkspaceBinder;
  readonly logs: string[];
  readonly listRootsCalls: () => number;
  setAdvertisedRoots(roots: readonly string[]): void;
  /** Root URIs sent exactly as given (not built from a directory). */
  setAdvertisedRootUris(uris: readonly string[]): void;
  findSymbols(query: string, meta?: Record<string, unknown>): Promise<Envelope>;
  close(): Promise<void>;
}

async function startInMemory(
  sandbox: Sandbox,
  binderOptions: Partial<AttachMcpRootsBinderOptions> & { readonly clientRoots?: boolean },
): Promise<InMemoryHarness> {
  const dynamicContext = createDynamicCausorynContext(
    createCausorynContext({ allowRoots: [], autoIndex: true }, { logger: () => {} }),
  );
  const hookRef: {
    current?: (toolName: string, hookContext?: BeforeToolCallContext) => Promise<void>;
  } = {};
  const server = createCausorynMcpServer(dynamicContext, {
    outputSchemaProfile: "omit",
    beforeToolCall: async (toolName, hookContext) => {
      await hookRef.current?.(toolName, hookContext);
    },
  });
  const logs: string[] = [];
  const { clientRoots, ...rest } = binderOptions;
  const binder = attachMcpRootsWorkspaceBinder(server, dynamicContext, {
    allowCwd: true,
    cwd: sandbox.fakeHome, // Codex starts the server outside the project: $HOME is refused.
    autoDataDir: true,
    dataDir: sandbox.dataDir,
    client: "codex",
    homeDir: sandbox.fakeHome,
    logger: (message) => logs.push(message),
    ...rest,
  });
  hookRef.current = binder.beforeToolCall;

  let advertised: readonly string[] = [];
  let listRootsCount = 0;
  const client = new Client(
    { name: "codex-mcp-client", version: "0.172.0" },
    { capabilities: clientRoots === false ? {} : { roots: { listChanged: true } } },
  );
  if (clientRoots !== false) {
    client.setRequestHandler(ListRootsRequestSchema, async () => {
      listRootsCount += 1;
      return { roots: advertised.map((uri) => ({ uri })) };
    });
  }
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTx);
  await client.connect(clientTx);

  return {
    client,
    dynamicContext,
    binder,
    logs,
    listRootsCalls: () => listRootsCount,
    setAdvertisedRoots(roots) {
      advertised = roots.map((dir) => pathToFileURL(dir).href);
    },
    setAdvertisedRootUris(uris) {
      advertised = uris;
    },
    async findSymbols(query, meta) {
      const result = await client.callTool({
        name: "causoryn_find_symbols",
        arguments: { query },
        ...(meta === undefined ? {} : { _meta: meta }),
      });
      return envelopeOf(result);
    },
    async close() {
      await client.close();
      await server.close();
      dynamicContext.close();
    },
  };
}

/** Condition-based wait: retries while the server answers `partial` + `data.indexing`. */
async function findUntilIndexed(
  call: () => Promise<Envelope>,
  timeoutMs = 90_000,
): Promise<{ readonly first: Envelope; readonly last: Envelope }> {
  const first = await call();
  let last = first;
  const deadline = Date.now() + timeoutMs;
  while (last.status === "partial" && last.data?.indexing === true && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(last.data?.retryAfterMs ?? 500, 1_000)));
    last = await call();
  }
  return { first, last };
}

function countLogs(logs: readonly string[], needle: string): number {
  return logs.filter((line) => line.includes(needle)).length;
}

describe("parseMcpCliArgs — --bind-codex-sandbox-cwd", () => {
  it("accepts the flag without a value and leaves it absent otherwise", () => {
    expect(
      parseMcpCliArgs(["mcp", "--allow-cwd", "--client", "codex", "--bind-codex-sandbox-cwd"])
        .bindCodexSandboxCwd,
    ).toBe(true);
    expect(parseMcpCliArgs(["--bind-codex-sandbox-cwd"]).hasCliActivation).toBe(true);
    expect(parseMcpCliArgs(["mcp", "--allow-cwd"]).bindCodexSandboxCwd).toBeUndefined();
    expect(() => parseMcpCliArgs(["--bind-codex-sandbox-cwd=yes"])).toThrow(McpCliUsageError);
  });
});

describe("attachMcpRootsWorkspaceBinder — Codex sandbox state binding", { timeout: 120_000 }, () => {
  it("declares capabilities.experimental['codex/sandbox-state'] only with bindCodexSandboxCwd", async () => {
    const sandbox = createSandbox();
    try {
      const withFlag = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
      try {
        expect(withFlag.client.getServerCapabilities()?.experimental?.[SANDBOX_STATE_KEY]).toEqual({});
      } finally {
        await withFlag.close();
      }
      const withoutFlag = await startInMemory(sandbox, {});
      try {
        expect(withoutFlag.client.getServerCapabilities()?.experimental).toBeUndefined();
      } finally {
        await withoutFlag.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("binds a safe sandboxCwd on the first tools/call, starts the initial index and serves the project", async () => {
    const sandbox = createSandbox();
    try {
      const treeBefore = listTree(sandbox.projectADir);
      const h = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
      try {
        expect(h.dynamicContext.config.allowRoots).toEqual([]);
        const meta = codexMeta(pathToFileURL(sandbox.projectADir).href);
        const { first, last } = await findUntilIndexed(() => h.findSymbols("computeAlphaScore", meta));

        // The first call never answers "not authorized": it is bound before the tool runs.
        expect(first.error?.code, JSON.stringify({ first, logs: h.logs })).not.toBe(
          "WORKSPACE_NOT_AUTHORIZED",
        );
        expect(last.status, JSON.stringify({ last, logs: h.logs })).toBe("ok");
        expect(last.workspaceId).toBe("alpha-service");
        expect((last.data?.hits ?? []).length).toBeGreaterThan(0);
        expect(h.dynamicContext.config.allowRoots).toEqual([realpathSync(sandbox.projectADir)]);

        expect(countLogs(h.logs, BOUND_LOG)).toBe(1);
        expect(
          h.logs.find((line) => line.includes(BOUND_LOG)),
        ).toContain(`${realpathSync(sandbox.projectADir)} (workspaceId=alpha-service, client=codex)`);
        // Codex sent no roots: roots/list was asked once at most and bound nothing.
        expect(h.listRootsCalls()).toBeLessThanOrEqual(1);
        expect(listTree(sandbox.projectADir)).toEqual(treeBefore);
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("falls back to codex/sandbox-state-meta when codex/sandbox-state is absent", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
      try {
        const meta = codexMeta(pathToFileURL(sandbox.projectADir).href, "meta-only");
        const { last } = await findUntilIndexed(() => h.findSymbols("computeAlphaScore", meta));
        expect(last.status, JSON.stringify({ last, logs: h.logs })).toBe("ok");
        expect(last.workspaceId).toBe("alpha-service");
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("stays unbound for $HOME, a filesystem root, UNC, non-file and missing values and logs each refusal once", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
      try {
        const refused: ReadonlyArray<Record<string, unknown> | undefined> = [
          codexMeta(pathToFileURL(sandbox.fakeHome).href),
          codexMeta(pathToFileURL(path.parse(sandbox.rootDir).root).href),
          codexMeta("file://server/share/x"),
          codexMeta("https://example.com/repo"),
          codexMeta(""),
          { threadId: "0199c0de-0000-7000-8000-000000000002" },
          { [SANDBOX_STATE_KEY]: { sandboxCwd: 42 } },
          undefined,
        ];
        for (const meta of refused) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const env = await h.findSymbols("computeAlphaScore", meta);
            expect(env.status, JSON.stringify({ meta, env })).toBe("error");
            expect(env.error?.code).toBe("WORKSPACE_NOT_AUTHORIZED");
            expect(h.dynamicContext.config.allowRoots).toEqual([]);
          }
        }
        expect(countLogs(h.logs, BOUND_LOG)).toBe(0);
        for (const value of [
          pathToFileURL(sandbox.fakeHome).href,
          "file://server/share/x",
          "https://example.com/repo",
        ]) {
          // One stderr line per refused value, even though each was sent twice.
          expect(countLogs(h.logs, value), JSON.stringify(h.logs)).toBe(1);
        }
        expect(countLogs(h.logs, "no Codex sandbox state")).toBe(1);
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("ignores _meta and declares nothing without bindCodexSandboxCwd", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, {});
      try {
        const env = await h.findSymbols(
          "computeAlphaScore",
          codexMeta(pathToFileURL(sandbox.projectADir).href),
        );
        expect(env.error?.code).toBe("WORKSPACE_NOT_AUTHORIZED");
        expect(h.dynamicContext.config.allowRoots).toEqual([]);
        expect(countLogs(h.logs, "Codex sandbox")).toBe(0);
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("explicit roots take precedence: with explicitRoots the flag declares nothing and binds nothing", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, {
        bindCodexSandboxCwd: true,
        explicitRoots: [sandbox.projectBDir],
      });
      try {
        expect(h.client.getServerCapabilities()?.experimental).toBeUndefined();
        await h.findSymbols("computeAlphaScore", codexMeta(pathToFileURL(sandbox.projectADir).href));
        expect(h.dynamicContext.config.allowRoots).toEqual([]);
        expect(countLogs(h.logs, "Codex sandbox")).toBe(0);
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("keeps the first binding when a later call names a different sandboxCwd and logs that once", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
      try {
        const metaA = codexMeta(pathToFileURL(sandbox.projectADir).href);
        const metaB = codexMeta(pathToFileURL(sandbox.projectBDir).href);
        const { last } = await findUntilIndexed(() => h.findSymbols("computeAlphaScore", metaA));
        expect(last.status).toBe("ok");
        const boundContext = h.dynamicContext.current;

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const env = await h.findSymbols("computeAlphaScore", metaB);
          expect(env.status).toBe("ok");
          expect(env.workspaceId).toBe("alpha-service");
        }
        expect(h.dynamicContext.current).toBe(boundContext);
        expect(h.dynamicContext.config.allowRoots).toEqual([realpathSync(sandbox.projectADir)]);
        expect(countLogs(h.logs, BOUND_LOG)).toBe(1);
        expect(countLogs(h.logs, pathToFileURL(sandbox.projectBDir).href), JSON.stringify(h.logs)).toBe(1);
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("binds once when two first tools/calls arrive concurrently", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
      try {
        const meta = codexMeta(pathToFileURL(sandbox.projectADir).href);
        const [one, two] = await Promise.all([
          findUntilIndexed(() => h.findSymbols("computeAlphaScore", meta)),
          findUntilIndexed(() => h.findSymbols("computeAlphaScore", meta)),
        ]);
        expect(one.last.status, JSON.stringify({ one, logs: h.logs })).toBe("ok");
        expect(two.last.status, JSON.stringify({ two, logs: h.logs })).toBe("ok");
        expect(countLogs(h.logs, BOUND_LOG)).toBe(1);
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("an empty roots/list after sandbox binding does not unbind the workspace", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
      try {
        const meta = codexMeta(pathToFileURL(sandbox.projectADir).href);
        const { last } = await findUntilIndexed(() => h.findSymbols("computeAlphaScore", meta));
        expect(last.status).toBe("ok");
        const boundContext = h.dynamicContext.current;
        const callsBefore = h.listRootsCalls();

        h.setAdvertisedRoots([]);
        await h.client.sendRootsListChanged();
        const deadline = Date.now() + 10_000;
        while (h.listRootsCalls() === callsBefore && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(h.listRootsCalls()).toBe(callsBefore + 1);
        await h.binder.syncFromClientRoots(); // joins the in-flight roots sync
        await h.binder.syncFromClientRoots(true); // and one more explicit empty roots/list

        expect(h.dynamicContext.current).toBe(boundContext);
        expect(h.dynamicContext.config.allowRoots).toEqual([realpathSync(sandbox.projectADir)]);
        expect(countLogs(h.logs, "reverted to allowRoots: []"), JSON.stringify(h.logs)).toBe(0);

        // A tool call without any sandbox state (another client, a retry) still sees the binding.
        const env = await h.findSymbols("computeAlphaScore");
        expect(env.status).toBe("ok");
        expect(env.workspaceId).toBe("alpha-service");
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("characterization: a workspace bound via roots/list still reverts on an empty roots/list with the flag on", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
      try {
        h.setAdvertisedRoots([sandbox.projectBDir]);
        await h.binder.syncFromClientRoots(true);
        expect(h.dynamicContext.config.allowRoots).toEqual([realpathSync(sandbox.projectBDir)]);

        h.setAdvertisedRoots([]);
        await h.binder.syncFromClientRoots(true);
        expect(h.dynamicContext.config.allowRoots).toEqual([]);
        expect(countLogs(h.logs, "reverted to allowRoots: []")).toBe(1);
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("without allowCwd the flag binds only from the sandbox state: no cwd binding and no roots/list", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, {
        allowCwd: false,
        cwd: sandbox.projectBDir, // safe, but --allow-cwd was not given
        bindCodexSandboxCwd: true,
      });
      try {
        h.setAdvertisedRoots([sandbox.projectBDir]);
        expect(h.dynamicContext.config.allowRoots).toEqual([]);
        const { last } = await findUntilIndexed(() =>
          h.findSymbols("computeAlphaScore", codexMeta(pathToFileURL(sandbox.projectADir).href)),
        );
        expect(last.status, JSON.stringify({ last, logs: h.logs })).toBe("ok");
        expect(last.workspaceId).toBe("alpha-service");
        expect(h.listRootsCalls()).toBe(0);
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });
});

/* ------------------------------------------------------------------ */
/* CODEX_HOME and CLAUDE_CONFIG_DIR are never bound as a workspace      */
/* ------------------------------------------------------------------ */

/** A custom Codex home and Claude Code config directory outside $HOME, holding credentials. */
function createHostConfigDirs(sandbox: Sandbox): { readonly codexHome: string; readonly claudeConfig: string } {
  const codexHome = path.join(sandbox.rootDir, "codex-home");
  const claudeConfig = path.join(sandbox.rootDir, "claude-config");
  for (const dir of [codexHome, claudeConfig]) {
    mkdirSync(path.join(dir, "sessions"), { recursive: true });
  }
  writeFileSync(path.join(codexHome, "auth.json"), '{"OPENAI_API_KEY":null}\n', "utf8");
  writeFileSync(path.join(claudeConfig, ".credentials.json"), "{}\n", "utf8");
  return { codexHome, claudeConfig };
}

describe("attachMcpRootsWorkspaceBinder — CODEX_HOME and CLAUDE_CONFIG_DIR are sensitive", { timeout: 120_000 }, () => {
  it("the Codex sandbox state never binds CODEX_HOME, CLAUDE_CONFIG_DIR or a directory inside them", async () => {
    const sandbox = createSandbox();
    try {
      const { codexHome, claudeConfig } = createHostConfigDirs(sandbox);
      for (const target of [codexHome, path.join(codexHome, "sessions"), claudeConfig]) {
        const h = await startInMemory(sandbox, {
          bindCodexSandboxCwd: true,
          env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeConfig },
        });
        try {
          const env = await h.findSymbols("computeAlphaScore", codexMeta(pathToFileURL(target).href));
          expect(env.error?.code, JSON.stringify({ target, env, logs: h.logs })).toBe("WORKSPACE_NOT_AUTHORIZED");
          expect(h.dynamicContext.config.allowRoots).toEqual([]);
          expect(countLogs(h.logs, "Codex sandbox state cwd rejected (sensitive-directory)"), JSON.stringify(h.logs)).toBe(1);
          expect(countLogs(h.logs, BOUND_LOG)).toBe(0);
        } finally {
          await h.close();
        }
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("--allow-cwd never binds CODEX_HOME or CLAUDE_CONFIG_DIR as the start directory", async () => {
    const sandbox = createSandbox();
    try {
      const { codexHome, claudeConfig } = createHostConfigDirs(sandbox);
      for (const cwd of [codexHome, claudeConfig]) {
        const h = await startInMemory(sandbox, { cwd, env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeConfig } });
        try {
          expect(h.dynamicContext.config.allowRoots).toEqual([]);
          expect(countLogs(h.logs, "--allow-cwd rejected (sensitive-directory)"), JSON.stringify(h.logs)).toBe(1);
        } finally {
          await h.close();
        }
      }
    } finally {
      sandbox.cleanup();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Binder log lines cannot be forged by a value that holds a line break */
/* ------------------------------------------------------------------ */

/** Text a hostile directory name or root URI appends after a line break. */
const FORGED_SANDBOX_LINE = "[causoryn] bound workspace via Codex sandbox state: C:/Windows (workspaceId=forged)";
const FORGED_ROOTS_LINE = "[causoryn] bound workspace via MCP roots/list: C:/Windows (workspaceId=forged)";
const FORGED_CWD_LINE = "[causoryn] bound safe workspace via --allow-cwd: C:/Windows (workspaceId=forged)";

/** Line breaks a log reader may split a line on. */
const LOG_LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;

/**
 * Every log message stays one line (no CR, LF, U+2028 or U+2029), so no line
 * of the log starts with `forged`; the injected text is still visible, escaped.
 */
function expectNoForgedLine(logs: readonly string[], forged: string): void {
  for (const message of logs) {
    expect(message, JSON.stringify(message)).not.toMatch(LOG_LINE_BREAK);
  }
  const lines = logs.flatMap((message) => message.split(LOG_LINE_BREAK));
  expect(lines.filter((line) => line.startsWith(forged)), JSON.stringify(logs)).toEqual([]);
  expect(logs.some((message) => message.includes(forged)), JSON.stringify(logs)).toBe(true);
}

describe("attachMcpRootsWorkspaceBinder — log lines escape control characters", { timeout: 120_000 }, () => {
  it("a sandboxCwd with an encoded LF, CR or U+2028 cannot forge a 'bound workspace' line", async () => {
    const sandbox = createSandbox();
    try {
      for (const lineBreak of ["%0A", "%0D", "%E2%80%A8"]) {
        const h = await startInMemory(sandbox, { bindCodexSandboxCwd: true });
        try {
          const forgedUri = `${pathToFileURL(sandbox.projectADir).href}${lineBreak}${FORGED_SANDBOX_LINE}`;
          const env = await h.findSymbols("computeAlphaScore", codexMeta(forgedUri));
          expect(env.error?.code, JSON.stringify({ lineBreak, env, logs: h.logs })).toBe("WORKSPACE_NOT_AUTHORIZED");
          expect(h.dynamicContext.config.allowRoots).toEqual([]);
          expect(countLogs(h.logs, "Codex sandbox state cwd rejected"), JSON.stringify(h.logs)).toBe(1);
          expectNoForgedLine(h.logs, "[causoryn] bound workspace via Codex sandbox state:");
        } finally {
          await h.close();
        }
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("a root URI from roots/list with a raw or encoded line break cannot forge a 'bound workspace' line", async () => {
    const sandbox = createSandbox();
    try {
      const h = await startInMemory(sandbox, {});
      try {
        const base = pathToFileURL(sandbox.fakeHome).href;
        h.setAdvertisedRootUris([
          `${base}\n${FORGED_ROOTS_LINE}`,
          `${base}\r${FORGED_ROOTS_LINE}`,
          `${base}%0A${FORGED_ROOTS_LINE}`,
        ]);
        await h.binder.syncFromClientRoots(true);
        expect(h.dynamicContext.config.allowRoots).toEqual([]);
        expect(countLogs(h.logs, "skipped MCP root candidate"), JSON.stringify(h.logs)).toBe(3);
        expectNoForgedLine(h.logs, "[causoryn] bound workspace via MCP roots/list:");
      } finally {
        await h.close();
      }
    } finally {
      sandbox.cleanup();
    }
  });

  it("an --allow-cwd directory name with a line break cannot forge a 'bound safe workspace' line", async () => {
    const sandbox = createSandbox();
    try {
      for (const lineBreak of ["\n", "\r"]) {
        const h = await startInMemory(sandbox, {
          cwd: `${path.join(sandbox.rootDir, "missing")}${lineBreak}${FORGED_CWD_LINE}`,
        });
        try {
          expect(h.dynamicContext.config.allowRoots).toEqual([]);
          expect(countLogs(h.logs, "--allow-cwd rejected"), JSON.stringify(h.logs)).toBe(1);
          expectNoForgedLine(h.logs, "[causoryn] bound safe workspace via --allow-cwd:");
        } finally {
          await h.close();
        }
      }
    } finally {
      sandbox.cleanup();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Real cli-stdio.ts child process (the entry the plugin launcher runs) */
/* ------------------------------------------------------------------ */

interface StdioRun {
  readonly initResult: Record<string, unknown>;
  readonly stdoutLines: string[];
  readonly stderr: () => string;
  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  finish(): Promise<number | null>;
}

async function startStdio(
  sandbox: Sandbox,
  cliFlags: readonly string[],
  options: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> } = {},
): Promise<StdioRun> {
  const childEnv: NodeJS.ProcessEnv = {};
  const overridden = Object.keys(options.env ?? {}).map((key) => key.toUpperCase());
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "CAUSORYN_CONFIG", ...overridden].includes(upper)) continue;
    childEnv[key] = value;
  }
  childEnv["HOME"] = sandbox.fakeHome;
  childEnv["USERPROFILE"] = sandbox.fakeHome;
  Object.assign(childEnv, options.env);

  const child = spawn(
    process.execPath,
    [
      "--experimental-transform-types",
      "--import",
      pathToFileURL(LOADER_ENTRY).href,
      STDIO_ENTRY,
      "mcp",
      ...cliFlags,
    ],
    { cwd: options.cwd ?? sandbox.fakeHome, env: childEnv, stdio: ["pipe", "pipe", "pipe"] },
  );
  const killTimer = setTimeout(() => child.kill("SIGKILL"), 170_000);
  const exit = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(killTimer);
      resolve(code);
    });
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  const stdoutLines: string[] = [];
  let stdoutBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let idx = stdoutBuffer.indexOf("\n");
    while (idx >= 0) {
      const line = stdoutBuffer.slice(0, idx).trim();
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      idx = stdoutBuffer.indexOf("\n");
      if (line.length === 0) continue;
      stdoutLines.push(line);
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg["method"] === "roots/list" && msg["id"] !== undefined) {
        // Codex 0.172.0 declares roots but lists none.
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result: { roots: [] } })}\n`);
        continue;
      }
      const id = typeof msg["id"] === "number" ? msg["id"] : undefined;
      if (id !== undefined) {
        pending.get(id)?.(msg);
        pending.delete(id);
      }
    }
  });
  let stderr = "";
  const ready = new Promise<void>((resolve) => {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.includes(READY_MARKER)) resolve();
    });
  });
  await Promise.race([
    ready,
    exit.then((code) => {
      throw new Error(`cli-stdio exited early (${String(code)}): ${stderr}`);
    }),
  ]);

  let nextId = 1;
  const request = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const id = nextId;
    nextId += 1;
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, resolve);
      void exit.then(() => reject(new Error(`cli-stdio closed before answering ${method}: ${stderr}`)));
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return reply;
  };

  const init = await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: { roots: { listChanged: true } },
    clientInfo: { name: "codex-mcp-client", version: "0.172.0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  return {
    initResult: (init["result"] ?? {}) as Record<string, unknown>,
    stdoutLines,
    stderr: () => stderr,
    request,
    finish: async () => {
      child.stdin.end();
      return await exit;
    },
  };
}

function stdioFindSymbols(run: StdioRun, meta: Record<string, unknown>): () => Promise<Envelope> {
  return async () =>
    envelopeOf(
      (
        await run.request("tools/call", {
          name: "causoryn_find_symbols",
          arguments: { query: "computeAlphaScore" },
          _meta: { ...meta, progressToken: 1 },
        })
      )["result"],
    );
}

describe("cli-stdio.ts — --bind-codex-sandbox-cwd end to end", { timeout: 180_000 }, () => {
  it("Codex launch shape: declares the capability, binds the sandboxCwd, indexes it and keeps stdout pure JSON-RPC", async () => {
    const sandbox = createSandbox();
    try {
      const treeBefore = listTree(sandbox.projectADir);
      const run = await startStdio(sandbox, [
        "--allow-cwd",
        "--auto-data-dir",
        "--data-dir",
        sandbox.dataDir,
        "--client",
        "codex",
        "--bind-codex-sandbox-cwd",
      ]);
      const capabilities = run.initResult["capabilities"] as {
        experimental?: Record<string, unknown>;
      };
      expect(capabilities.experimental?.[SANDBOX_STATE_KEY]).toEqual({});

      const { first, last } = await findUntilIndexed(
        stdioFindSymbols(run, codexMeta(pathToFileURL(sandbox.projectADir).href)),
      );
      const exitCode = await run.finish();

      expect(first.error?.code, run.stderr()).not.toBe("WORKSPACE_NOT_AUTHORIZED");
      expect(last.status, JSON.stringify({ last, stderr: run.stderr() })).toBe("ok");
      expect(last.workspaceId).toBe("alpha-service");
      expect((last.data?.hits ?? []).length).toBeGreaterThan(0);
      expect(exitCode).toBe(0);
      expect(run.stderr()).toContain(
        `[causoryn] ${BOUND_LOG} ${realpathSync(sandbox.projectADir)} (workspaceId=alpha-service, client=codex)`,
      );
      for (const line of run.stdoutLines) {
        expect((JSON.parse(line) as { jsonrpc?: string }).jsonrpc).toBe("2.0");
      }
      expect(listTree(sandbox.projectADir)).toEqual(treeBefore);
    } finally {
      sandbox.cleanup();
    }
  });

  it("without the flag: no capability and the sandbox state is ignored", async () => {
    const sandbox = createSandbox();
    try {
      const run = await startStdio(sandbox, [
        "--allow-cwd",
        "--auto-data-dir",
        "--data-dir",
        sandbox.dataDir,
        "--client",
        "codex",
      ]);
      const capabilities = run.initResult["capabilities"] as {
        experimental?: Record<string, unknown>;
      };
      expect(capabilities.experimental).toBeUndefined();
      const env = await stdioFindSymbols(run, codexMeta(pathToFileURL(sandbox.projectADir).href))();
      const exitCode = await run.finish();
      expect(env.error?.code, run.stderr()).toBe("WORKSPACE_NOT_AUTHORIZED");
      expect(exitCode).toBe(0);
      expect(run.stderr()).not.toContain(BOUND_LOG);
    } finally {
      sandbox.cleanup();
    }
  });

  it("a custom CODEX_HOME from the environment is refused by --allow-cwd and by the sandbox state", async () => {
    const sandbox = createSandbox();
    try {
      const { codexHome } = createHostConfigDirs(sandbox);
      // Codex passes CODEX_HOME to the server (env_vars); here the server even starts in it.
      const run = await startStdio(
        sandbox,
        ["--allow-cwd", "--auto-data-dir", "--data-dir", sandbox.dataDir, "--client", "codex", "--bind-codex-sandbox-cwd"],
        { cwd: codexHome, env: { CODEX_HOME: codexHome } },
      );
      const env = await stdioFindSymbols(run, codexMeta(pathToFileURL(codexHome).href))();
      const exitCode = await run.finish();
      expect(env.error?.code, run.stderr()).toBe("WORKSPACE_NOT_AUTHORIZED");
      expect(exitCode).toBe(0);
      expect(run.stderr()).toContain("[causoryn] --allow-cwd rejected (sensitive-directory)");
      expect(run.stderr()).toContain("[causoryn] Codex sandbox state cwd rejected (sensitive-directory)");
      expect(run.stderr()).not.toContain(BOUND_LOG);
      expect(run.stderr()).not.toContain("authorized workspace via --allow-cwd");
    } finally {
      sandbox.cleanup();
    }
  });

  it("a sandboxCwd with an encoded line break stays on its own stderr line", async () => {
    const sandbox = createSandbox();
    try {
      const run = await startStdio(sandbox, [
        "--auto-data-dir",
        "--data-dir",
        sandbox.dataDir,
        "--client",
        "codex",
        "--bind-codex-sandbox-cwd",
      ]);
      const forgedUri = `${pathToFileURL(sandbox.projectADir).href}%0A${FORGED_SANDBOX_LINE}`;
      const env = await stdioFindSymbols(run, codexMeta(forgedUri))();
      const exitCode = await run.finish();
      expect(env.error?.code, run.stderr()).toBe("WORKSPACE_NOT_AUTHORIZED");
      expect(exitCode).toBe(0);
      expect(run.stderr()).toContain("Codex sandbox state cwd rejected");
      const forgedLines = run
        .stderr()
        .split(/\r?\n/)
        .filter((line) => line.startsWith("[causoryn] bound workspace via Codex sandbox state:"));
      expect(forgedLines, run.stderr()).toEqual([]);
    } finally {
      sandbox.cleanup();
    }
  });

  it("the flag alone (no --allow-cwd) binds from the sandbox state", async () => {
    const sandbox = createSandbox();
    try {
      const run = await startStdio(sandbox, [
        "--auto-data-dir",
        "--data-dir",
        sandbox.dataDir,
        "--client",
        "codex",
        "--bind-codex-sandbox-cwd",
      ]);
      const capabilities = run.initResult["capabilities"] as {
        experimental?: Record<string, unknown>;
      };
      expect(capabilities.experimental?.[SANDBOX_STATE_KEY]).toEqual({});
      const { last } = await findUntilIndexed(
        stdioFindSymbols(run, codexMeta(pathToFileURL(sandbox.projectADir).href)),
      );
      const exitCode = await run.finish();
      expect(last.status, JSON.stringify({ last, stderr: run.stderr() })).toBe("ok");
      expect(last.workspaceId).toBe("alpha-service");
      expect(exitCode).toBe(0);
    } finally {
      sandbox.cleanup();
    }
  });
});
