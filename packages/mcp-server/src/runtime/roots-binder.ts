import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/server";
import type { CausorynServerConfig } from "../config.js";
import { createCausorynContext, type ContextOverrides } from "../context.js";
import { logLine } from "../log-escape.js";
import {
  NON_BLOCKING_BOOT_TOOLS,
  WORKSPACE_FREE_TOOLS,
  type BeforeToolCallContext,
  type BeforeToolCallOutcome,
  type ListedRoot,
} from "../server-types.js";
import { buildWorkspaceAutoConfig } from "./auto-config.js";
import { resolveIndexWaitTimeoutMs } from "./cli-args.js";
import { prepareWorkspaceDatabase } from "./data-dir.js";
import type { DynamicCausorynContext } from "./dynamic-context.js";
import {
  isPlainObject,
  isSameComparablePath,
  resolveRealOrLexical,
} from "./path-utils.js";
import {
  inspectProjectRootSafety,
  type SafeProjectRootOptions,
} from "./root-safety.js";
import {
  attachLegacyRootsTransport,
  type LegacyRootsSource,
  type RootsFetchResult,
  type RootsWorkspaceBinder,
} from "./roots-legacy-transport.js";

// The binder shapes live next to the transport that consumes them, so the two modules do not import each other.
export type { LegacyRootsSource, RootsFetchResult, RootsWorkspaceBinder };

export interface CreateRootsBinderOptions {
  readonly allowCwd?: boolean;
  /**
   * `--bind-codex-sandbox-cwd`: declares `capabilities.experimental["codex/sandbox-state"]`
   * (attach before `server.connect`) and, while the workspace is unbound, binds
   * the first safe `params._meta["codex/sandbox-state"].sandboxCwd` of a tools/call.
   */
  readonly bindCodexSandboxCwd?: boolean;
  readonly explicitRoots?: readonly string[];
  readonly cwd?: string;
  readonly autoDataDir?: boolean;
  readonly dataDir?: string;
  readonly client?: string;
  readonly rawBaseConfig?: unknown;
  readonly homeDir?: string;
  readonly forbiddenDirs?: readonly string[];
  readonly scriptPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly contextOverrides?: ContextOverrides;
  readonly listRootsTimeoutMs?: number;
  readonly logger?: (message: string) => void;
}

/** Same options as `createRootsWorkspaceBinder`; the name the 2025-era wiring has always used. */
export type AttachMcpRootsBinderOptions = CreateRootsBinderOptions;

/** The 2025-era binder shape: the hook result is always `void` there. */
export interface McpRootsWorkspaceBinder {
  readonly beforeToolCall: (
    toolName: string,
    hookContext?: BeforeToolCallContext,
  ) => Promise<void>;
  readonly syncFromClientRoots: (force?: boolean) => Promise<void>;
}

const DEFAULT_LIST_ROOTS_TIMEOUT_MS = 5_000;
/** A roots answer longer than this is not a workspace listing; the 2026-07-28 answer is dropped whole. */
const MAX_ANSWER_ROOTS = 64;

function hasExplicitBaseAllowRoots(rawBaseConfig: unknown): boolean {
  if (!isPlainObject(rawBaseConfig)) return false;
  const allowRoots = rawBaseConfig["allowRoots"];
  return Array.isArray(allowRoots) && allowRoots.length > 0;
}

function fileUriToLocalPath(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") {
      return null;
    }
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

export const CODEX_SANDBOX_STATE_KEY = "codex/sandbox-state";
/**
 * Codex adds the same sandbox state object under both keys of every tools/call
 * `_meta` once the server declares `capabilities.experimental["codex/sandbox-state"]`;
 * the `-meta` copy is the fallback.
 */
const CODEX_SANDBOX_STATE_META_KEYS = [CODEX_SANDBOX_STATE_KEY, "codex/sandbox-state-meta"];

