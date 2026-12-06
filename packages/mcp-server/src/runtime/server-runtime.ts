import { McpServer } from "@modelcontextprotocol/server";

import { CallLimiter, DEFAULT_CALL_LIMITS, type CallLimits } from "../call-limiter.js";
import type { CausorynContext } from "../context.js";
import { buildServerInstructions } from "../server-instructions.js";
import { buildCoreDiscoveryRegistrations } from "../server-registrations-core.js";
import { buildInsightsRegistrations } from "../server-registrations-insights.js";
import { buildWikiNotesRegistrations } from "../server-registrations-wiki-notes.js";
import { buildWorkflowExtensionRegistrations } from "../server-registrations-workflow.js";
import { registerCausorynTools } from "../server.js";
import type {
  ConnectionEra,
  CreateCausorynServerOptions,
  OutputSchemaProfile,
  ToolRegistration,
} from "../server-types.js";
import { CODEX_SANDBOX_STATE_KEY, type RootsWorkspaceBinder } from "./roots-binder.js";
import { attachLegacyRootsTransport } from "./roots-legacy-transport.js";
import {
  CORE_TOOL_NAMES,
  HISTORY_TOOL_NAMES,
  INSIGHTS_TOOL_NAMES,
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_NAMES,
  TOOL_PROFILES,
  WIKI_TOOL_NAMES,
  type ToolProfile,
} from "../version.js";

export type { ConnectionEra } from "../server-types.js";

const DEFAULT_SERVER_INDEX_WAIT_MS = 15_000;
/** Pause between the end of the 2025 handshake and the start of the deferred index. */
const DEFERRED_INDEX_START_DELAY_MS = 100;

const TOOL_PROFILE_SET: ReadonlySet<string> = new Set<string>(TOOL_PROFILES);

/** What a connection tells the factory about itself. */
export interface ConnectionInfo {
  readonly era: ConnectionEra;
}

/** The tool surface resolved once from the options; shared by every server instance. */
export interface ResolvedToolSetup {
  readonly activeToolNames: readonly string[];
  readonly isFullProfile: boolean;
  readonly registrations: ReadonlyMap<string, ToolRegistration>;
  readonly outputSchemaProfile: OutputSchemaProfile;
  readonly indexWaitMs: number;
  readonly callLimits: CallLimits;
  readonly instructions: string;
}

/**
 * Everything that must outlive one connection or one request: the context, the
 * server-wide call limiter and the resolved tool surface. A server instance is a
 * thin shell around it, because a connection may be served by several instances
 * (a discovery probe, then the real connection) and a 2026-07-28 request handler
 * builds one per request.
 */
export interface CausorynServerRuntime {
  readonly context: CausorynContext;
  readonly options: CreateCausorynServerOptions;
  /** The server-wide call limiter: one per runtime, never one per instance. */
  readonly limiter: CallLimiter;
  readonly setup: ResolvedToolSetup;
  /**
   * The process-level workspace binder, when the workspace follows the client's
   * roots or the Codex sandbox state. Its `beforeToolCall` is the options' hook;
   * every instance of either era shares it, and a 2025-era instance also
   * attaches its own handshake to it.
   */
  readonly rootsBinder: RootsWorkspaceBinder | undefined;
  /** Idempotent: starts the deferred first index when the options ask for it. */
  onConnectionReady(): void;
}

function normalizeProfiles(
  raw: ToolProfile | string | readonly ToolProfile[] | undefined,
): readonly ToolProfile[] {
  if (raw === undefined) {
    return ["core"];
  }
  const tokens = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    return ["core"];
  }
  const out: ToolProfile[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!TOOL_PROFILE_SET.has(token)) {
      throw new Error(
        `Invalid toolProfile "${token}"; valid profiles: ${TOOL_PROFILES.join(", ")}`,
      );
    }
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token as ToolProfile);
    }
  }
  return out;
}

