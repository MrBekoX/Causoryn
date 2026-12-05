import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

/**
 * The opt-in live watcher must not change the process lifecycle: a host that
 * closes the server's stdin expects the process to exit (the MCP stdio
 * shutdown sequence), with or without `--watch`. A persistent fs.watch handle
 * would keep the event loop alive and leave an orphan process behind.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SRC = path.join(REPO_ROOT, "packages", "mcp-server", "src");
const BARE_ENTRY = path.join(MCP_SRC, "stdio.ts");
const CLI_ENTRY = path.join(MCP_SRC, "cli-stdio.ts");
const LOADER_ENTRY = path.join(REPO_ROOT, "packages", "mcp-server", "test", "loader", "register-strip.mjs");
const READY_MARKER = "causoryn mcp server ready";
const WATCHING_MARKER = "[causoryn-watch] watching started";
const EXIT_WAIT_MS = 20_000;

const SETTINGS_ENV_KEYS = [
  "CAUSORYN_CONFIG",
  "CAUSORYN_TOOL_PROFILE",
  "CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE",
  "CAUSORYN_INDEX_WAIT_MS",
  "CAUSORYN_MAX_CONCURRENT_CALLS",
  "CAUSORYN_MAX_QUEUED_CALLS",
  "CAUSORYN_QUEUE_WAIT_MS",
  "CAUSORYN_CALL_BUDGET_MS",
  "CAUSORYN_WATCH",
] as const;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function makeWorkspace(): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-watch-life-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "a.ts"), "export function alpha(): number {\n  return 1;\n}\n", "utf8");
  return root;
}

function cleanEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SETTINGS_ENV_KEYS) delete env[key];
  return { ...env, ...overrides };
}

interface Outcome {
  readonly exitedAfterEof: boolean;
  readonly exitCode: number | null;
  readonly stderr: string;
}

/**
 * Starts the entry, handshakes, waits until the watcher is watching, closes
 * stdin and reports whether the process exited by itself within the deadline.
 */
function runUntilEof(entry: string, argv: readonly string[], env: NodeJS.ProcessEnv): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(
      process.execPath,
      ["--experimental-transform-types", "--import", pathToFileURL(LOADER_ENTRY).href, entry, ...argv],
      { cwd: REPO_ROOT, env, stdio: ["pipe", "pipe", "pipe"], shell: false },
    );
    let stderr = "";
    let handshakeSent = false;
    let eofSent = false;
    let exited = false;
    let eofTimer: NodeJS.Timeout | undefined;
    const overall = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the server never reported a watching watcher in time; stderr: ${stderr}`));
    }, 90_000);

    const maybeSendHandshake = (): void => {
      if (handshakeSent || !stderr.includes(READY_MARKER)) return;
      handshakeSent = true;
      const frames = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "watch-lifecycle-test", version: "0.0.0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ];
      for (const frame of frames) child.stdin?.write(`${JSON.stringify(frame)}\n`);
    };
    const maybeSendEof = (): void => {
      if (eofSent || !handshakeSent || !stderr.includes(WATCHING_MARKER)) return;
      eofSent = true;
      child.stdin?.end();
      eofTimer = setTimeout(() => {
        if (exited) return;
        child.kill("SIGKILL");
        clearTimeout(overall);
        resolve({ exitedAfterEof: false, exitCode: null, stderr });
      }, EXIT_WAIT_MS);
    };

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      maybeSendHandshake();
      maybeSendEof();
    });
    child.on("error", (error) => {
      clearTimeout(overall);
      reject(error);
    });
    child.on("close", (code) => {
      exited = true;
      clearTimeout(overall);
      if (eofTimer !== undefined) clearTimeout(eofTimer);
      if (!eofSent) {
        reject(new Error(`the server exited (${String(code)}) before its watcher was watching; stderr: ${stderr}`));
        return;
      }
      resolve({ exitedAfterEof: true, exitCode: code, stderr });
    });
  });
}

describe("live watcher process lifecycle", { timeout: 150_000 }, () => {
  it("causoryn mcp --watch exits when the host closes stdin", async () => {
    const root = makeWorkspace();
    const outcome = await runUntilEof(CLI_ENTRY, ["mcp", "--root", root, "--watch"], cleanEnv({}));
    expect(outcome.exitedAfterEof, `still running after stdin EOF; stderr: ${outcome.stderr}`).toBe(true);
    expect(outcome.exitCode).toBe(0);
  });

  it("the bare stdio entry with CAUSORYN_WATCH=1 exits when the host closes stdin", async () => {
    const root = makeWorkspace();
    const outcome = await runUntilEof(
      BARE_ENTRY,
      [],
      cleanEnv({ CAUSORYN_CONFIG: JSON.stringify({ allowRoots: [root], autoIndex: true }), CAUSORYN_WATCH: "1" }),
    );
    expect(outcome.exitedAfterEof, `still running after stdin EOF; stderr: ${outcome.stderr}`).toBe(true);
    expect(outcome.exitCode).toBe(0);
  });
});
