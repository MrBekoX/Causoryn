/**
 * Test helper: resolves an Antigravity plugin MCP server command the way
 * Antigravity does (agy 1.5.16, measured on Windows with a stub plugin that
 * recorded its launch):
 *
 * - `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` are expanded in `args`, `env` and
 *   `cwd`, never in `command`; both are also exported into the server's
 *   environment, spelled with forward slashes (`C:/…`).
 * - A relative `command` that contains a separator is joined to the plugin
 *   root. On Windows a file without an extension is tried with each PATHEXT
 *   extension (Go os/exec), so `scripts/causoryn-plugin` selects the sibling
 *   `scripts/causoryn-plugin.cmd`.
 * - A bare `command` is looked up through PATH from Antigravity's own process
 *   directory (and refused when that reaches a planted executable); the helper
 *   refuses it, the manifests never use one.
 * - Windows starts a `.cmd` / `.bat` file through `cmd.exe /c`. Node refuses to
 *   spawn a batch file directly, so the helper builds the cmd.exe command line
 *   itself (`/d`: the test machine's AutoRun stays out of it).
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";

import type { SpawnForm } from "./codex-plugin-launch.js";

const DOLLAR_BRACE = "$" + "{";

/** The values Antigravity gives PLUGIN_ROOT and PLUGIN_DATA: absolute, with forward slashes. */
export function antigravityPluginVars(pluginRoot: string, pluginData: string): Record<string, string> {
  const forward = (value: string): string => value.split(path.sep).join("/");
  return { PLUGIN_ROOT: forward(pluginRoot), PLUGIN_DATA: forward(pluginData) };
}

/** Expands `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` as Antigravity does in args, env and cwd. */
export function expandAntigravityVars(value: string, vars: Readonly<Record<string, string>>): string {
  let out = value;
  for (const [name, replacement] of Object.entries(vars)) {
    out = out.split(`${DOLLAR_BRACE}${name}}`).join(replacement);
  }
  return out;
}

function lookup(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const found = Object.keys(env).find((key) =>
    process.platform === "win32" ? key.toUpperCase() === name.toUpperCase() : key === name,
  );
  return found === undefined ? undefined : env[found];
}

/** The file Antigravity starts for a manifest `command`. */
export function resolveAntigravityCommand(pluginRoot: string, command: string, env: NodeJS.ProcessEnv): string {
  if (!command.includes("/") && !command.includes("\\")) {
    throw new Error(`${command}: a bare command is looked up through PATH from Antigravity's process directory`);
  }
  if (path.isAbsolute(command) || command.includes(DOLLAR_BRACE)) {
    throw new Error(`${command}: not a command relative to the plugin root`);
  }
  const base = path.join(pluginRoot, command);
  const extensions = (lookup(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => ext.length > 0);
  const candidates =
    process.platform === "win32" && path.extname(base) === "" ? extensions.map((ext) => base + ext) : [base];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`${command} not found below ${pluginRoot} (tried ${candidates.join(", ")})`);
}

/** How the resolved file is started: batch files through cmd.exe, anything else directly. */
export function antigravitySpawnForm(file: string, args: readonly string[]): SpawnForm {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(file)) {
    const comspec = path.join(process.env["SYSTEMROOT"] ?? "C:\\Windows", "System32", "cmd.exe");
    return {
      command: comspec,
      args: ["/d", "/c", `""${file}"${args.map((arg) => ` ${arg}`).join("")}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: file, args, windowsVerbatimArguments: false };
}
