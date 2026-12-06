import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { createTempRoot, spawnStdio } from "../support/era-harness.js";

/**
 * The real stdio entry (`cli-stdio.ts`, started with workspace flags) served
 * through `serveStdio` in both protocol eras: when the deferred index starts,
 * what a discovery probe followed by a 2025 handshake does, and how the process
 * ends (stdin end, signals) without leaving the data root locked.
 */

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC_DIR = path.join(PKG_DIR, "src");
const CLI_ENTRY = path.join(SRC_DIR, "cli-stdio.ts");
const STDIO_ENTRY = path.join(SRC_DIR, "stdio.ts");
const LOADER_ENTRY = path.join(PKG_DIR, "test", "loader", "register-strip.mjs");
const EXEC_ARGV = ["--experimental-transform-types", "--import", pathToFileURL(LOADER_ENTRY).href];

const INDEX_STARTED = /background initial index started|persistent index loaded/;
const MODERN_VERSION = "2026-07-28";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "lifecycle-test", version: "0.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Project {
  readonly root: string;
  readonly dataDir: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/** A small TypeScript project with its own data directory, started with `--root`. */
function createProject(): Project {
  const temp = createTempRoot("causoryn-stdio-lifecycle-");
  cleanups.push(() => temp.cleanup());
  const root = path.join(temp.root, "project");
  const dataDir = path.join(temp.root, "data");
  mkdirSync(path.join(root, "src"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    path.join(root, "src", "alpha.ts"),
    "export function computeAlphaScore(seed: number): number { return seed + 1; }\n",
    "utf8",
  );
  return {
    root,
    dataDir,
    args: ["mcp", "--root", root, "--auto-data-dir", "--data-dir", dataDir],
    env: { CAUSORYN_CONFIG: "", CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE: "", CAUSORYN_TOOL_PROFILE: "" },
  };
}

async function waitUntil(condition: () => boolean, what: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

interface RawSession {
  readonly child: ChildProcessWithoutNullStreams;
  send(message: unknown): void;
  /** The next response with this id (answered or already received). */
  response(id: number): Promise<Record<string, unknown>>;
  stderr(): string;
  stdoutLines(): string[];
  /** Resolves with the exit code and how long the process took from `markEnd()`. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startRaw(project: Project): RawSession {
  const child = spawn(process.execPath, [...EXEC_ARGV, CLI_ENTRY, ...project.args], {
    cwd: PKG_DIR,
    env: { ...process.env, ...project.env },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const lines: string[] = [];
  const responses = new Map<number, Record<string, unknown>>();
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      lines.push(line);
      try {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (typeof message["id"] === "number") responses.set(message["id"], message);
      } catch {
        // A non-JSON line is reported by the stdout-purity assertions, not here.
      }
      newline = buffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.on("error", () => {});
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    send: (message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    response: async (id) => {
      await waitUntil(() => responses.has(id), `the response to request ${String(id)}; stderr: ${stderr}`);
      return responses.get(id) as Record<string, unknown>;
    },
    stderr: () => stderr,
    stdoutLines: () => [...lines, ...(buffer.length > 0 ? [buffer] : [])],
    exited,
  };
}

const LEGACY_INITIALIZE = {
  jsonrpc: "2.0",
  id: 2,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "lifecycle-test", version: "0.0.0" },
  },
};

function modernToolCall(id: number, name: string): unknown {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: {}, _meta: ENVELOPE },
  };
}

function sqliteFilesUnder(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) found.push(...sqliteFilesUnder(full));
    else if (entry.endsWith(".sqlite")) found.push(full);
  }
  return found;
}

/** The data root is free: nothing holds the database, and no write-ahead log was left behind. */
function expectDataRootReleased(dataDir: string): void {
  const databases = sqliteFilesUnder(dataDir);
  expect(databases.length).toBeGreaterThan(0);
  for (const file of databases) {
    expect(existsSync(`${file}-wal`), `${file}-wal left behind`).toBe(false);
    const db = new Database(file);
    try {
      db.pragma("locking_mode = EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE; COMMIT;");
    } finally {
      db.close();
    }
  }
}

describe("deferred index start per protocol era", { timeout: 60_000 }, () => {
  it("starts the deferred index for a 2026-07-28 client that has made no tool call", async () => {
    // The client probes the era on a sibling process, so the session process hears
    // nothing until the first request; `tools/list` is that request (not a tool call).
    const project = createProject();
    const connection = await spawnStdio({
      entry: CLI_ENTRY,
      args: project.args,
      env: project.env,
      era: "pin2026",
      execArgv: EXEC_ARGV,
      cwd: PKG_DIR,
    });
    cleanups.push(() => connection.close());
    await connection.client.listTools();
    await waitUntil(() => INDEX_STARTED.test(connection.stderr()), "the deferred index start", 10_000);
    expect(connection.stderr()).toMatch(INDEX_STARTED);
  });

  it("starts the deferred index for a 2025 client after its handshake, without a tool call", async () => {
    const project = createProject();
    const connection = await spawnStdio({
      entry: CLI_ENTRY,
      args: project.args,
      env: project.env,
      era: "legacy",
      execArgv: EXEC_ARGV,
      cwd: PKG_DIR,
    });
    cleanups.push(() => connection.close());
    await waitUntil(() => INDEX_STARTED.test(connection.stderr()), "the deferred index start", 10_000);
    expect(connection.stderr()).toMatch(INDEX_STARTED);
  });
});

describe("a discovery probe followed by a 2025 handshake on one connection", { timeout: 60_000 }, () => {
  it("serves the tool call: the probe instance closing does not close the context", async () => {
    const project = createProject();
    const session = startRaw(project);
    session.send({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: ENVELOPE } });
    const discovered = await session.response(1);
    expect(discovered["error"]).toBeUndefined();
    expect(JSON.stringify(discovered["result"])).toContain(MODERN_VERSION);
    // The probe instance is a real instance of the factory: the deferred index starts now.
    await waitUntil(() => INDEX_STARTED.test(session.stderr()), "the deferred index start", 10_000);

    session.send(LEGACY_INITIALIZE);
    const initialized = await session.response(2);
    expect(initialized["error"]).toBeUndefined();
    session.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    session.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "causoryn_status", arguments: {} },
    });
    const status = (await session.response(3))["result"] as Record<string, unknown> | undefined;
    expect(status).toBeDefined();
    expect(status?.["isError"]).toBeFalsy();
    const envelope = status?.["structuredContent"] as Record<string, unknown> | undefined;
    expect(envelope?.["status"]).not.toBe("error");
    expect(envelope?.["schemaVersion"]).toBe("2.0");

    // A second call still works: the context is open for the whole connection.
    session.send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "causoryn_index_status", arguments: {} },
    });
    const second = (await session.response(4))["result"] as Record<string, unknown> | undefined;
    expect(second?.["isError"]).toBeFalsy();
    expect(session.stderr()).not.toMatch(/closed|failed to start/i);

    session.child.stdin.end();
    expect((await session.exited).code).toBe(0);
  });
});

