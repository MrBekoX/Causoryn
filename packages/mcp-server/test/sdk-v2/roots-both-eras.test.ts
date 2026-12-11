import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createCausorynContext } from "../../src/index.js";
import { createDynamicCausorynContext } from "../../src/runtime/dynamic-context.js";
import {
  createRootsWorkspaceBinder,
  type CreateRootsBinderOptions,
  type RootsWorkspaceBinder,
} from "../../src/runtime/roots-binder.js";
import { createCausorynServerFactory, createServerRuntime } from "../../src/runtime/server-runtime.js";
import type { BeforeToolCallContext } from "../../src/server-types.js";
import {
  connectLegacy,
  connectModern,
  createTempRoot,
  spawnStdio,
  type ClientSetup,
  type HarnessConnection,
} from "../support/era-harness.js";

/**
 * The roots binding on both protocol eras.
 *
 * - 2025 era: the roots are fetched at the end of the handshake and again on
 *   `roots/list_changed` (the behaviour that predates the 2026-07-28 revision).
 * - 2026-07-28 era: there is no handshake and no server-to-client request, so a
 *   client that declares roots is asked inside its first tool call (once per
 *   process); a client without roots gets the existing fallbacks.
 */

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI_ENTRY = path.join(PKG_DIR, "src", "cli-stdio.ts");
const LOADER_ENTRY = path.join(PKG_DIR, "test", "loader", "register-strip.mjs");
const EXEC_ARGV = ["--experimental-transform-types", "--import", pathToFileURL(LOADER_ENTRY).href];

const SANDBOX_STATE_KEY = "codex/sandbox-state";
const ROOTS_BOUND = "[causoryn] bound workspace via MCP roots/list:";

