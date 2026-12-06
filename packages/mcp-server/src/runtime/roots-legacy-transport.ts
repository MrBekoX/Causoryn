import type { McpServer } from "@modelcontextprotocol/server";

import type {
  BeforeToolCallContext,
  BeforeToolCallOutcome,
  ListedRoot,
} from "../server-types.js";

/** What a 2025-era connection answered when asked for its roots. */
export type RootsFetchResult =
  | { readonly kind: "not_ready" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "roots"; readonly roots: readonly ListedRoot[] };

/** The 2025 era's way to ask the client for its roots (a server-to-client `roots/list` request). */
export interface LegacyRootsSource {
  fetchRoots(timeoutMs: number): Promise<RootsFetchResult>;
}

/**
 * The workspace binder, independent of the SDK: the transport-specific parts
 * (the 2025 handshake and notifications) live in `roots-legacy-transport.ts`,
 * the 2026-07-28 request goes through `beforeToolCall`'s `need_roots` outcome.
 */
export interface RootsWorkspaceBinder {
  readonly beforeToolCall: (
    toolName: string,
    hookContext?: BeforeToolCallContext,
  ) => Promise<BeforeToolCallOutcome>;
  readonly syncFromClientRoots: (force?: boolean) => Promise<void>;
  /** Binds from a tools/call `_meta` carrying the Codex sandbox state. */
  readonly applyCodexSandboxState: (
    meta: Readonly<Record<string, unknown>> | undefined,
  ) => Promise<void>;
  /**
   * Attached by a 2025-era connection. The returned function detaches it when that connection
   * closes; it does nothing if another connection has attached since.
   */
  readonly useLegacyRootsSource: (source: LegacyRootsSource) => () => void;
  /** Whether this binder follows the client's roots at all (false with an explicit root or without --allow-cwd). */
  readonly followsClientRoots: boolean;
  /** Whether every server instance must declare `experimental["codex/sandbox-state"]`. */
  readonly declaresCodexSandboxState: boolean;
}

/**
 * The 2025-era roots wiring of one server instance: the roots are requested from
 * the connected client (a server-to-client `roots/list`) at the end of the
 * handshake, again whenever the client sends `notifications/roots/list_changed`,
 * and before a tool call that finds the workspace unbound. Only a 2025-era
 * instance has this connection state; a 2026-07-28 instance never calls it.
 *
 * The binder stays process-level: this attaches one connection to it.
 */
export function attachLegacyRootsTransport(
  server: McpServer,
  binder: RootsWorkspaceBinder,
): void {
  if (!binder.followsClientRoots) return;

  const source: LegacyRootsSource = {
    async fetchRoots(timeoutMs) {
      let clientCaps = server.server.getClientCapabilities();
      if (clientCaps === undefined) {
        // In pipelined stdio streams, notifications/initialized can run one
        // microtask before async _oninitialize stores client capabilities.
        await Promise.resolve();
        clientCaps = server.server.getClientCapabilities();
      }
      if (clientCaps === undefined) {
        return { kind: "not_ready" };
      }
      if (!clientCaps.roots) {
        return { kind: "unsupported" };
      }
      try {
        const response = await server.server.listRoots(undefined, { timeout: timeoutMs });
        return { kind: "roots", roots: response.roots };
      } catch (error) {
        return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
      }
    },
  };
  const detachRootsSource = binder.useLegacyRootsSource(source);

  const previousOnInitialized = server.server.oninitialized;
  server.server.oninitialized = (): void => {
    previousOnInitialized?.();
    // A no-op once the first sync is done (or a workspace is already bound).
    void binder.syncFromClientRoots(false);
  };

  server.server.setNotificationHandler("notifications/roots/list_changed", async () => {
    await binder.syncFromClientRoots(true);
  });

  // A closed connection cannot answer: later syncs must not ask it.
  const previousOnClose = server.server.onclose;
  server.server.onclose = (): void => {
    previousOnClose?.();
    detachRootsSource();
  };
}
