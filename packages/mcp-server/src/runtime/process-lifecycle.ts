import type { StdioServerHandle } from "@modelcontextprotocol/server/stdio";

import { logLine } from "../log-escape.js";

/**
 * Ties the end of the stdio process to the context, not to a server instance.
 *
 * A connection may be served by several short-lived instances (a discovery
 * probe, then the real connection), and each instance closes on its own, so an
 * instance closing says nothing about the process ending. The context is closed
 * once, when the process ends: stdin reaches its end, SIGINT or SIGTERM arrives,
 * or the handle returned by `serveStdio` is closed.
 */

/** Reports an out-of-band stdio transport error on stderr (stdout carries protocol frames only). */
export function reportStdioError(error: Error): void {
  console.error(logLine`[causoryn] stdio transport error: ${error.message}`);
}

/**
 * Wires the process lifecycle to `closeContext` and returns a handle whose
 * `close()` also closes the context. `closeContext` runs at most once.
 */
export function bindStdioLifecycle(
  handle: StdioServerHandle,
  closeContext: () => void,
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

  process.stdin.once("end", closeContextOnce);
  // A stdin that is destroyed (a broken pipe) closes without ending.
  process.stdin.once("close", closeContextOnce);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void closeHandleAndContext().finally(() => {
        process.exit(0);
      });
    });
  }
  return { close: closeHandleAndContext };
}