interface World {
  readonly fakeHome: string;
  readonly dataDir: string;
  readonly projectA: string;
  readonly projectB: string;
  readonly missing: string;
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function createWorld(): World {
  const temp = createTempRoot("causoryn-roots-eras-");
  cleanups.push(() => temp.cleanup());
  const fakeHome = path.join(temp.root, "home");
  const dataDir = path.join(temp.root, "data");
  const projectA = path.join(fakeHome, "projects", "alpha-service");
  const projectB = path.join(fakeHome, "projects", "beta-billing");
  for (const dir of [path.join(projectA, "src"), path.join(projectB, "src"), dataDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    path.join(projectA, "src", "alpha.ts"),
    "export function computeAlphaScore(seed: number): number { return seed + 1; }\n",
    "utf8",
  );
  writeFileSync(
    path.join(projectB, "src", "beta.ts"),
    "export function settleBetaInvoice(amount: number): number { return amount * 2; }\n",
    "utf8",
  );
  return { fakeHome, dataDir, projectA, projectB, missing: path.join(temp.root, "missing-project") };
}

interface Stack {
  readonly dynamicContext: ReturnType<typeof createDynamicCausorynContext>;
  readonly binder: RootsWorkspaceBinder;
  readonly factory: ReturnType<typeof createCausorynServerFactory>;
  readonly logs: string[];
  /** How many tool calls the before-call hook answered with `need_roots`. */
  askedForRoots(): number;
}

/** The same wiring the stdio entry builds: one process-level binder behind the hook and the runtime. */
function buildStack(
  world: World,
  options: Partial<CreateRootsBinderOptions> = {},
  initialAllowRoots: readonly string[] = [],
  toolProfile?: "core" | "full",
): Stack {
  const logs: string[] = [];
  const dynamicContext = createDynamicCausorynContext(
    createCausorynContext({ allowRoots: [...initialAllowRoots], autoIndex: true }, { logger: () => {} }),
  );
  cleanups.push(() => dynamicContext.close());
  const binder = createRootsWorkspaceBinder(dynamicContext, {
    allowCwd: true,
    cwd: world.fakeHome, // refused: the home directory is not a project root
    autoDataDir: true,
    dataDir: world.dataDir,
    homeDir: world.fakeHome,
    env: {},
    logger: (message) => logs.push(message),
    ...options,
  });
  let asked = 0;
  const runtime = createServerRuntime(
    dynamicContext,
    {
      outputSchemaProfile: "omit",
      ...(toolProfile === undefined ? {} : { toolProfile }),
      beforeToolCall: async (toolName, hookContext) => {
        const outcome = await binder.beforeToolCall(toolName, hookContext);
        if (outcome?.kind === "need_roots") asked += 1;
        return outcome;
      },
    },
    { rootsBinder: binder },
  );
  return {
    dynamicContext,
    binder,
    factory: createCausorynServerFactory(runtime),
    logs,
    askedForRoots: () => asked,
  };
}

interface RootsClient {
  readonly setup: ClientSetup;
  /** How many `roots/list` requests the client answered. */
  listed(): number;
  advertise(uris: readonly string[]): void;
}

function rootsClient(initial: readonly string[]): RootsClient {
  let advertised = [...initial];
  let listed = 0;
  return {
    setup: {
      capabilities: { roots: { listChanged: true } },
      configure: (client) => {
        client.setRequestHandler("roots/list", async () => {
          listed += 1;
          return { roots: advertised.map((uri) => ({ uri })) };
        });
      },
    },
    listed: () => listed,
    advertise: (uris) => {
      advertised = [...uris];
    },
  };
}

function fileUri(dir: string): string {
  return pathToFileURL(dir).href;
}

async function connectEra(
  era: "legacy" | "modern",
  stack: Stack,
  setup: ClientSetup,
): Promise<HarnessConnection> {
  const connection =
    era === "legacy"
      ? await connectLegacy(stack.factory({ era: "legacy" }), setup)
      : await connectModern(stack.factory, setup);
  cleanups.push(() => connection.close());
  return connection;
}

async function waitUntil(condition: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface Envelope {
  readonly status?: string;
  readonly workspaceId?: string;
  readonly error?: { readonly code?: string };
  readonly data?: { readonly hits?: readonly unknown[]; readonly indexing?: boolean; readonly retryAfterMs?: number };
}

async function findSymbols(client: HarnessConnection["client"], query: string): Promise<Envelope> {
  const result = await client.callTool({ name: "causoryn_find_symbols", arguments: { query } });
  return (result.structuredContent ?? {}) as Envelope;
}

/** `causoryn_find_symbols` until the first index finished (it answers `partial` while indexing). */
async function findUntilIndexed(client: HarnessConnection["client"], query: string): Promise<Envelope> {
  const deadline = Date.now() + 60_000;
  let envelope = await findSymbols(client, query);
  while (envelope.status === "partial" && envelope.data?.indexing === true && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    envelope = await findSymbols(client, query);
  }
  return envelope;
}

function allowRootsOf(stack: Stack): readonly string[] {
  return stack.dynamicContext.config.allowRoots;
}

function boundLogs(stack: Stack): string[] {
  return stack.logs.filter((line) => line.startsWith(ROOTS_BOUND));
}

describe("roots on the 2025 era stay as they were", { timeout: 120_000 }, () => {
  it("binds the first safe root at the end of the handshake, before any tool call", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const roots = rootsClient([fileUri(world.projectA)]);
    const { client } = await connectEra("legacy", stack, roots.setup);

    await waitUntil(() => allowRootsOf(stack).length === 1, "the handshake binding");
    expect(allowRootsOf(stack)).toEqual([realpathSync.native(world.projectA)]);
    expect(roots.listed()).toBe(1);
    expect(stack.askedForRoots()).toBe(0);

    const envelope = await findUntilIndexed(client, "computeAlphaScore");
    expect(envelope.status).toBe("ok");
    expect(roots.listed()).toBe(1);
  });

  it("binds again when the client sends roots/list_changed", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const roots = rootsClient([fileUri(world.projectA)]);
    const { client } = await connectEra("legacy", stack, roots.setup);
    await waitUntil(() => allowRootsOf(stack).length === 1, "the handshake binding");

    roots.advertise([fileUri(world.projectB)]);
    await client.sendRootsListChanged();
    await waitUntil(
      () => allowRootsOf(stack)[0] === realpathSync.native(world.projectB),
      "the roots/list_changed rebind",
    );
    expect(roots.listed()).toBe(2);
    expect(stack.askedForRoots()).toBe(0);
  });

  it("binds only the last root for the Antigravity client, even when an earlier one is safe", async () => {
    const world = createWorld();
    const lastSafe = buildStack(world, { client: "antigravity" });
    const first = await connectEra(
      "legacy",
      lastSafe,
      rootsClient([fileUri(world.projectA), fileUri(world.projectB)]).setup,
    );
    await waitUntil(() => allowRootsOf(lastSafe).length === 1, "the session-directory binding");
    expect(allowRootsOf(lastSafe)).toEqual([realpathSync.native(world.projectB)]);
    await first.close();

    const lastUnsafe = buildStack(world, { client: "antigravity" });
    const roots = rootsClient([fileUri(world.projectA), fileUri(world.fakeHome)]);
    await connectEra("legacy", lastUnsafe, roots.setup);
    await waitUntil(() => roots.listed() === 1, "the handshake roots/list");
    await waitUntil(
      () => lastUnsafe.logs.some((line) => line.includes("staying unbound")),
      "the refusal note",
    );
    expect(allowRootsOf(lastUnsafe)).toEqual([]);
  });

  it("binds once for two concurrent first calls", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const roots = rootsClient([fileUri(world.projectA)]);
    const { client } = await connectEra("legacy", stack, roots.setup);

    const [a, b] = await Promise.all([findUntilIndexed(client, "computeAlphaScore"), findUntilIndexed(client, "computeAlphaScore")]);
    expect(a.status).toBe("ok");
    expect(b.status).toBe("ok");
    expect(boundLogs(stack)).toHaveLength(1);
    expect(roots.listed()).toBe(1);
  });
});