/** `sandboxCwd` (a `file://` URI string) of the Codex sandbox state, or undefined. */
function readCodexSandboxCwd(meta: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (meta === undefined) return undefined;
  for (const key of CODEX_SANDBOX_STATE_META_KEYS) {
    const state = Object.hasOwn(meta, key) ? meta[key] : undefined;
    if (isPlainObject(state) && typeof state["sandboxCwd"] === "string") {
      return state["sandboxCwd"];
    }
  }
  return undefined;
}

/**
 * When `--allow-cwd` is enabled and no explicit `--root` or
 * `CAUSORYN_CONFIG.allowRoots` was given:
 * - binds `cwd` immediately when it is a safe project root;
 * - otherwise starts with `allowRoots: []` and binds from the client's roots:
 *   on a 2025-era connection through single-flight `roots/list` requests
 *   (`oninitialized`, `notifications/roots/list_changed`, `beforeToolCall`),
 *   on a 2026-07-28 connection through an in-call request for the roots, made from
 *   the first call to any tool except the workspace-free ones and repeated only
 *   until the first answer is applied (`--client antigravity` inspects only the last
 *   root, the session directory; other clients bind the first safe `file://` root).
 *
 * When `bindCodexSandboxCwd` (`--bind-codex-sandbox-cwd`) is enabled without
 * explicit roots, binds the first safe `_meta["codex/sandbox-state"].sandboxCwd`
 * sticky for the session and starts deferred indexing in the background.
 *
 * The binder lives as long as the process: every server instance of either era
 * shares it, so a binding is made once.
 */