function resolveProfileToolNames(profiles: readonly ToolProfile[]): readonly string[] {
  if (profiles.includes("full")) {
    // Full profile registers all 29 legacy tools plus the 3 consolidated aliases (32 total),
    // plus the 2 insights tools (34 with insights).
    const fullSet = new Set<string>(TOOL_NAMES);
    const out: string[] = [...TOOL_NAMES];
    for (const name of [...CORE_TOOL_NAMES, ...INSIGHTS_TOOL_NAMES]) {
      if (!fullSet.has(name)) {
        fullSet.add(name);
        out.push(name);
      }
    }
    return out;
  }
  const out: string[] = [...CORE_TOOL_NAMES];
  const seen = new Set<string>(out);
  const extensions: ReadonlyArray<readonly [ToolProfile, readonly string[]]> = [
    ["wiki", WIKI_TOOL_NAMES],
    ["history", HISTORY_TOOL_NAMES],
    ["insights", INSIGHTS_TOOL_NAMES],
  ];
  for (const [profile, names] of extensions) {
    if (!profiles.includes(profile)) continue;
    for (const name of names) {
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  return out;
}

function buildAllRegistrations(
  context: CausorynContext,
  options: {
    readonly isFullProfile: boolean;
    readonly activeToolNames: readonly string[];
  },
): ReadonlyMap<string, ToolRegistration> {
  const registrations: ToolRegistration[] = [
    ...buildCoreDiscoveryRegistrations(context, { activeToolNames: options.activeToolNames }),
    ...buildWorkflowExtensionRegistrations(context, { isFullProfile: options.isFullProfile }),
    ...buildWikiNotesRegistrations(context),
    ...buildInsightsRegistrations(context),
  ];
  const byName = new Map<string, ToolRegistration>();
  for (const reg of registrations) {
    byName.set(reg.name, reg);
  }
  return byName;
}

/**
 * Creates the process-level runtime for one context and one set of options (the
 * defaults are the `core` profile with 11 lean consolidated tools and
 * `outputSchemaProfile: "omit"`). Throws on an invalid tool profile.
 */
export function createServerRuntime(
  context: CausorynContext,
  options: CreateCausorynServerOptions = {},
  extras: { readonly rootsBinder?: RootsWorkspaceBinder | undefined } = {},
): CausorynServerRuntime {
  const outputSchemaProfile: OutputSchemaProfile = options.outputSchemaProfile ?? "omit";
  const profiles = normalizeProfiles(options.toolProfile ?? context.config.toolProfile ?? "core");
  const isFullProfile = profiles.includes("full");
  const activeToolNames = resolveProfileToolNames(profiles);
  const callLimits = options.callLimits ?? DEFAULT_CALL_LIMITS;
  const setup: ResolvedToolSetup = {
    activeToolNames,
    isFullProfile,
    registrations: buildAllRegistrations(context, { isFullProfile, activeToolNames }),
    outputSchemaProfile,
    indexWaitMs: options.indexWaitTimeoutMs ?? DEFAULT_SERVER_INDEX_WAIT_MS,
    callLimits,
    instructions: buildServerInstructions(activeToolNames, {
      liveWatch: options.liveWatch === true,
    }),
  };
  return {
    context,
    options,
    limiter: new CallLimiter(callLimits, { logger: context.logger }),
    setup,
    rootsBinder: extras.rootsBinder,
    // Idempotent because starting the deferred index is: a second start does nothing.
    onConnectionReady: (): void => {
      if (options.startDeferredIndexOnConnect === true) {
        context.startDeferredIndex?.();
      }
    },
  };
}

/**
 * Builds one cheap, disposable server instance on top of the runtime. In the
 * legacy era the deferred index starts shortly after the handshake; in the
 * modern era there is no handshake, so it starts when the instance is built.
 */
export function buildCausorynMcpServer(
  runtime: CausorynServerRuntime,
  connection: ConnectionInfo,
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: runtime.setup.instructions },
  );
  registerCausorynTools(server, runtime, connection);
  if (connection.era === "legacy") {
    if (runtime.options.startDeferredIndexOnConnect === true) {
      const previousOnInitialized = server.server.oninitialized;
      server.server.oninitialized = (): void => {
        previousOnInitialized?.();
        // Defer the initial background indexing briefly so initialize + tools/list stay instant.
        const bootTimer = setTimeout(() => {
          runtime.onConnectionReady();
        }, DEFERRED_INDEX_START_DELAY_MS);
        bootTimer.unref();
      };
    }
  } else {
    runtime.onConnectionReady();
  }
  attachRootsBinder(server, runtime.rootsBinder, connection);
  return server;
}

/** The roots wiring every instance needs: the capability on both eras, the handshake on the 2025 era only. */
function attachRootsBinder(
  server: McpServer,
  binder: RootsWorkspaceBinder | undefined,
  connection: ConnectionInfo,
): void {
  if (binder === undefined) return;
  if (binder.declaresCodexSandboxState) {
    // Codex adds the sandbox state to tools/call `_meta` only for servers that declare it.
    server.server.registerCapabilities({ experimental: { [CODEX_SANDBOX_STATE_KEY]: {} } });
  }
  if (connection.era === "legacy") attachLegacyRootsTransport(server, binder);
}

/** The factory `serveStdio` and `createMcpHandler` call for every connection (or request). */
export function createCausorynServerFactory(
  runtime: CausorynServerRuntime,
): (connection: ConnectionInfo) => McpServer {
  return (connection) => buildCausorynMcpServer(runtime, { era: connection.era });
}

/**
 * Binds a context to one 2025-era server instance with its own runtime. Used by
 * the tests and by embedders that connect a single transport themselves.
 */
export function createCausorynMcpServer(
  context: CausorynContext,
  options: CreateCausorynServerOptions = {},
): McpServer {
  return buildCausorynMcpServer(createServerRuntime(context, options), { era: "legacy" });
}