describe("roots on the 2026-07-28 era", { timeout: 120_000 }, () => {
  it("asks a client that declares roots exactly once inside its first call, binds, and never asks again", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const roots = rootsClient([fileUri(world.projectA)]);
    const { client } = await connectEra("modern", stack, roots.setup);

    const first = await findUntilIndexed(client, "computeAlphaScore");
    expect(first.status).toBe("ok");
    expect(first.workspaceId).toBe("alpha-service");
    expect(allowRootsOf(stack)).toEqual([realpathSync.native(world.projectA)]);
    expect(stack.askedForRoots()).toBe(1);
    expect(roots.listed()).toBe(1);

    const second = await findSymbols(client, "computeAlphaScore");
    expect(second.status).toBe("ok");
    expect(stack.askedForRoots()).toBe(1);
    expect(roots.listed()).toBe(1);
  });

  it("binds once when two first calls run at the same time", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const roots = rootsClient([fileUri(world.projectA)]);
    const { client } = await connectEra("modern", stack, roots.setup);

    const [a, b] = await Promise.all([findUntilIndexed(client, "computeAlphaScore"), findUntilIndexed(client, "computeAlphaScore")]);
    expect(a.status).toBe("ok");
    expect(b.status).toBe("ok");
    expect(boundLogs(stack)).toHaveLength(1);
    expect(allowRootsOf(stack)).toEqual([realpathSync.native(world.projectA)]);
    // Each of the two calls may be asked once; once the first answer is applied nobody is asked again.
    expect(stack.askedForRoots()).toBeLessThanOrEqual(2);
    expect(roots.listed()).toBe(stack.askedForRoots());
  });

  it("does not ask a client without the roots capability and reports the unbound workspace", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const { client } = await connectEra("modern", stack, {});

    const envelope = await findSymbols(client, "computeAlphaScore");
    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("WORKSPACE_NOT_AUTHORIZED");
    expect(stack.askedForRoots()).toBe(0);
    expect(allowRootsOf(stack)).toEqual([]);
  });

  it("serves a client without roots from the safe working directory fallback", async () => {
    const world = createWorld();
    const stack = buildStack(world, { cwd: world.projectA });
    const { client } = await connectEra("modern", stack, {});

    const envelope = await findUntilIndexed(client, "computeAlphaScore");
    expect(envelope.status).toBe("ok");
    expect(stack.askedForRoots()).toBe(0);
    expect(allowRootsOf(stack)).toEqual([realpathSync.native(world.projectA)]);
  });

  it("binds from the Codex sandbox state without asking, and declares the capability", async () => {
    const world = createWorld();
    const stack = buildStack(world, { bindCodexSandboxCwd: true, client: "codex" });
    const roots = rootsClient([fileUri(world.projectB)]);
    const { client } = await connectEra("modern", stack, roots.setup);

    expect(client.getServerCapabilities()?.experimental).toHaveProperty(SANDBOX_STATE_KEY);
    const result = await client.callTool({
      name: "causoryn_status",
      arguments: {},
      _meta: { [SANDBOX_STATE_KEY]: { sandboxCwd: fileUri(world.projectA) } },
    });
    expect(result.isError).toBeFalsy();
    expect(allowRootsOf(stack)).toEqual([realpathSync.native(world.projectA)]);
    expect(stack.askedForRoots()).toBe(0);
    expect(roots.listed()).toBe(0);
  });

  it("declares the Codex sandbox state capability on a 2025-era connection too", async () => {
    const world = createWorld();
    const stack = buildStack(world, { bindCodexSandboxCwd: true, client: "codex" });
    const { client } = await connectEra("legacy", stack, {});
    expect(client.getServerCapabilities()?.experimental).toHaveProperty(SANDBOX_STATE_KEY);
  });

  it("skips untrusted roots, stays unbound and does not ask again", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const roots = rootsClient([
      "http://example.com/project",
      fileUri(world.fakeHome),
      fileUri(world.missing),
      "file://remote-host/share/project",
    ]);
    const { client } = await connectEra("modern", stack, roots.setup);

    const first = await findSymbols(client, "computeAlphaScore");
    expect(first.error?.code).toBe("WORKSPACE_NOT_AUTHORIZED");
    expect(allowRootsOf(stack)).toEqual([]);
    expect(stack.askedForRoots()).toBe(1);
    expect(roots.listed()).toBe(1);

    // Even a good root offered later is not asked for: one answer per process.
    roots.advertise([fileUri(world.projectA)]);
    const second = await findSymbols(client, "computeAlphaScore");
    expect(second.error?.code).toBe("WORKSPACE_NOT_AUTHORIZED");
    expect(stack.askedForRoots()).toBe(1);
    expect(roots.listed()).toBe(1);
    expect(allowRootsOf(stack)).toEqual([]);
  });

  it("ignores an answer with an unreasonable number of roots, even when a safe root is among them", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const flood = Array.from({ length: 200 }, (_, index) => `http://example.com/root-${String(index)}`);
    const roots = rootsClient([...flood, fileUri(world.projectA)]);
    const { client } = await connectEra("modern", stack, roots.setup);

    const envelope = await findSymbols(client, "computeAlphaScore");
    expect(envelope.error?.code).toBe("WORKSPACE_NOT_AUTHORIZED");
    expect(allowRootsOf(stack)).toEqual([]);
    expect(stack.askedForRoots()).toBe(1);
  });
});

