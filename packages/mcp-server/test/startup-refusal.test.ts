import { spawn } from "node:child_process";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { CausorynConfigError } from "../src/config.js";
import { McpCliUsageError } from "../src/runtime-cli.js";
import { describeStartupError, refuseStartup } from "../src/startup-refusal.js";

/**
 * Visible server-level startup refusals (`cli-stdio.ts`, the entry the plugin
 * launcher loads). A host shows why an MCP server did not start only when the
 * server answers its requests with a JSON-RPC error; a process that just
 * exits shows "connection closed" (Claude Code: CONNECTION_CLOSED). Like the
 * plugin launcher, a refused start logs its stderr line, answers every
 * JSON-RPC request (Claude Code sends `server/discover` before `initialize`)
 * with -32000 "Causoryn could not start: <reason>", and exits 2 once the
 * `initialize` answer is written, when stdin ends, or after the timeout.
 */

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.dirname(TEST_DIR);
const STDIO_ENTRY = path.join(PKG_DIR, "src", "cli-stdio.ts");
const LOADER_ENTRY = path.join(TEST_DIR, "loader", "register-strip.mjs");
const PREFIX = "Causoryn could not start: ";

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "refusal-test", version: "0.0.0" } },
};
/** What Claude Code 2.1.332's default MCP runtime sends before `initialize`. */
const DISCOVER = { jsonrpc: "2.0", id: 0, method: "server/discover", params: {} };

interface ErrorAnswer {
  readonly id: unknown;
  readonly reason: string;
}

/** Parses one stdout line that must be exactly a -32000 startup refusal. */
function parseAnswer(line: string): ErrorAnswer {
  const message = JSON.parse(line) as {
    jsonrpc?: unknown;
    id?: unknown;
    error?: { code?: unknown; message?: unknown };
  };
  expect(Object.keys(message).sort(), line).toEqual(["error", "id", "jsonrpc"]);
  expect(message.jsonrpc).toBe("2.0");
  expect(message.error?.code).toBe(-32000);
  const text = String(message.error?.message);
  expect(text.startsWith(PREFIX), text).toBe(true);
  return { id: message.id, reason: text.slice(PREFIX.length) };
}

/* ------------------------------------------------------------------ */
/* The shared helper, driven through in-memory streams                 */
/* ------------------------------------------------------------------ */

interface HelperRun {
  readonly input: PassThrough;
  readonly stdoutLines: () => string[];
  readonly logged: string[];
  readonly exitCode: Promise<number>;
}

function startHelper(reason: string, waitMs = 5_000): HelperRun {
  const input = new PassThrough();
  const output = new PassThrough();
  let stdout = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  const logged: string[] = [];
  let resolveExit: (code: number) => void = () => {};
  const exitCode = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  void refuseStartup("[causoryn] stderr line as today", reason, {
    input,
    output,
    logError: (line) => logged.push(line),
    exit: (code) => resolveExit(code),
    waitMs,
  });
  return {
    input,
    stdoutLines: () => stdout.split("\n").filter((line) => line.length > 0),
    logged,
    exitCode,
  };
}

describe("refuseStartup", () => {
  it("logs the stderr line, answers every request up to initialize, skips notifications and id null, then exits 2", async () => {
    const run = startHelper("configuration error: bad value");
    expect(run.logged).toEqual(["[causoryn] stderr line as today"]);
    run.input.write(
      [
        JSON.stringify(DISCOVER),
        "not json",
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
        JSON.stringify([INITIALIZE]),
        JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: "probe", method: "ping" }),
        JSON.stringify(INITIALIZE),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        "",
      ].join("\r\n"),
    );
    expect(await run.exitCode).toBe(2);
    const answers = run.stdoutLines().map(parseAnswer);
    expect(answers).toEqual([
      { id: 0, reason: "configuration error: bad value" },
      { id: "probe", reason: "configuration error: bad value" },
      { id: 1, reason: "configuration error: bad value" },
    ]);
  });

  it("exits 2 after flushing its answers when stdin ends before initialize", async () => {
    const run = startHelper("startup failed");
    run.input.end(`${JSON.stringify(DISCOVER)}\n`);
    expect(await run.exitCode).toBe(2);
    expect(run.stdoutLines().map(parseAnswer)).toEqual([{ id: 0, reason: "startup failed" }]);
  });

  it("exits 2 without writing anything when no initialize arrives in time", async () => {
    const started = Date.now();
    const run = startHelper("startup failed", 200);
    expect(await run.exitCode).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(run.stdoutLines()).toEqual([]);
    run.input.end();
  });

  it("keeps the answer to one short line: control characters escaped, long reasons cut", async () => {
    const run = startHelper(`bad\nvalue\r${"x".repeat(2_000)}`);
    run.input.write(`${JSON.stringify(INITIALIZE)}\n`);
    expect(await run.exitCode).toBe(2);
    const [answer] = run.stdoutLines().map(parseAnswer);
    expect(answer?.reason.startsWith("bad\\nvalue\\rxxx")).toBe(true);
    expect(answer?.reason).not.toMatch(/[\r\n]/);
    expect(answer?.reason.length).toBeLessThanOrEqual(500);
    expect(answer?.reason.endsWith("…")).toBe(true);
  });
});

