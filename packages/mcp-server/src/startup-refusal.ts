import { createInterface } from "node:readline";

import { CausorynConfigError } from "./config.js";
import { escapeLogValue } from "./log-escape.js";
import { McpCliUsageError } from "./runtime-cli.js";

/**
 * Visible startup refusals of the MCP server entry (`cli-stdio.ts`).
 *
 * A host shows why an MCP server did not start only when the server answers
 * its requests with a JSON-RPC error; a process that just exits shows a closed
 * connection (Claude Code: `CONNECTION_CLOSED`). A refused start therefore
 * logs its stderr line, then answers every JSON-RPC request (any method,
 * numeric or string id; notifications and `id: null` are skipped) with error
 * -32000 "Causoryn could not start: <reason>" until it has answered
 * `initialize`, and exits 2 once that answer is written. Hosts differ in what
 * they send first: Claude Code's default runtime sends `server/discover`
 * before `initialize`, Codex sends `initialize` first. It also exits 2 when
 * stdin ends (after the answers already written are flushed) or when no
 * `initialize` arrives within the wait. The plugin launcher
 * (`packages/causoryn/scripts/plugin-mcp-launcher.mjs`) keeps its own copy of
 * this protocol because it ships as plain `.mjs`.
 *
 * The reason sent to the host is one short line: control characters are
 * escaped and it is cut at MAX_REASON_LENGTH. Callers build it from texts
 * Causoryn composes itself (`describeStartupError`), never from file contents.
 */

/** JSON-RPC server error code of a refused start (implementation-defined range). */
export const STARTUP_REFUSAL_CODE = -32000;

/** How long a refused start waits for the host's `initialize` request before it exits. */
export const STARTUP_REFUSAL_WAIT_MS = 10_000;

/** Upper bound of the reason text in the JSON-RPC answer. */
const MAX_REASON_LENGTH = 500;

export interface StartupRefusalIo {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  /** Writes the stderr line (default `console.error`). */
  readonly logError?: (line: string) => void;
  /** Ends the process (default `process.exit`). */
  readonly exit?: (code: number) => void;
  readonly waitMs?: number;
}

/**
 * The reason text for a startup error: the message of Causoryn's own usage and
 * configuration errors, which name settings and paths, never file contents.
 * Any other error (a parser that quotes its input, a library error) is
 * described generically; its details stay in the stderr log.
 */
export function describeStartupError(error: unknown): string {
  if (error instanceof McpCliUsageError || error instanceof CausorynConfigError) {
    return error.message;
  }
  return "unexpected error (details are in the server's stderr log)";
}

function oneShortLine(reason: string): string {
  const escaped = escapeLogValue(reason);
  return escaped.length <= MAX_REASON_LENGTH ? escaped : `${escaped.slice(0, MAX_REASON_LENGTH - 1)}…`;
}

/** The id and method of a JSON-RPC request line, or undefined for anything else. */
function requestOf(line: string): { readonly id: string | number; readonly method: string } | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) return undefined;
  const { id, method } = message as { id?: unknown; method?: unknown };
  if (typeof method !== "string") return undefined;
  if (typeof id !== "string" && typeof id !== "number") return undefined;
  return { id, method };
}

/**
 * Refuses the start visibly (see the module comment) and never resolves:
 * writes `stderrLine` to stderr, answers the host's requests with `reason`,
 * then exits 2.
 */
export function refuseStartup(
  stderrLine: string,
  reason: string,
  io: StartupRefusalIo = {},
): Promise<never> {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const exitProcess = io.exit ?? ((code: number): void => process.exit(code));
  const waitMs = io.waitMs ?? STARTUP_REFUSAL_WAIT_MS;
  (io.logError ?? ((line: string): void => console.error(line)))(stderrLine);
  const message = `Causoryn could not start: ${oneShortLine(reason)}`;

  return new Promise<never>(() => {
    let finished = false;
    let exited = false;
    let pendingWrites = 0;
    const lines = createInterface({ input, crlfDelay: Infinity });
    const exit = (): void => {
      if (exited) return;
      exited = true;
      clearTimeout(timer);
      lines.close();
      exitProcess(2);
    };
    const timer = setTimeout(exit, waitMs);
    // No more requests are answered; exit once the answers in flight are written.
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (pendingWrites === 0) exit();
    };
    // A host that already closed stdout cannot read the answers either.
    output.on("error", exit);
    lines.on("line", (line: string) => {
      if (finished) return;
      const request = requestOf(line);
      if (request === undefined) return;
      const response = {
        jsonrpc: "2.0",
        id: request.id,
        error: { code: STARTUP_REFUSAL_CODE, message },
      };
      pendingWrites += 1;
      output.write(`${JSON.stringify(response)}\n`, () => {
        pendingWrites -= 1;
        if (finished && pendingWrites === 0) exit();
      });
      if (request.method === "initialize") finish();
    });
    lines.on("close", finish);
  });
}