/** A 2026-07-28 tools/call as the roots binder's hook sees it. */
function modernCall(
  toolName: string,
  options: { readonly declaresRoots?: boolean; readonly answer?: readonly string[] } = {},
): BeforeToolCallContext {
  return {
    toolName,
    era: "modern",
    clientDeclaresRoots: options.declaresRoots ?? true,
    ...(options.answer === undefined
      ? {}
      : { rootsAnswer: { roots: options.answer.map((uri) => ({ uri })) } }),
    signal: new AbortController().signal,
    sendProgress: async () => {},
  };
}

describe("a roots answer is applied only when this process asked for it, and only once", { timeout: 120_000 }, () => {
  it.each([
    ["a client that declares roots", true],
    ["a client without the roots capability", false],
  ] as const)("does not bind from an unsolicited answer on the first call of %s", async (_name, declaresRoots) => {
    const world = createWorld();
    const stack = buildStack(world);
    const outcome = await stack.binder.beforeToolCall(
      "causoryn_find_symbols",
      modernCall("causoryn_find_symbols", { declaresRoots, answer: [fileUri(world.projectA)] }),
    );
    expect(allowRootsOf(stack)).toEqual([]);
    expect(stack.logs.filter((line) => line.includes("not asked for"))).toHaveLength(1);
    // The call goes on unbound; a client that declares roots is asked on its next call without an answer.
    expect(outcome).toBeUndefined();
    const next = await stack.binder.beforeToolCall(
      "causoryn_find_symbols",
      modernCall("causoryn_find_symbols", { declaresRoots }),
    );
    expect(next?.kind).toBe(declaresRoots ? "need_roots" : undefined);
  });

  it("does not bind from a second answer after an unsafe one", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const first = await stack.binder.beforeToolCall("causoryn_find_symbols", modernCall("causoryn_find_symbols"));
    expect(first?.kind).toBe("need_roots");
    await stack.binder.beforeToolCall(
      "causoryn_find_symbols",
      modernCall("causoryn_find_symbols", { answer: [fileUri(world.fakeHome)] }),
    );
    expect(allowRootsOf(stack)).toEqual([]);

    const later = await stack.binder.beforeToolCall(
      "causoryn_find_symbols",
      modernCall("causoryn_find_symbols", { answer: [fileUri(world.projectA)] }),
    );
    expect(later).toBeUndefined();
    expect(allowRootsOf(stack)).toEqual([]);
    // The ignored answer is reported once, however often it repeats.
    await stack.binder.beforeToolCall(
      "causoryn_find_symbols",
      modernCall("causoryn_find_symbols", { answer: [fileUri(world.projectA)] }),
    );
    expect(stack.logs.filter((line) => line.includes("ignored an MCP roots answer"))).toHaveLength(1);
    expect(allowRootsOf(stack)).toEqual([]);
  });

  it("still binds from the answer to the question it asked", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    const first = await stack.binder.beforeToolCall("causoryn_find_symbols", modernCall("causoryn_find_symbols"));
    expect(first?.kind).toBe("need_roots");
    const second = await stack.binder.beforeToolCall(
      "causoryn_find_symbols",
      modernCall("causoryn_find_symbols", { answer: [fileUri(world.projectA)] }),
    );
    expect(second).toBeUndefined();
    expect(allowRootsOf(stack)).toEqual([realpathSync.native(world.projectA)]);
    expect(boundLogs(stack)).toHaveLength(1);
  });
});

