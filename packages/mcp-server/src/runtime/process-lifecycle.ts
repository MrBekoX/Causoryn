import { StdioServerTransport, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import type { Readable, Writable } from "node:stream";

import { logLine } from "../log-escape.js";

/**
 * Ties the end of the stdio process to the context, not to a server instance.
 *
 * A connection may be served by several short-lived instances (a discovery
 * probe, then the real connection), and each instance closes on its own, so an
 * instance closing says nothing about the process ending. The context is closed
 * once, when the stdio wire closes (for any reason: stdin reaching its end, a
 * stdout write failure, a line over the read buffer limit), when SIGINT or
 * SIGTERM arrives, or when the handle returned by `serveStdio` is closed.
 */

/** Reports an out-of-band stdio transport error on stderr (stdout carries protocol frames only). */
export function reportStdioError(error: Error): void {
  console.error(logLine`[causoryn] stdio transport error: ${error.message}`);
}

/** The per-request envelope key a 2026-07-28 message carries in `params._meta`. */
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";

/** Options of `createStdioWire`. */
export interface StdioWireOptions {
  readonly maxBufferSize?: number;
  /** Where the one note about a dropped notification goes (stderr by default; stdout carries protocol frames only). */
  readonly logger?: (line: string) => void;
}

interface InboundMessage {
  readonly method?: unknown;
  readonly params?: unknown;
}

function carriesEnvelopeClaim(message: InboundMessage): boolean {
  const params = message.params;
  if (params === null || typeof params !== "object") return false;
  const meta = (params as { readonly _meta?: unknown })._meta;
  return meta !== null && typeof meta === "object" && PROTOCOL_VERSION_META_KEY in meta;
}

/**
 * The stdio wire over the process streams (or over the given streams, for tests).
 *
 * It drops one stray message before `serveStdio` sees it: a
 * `notifications/roots/list_changed` that carries no per-request envelope claim and
 * arrives before any `initialize` request. Some 2026-07-28 clients (Antigravity
 * 1.5.25) send that 2025-era notification on a 2026-07-28 connection. In SDK 2.4.0,
 * `serveStdio` classifies a claim-less message during the opening or probe phase
 * (`classifyOpeningMessage`) as 2025-era, discards the 2026-07-28 instance and pins a
 * 2025-era one, so `subscriptions/listen` fails and the workspace roots are never
 * asked for. A real 2025-era connection always sends `initialize` first, so it is
 * never filtered. If a later SDK stops classifying such a message as 2025-era, this
 * filter does nothing it did not do before.
 */
export function createStdioWire(
  stdin?: Readable,
  stdout?: Writable,
  options: StdioWireOptions = {},
): StdioServerTransport {
  const { logger, ...transportOptions } = options;
  const wire = new StdioServerTransport(stdin, stdout, transportOptions);
  const log = logger ?? ((line: string): void => console.error(line));
  let handler: StdioServerTransport["onmessage"];
  let sawInitialize = false;
  let noted = false;
  Object.defineProperty(wire, "onmessage", {
    configurable: true,
    enumerable: true,
    get: () => handler,
    set: (next: StdioServerTransport["onmessage"]) => {
      handler =
        next === undefined
          ? undefined
          : (message): void => {
              const inbound = message as InboundMessage;
              if (inbound.method === "initialize") sawInitialize = true;
              if (
                !sawInitialize &&
                inbound.method === "notifications/roots/list_changed" &&
                !carriesEnvelopeClaim(inbound)
              ) {
                if (!noted) {
                  noted = true;
                  log(
                    "[causoryn] ignored a notifications/roots/list_changed that arrived before any initialize request on this connection",
                  );
                }
                return;
              }
              next(message);
            };
    },
  });
  return wire;
}

/** Where `bindStdioLifecycle` listens for the end of the process. */
export interface StdioLifecycleOptions {
  /** The wire passed to `serveStdio`; its close, for any reason, closes the context. */
  readonly wire: StdioServerTransport;
  /** The stream whose end or close also closes the context (the process stdin by default). */
  readonly stdin?: Pick<Readable, "once">;
  /** Close the context on SIGINT and SIGTERM, then re-raise the signal (on by default; the tests turn it off). */
  readonly processSignals?: boolean;
}

/**
 * Wires the process lifecycle to `closeContext` and returns a handle whose
 * `close()` also closes the context. `closeContext` runs at most once. Call it
 * right after `serveStdio(factory, { transport: wire })`, which owns the wire's
 * `onclose`: this wraps it, so the wire closing always reaches the context.
 */
export function bindStdioLifecycle(
  handle: StdioServerHandle,
  closeContext: () => void,
  options: StdioLifecycleOptions,
): StdioServerHandle {
  let contextClosed = false;
  const closeContextOnce = (): void => {
    if (contextClosed) return;
    contextClosed = true;
    try {
      closeContext();
    } catch (error) {
      console.error(
        logLine`[causoryn] closing the context failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const closeHandleAndContext = async (): Promise<void> => {
    try {
      await handle.close();
    } catch (error) {
      reportStdioError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      closeContextOnce();
    }
  };

  // The wire's close covers every way the connection can end. After it closes
  // for a reason other than stdin ending, the SDK pauses stdin and removes its
  // own listeners, so the stdin listeners below would never fire.
  const serveStdioOnClose = options.wire.onclose;
  options.wire.onclose = (): void => {
    try {
      serveStdioOnClose?.();
    } finally {
      closeContextOnce();
    }
  };
  const stdin = options.stdin ?? process.stdin;
  stdin.once("end", closeContextOnce);
  // A stdin that is destroyed (a broken pipe) closes without ending.
  stdin.once("close", closeContextOnce);
  if (options.processSignals !== false) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        // Re-raise once closed: the listener is gone, so the parent sees the same signal death as before.
        void closeHandleAndContext().finally(() => {
          process.kill(process.pid, signal);
        });
      });
    }
  }
  return { close: closeHandleAndContext };
}