describe("the process ends cleanly and releases the data root", { timeout: 90_000 }, () => {
  /**
   * Waits until the first index is published. Ending stdin while the index
   * worker is still loading its modules can trip a Node fatal error that has
   * nothing to do with how the entry ends (a worker terminated mid-load), so
   * the tests end the session once the index is done.
   */
  async function waitForPublishedIndex(session: RawSession, era: "legacy" | "modern"): Promise<void> {
    await waitUntil(() => INDEX_STARTED.test(session.stderr()), "the deferred index start");
    const deadline = Date.now() + 45_000;
    for (let id = 100; Date.now() < deadline; id += 1) {
      session.send(
        era === "modern"
          ? modernToolCall(id, "causoryn_status")
          : { jsonrpc: "2.0", id, method: "tools/call", params: { name: "causoryn_status", arguments: {} } },
      );
      const result = (await session.response(id))["result"] as Record<string, unknown> | undefined;
      const envelope = result?.["structuredContent"] as Record<string, unknown> | undefined;
      if (typeof envelope?.["snapshotId"] === "string") return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`the first index was not published in time; stderr: ${session.stderr()}`);
  }

  it("exits within 5 s of stdin ending after a 2025 session", async () => {
    const project = createProject();
    const session = startRaw(project);
    session.send(LEGACY_INITIALIZE);
    await session.response(2);
    session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await waitForPublishedIndex(session, "legacy");

    const endedAt = Date.now();
    session.child.stdin.end();
    const outcome = await Promise.race([
      session.exited,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
    ]);
    expect(outcome, session.stderr()).not.toBe("timeout");
    expect(Date.now() - endedAt).toBeLessThan(5_500);
    expect(outcome, session.stderr()).toMatchObject({ code: 0 });
    expectDataRootReleased(project.dataDir);
  });

  it("exits within 5 s of stdin ending after a 2026-07-28 session", async () => {
    const project = createProject();
    const session = startRaw(project);
    session.send(modernToolCall(1, "causoryn_status"));
    const answered = (await session.response(1))["result"] as Record<string, unknown> | undefined;
    expect(answered?.["isError"]).toBeFalsy();
    await waitForPublishedIndex(session, "modern");

    const endedAt = Date.now();
    session.child.stdin.end();
    const outcome = await Promise.race([
      session.exited,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
    ]);
    expect(outcome, session.stderr()).not.toBe("timeout");
    expect(Date.now() - endedAt).toBeLessThan(5_500);
    expect(outcome, session.stderr()).toMatchObject({ code: 0 });
    expectDataRootReleased(project.dataDir);
  });

  it.skipIf(process.platform === "win32")("closes the context on SIGTERM, then dies by that signal", async () => {
    const project = createProject();
    const session = startRaw(project);
    session.send(LEGACY_INITIALIZE);
    await session.response(2);
    session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await waitForPublishedIndex(session, "legacy");

    session.child.kill("SIGTERM");
    const outcome = await Promise.race([
      session.exited,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
    ]);
    expect(outcome, session.stderr()).not.toBe("timeout");
    expect(outcome, session.stderr()).toMatchObject({ code: null, signal: "SIGTERM" });
    expectDataRootReleased(project.dataDir);
  });
});

