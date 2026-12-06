import type { McpServer } from "@modelcontextprotocol/server";

import type { LegacyRootsSource, RootsWorkspaceBinder } from "./roots-binder.js";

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
  binder.useLegacyRootsSource(source);

  const previousOnInitialized = server.server.oninitialized;
  server.server.oninitialized = (): void => {
    previousOnInitialized?.();
    // A no-op once the first sync is done (or a workspace is already bound).
    void binder.syncFromClientRoots(false);
  };

  server.server.setNotificationHandler("notifications/roots/list_changed", async () => {
    await binder.syncFromClientRoots(true);
  });
}
