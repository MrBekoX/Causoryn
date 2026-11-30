import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Visible startup refusals of `scripts/plugin-mcp-launcher.mjs`.
 *
 * A host only shows why an MCP server did not start when the server answers
 * its `initialize` request with a JSON-RPC error (Codex 0.172.0: "MCP client
 * for `x` failed to start: … -32000: <message>"); a process that just exits
 * shows "connection closed: initialize response". Not every host sends
 * `initialize` first: Claude Code 2.1.332's default MCP runtime sends
 * `server/discover` before it, so a launcher that exited after its first
 * answer left `initialize` to a dead process ("CONNECTION_CLOSED"). Every
 * refusal of the launcher therefore logs the reason to stderr, answers every
 * JSON-RPC request (any method, numeric or string id; notifications and
 * `id: null` are skipped) with error -32000 "Causoryn could not start:
 * <reason>", and exits 2 once the `initialize` answer is written; it also
 * exits 2 when stdin ends or no `initialize` arrives in time. Nothing else
 * ever reaches stdout.
 */

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LAUNCHER = path.join(PKG_DIR, "scripts", "plugin-mcp-launcher.mjs");
const PACKAGE_VERSION = (JSON.parse(readFileSync(path.join(PKG_DIR, "package.json"), "utf8")) as { version: string })
  .version;

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "startup-error-test", version: "0.0.0" } },
};

/** What Claude Code 2.1.332's default MCP runtime sends before `initialize`. */
const DISCOVER = { jsonrpc: "2.0", id: 0, method: "server/discover", params: {} };

const tempDirs: string[] = [];
/**
 * The launcher names its own paths from `import.meta.url`, which Node resolves
 * with `fs.realpathSync` (macOS: /var -> /private/var; Windows 8.3 names stay
 * as they are), so the expected paths are built from the same real path.
 */
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), `causoryn-startup-error-${prefix}-`)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["CAUSORYN_ASSET_ROOT", "CAUSORYN_EXPECTED_VERSION", "CAUSORYN_CONFIG"]) delete env[key];
  return { ...env, ...extra };
}

/** A copy of the package's launcher and lib modules with a package.json; `dist/` only when `bundle` is given. */
function stagePackage(options: { readonly version?: string; readonly bundle?: string } = {}): string {
  const root = path.join(tempDir("pkg"), "causoryn");
  mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  copyFileSync(LAUNCHER, path.join(root, "scripts", "plugin-mcp-launcher.mjs"));
  for (const lib of readdirSync(path.join(PKG_DIR, "scripts", "lib"))) {
    copyFileSync(path.join(PKG_DIR, "scripts", "lib", lib), path.join(root, "scripts", "lib", lib));
  }
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "causoryn", version: options.version ?? PACKAGE_VERSION, type: "module" }),
  );
  if (options.bundle !== undefined) {
    mkdirSync(path.join(root, "dist"), { recursive: true });
    writeFileSync(path.join(root, "dist", "mcp-server.mjs"), options.bundle);
  }
  return root;
}

interface Refusal {
  readonly status: number | null;
  readonly stdoutLines: readonly string[];
  readonly stderr: string;
}

