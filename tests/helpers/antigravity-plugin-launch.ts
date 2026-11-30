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
 * - Go starts the resolved file with CreateProcess, and Windows runs a batch
 *   file given to CreateProcess as `%SystemRoot%\system32\cmd.exe /c <command
 *   line>`: a `.cmd` started through CreateProcessW with the command line
 *   `"<path>" causoryn@0.3.2 mcp` recorded `%cmdcmdline%` =
 *   `C:\WINDOWS\system32\cmd.exe /c "<path>" causoryn@0.3.2 mcp` (measured on
 *   Windows 11, 2026-11-30). There is no `/d`, so the user's AutoRun runs
 *   first, and no `/v:OFF`, so delayed expansion follows the registry; cmd.exe
 *   keeps the quotes around the path (its `/c` quote rule 2). Node refuses to
 *   spawn a batch file without a shell, so `antigravitySpawnForm` builds that
 *   same command line for cmd.exe itself (`windowsVerbatimArguments`). A test
 *   machine whose AutoRun writes to stdout fails these tests the way the
 *   plugin fails under Antigravity there.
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

/**
 * How the resolved file is started: a batch file the way CreateProcess starts
 * it (`cmd.exe /c "<path>" <args>`, see the module comment; `delayedExpansion`
 * adds `/v:ON`, which models a user whose registry turns delayed expansion
 * on), anything else directly.
 */
export function antigravitySpawnForm(
  file: string,
  args: readonly string[],
  options: { readonly delayedExpansion?: boolean } = {},
): SpawnForm {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(file)) {
    const comspec = path.join(process.env["SYSTEMROOT"] ?? "C:\\Windows", "System32", "cmd.exe");
    return {
      command: comspec,
      args: [
        ...(options.delayedExpansion === true ? ["/v:ON"] : []),
        "/c",
        `"${file}"${args.map((arg) => ` ${arg}`).join("")}`,
      ],
      windowsVerbatimArguments: true,
    };
  }
  return { command: file, args, windowsVerbatimArguments: false };
}
