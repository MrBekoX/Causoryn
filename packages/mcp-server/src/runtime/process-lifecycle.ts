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

/** The stdio wire over the process streams (or over the given streams, for tests). */
export function createStdioWire(
  stdin?: Readable,
  stdout?: Writable,
  options: { readonly maxBufferSize?: number } = {},
): StdioServerTransport {
  return new StdioServerTransport(stdin, stdout, options);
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