describe("the roots question is asked only from a call that needs a workspace", { timeout: 120_000 }, () => {
  it("does not ask for causoryn_get_capabilities, and asks on the next workspace tool", async () => {
    const world = createWorld();
    // causoryn_get_capabilities is registered in the full profile (the core profile reports the same through causoryn_status).
    const stack = buildStack(world, {}, [], "full");
    const roots = rootsClient([fileUri(world.projectA)]);
    const { client } = await connectEra("modern", stack, roots.setup);

    const capabilities = await client.callTool({ name: "causoryn_get_capabilities", arguments: {} });
    expect(capabilities.isError).toBeFalsy();
    expect(stack.askedForRoots()).toBe(0);
    expect(roots.listed()).toBe(0);
    expect(allowRootsOf(stack)).toEqual([]);

    const found = await findUntilIndexed(client, "computeAlphaScore");
    expect(found.status).toBe("ok");
    expect(stack.askedForRoots()).toBe(1);
    expect(roots.listed()).toBe(1);
    expect(allowRootsOf(stack)).toEqual([realpathSync.native(world.projectA)]);
  });

  it("asks for every other tool, because each of them reports or needs the workspace", async () => {
    const world = createWorld();
    for (const toolName of ["causoryn_status", "causoryn_index_status", "causoryn_refresh_index", "causoryn_find_symbols"]) {
      const stack = buildStack(world);
      const outcome = await stack.binder.beforeToolCall(toolName, modernCall(toolName));
      expect(outcome?.kind, toolName).toBe("need_roots");
    }
  });
});