export function createRootsWorkspaceBinder(
  dynamicContext: DynamicCausorynContext,
  options: CreateRootsBinderOptions = {},
): RootsWorkspaceBinder {
  const allowCwd = options.allowCwd ?? true;
  const hasExplicitRoots =
    (options.explicitRoots !== undefined && options.explicitRoots.length > 0) ||
    hasExplicitBaseAllowRoots(options.rawBaseConfig);
  const rootsEnabled = allowCwd && !hasExplicitRoots;
  const sandboxEnabled = options.bindCodexSandboxCwd === true && !hasExplicitRoots;

  const listRootsTimeoutMs =
    options.listRootsTimeoutMs !== undefined &&
    Number.isFinite(options.listRootsTimeoutMs) &&
    options.listRootsTimeoutMs > 0
      ? options.listRootsTimeoutMs
      : DEFAULT_LIST_ROOTS_TIMEOUT_MS;

  if (!rootsEnabled && !sandboxEnabled) {
    return {
      beforeToolCall: async (): Promise<BeforeToolCallOutcome> => undefined,
      syncFromClientRoots: async (): Promise<void> => {},
      applyCodexSandboxState: async (): Promise<void> => {},
      useLegacyRootsSource: () => () => {},
      followsClientRoots: false,
      declaresCodexSandboxState: false,
    };
  }

  const clientTag = options.client !== undefined ? `, client=${options.client}` : "";

  const log =
    options.logger ??
    ((message: string): void => {
      dynamicContext.logger(message);
    });

  const effectiveContextOverrides: ContextOverrides = {
    ...options.contextOverrides,
    ...(options.logger !== undefined && options.contextOverrides?.logger === undefined
      ? { logger: options.logger }
      : {}),
  };

  const safetyOptions: SafeProjectRootOptions = {
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    ...(options.forbiddenDirs !== undefined ? { forbiddenDirs: options.forbiddenDirs } : {}),
    ...(options.scriptPath !== undefined ? { scriptPath: options.scriptPath } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  };

  const buildRootConfig = (canonicalRoot: string | null): CausorynServerConfig =>
    buildWorkspaceAutoConfig({
      roots: canonicalRoot === null ? [] : [canonicalRoot],
      autoDataDir: options.autoDataDir ?? false,
      ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
      ...(options.client !== undefined ? { client: options.client } : {}),
      ...(options.rawBaseConfig !== undefined ? { rawBaseConfig: options.rawBaseConfig } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      logger: log,
    });
  const bindConfig = (nextConfig: CausorynServerConfig): void => {
    const nextContext = createCausorynContext(nextConfig, {
      deferAutoIndex: true,
      ...(options.client === undefined ? {} : { hostLabel: options.client }),
      ...effectiveContextOverrides,
    });
    dynamicContext.rebind(nextContext);
  };
  const rebindRoot = (canonicalRoot: string | null): void => {
    bindConfig(buildRootConfig(canonicalRoot));
  };
  /** Async rebind: migrates legacy per-client DBs before opening the shared DB. */
  const rebindRootAsync = async (canonicalRoot: string | null): Promise<void> => {
    const nextConfig = buildRootConfig(canonicalRoot);
    await prepareWorkspaceDatabase(nextConfig, { logger: log });
    bindConfig(nextConfig);
  };

  let currentBoundRoot: string | null =
    dynamicContext.config.allowRoots.length > 0
      ? resolveRealOrLexical(dynamicContext.config.allowRoots[0] as string)
      : null;
  let initialSyncDone = currentBoundRoot !== null;

  if (rootsEnabled && currentBoundRoot === null && options.cwd !== undefined) {
    const cwdCheck = inspectProjectRootSafety(options.cwd, safetyOptions);
    if (cwdCheck.safe) {
      rebindRoot(cwdCheck.canonicalRoot);
      currentBoundRoot = cwdCheck.canonicalRoot;
      initialSyncDone = true;
      log(
        logLine`[causoryn] bound safe workspace via --allow-cwd: ${cwdCheck.canonicalRoot} (workspaceId=${dynamicContext.config.workspaceId}${clientTag})`,
      );
    } else {
      log(
        logLine`[causoryn] --allow-cwd rejected (${cwdCheck.reason}); starting with allowRoots: [] and waiting for MCP roots/list${sandboxEnabled ? " or the Codex sandbox state" : ""}`,
      );
    }
  }
  /** Root bound from the Codex sandbox state; an empty roots/list never reverts it. */
  let sandboxBoundRoot: string | null = null;
  /** The last `--client antigravity` session-directory refusal logged, so a repeated sync does not repeat it. */
  let lastSessionRootRefusal: string | null = null;

  /** The 2025-era roots request of the connection that is attached right now. */
  let legacySource: LegacyRootsSource | undefined;

  /** Picks the workspace from a roots list and binds it (the caller holds the binding queue). */
  const bindFromListedRoots = async (
    listedRoots: readonly ListedRoot[],
  ): Promise<void> => {
    // Antigravity lists its own process directory first and the session
    // directory last when the two differ, e.g.
    // ["file:///…/hostcwd", "file:///…/repo"], and a single root when they are
    // the same. The session directory is the workspace, so `--client antigravity`
    // considers only the last root: when it is unsafe (for example $HOME), the
    // server stays unbound instead of falling back to the host process directory.
    // Every other client binds the first safe root.
    let selectedRoot: string | null = null;
    if (options.client === "antigravity") {
      const last = listedRoots[listedRoots.length - 1];
      const localPath = last === undefined ? null : fileUriToLocalPath(last.uri);
      let refusal: string | null = null;
      if (last !== undefined && localPath === null) {
        refusal = logLine`[causoryn] the last MCP root (the Antigravity session directory) is not a local file URI; staying unbound: ${last.uri}`;
      } else if (last !== undefined && localPath !== null) {
        const safety = inspectProjectRootSafety(localPath, safetyOptions);
        if (safety.safe) {
          selectedRoot = safety.canonicalRoot;
        } else {
          refusal = logLine`[causoryn] the last MCP root (the Antigravity session directory) is not a safe workspace (${safety.reason}); staying unbound: ${last.uri}`;
        }
      }
      // Each refused session directory is reported once, not on every roots/list sync.
      if (refusal !== null && refusal !== lastSessionRootRefusal) log(refusal);
      lastSessionRootRefusal = refusal;
    } else {
      for (const entry of listedRoots) {
        const localPath = fileUriToLocalPath(entry.uri);
        if (localPath === null) continue;
        const safety = inspectProjectRootSafety(localPath, safetyOptions);
        if (!safety.safe) {
          log(logLine`[causoryn] skipped MCP root candidate (${safety.reason}): ${entry.uri}`);
          continue;
        }
        selectedRoot = safety.canonicalRoot;
        break;
      }
    }

    if (selectedRoot === null) {
      // Codex lists no roots at all: a workspace bound from its sandbox state stays bound.
      if (currentBoundRoot !== null && currentBoundRoot !== sandboxBoundRoot) {
        try {
          rebindRoot(null);
          currentBoundRoot = null;
          log("[causoryn] MCP roots/list contains no safe root; reverted to allowRoots: []");
        } catch (error) {
          log(
            logLine`[causoryn] reverting to an empty binding failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return;
    }

    if (currentBoundRoot !== null && isSameComparablePath(currentBoundRoot, selectedRoot)) {
      return;
    }

    try {
      await rebindRootAsync(selectedRoot);
      currentBoundRoot = selectedRoot;
      sandboxBoundRoot = null;
      log(
        logLine`[causoryn] bound workspace via MCP roots/list: ${selectedRoot} (workspaceId=${dynamicContext.config.workspaceId}${clientTag})`,
      );
    } catch (error) {
      log(
        logLine`[causoryn] could not bind the MCP roots/list workspace (${selectedRoot}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  /** One 2025-era sync: `false` while the handshake is unfinished (the caller retries later). */
  const performRootsSyncOnce = async (): Promise<boolean> => {
    if (legacySource === undefined) return true;
    const fetched = await legacySource.fetchRoots(listRootsTimeoutMs);
    switch (fetched.kind) {
      case "not_ready":
        return false;
      case "unsupported":
        return true;
      case "failed":
        log(logLine`[causoryn] could not fetch MCP roots/list: ${fetched.message}`);
        return true;
      case "roots":
        await bindFromListedRoots(fetched.roots);
        return true;
    }
  };

  /**
   * One queue for every binding change. A roots/list sync and a Codex
   * sandbox-state binding (both active only with --allow-cwd and
   * --bind-codex-sandbox-cwd) never interleave, so the bound context,
   * `currentBoundRoot` and `sandboxBoundRoot` always change together, and in
   * the order the requests arrived.
   */
  let bindingQueue: Promise<void> = Promise.resolve();
  const serializeBinding = (task: () => Promise<void>): Promise<void> => {
    const next = bindingQueue.then(task);
    bindingQueue = next.catch(() => undefined);
    return next;
  };

  let inFlight: Promise<void> | null = null;
  let pendingResync = false;

  const syncFromClientRoots = (force = false): Promise<void> => {
    if (!rootsEnabled) {
      return Promise.resolve();
    }
    if (!force && initialSyncDone && !pendingResync) {
      return inFlight ?? Promise.resolve();
    }
    if (force) {
      pendingResync = true;
    }
    if (inFlight !== null) {
      return inFlight;
    }
    inFlight = serializeBinding(async (): Promise<void> => {
      try {
        while (pendingResync || !initialSyncDone) {
          const wasForced = pendingResync;
          pendingResync = false;
          const completed = await performRootsSyncOnce();
          if (completed) {
            initialSyncDone = true;
          } else if (!wasForced) {
            // Initialization has not finished yet; exit without looping so the
            // next oninitialized or beforeToolCall retries.
            break;
          }
        }
      } finally {
        inFlight = null;
      }
    });
    return inFlight;
  };

  /** Set once this process answered a 2026-07-28 call with `need_roots`. */
  let rootsAsked = false;
  /** Set once an answer was applied (even one with nothing usable): no later answer counts. */
  let modernRootsAnswered = false;
  let ignoredAnswerLogged = false;

  /**
   * The answer to the in-call roots request. It is client data: every entry goes
   * through the same file-URI, project-root-safety and authorization chain as a
   * 2025-era `roots/list` result. Only the first answer to a question this process
   * asked is applied (any client can put an answer on any call, and there is no
   * `roots/list_changed` on this era); a list too long to be a workspace listing is
   * dropped whole. The check runs inside the binding queue, so concurrent answers
   * are judged one after the other.
   */
  const applyRootsAnswer = (roots: readonly ListedRoot[]): Promise<void> =>
    serializeBinding(async (): Promise<void> => {
      if (!rootsAsked || modernRootsAnswered) {
        if (!ignoredAnswerLogged) {
          ignoredAnswerLogged = true;
          log(
            "[causoryn] ignored an MCP roots answer that was not asked for or came after the first answer; the binding is unchanged",
          );
        }
        return;
      }
      modernRootsAnswered = true;
      if (currentBoundRoot !== null) return;
      if (roots.length > MAX_ANSWER_ROOTS) {
        log(
          logLine`[causoryn] ignored an MCP roots answer with ${roots.length} entries (limit ${MAX_ANSWER_ROOTS}); the workspace stays unbound`,
        );
        return;
      }
      await bindFromListedRoots(roots);
    });

  /** Last sandboxCwd compared against an existing binding (each new value is reported once). */
  let lastSandboxCwdSeen: string | undefined;
  /** Dedupe key of the last "stays unbound" note, so a repeated refusal logs once. */
  let lastSandboxNote: string | undefined;
  const noteSandboxOnce = (key: string, message: string): void => {
    if (lastSandboxNote === key) return;
    lastSandboxNote = key;
    log(message);
  };

  const bindFromCodexSandboxState = async (
    meta: Readonly<Record<string, unknown>> | undefined,
  ): Promise<void> => {
    const sandboxCwd = readCodexSandboxCwd(meta);
    if (currentBoundRoot !== null) {
      // Sticky like Codex: the first binding stays; another directory is only reported.
      if (sandboxCwd === undefined || sandboxCwd === lastSandboxCwdSeen) return;
      lastSandboxCwdSeen = sandboxCwd;
      const localPath = fileUriToLocalPath(sandboxCwd);
      const safety =
        localPath === null ? undefined : inspectProjectRootSafety(localPath, safetyOptions);
      if (safety?.safe === true && isSameComparablePath(safety.canonicalRoot, currentBoundRoot)) {
        return;
      }
      log(
        logLine`[causoryn] Codex sandbox state names another directory (${JSON.stringify(sandboxCwd)}); keeping the bound workspace ${currentBoundRoot}`,
      );
      return;
    }
    if (sandboxCwd === undefined) {
      noteSandboxOnce(
        "missing",
        "[causoryn] tools/call carries no Codex sandbox state (codex/sandbox-state.sandboxCwd); the workspace stays unbound",
      );
      return;
    }
    const localPath = fileUriToLocalPath(sandboxCwd);
    if (localPath === null) {
      noteSandboxOnce(
        `uri:${sandboxCwd}`,
        logLine`[causoryn] Codex sandbox state cwd is not a local file:// URI; the workspace stays unbound: ${JSON.stringify(sandboxCwd)}`,
      );
      return;
    }
    // The same project-root filter as --allow-cwd and roots/list (UNC/device paths are refused lexically).
    const safety = inspectProjectRootSafety(localPath, safetyOptions);
    if (!safety.safe) {
      noteSandboxOnce(
        `unsafe:${sandboxCwd}`,
        logLine`[causoryn] Codex sandbox state cwd rejected (${safety.reason}); the workspace stays unbound: ${JSON.stringify(sandboxCwd)}`,
      );
      return;
    }
    try {
      await rebindRootAsync(safety.canonicalRoot);
    } catch (error) {
      noteSandboxOnce(
        `bind:${sandboxCwd}`,
        logLine`[causoryn] could not bind the Codex sandbox workspace (${safety.canonicalRoot}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    currentBoundRoot = safety.canonicalRoot;
    sandboxBoundRoot = safety.canonicalRoot;
    lastSandboxCwdSeen = sandboxCwd;
    log(
      logLine`[causoryn] bound workspace via Codex sandbox state: ${safety.canonicalRoot} (workspaceId=${dynamicContext.config.workspaceId}${clientTag})`,
    );
    // Like the --allow-cwd startup path: the initial index runs in the background.
    dynamicContext.startDeferredIndex?.();
  };

  // Serialized with the roots sync: concurrent first tools/calls bind once;
  // later calls take the fast path.
  const applyCodexSandboxState = (
    meta: Readonly<Record<string, unknown>> | undefined,
  ): Promise<void> => serializeBinding(() => bindFromCodexSandboxState(meta));

  /** Whether a 2026-07-28 call should be answered with a request for the client's roots. */
  const shouldAskForRoots = async (
    toolName: string,
    hookContext: BeforeToolCallContext,
  ): Promise<boolean> => {
    if (WORKSPACE_FREE_TOOLS.has(toolName)) return false;
    // A binding in progress (a sandbox rebind, an answer being applied) may settle the question.
    await bindingQueue;
    return (
      rootsEnabled &&
      currentBoundRoot === null &&
      !modernRootsAnswered &&
      hookContext.clientDeclaresRoots
    );
  };

  const waitForBoot = async (
    toolName: string,
    hookContext: BeforeToolCallContext | undefined,
  ): Promise<void> => {
    if (toolName === "causoryn_status" || toolName === "causoryn_index_status") {
      dynamicContext.startDeferredIndex?.();
      return;
    }
    if (!NON_BLOCKING_BOOT_TOOLS.has(toolName)) {
      const timeoutMs = resolveIndexWaitTimeoutMs(options.env ?? process.env);
      await dynamicContext.waitForInitialIndex?.({
        timeoutMs,
        ...(hookContext?.signal === undefined ? {} : { signal: hookContext.signal }),
        ...(hookContext?.progressToken === undefined
          ? {}
          : {
              onProgress: (update) =>
                hookContext.sendProgress({
                  progress: update.progress,
                  total: update.total,
                  message: update.message,
                }),
            }),
      });
    }
  };

  return {
    beforeToolCall: async (
      toolName: string,
      hookContext?: BeforeToolCallContext,
    ): Promise<BeforeToolCallOutcome> => {
      if (hookContext?.era === "modern") {
        // No handshake and no server-to-client request: the sandbox state first, then the
        // client's roots, asked for inside this call and answered on the retried call.
        if (sandboxEnabled) await applyCodexSandboxState(hookContext.meta);
        if (rootsEnabled && hookContext.rootsAnswer !== undefined) {
          await applyRootsAnswer(hookContext.rootsAnswer.roots);
        } else if (await shouldAskForRoots(toolName, hookContext)) {
          rootsAsked = true;
          return { kind: "need_roots" };
        }
      } else {
        await syncFromClientRoots(false);
        if (sandboxEnabled) await applyCodexSandboxState(hookContext?.meta);
      }
      await waitForBoot(toolName, hookContext);
      return undefined;
    },
    syncFromClientRoots,
    applyCodexSandboxState,
    useLegacyRootsSource: (source) => {
      legacySource = source;
      // A new 2025-era connection syncs at its own handshake.
      if (currentBoundRoot === null) initialSyncDone = false;
      return (): void => {
        // A connection that attached since keeps its source.
        if (legacySource === source) legacySource = undefined;
      };
    },
    followsClientRoots: rootsEnabled,
    declaresCodexSandboxState: sandboxEnabled,
  };
}

/**
 * The 2025-era wiring around a binder of its own: declares the Codex sandbox
 * capability when asked, and follows the connected client's `roots/list`.
 * Kept for embedders and the tests that connect one transport themselves; the
 * stdio entry builds one process-level binder with `createRootsWorkspaceBinder`.
 */
export function attachMcpRootsWorkspaceBinder(
  server: McpServer,
  dynamicContext: DynamicCausorynContext,
  options: AttachMcpRootsBinderOptions = {},
): McpRootsWorkspaceBinder {
  const binder = createRootsWorkspaceBinder(dynamicContext, options);
  if (binder.declaresCodexSandboxState) {
    // Codex adds the sandbox state to tools/call `_meta` only for servers that declare it.
    server.server.registerCapabilities({ experimental: { [CODEX_SANDBOX_STATE_KEY]: {} } });
  }
  attachLegacyRootsTransport(server, binder);
  return {
    beforeToolCall: async (toolName, hookContext): Promise<void> => {
      await binder.beforeToolCall(toolName, hookContext);
    },
    syncFromClientRoots: binder.syncFromClientRoots,
  };
}