describe("describeStartupError", () => {
  it("passes Causoryn's own configuration and usage messages and hides anything else", () => {
    expect(describeStartupError(new McpCliUsageError("Unknown CLI flag: --x"))).toBe("Unknown CLI flag: --x");
    expect(describeStartupError(new CausorynConfigError(["--data-dir must be an absolute path: rel"]))).toBe(
      "invalid Causoryn server configuration: --data-dir must be an absolute path: rel",
    );
    // A foreign error may quote file contents (JSON.parse quotes its input): never passed on.
    const foreign = new SyntaxError('Unexpected token \'s\', "secret-token-123" is not valid JSON');
    expect(describeStartupError(foreign)).not.toContain("secret-token-123");
    expect(describeStartupError("boom")).not.toContain("boom");
  });
});

/* ------------------------------------------------------------------ */
/* The real cli-stdio.ts child process                                 */
/* ------------------------------------------------------------------ */

interface ChildSession {
  send(message: unknown): void;
  /** Resolves once stdout holds at least `count` lines. */
  lines(count: number): Promise<string[]>;
  readonly exited: Promise<number | null>;
  stdoutLines(): string[];
  stderr(): string;
  end(): void;
  kill(): void;
}

function startCliStdio(args: readonly string[], extraEnv: Record<string, string>): ChildSession {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^CAUSORYN_/i.test(key)) delete env[key];
  }
  const child = spawn(
    process.execPath,
    ["--experimental-transform-types", "--import", pathToFileURL(LOADER_ENTRY).href, STDIO_ENTRY, ...args],
    { cwd: PKG_DIR, env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] },
  );
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      lines.push(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
    for (const wake of waiters.splice(0)) wake();
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.on("error", () => {});
  let exitCode: number | null | undefined;
  const exited = new Promise<number | null>((resolve) =>
    child.on("close", (code) => {
      exitCode = code;
      for (const wake of waiters.splice(0)) wake();
      resolve(code);
    }),
  );
  return {
    send: (message) => {
      if (exitCode === undefined) child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    lines: (count) =>
      new Promise<string[]>((resolve, reject) => {
        const fail = (why: string): void =>
          reject(new Error(`${why}: stdout has ${String(lines.length)} of ${String(count)} lines; stderr=${stderr}`));
        const timer = setTimeout(() => fail("timed out"), 60_000);
        const check = (): void => {
          if (lines.length >= count) {
            clearTimeout(timer);
            resolve([...lines]);
          } else if (exitCode !== undefined) {
            clearTimeout(timer);
            fail(`exited with ${String(exitCode)}`);
          } else {
            waiters.push(check);
          }
        };
        check();
      }),
    exited,
    stdoutLines: () => [...lines, ...(buffer.length > 0 ? [buffer] : [])],
    stderr: () => stderr,
    end: () => child.stdin.end(),
    kill: () => child.kill("SIGKILL"),
  };
}

describe("cli-stdio.ts answers the host when it refuses to start", { timeout: 120_000 }, () => {
  it("CAUSORYN_TOOL_PROFILE=bogus: answers server/discover, stays up, answers initialize, exits 2", async () => {
    const session = startCliStdio(["mcp", "--allow-cwd", "--auto-data-dir"], { CAUSORYN_TOOL_PROFILE: "bogus" });
    try {
      session.send(DISCOVER);
      const [first] = await session.lines(1);
      session.send(INITIALIZE);
      const all = await session.lines(2);
      expect(await session.exited, session.stderr()).toBe(2);
      const answers = all.map(parseAnswer);
      expect(answers.map((answer) => answer.id)).toEqual([0, 1]);
      expect(first).toBe(all[0]);
      for (const answer of answers) {
        expect(answer.reason).toMatch(/^configuration error: CAUSORYN_TOOL_PROFILE: Invalid tool profile "bogus"/);
      }
      expect(session.stderr()).toContain("[causoryn] configuration error: CAUSORYN_TOOL_PROFILE:");
      // stdout carried the two answers and nothing else.
      expect(session.stdoutLines()).toEqual(all);
    } finally {
      session.kill();
    }
  });

  it("answers a 2026-07-28 server/discover and request with -32000, then exits 2 after initialize", async () => {
    const envelope = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "refusal-test", version: "0.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const session = startCliStdio(["mcp", "--bogus-flag"], {});
    try {
      session.send({ jsonrpc: "2.0", id: 10, method: "server/discover", params: { _meta: envelope } });
      session.send({ jsonrpc: "2.0", id: 11, method: "tools/list", params: { _meta: envelope } });
      const [discoverLine] = await session.lines(2);
      // The process stays up: an error is the legal "not a 2026-07-28 server" answer, and
      // the 2025 handshake that follows is answered with the same refusal before exit 2.
      session.send(INITIALIZE);
      const all = await session.lines(3);
      expect(await session.exited, session.stderr()).toBe(2);
      const answers = all.map(parseAnswer);
      expect(answers.map((answer) => answer.id)).toEqual([10, 11, 1]);
      expect(discoverLine).toBe(all[0]);
      for (const answer of answers) {
        expect(answer.reason).toBe("CLI argument error: Unknown CLI flag: --bogus-flag");
      }
      expect(session.stdoutLines()).toEqual(all);
    } finally {
      session.kill();
    }
  });

  it("an unknown CLI flag: answers initialize (the Codex order) and exits 2", async () => {
    const session = startCliStdio(["mcp", "--bogus-flag"], {});
    try {
      session.send(INITIALIZE);
      const all = await session.lines(1);
      expect(await session.exited, session.stderr()).toBe(2);
      expect(all.map(parseAnswer)).toEqual([
        { id: 1, reason: "CLI argument error: Unknown CLI flag: --bogus-flag" },
      ]);
      expect(session.stderr()).toContain("[causoryn] CLI argument error: Unknown CLI flag: --bogus-flag");
      expect(session.stdoutLines()).toEqual(all);
    } finally {
      session.kill();
    }
  });

  it("invalid CAUSORYN_CONFIG JSON: the answer does not quote the value", async () => {
    const session = startCliStdio(["mcp"], { CAUSORYN_CONFIG: '{"allowRoots": secret-token-123' });
    try {
      session.send(INITIALIZE);
      const all = await session.lines(1);
      expect(await session.exited, session.stderr()).toBe(2);
      expect(all.map(parseAnswer)).toEqual([{ id: 1, reason: "CAUSORYN_CONFIG is not valid JSON" }]);
      expect(session.stderr()).toContain("[causoryn] CAUSORYN_CONFIG is not valid JSON");
    } finally {
      session.kill();
    }
  });

  it("a workspace that cannot be prepared: answers with the configuration message", async () => {
    const session = startCliStdio(["mcp", "--root", PKG_DIR, "--auto-data-dir", "--data-dir", "relative-data"], {});
    try {
      session.send(DISCOVER);
      session.send(INITIALIZE);
      const all = await session.lines(2);
      expect(await session.exited, session.stderr()).toBe(2);
      const answers = all.map(parseAnswer);
      expect(answers.map((answer) => answer.id)).toEqual([0, 1]);
      for (const answer of answers) {
        expect(answer.reason).toBe(
          "startup failed: invalid Causoryn server configuration: --data-dir must be an absolute path: relative-data",
        );
      }
      expect(session.stderr()).toContain("[causoryn] startup failed:");
    } finally {
      session.kill();
    }
  });

  it("exits 2 without writing to stdout when stdin ends before any request", async () => {
    const session = startCliStdio(["mcp", "--bogus-flag"], {});
    try {
      session.end();
      expect(await session.exited, session.stderr()).toBe(2);
      expect(session.stdoutLines()).toEqual([]);
    } finally {
      session.kill();
    }
  });
});