/** Starts the launcher, writes `input` to stdin and closes it, and collects the result. */
function runWithInput(launcher: string, args: readonly string[], input: string, env = cleanEnv()): Refusal {
  const run = spawnSync(process.execPath, [launcher, ...args], {
    cwd: path.dirname(path.dirname(launcher)),
    env,
    input,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
  return {
    status: run.status,
    stdoutLines: run.stdout.split("\n").filter((line) => line.length > 0),
    stderr: run.stderr,
  };
}

/** `line` must be the JSON-RPC error answering request `id` with `reason`; returns the reason text. */
function expectStartupErrorLine(line: string | undefined, id: number | string, reason: string | RegExp): string {
  const response = JSON.parse(line ?? "") as {
    jsonrpc?: unknown;
    id?: unknown;
    result?: unknown;
    error?: { code?: unknown; message?: unknown; data?: unknown };
  };
  expect(Object.keys(response).sort()).toEqual(["error", "id", "jsonrpc"]);
  expect(response.jsonrpc).toBe("2.0");
  expect(response.id).toBe(id);
  expect(response.result).toBeUndefined();
  expect(response.error?.code).toBe(-32000);
  const message = String(response.error?.message);
  expect(message.startsWith("Causoryn could not start: "), message).toBe(true);
  const detail = message.slice("Causoryn could not start: ".length);
  if (typeof reason === "string") expect(detail).toBe(reason);
  else expect(detail).toMatch(reason);
  return detail;
}

/** stdout must hold exactly one JSON-RPC error per id in `ids`, in order, each with `reason`. */
function expectStartupErrors(run: Refusal, ids: ReadonlyArray<number | string>, reason: string | RegExp): void {
  expect(run.status, run.stderr).toBe(2);
  expect(run.stdoutLines, run.stderr).toHaveLength(ids.length);
  ids.forEach((id, index) => {
    const detail = expectStartupErrorLine(run.stdoutLines[index], id, reason);
    // The same reason is logged on stderr for the host's log.
    expect(run.stderr).toContain(`[causoryn-launcher] ${detail}`);
  });
}

/** The single stdout line must be the JSON-RPC error answering request `id` with `reason`. */
function expectStartupError(run: Refusal, id: number | string, reason: string | RegExp): void {
  expectStartupErrors(run, [id], reason);
}

describe("plugin-mcp-launcher answers the host's first request when it refuses to start", () => {
  it("reports a version mismatch as JSON-RPC error -32000 on initialize and exits 2", () => {
    const run = runWithInput(LAUNCHER, ["--expected-version", "9.9.9", "--allow-cwd"], `${JSON.stringify(INITIALIZE)}\n`);
    expectStartupError(run, 1, `version mismatch: expected 9.9.9, found ${PACKAGE_VERSION}`);
  });

  it("skips notifications, responses and malformed lines and answers the first request with its own id", () => {
    const input = [
      "not json",
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 7, result: {} }),
      JSON.stringify([INITIALIZE]),
      JSON.stringify({ ...INITIALIZE, id: "init-1" }),
      JSON.stringify({ ...INITIALIZE, id: 2 }),
      "",
    ].join("\r\n");
    const run = runWithInput(LAUNCHER, ["--expected-version", "9.9.9"], input);
    expectStartupError(run, "init-1", `version mismatch: expected 9.9.9, found ${PACKAGE_VERSION}`);
  });

  it("answers every request up to initialize (server/discover first, as Claude Code sends it) and nothing after it", () => {
    const input = [
      JSON.stringify(DISCOVER),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } }),
      JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: "probe-1", method: "ping" }),
      JSON.stringify(INITIALIZE),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      "",
    ].join("\n");
    const run = runWithInput(LAUNCHER, ["--expected-version", "9.9.9"], input);
    expectStartupErrors(run, [0, "probe-1", 1], `version mismatch: expected 9.9.9, found ${PACKAGE_VERSION}`);
  });

  it("answers the requests it got and exits 2 when stdin ends before initialize", () => {
    const run = runWithInput(LAUNCHER, ["--expected-version", "9.9.9"], `${JSON.stringify(DISCOVER)}\n`);
    expectStartupErrors(run, [0], `version mismatch: expected 9.9.9, found ${PACKAGE_VERSION}`);
  });

  it(
    "stays up after answering server/discover, so the initialize the host sends next is answered too",
    { timeout: 40_000 },
    async () => {
      const child = spawn(process.execPath, [LAUNCHER, "--expected-version", "9.9.9"], {
        cwd: PKG_DIR,
        env: cleanEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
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
          waiters.shift()?.();
        }
      });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
      const lineCount = (count: number): Promise<void> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`no stdout line ${String(count)}; stderr=${stderr}`)), 20_000);
          const check = (): void => {
            if (lines.length >= count) {
              clearTimeout(timer);
              resolve();
            } else {
              waiters.push(check);
            }
          };
          check();
        });
      try {
        // A host that waits for the server/discover answer before it sends initialize.
        child.stdin.write(`${JSON.stringify(DISCOVER)}\n`);
        await lineCount(1);
        expect(child.exitCode, stderr).toBeNull();
        child.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
        await lineCount(2);
        expect(await exited, stderr).toBe(2);
      } finally {
        child.kill("SIGKILL");
      }
      const reason = `version mismatch: expected 9.9.9, found ${PACKAGE_VERSION}`;
      expect(lines).toHaveLength(2);
      expectStartupErrorLine(lines[0], 0, reason);
      expectStartupErrorLine(lines[1], 1, reason);
      expect(buffer).toBe("");
    },
  );

  it("reports every refusal of the launcher the same way", () => {
    const request = `${JSON.stringify(INITIALIZE)}\n`;
    const launcherIn = (root: string): string => path.join(root, "scripts", "plugin-mcp-launcher.mjs");
    const withBundle = stagePackage({ bundle: "process.exitCode = 0;\n" });
    const withoutBundle = stagePackage();
    const foreignPackage = stagePackage({ bundle: "process.exitCode = 0;\n" });
    writeFileSync(
      path.join(foreignPackage, "package.json"),
      JSON.stringify({ name: "not-causoryn", version: PACKAGE_VERSION }),
    );
    const unreadablePackage = stagePackage({ bundle: "process.exitCode = 0;\n" });
    writeFileSync(path.join(unreadablePackage, "package.json"), "{ not json");
    const failingBundle = stagePackage({ bundle: 'throw new Error("bundle exploded");\n' });
    const cases: ReadonlyArray<readonly [string, string, readonly string[], NodeJS.ProcessEnv, string | RegExp]> = [
      [
        "--expected-version without a value",
        LAUNCHER,
        ["--expected-version"],
        cleanEnv(),
        "--expected-version requires a valid version value",
      ],
      [
        "--expected-version= without a value",
        LAUNCHER,
        ["--expected-version="],
        cleanEnv(),
        "--expected-version does not accept an empty or invalid value",
      ],
      [
        "conflicting version pins",
        LAUNCHER,
        ["--expected-version", PACKAGE_VERSION],
        cleanEnv({ CAUSORYN_EXPECTED_VERSION: "9.9.9" }),
        `conflicting version pins: --expected-version=${PACKAGE_VERSION}, CAUSORYN_EXPECTED_VERSION=9.9.9`,
      ],
      [
        "missing server bundle",
        launcherIn(withoutBundle),
        ["--expected-version", PACKAGE_VERSION],
        cleanEnv(),
        `MCP server bundle not found: ${path.join(withoutBundle, "dist", "mcp-server.mjs")}`,
      ],
      [
        "package.json of another package",
        launcherIn(foreignPackage),
        [],
        cleanEnv(),
        `invalid plugin package.json: ${path.join(foreignPackage, "package.json")}`,
      ],
      [
        "unreadable package.json",
        launcherIn(unreadablePackage),
        [],
        cleanEnv(),
        /^could not read package\.json: .+/,
      ],
      [
        "rejected CAUSORYN_ASSET_ROOT",
        launcherIn(withBundle),
        ["--expected-version", PACKAGE_VERSION],
        cleanEnv({ CAUSORYN_ASSET_ROOT: "relative/assets" }),
        "CAUSORYN_ASSET_ROOT rejected (must be an absolute path): relative/assets",
      ],
      [
        "a server bundle that fails to load",
        launcherIn(failingBundle),
        ["--expected-version", PACKAGE_VERSION],
        cleanEnv(),
        "the MCP server bundle could not be loaded: bundle exploded",
      ],
    ];
    for (const [label, launcher, args, env, reason] of cases) {
      const run = runWithInput(launcher, args, request, env);
      try {
        expectStartupError(run, 1, reason);
      } catch (error) {
        throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });

  it("routes the Node.js version guard through the same answer", () => {
    // Old Node versions cannot be started here; a guard that reports an
    // unsupported version stands in for one.
    const root = stagePackage({ bundle: "process.exitCode = 0;\n" });
    writeFileSync(
      path.join(root, "scripts", "lib", "node-version-guard.mjs"),
      [
        "export function checkSupportedNodeVersion() {",
        '  return { ok: false, message: "Unsupported Node.js version (22.14.0). Causoryn requires Node.js >= 24." };',
        "}",
        "export function assertSupportedNodeVersion() {",
        '  throw new Error("the launcher must not call the exiting guard");',
        "}",
        "",
      ].join("\n"),
    );
    const run = runWithInput(
      path.join(root, "scripts", "plugin-mcp-launcher.mjs"),
      ["--expected-version", PACKAGE_VERSION],
      `${JSON.stringify(INITIALIZE)}\n`,
    );
    expectStartupError(run, 1, "Unsupported Node.js version (22.14.0). Causoryn requires Node.js >= 24.");
  });

  it("exits 2 without writing to stdout when stdin ends before a request", () => {
    const run = runWithInput(LAUNCHER, ["--expected-version", "9.9.9"], "");
    expect(run.status, run.stderr).toBe(2);
    expect(run.stdoutLines).toEqual([]);
    expect(run.stderr).toContain("[causoryn-launcher] version mismatch");
  });

  it("exits 2 without writing to stdout when no request arrives in time", { timeout: 40_000 }, async () => {
    const child = spawn(process.execPath, [LAUNCHER, "--expected-version", "9.9.9"], {
      cwd: PKG_DIR,
      env: cleanEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const started = Date.now();
    // stdin stays open and silent, as from a host that never sends initialize.
    const status = await new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    child.stdin.destroy();
    expect(status, stderr).toBe(2);
    expect(stdout).toBe("");
    expect(Date.now() - started).toBeGreaterThanOrEqual(5_000);
    expect(Date.now() - started).toBeLessThan(30_000);
  });
});

describe("node-version-guard", () => {
  it("reports an unsupported version without exiting, for callers that refuse visibly", async () => {
    const guard = (await import(pathToFileURL(path.join(PKG_DIR, "scripts", "lib", "node-version-guard.mjs")).href)) as {
      checkSupportedNodeVersion: (
        nodeVersion?: string,
        minMajor?: number,
      ) => { readonly ok: boolean; readonly major?: number; readonly message?: string };
    };
    expect(guard.checkSupportedNodeVersion("24.0.0")).toEqual({ ok: true, major: 24 });
    expect(guard.checkSupportedNodeVersion("v26.1.0", 24)).toEqual({ ok: true, major: 26 });
    expect(guard.checkSupportedNodeVersion("22.14.0", 24)).toEqual({
      ok: false,
      message: "Unsupported Node.js version (22.14.0). Causoryn requires Node.js >= 24.",
    });
    expect(guard.checkSupportedNodeVersion("", 24)).toEqual({
      ok: false,
      message: "Unsupported Node.js version (unknown). Causoryn requires Node.js >= 24.",
    });
  });
});