describe("both stdio entries serve through serveStdio with the 2025 era enabled", () => {
  const ENTRIES = [STDIO_ENTRY, CLI_ENTRY];

  function sourceFilesUnder(directory: string): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) found.push(...sourceFilesUnder(full));
      else if (entry.name.endsWith(".ts")) found.push(full);
    }
    return found;
  }

  it.each(ENTRIES.map((entry) => [path.basename(entry), entry] as const))(
    "%s calls serveStdio(factory, { legacy: \"serve\", onerror })",
    (_name, entry) => {
      const source = readFileSync(entry, "utf8");
      expect(source).toMatch(/serveStdio\(\s*[\w.]+(?:\([^()]*\))?\s*,\s*\{[^}]*legacy:\s*"serve"[^}]*onerror\b/s);
      expect(source).not.toMatch(/new\s+StdioServerTransport\(/);
    },
  );

  it("builds the stdio wire in exactly one place, so its close always reaches the context", () => {
    const builders = sourceFilesUnder(SRC_DIR).filter((file) =>
      /new\s+StdioServerTransport\(/.test(readFileSync(file, "utf8")),
    );
    expect(builders.map((file) => path.relative(SRC_DIR, file).split(path.sep).join("/"))).toEqual([
      "runtime/process-lifecycle.ts",
    ]);
    for (const entry of ENTRIES) {
      expect(readFileSync(entry, "utf8")).toMatch(/createStdioWire\(\)[\s\S]*bindStdioLifecycle\([\s\S]*\{ wire \}/);
    }
  });

  it("never rejects the 2025 era anywhere in the server source", () => {
    for (const file of sourceFilesUnder(SRC_DIR)) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/legacy\s*:\s*["'`]reject["'`]/);
    }
  });

  it("no longer closes the context from an instance's onclose", () => {
    const source = readFileSync(CLI_ENTRY, "utf8");
    expect(source).not.toMatch(/server\.server\.onclose/);
  });
});
