/**
 * Test helper: starts a Codex plugin MCP server the way Codex does.
 *
 * - The manifest `cwd` is resolved against the plugin root, and a `command`
 *   that contains a separator is resolved against that cwd, never through
 *   PATH (codex-mcp plugin_config.rs, which 8 finder.rs). On Windows a file
 *   without an extension is tried with each PATHEXT extension; measured on
 *   Codex 0.172.0, the sibling `.cmd` is the one that runs.
 * - Rust runs a `.cmd` / `.bat` file as
 *   `cmd.exe /e:ON /v:OFF /d /c ""<file>" <args>"`; Node refuses to spawn a
 *   batch file directly, so the helper builds that command line itself.
 * - The child environment holds only Codex's default variables, the
 *   manifest's `env_vars` taken from Codex's own environment, and the
 *   manifest's `env` map, applied last (rmcp-client utils.rs).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";

/** Codex's default MCP server variables (rmcp-client utils.rs DEFAULT_ENV_VARS / WINDOWS_CORE_ENV_VARS). */
export const CODEX_DEFAULT_ENV_VARS: readonly string[] =
  process.platform === "win32"
    ? ["PATH", "PATHEXT", "SHELL", "COMSPEC", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "USERNAME", "USERDOMAIN",
       "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA",
       "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "POWERSHELL", "PWSH"]
    : ["HOME", "LOGNAME", "PATH", "SHELL", "USER", "__CF_USER_TEXT_ENCODING", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"];

export interface CodexManifestEntry {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly env_vars?: readonly string[];
}

/** Looks `name` up in `env` the way the platform does (case-insensitively on Windows). */
function lookup(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const found = Object.keys(env).find((key) =>
    process.platform === "win32" ? key.toUpperCase() === name.toUpperCase() : key === name,
  );
  return found === undefined ? undefined : env[found];
}

/** The environment Codex gives the server, built from Codex's own environment `codexProcess`. */
export function codexServerEnv(codexProcess: NodeJS.ProcessEnv, entry: CodexManifestEntry): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...CODEX_DEFAULT_ENV_VARS, ...(entry.env_vars ?? [])]) {
    const value = lookup(codexProcess, name);
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...entry.env };
}

export interface ResolvedCodexCommand {
  /** The server's working directory: the manifest cwd resolved against the plugin root. */
  readonly cwd: string;
  /** The file Codex starts. */
  readonly file: string;
}

/** Resolves the manifest's `cwd` and `command` like Codex; a bare command is refused (Codex would search PATH). */
export function resolveCodexPluginCommand(
  pluginRoot: string,
  entry: CodexManifestEntry,
  env: NodeJS.ProcessEnv,
): ResolvedCodexCommand {
  const cwd = path.resolve(pluginRoot, entry.cwd ?? ".");
  if (!entry.command.includes("/") && !entry.command.includes("\\")) {
    throw new Error(`${entry.command}: a bare command is resolved through PATH, not against the plugin root`);
  }
  const base = path.join(cwd, entry.command);
  const extensions = (lookup(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => ext.length > 0);
  const candidates =
    process.platform === "win32" && path.extname(base) === "" ? extensions.map((ext) => base + ext) : [base];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return { cwd, file: candidate };
  }
  throw new Error(`${entry.command} not found below ${cwd} (tried ${candidates.join(", ")})`);
}

export interface SpawnForm {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

/** How the resolved file is started: batch files through cmd.exe as Rust does, anything else directly. */
export function codexSpawnForm(file: string, args: readonly string[]): SpawnForm {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(file)) {
    const comspec = path.join(process.env["SYSTEMROOT"] ?? "C:\\Windows", "System32", "cmd.exe");
    return {
      command: comspec,
      args: ["/e:ON", "/v:OFF", "/d", "/c", `""${file}" ${args.join(" ")}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: file, args, windowsVerbatimArguments: false };
}

export interface JsonRpcMessage {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

export interface StdioSession {
  /** Sends a request and resolves with its response (rejects after `timeoutMs`). */
  request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<JsonRpcMessage>;
  notify(method: string, params?: Record<string, unknown>): void;
  /** Every stdout line so far: the protocol stream must hold nothing else. */
  readonly stdoutLines: readonly string[];
  stderr(): string;
  /** Closes stdin and waits for the process to exit; resolves with its exit code. */
  close(): Promise<number | null>;
  /** Ends the process at once (after a failed assertion). */
  kill(): void;
}

/**
 * Starts `form` in `cwd` with `env` and speaks newline-delimited JSON-RPC to
 * it. A `roots/list` request from the server is answered with no roots
 * (Codex declares no roots capability, so the server should not ask).
 */
export function openStdioSession(form: SpawnForm, cwd: string, env: NodeJS.ProcessEnv): StdioSession {
  const child = spawn(form.command, [...form.args], {
    cwd,
    env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsVerbatimArguments: form.windowsVerbatimArguments,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const stdoutLines: string[] = [];
  const waiters = new Map<number, (message: JsonRpcMessage) => void>();
  const failures = new Map<number, (error: Error) => void>();
  let exitCode: number | null | undefined;
  const write = (message: Record<string, unknown>): void => {
    if (exitCode === undefined) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const killTree = (): void => {
    // On Windows the child may be cmd.exe; end the node below it too.
    if (process.platform === "win32" && child.pid !== undefined && exitCode === undefined) {
      const taskkill = path.join(process.env["SYSTEMROOT"] ?? "C:\\Windows", "System32", "taskkill.exe");
      spawnSync(taskkill, ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    }
    child.kill("SIGKILL");
  };
  child.stdin.on("error", () => {
    // The process exited; the pending requests fail through "close" below.
  });
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line.length === 0) continue;
      stdoutLines.push(line);
      const message = JSON.parse(line) as JsonRpcMessage;
      if (message.method === "roots/list" && message.id !== undefined) {
        write({ jsonrpc: "2.0", id: message.id, result: { roots: [] } });
        continue;
      }
      if (typeof message.id === "number") waiters.get(message.id)?.(message);
    }
  });
  const exited = new Promise<number | null>((resolve) =>
    child.on("close", (code) => {
      exitCode = code;
      for (const fail of failures.values()) {
        fail(new Error(`the server exited (code ${String(code)}) before answering; stderr=${stderr}`));
      }
      resolve(code);
    }),
  );
  let nextId = 1;
  return {
    request(method, params, timeoutMs = 30_000) {
      const id = nextId;
      nextId += 1;
      return new Promise<JsonRpcMessage>((resolve, reject) => {
        const settle = (): void => {
          clearTimeout(timer);
          waiters.delete(id);
          failures.delete(id);
        };
        const timer = setTimeout(() => {
          settle();
          reject(new Error(`${method} (id ${String(id)}) timed out; stderr=${stderr}`));
        }, timeoutMs);
        waiters.set(id, (message) => {
          settle();
          resolve(message);
        });
        failures.set(id, (error) => {
          settle();
          reject(error);
        });
        if (exitCode !== undefined) {
          failures.get(id)?.(new Error(`the server already exited (code ${String(exitCode)}); stderr=${stderr}`));
          return;
        }
        write({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify(method, params) {
      write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
    },
    stdoutLines,
    stderr: () => stderr,
    async close() {
      if (exitCode === undefined) child.stdin.end();
      const timer = setTimeout(killTree, 15_000);
      const code = await exited;
      clearTimeout(timer);
      return code;
    },
    kill: killTree,
  };
}
