/**
 * Minimal Chrome DevTools Protocol client over the browser's
 * `--remote-debugging-pipe` transport.
 * Reference: https://chromedevtools.github.io/devtools-protocol/
 *
 * The browser reads commands from file descriptor 3 and writes responses and
 * events to file descriptor 4; every message is one JSON document terminated by
 * a NUL byte. Compared with the WebSocket transport this opens no TCP port, and
 * the browser exits by itself when the parent process (or this connection) goes
 * away. Commands are `{ id, method, params, sessionId? }`; the browser answers
 * `{ id, result | error }` and pushes events `{ method, params, sessionId? }`.
 * Every command has a timeout, and closing the pipe rejects everything still
 * pending, so a hung or crashed browser can never hang the test run.
 */
import type { Readable, Writable } from "node:stream";

import { isRecord } from "./test-utils.js";

export type CdpParams = Record<string, unknown>;

export interface CdpEvent {
  readonly method: string;
  readonly params: CdpParams;
  readonly sessionId: string | undefined;
}

interface PendingCommand {
  readonly method: string;
  readonly resolve: (value: CdpParams) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MESSAGE_TERMINATOR = 0;

export class CdpConnection {
  private nextId = 1;
  private closed = false;
  private received: Buffer = Buffer.alloc(0);
  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventHandlers: Array<(event: CdpEvent) => void> = [];

  /**
   * @param fromBrowser the browser's file descriptor 4 (responses and events)
   * @param toBrowser the browser's file descriptor 3 (commands)
   */
  constructor(
    private readonly fromBrowser: Readable,
    private readonly toBrowser: Writable,
  ) {
    fromBrowser.on("data", (chunk: Buffer) => this.receive(chunk));
    fromBrowser.on("close", () => this.failAll(new Error("DevTools pipe closed")));
    fromBrowser.on("error", () => this.failAll(new Error("DevTools pipe error")));
    toBrowser.on("error", () => this.failAll(new Error("DevTools pipe error")));
  }

  onEvent(handler: (event: CdpEvent) => void): void {
    this.eventHandlers.push(handler);
  }

  send(
    method: string,
    params: CdpParams = {},
    sessionId?: string,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<CdpParams> {
    if (this.closed) return Promise.reject(new Error(`DevTools pipe closed before ${method}`));
    const id = this.nextId++;
    return new Promise<CdpParams>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`DevTools command ${method} timed out after ${String(timeoutMs)} ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      const message = JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) });
      this.toBrowser.write(`${message}\0`);
    });
  }

  /** Closing our end of the pipe also makes the browser exit. */
  close(): void {
    this.failAll(new Error("DevTools pipe closed"));
    this.toBrowser.destroy();
    this.fromBrowser.destroy();
  }

  private receive(chunk: Buffer): void {
    this.received = Buffer.concat([this.received, chunk]);
    let end = this.received.indexOf(MESSAGE_TERMINATOR);
    while (end >= 0) {
      const raw = this.received.subarray(0, end).toString("utf8");
      this.received = this.received.subarray(end + 1);
      this.dispatch(raw);
      end = this.received.indexOf(MESSAGE_TERMINATOR);
    }
  }

  private dispatch(raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    const id = message["id"];
    if (typeof id === "number") {
      const entry = this.pending.get(id);
      if (entry === undefined) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      const error = message["error"];
      if (isRecord(error)) {
        entry.reject(new Error(`DevTools ${entry.method} failed: ${JSON.stringify(error)}`));
      } else {
        const result = message["result"];
        entry.resolve(isRecord(result) ? result : {});
      }
      return;
    }
    const method = message["method"];
    if (typeof method !== "string") return;
    const params = message["params"];
    const sessionId = message["sessionId"];
    const event: CdpEvent = {
      method,
      params: isRecord(params) ? params : {},
      sessionId: typeof sessionId === "string" ? sessionId : undefined,
    };
    for (const handler of this.eventHandlers) handler(event);
  }

  private failAll(error: Error): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