describe("a 2025-era connection gives its roots source back when it closes", { timeout: 120_000 }, () => {
  it("stops asking a closed connection for roots", async () => {
    const world = createWorld();
    const stack = buildStack(world);
    // Only an unsafe root is listed, so the workspace stays unbound and a later sync would ask again.
    const roots = rootsClient([fileUri(world.fakeHome)]);
    const connection = await connectEra("legacy", stack, roots.setup);
    await waitUntil(() => roots.listed() === 1, "the handshake roots/list");
    await connection.close();

    await stack.binder.syncFromClientRoots(true);
    expect(roots.listed()).toBe(1);
    expect(stack.logs.filter((line) => line.includes("could not fetch MCP roots/list"))).toEqual([]);
  });
});

describe("an explicit --root never asks for roots", { timeout: 120_000 }, () => {
  it.each(["legacy", "modern"] as const)("in the %s era", async (era) => {
    const world = createWorld();
    const stack = buildStack(world, { explicitRoots: [world.projectA] }, [realpathSync.native(world.projectA)]);
    const roots = rootsClient([fileUri(world.projectB)]);
    const { client } = await connectEra(era, stack, roots.setup);

    const envelope = await findUntilIndexed(client, "computeAlphaScore");
    expect(envelope.status).toBe("ok");
    expect(stack.askedForRoots()).toBe(0);
    expect(roots.listed()).toBe(0);
    expect(allowRootsOf(stack)).toEqual([realpathSync.native(world.projectA)]);
  });
});

describe("the stdio entry binds roots on both eras", { timeout: 180_000 }, () => {
  it.each(["legacy", "pin2026"] as const)("binds the workspace from the client roots (%s handshake)", async (era) => {
    const world = createWorld();
    const roots = rootsClient([fileUri(world.projectA)]);
    const connection = await spawnStdio({
      entry: CLI_ENTRY,
      execArgv: EXEC_ARGV,
      args: ["mcp", "--allow-cwd", "--auto-data-dir", "--data-dir", world.dataDir],
      // The child's home directory is the fake one, so its working directory is not a project root.
      cwd: world.fakeHome,
      env: {
        HOME: world.fakeHome,
        USERPROFILE: world.fakeHome,
        CAUSORYN_CONFIG: "",
        CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE: "",
        CAUSORYN_TOOL_PROFILE: "",
      },
      era,
      client: roots.setup,
    });
    cleanups.push(() => connection.close());

    const envelope = await findUntilIndexed(connection.client, "computeAlphaScore");
    expect(envelope.status, connection.stderr()).toBe("ok");
    expect(envelope.workspaceId).toBe("alpha-service");
    expect(roots.listed()).toBe(1);
    expect(connection.stderr()).toContain(ROOTS_BOUND);
  });

  it("starts without asking for roots when --root names the workspace (2026-07-28)", async () => {
    const world = createWorld();
    const roots = rootsClient([fileUri(world.projectB)]);
    const connection = await spawnStdio({
      entry: CLI_ENTRY,
      execArgv: EXEC_ARGV,
      args: ["mcp", "--root", world.projectA, "--auto-data-dir", "--data-dir", world.dataDir],
      cwd: world.fakeHome,
      env: { HOME: world.fakeHome, USERPROFILE: world.fakeHome, CAUSORYN_CONFIG: "" },
      era: "pin2026",
      client: roots.setup,
    });
    cleanups.push(() => connection.close());

    const envelope = await findUntilIndexed(connection.client, "computeAlphaScore");
    expect(envelope.status, connection.stderr()).toBe("ok");
    expect(envelope.workspaceId).toBe("alpha-service");
    expect(roots.listed()).toBe(0);
  });
});
