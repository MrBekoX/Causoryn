import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  antigravityPluginVars,
  antigravitySpawnForm,
  expandAntigravityVars,
  resolveAntigravityCommand,
} from "./helpers/antigravity-plugin-launch.js";
import {
  codexServerEnv,
  codexSpawnForm,
  openStdioSession,
  resolveCodexPluginCommand,
  type CodexManifestEntry,
} from "./helpers/codex-plugin-launch.js";

/**
 * Regression guard for the host launch manifests (security scan F1, F2, F3,
 * F19, F20): a shipped manifest must never let the analyzed project decide
 * what code starts the Causoryn server.
 *
 * Two mechanisms did that:
 * - a bare `node`/`npx` started with the analyzed project as its working
 *   directory: on Windows the cwd is searched for `node.exe`/`npx.cmd` before
 *   PATH, and a relative entry script resolves against it;
 * - `npx` resolving the server through the project's npm context: the
 *   project's `.npmrc` (registry, script-shell, node-options), a committed
 *   `node_modules/causoryn` and `<project>/node_modules/.bin` on PATH.
 *
 * Every JSON manifest in the repository that declares MCP servers is scanned
 * (not a fixed list), so a new manifest is held to the same rules. The rules:
 * - the spawn `cwd` is pinned to the plugin root (a plugin-root variable); it
 *   never names the project directory;
 * - the command is `node` with an entry script anchored at the plugin root,
 *   or `npx` with `--ignore-scripts` and `--prefix` pinned to a plugin-owned
 *   directory, so npm's project config and local tree are not the project's;
 * - a project-directory variable appears only as the value of the launcher's
 *   `--project-dir` flag (the launcher enters it and `--allow-cwd` applies its
 *   safety check to it; where the `cwd` is pinned, the host has started `node`
 *   in the plugin root).
 *
 * How each host finds `node`:
 * - ZCode: a plugin-root `cwd`, so the bare `node` is never looked up in the
 *   analyzed project.
 * - Antigravity: a plugin-root launcher named relative to the plugin root
 *   (ANTIGRAVITY_PLUGIN_ROOT_LAUNCHERS); a bare `node` or `npx` is looked up
 *   from Antigravity's own process directory and denied outright when that
 *   lookup reaches a planted executable (measured on agy 1.5.16).
 * - Claude Code: no `cwd` field, the server starts in the project (see
 *   HOST_WITHOUT_CWD_FIELD). On Windows Claude Code's own check guards the
 *   bare `node` (measured on 2.1.332); on POSIX an empty, `.` or other
 *   relative PATH entry lets a `node` in the repository run, a documented
 *   residual (derived from the PATH search rules, not measured on POSIX).
 * - Codex: the plugin-root launcher `./scripts/causoryn-plugin`, which enters
 *   the plugin root before `node` is looked up (CODEX_PLUGIN_ROOT_LAUNCHER).
 *
 * The exceptions below are pinned to their exact shape, so none can widen
 * silently. Claude Code and the registry entry are host limitations; the
 * Codex and Antigravity plugin-root launchers are measured forms.
 */

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const DOLLAR_BRACE = "$" + "{";
const token = (name: string): string => `${DOLLAR_BRACE}${name}}`;

/** Variables hosts expand to the installed plugin directory. */
const PLUGIN_ROOT_TOKENS: ReadonlySet<string> = new Set([
  token("PLUGIN_ROOT"),
  token("ZCODE_PLUGIN_ROOT"),
  token("CLAUDE_PLUGIN_ROOT"),
]);

/** Variables hosts expand to a plugin-owned directory outside any workspace. */
const PLUGIN_OWNED_TOKENS: ReadonlySet<string> = new Set([
  ...PLUGIN_ROOT_TOKENS,
  token("PLUGIN_DATA"),
  token("ZCODE_PLUGIN_DATA"),
  token("CLAUDE_PLUGIN_DATA"),
]);

/** Variables that name the project or workspace a host has open. */
const PROJECT_DIR_TOKEN = /\$\{[A-Za-z_]*(?:PROJECT|WORKSPACE|workspace|PWD|CWD|cwd)[A-Za-z_:-]*\}/;

const PACKAGE_RUNNERS: ReadonlySet<string> = new Set([
  "npx",
  "npm",
  "pnpm",
  "pnpx",
  "yarn",
  "bun",
  "bunx",
]);

/** Directories that hold no shipped manifest (build output, tests, local state). */
const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".claude",
  "node_modules",
  "dist",
  "coverage",
  "docs",
  "tests",
  "test",
  "raw",
  "wiki",
  "target",
  "bin",
  "obj",
]);

/** Manifests the scan must find; guards against a walk that silently finds nothing. */
const KNOWN_MANIFESTS: readonly string[] = [
  "mcp.json",
  "mcp_config.json",
  "server.json",
  "integrations/antigravity/causoryn/mcp_config.json",
  "integrations/zcode/causoryn/.zcode-plugin/plugin.json",
  "packages/causoryn/.claude-plugin/plugin.json",
  "packages/causoryn/.codex-plugin/mcp.json",
  "packages/causoryn/.zcode-plugin/plugin.json",
  "packages/causoryn/mcp_config.json",
];

/**
 * Claude Code's MCP server config has no `cwd` field (only `command`, `args`,
 * `env` are documented and substituted: code.claude.com/docs/en/plugins-reference,
 * "Where each variable resolves"), so the host picks the spawn directory: the
 * project. The entry script is anchored at the plugin root and the project is
 * passed with `--project-dir` (Claude Code's project-directory variable). The
 * bare `node` is resolved by the host: on Windows Claude Code rewrites a `node`
 * that the start folder or a relative PATH entry would supply to the copy on
 * an absolute PATH entry, or refuses to start (measured on 2.1.332,
 * undocumented); on POSIX an empty, `.` or other relative PATH entry selects a
 * `node` in the repository (residual, derived, not measured on POSIX;
 * SECURITY.md, docs/hosts/claude-code.md).
 */
const HOST_WITHOUT_CWD_FIELD: Readonly<Record<string, string>> = {
  "packages/causoryn/.claude-plugin/plugin.json": token("CLAUDE_PLUGIN_ROOT"),
};

/**
 * Codex expands no variables in a plugin MCP config, and it resolves a bare
 * `command` such as `node` with `which_in` against Codex's own process cwd:
 * an empty or relative PATH entry then let a `node.cmd` planted in the
 * repository, or in the directory Codex was started from, run instead of
 * Node (measured on Codex 0.172.0). A command that contains a separator is
 * resolved against the manifest `cwd`, which Codex resolves against the
 * plugin root (codex-mcp plugin_config.rs, which 8 finder.rs), never through
 * PATH. This form therefore runs the plugin-root launcher
 * `./scripts/causoryn-plugin` with `"cwd": "."` (on Windows PATHEXT selects
 * the sibling `.cmd`, run through `cmd.exe /d /c`). Why that is safe:
 * - the launcher is found in the installed plugin, not through PATH, and
 *   enters the plugin root before it looks `node` up, so a relative or empty
 *   PATH entry (and cmd.exe's current-directory search) resolves there even
 *   when a host passes another cwd
 *   (packages/causoryn/test/plugin-root-launcher.test.ts);
 * - the server runs in the plugin root without `--allow-cwd`, so its cwd
 *   never becomes the workspace; it binds the project Codex reports in each
 *   tool call's `codex/sandbox-state` metadata (`--bind-codex-sandbox-cwd`);
 * - Codex spawns it into a cleared environment holding its default
 *   variables, `env_vars`, and the manifest `env` map, applied last
 *   (rmcp-client utils.rs, utils/pty child_command.rs). That `env` sets
 *   NoDefaultCurrentDirectoryInExePath, so cmd.exe and libuv in the server
 *   never search the current directory for a command
 *   (learn.microsoft.com NeedCurrentDirectoryForExePathW).
 * The entry is pinned to this exact shape.
 */
const CODEX_PLUGIN_ROOT_LAUNCHER = {
  file: "packages/causoryn/.codex-plugin/mcp.json",
  command: "./scripts/causoryn-plugin",
  cwd: ".",
  launcherArgs: ["--expected-version", "0.6.0", "--auto-data-dir", "--client", "codex", "--bind-codex-sandbox-cwd"],
  env: { NoDefaultCurrentDirectoryInExePath: "1" },
  envVars: ["CODEX_HOME"],
} as const;

/**
 * Antigravity (agy 1.5.16, measured on Windows with a stub plugin) resolves a
 * bare `command` such as `node` or `npx` through PATH from its own process
 * directory: whenever a `node.exe`/`node.cmd` sits there, or a relative PATH
 * entry (`bin`, `.`) reaches one, Go's os/exec refuses the lookup (ErrDot) and
 * the server does not start at all. A relative `command` that contains a
 * separator is joined to the plugin root instead and started with the real
 * `node` in every measured hijack scenario: `bin/launch.cmd`, `bin\launch.cmd`
 * and the extensionless `bin/launch`, which PATHEXT resolves to the sibling
 * `.cmd`. Antigravity does not expand `${PLUGIN_ROOT}` in `command` (only in
 * `args`, `env` and `cwd`) and exports PLUGIN_ROOT and PLUGIN_DATA into the
 * server's environment. Both Antigravity manifests therefore run a launcher
 * named relative to the plugin root, with `cwd` pinned to the plugin root and
 * only constant arguments (the Windows launchers are `.cmd` files, which
 * cmd.exe parses again, so a host-substituted value never goes through them):
 * - the npm package (`packages/causoryn/mcp_config.json`) runs the shared
 *   plugin-root launcher `scripts/causoryn-plugin`, which enters the plugin
 *   root and starts `node scripts/plugin-mcp-launcher.mjs`;
 * - the repository-root plugin (`mcp_config.json`) runs
 *   `scripts/causoryn-antigravity`, which enters the plugin root, reads
 *   PLUGIN_DATA from the environment (refusing a missing, relative or UNC
 *   value) and starts `npx -y --ignore-scripts --prefix <PLUGIN_DATA>` with
 *   the manifest arguments (tests/antigravity-root-launcher.test.ts).
 * The server keeps `--allow-cwd`: its cwd, the plugin root, is refused as a
 * plugin install directory, so the workspace comes from MCP roots/list.
 */
interface PluginRootLauncherForm {
  readonly command: string;
  readonly launcherArgs: readonly string[];
  /** Repository paths of the files the command can select (POSIX script, Windows `.cmd`). */
  readonly launcherFiles: readonly string[];
  /** The package.json whose "files" must ship the launchers, when the plugin is an npm package. */
  readonly shippedBy?: string;
}

const ANTIGRAVITY_PLUGIN_ROOT_LAUNCHERS: Readonly<Record<string, PluginRootLauncherForm>> = {
  "packages/causoryn/mcp_config.json": {
    command: "scripts/causoryn-plugin",
    launcherArgs: ["--expected-version", "0.6.0", "--allow-cwd", "--auto-data-dir", "--client", "antigravity"],
    launcherFiles: ["packages/causoryn/scripts/causoryn-plugin", "packages/causoryn/scripts/causoryn-plugin.cmd"],
    shippedBy: "packages/causoryn/package.json",
  },
  // The repository-root plugin (installed from a clone): the launchers are
  // tracked files of the repository (tests/antigravity-root-launcher.test.ts).
  "mcp_config.json": {
    command: "scripts/causoryn-antigravity",
    launcherArgs: ["causoryn@0.6.0", "mcp", "--allow-cwd", "--auto-data-dir", "--client", "antigravity"],
    launcherFiles: ["scripts/causoryn-antigravity", "scripts/causoryn-antigravity.cmd"],
  },
};

/** Every deviation of an entry from its pinned Antigravity plugin-root launcher form. */
function antigravityLauncherViolations(
  where: string,
  form: PluginRootLauncherForm,
  entry: Record<string, unknown>,
): string[] {
  const violations: string[] = [];
  const command = entry["command"];
  const args = stringArgs(entry);
  if (typeof command !== "string" || !command.includes("/")) {
    violations.push(`${where}: a bare command is looked up through PATH from Antigravity's process directory (${String(command)})`);
  } else if (command.includes(DOLLAR_BRACE) || path.isAbsolute(command) || /^[A-Za-z]:/.test(command)) {
    violations.push(`${where}: Antigravity joins a relative command to the plugin root and expands no variable in it (${command})`);
  }
  if (command !== form.command) {
    violations.push(`${where}: command must be the plugin-root launcher ${form.command}`);
  } else {
    const shipped = form.shippedBy === undefined ? undefined : (readJson(form.shippedBy) as { files?: unknown })["files"];
    for (const file of form.launcherFiles) {
      if (!existsSync(path.join(REPO_ROOT, ...file.split("/")))) {
        violations.push(`${where}: ${file} does not exist`);
      }
      if (form.shippedBy !== undefined) {
        const rel = toPosix(path.relative(path.dirname(path.join(REPO_ROOT, form.shippedBy)), path.join(REPO_ROOT, file)));
        if (!Array.isArray(shipped) || !shipped.includes(rel)) {
          violations.push(`${where}: ${form.shippedBy} "files" does not ship ${rel}`);
        }
      }
    }
  }
  if (entry["cwd"] !== token("PLUGIN_ROOT")) {
    violations.push(`${where}: cwd must be ${token("PLUGIN_ROOT")} (the plugin root), found ${JSON.stringify(entry["cwd"])}`);
  }
  for (const arg of args) {
    if (arg.includes(DOLLAR_BRACE)) {
      violations.push(`${where}: a host-substituted value (${arg}) would be parsed again by the .cmd launcher`);
    }
  }
  if (JSON.stringify(entry["args"]) !== JSON.stringify(form.launcherArgs)) {
    violations.push(`${where}: args do not match the pinned launcher arguments`);
  }
  if (entry["env"] !== undefined) {
    violations.push(`${where}: the launcher form sets no environment variables`);
  }
  return violations;
}

/**
 * The exact bytes of the plugin-root launchers. They decide which `node` (and,
 * for the repository-root Antigravity plugin, which `npx` and npm prefix) the
 * Codex and Antigravity plugins run (each enters the plugin root before
 * anything is looked up), and the Windows ones are parsed by `cmd.exe`, where
 * a small edit (a missing quote, `%*` inside an expression, a host value
 * expanded before it is checked, delayed expansion) changes what runs. A
 * change to any of them must be deliberate and get the same security review
 * as the original: rerun packages/causoryn/test/plugin-root-launcher.test.ts
 * (planted `node` executables, relative / empty / drive-relative PATH entries,
 * special-character install paths) or tests/antigravity-root-launcher.test.ts
 * (planted `npx` / `node`, hostile PLUGIN_DATA values) on Windows and POSIX
 * and check the SECURITY.md, docs/hosts/codex.md and docs/hosts/antigravity.md
 * statements, then update the digest here. The files are stored with LF line
 * endings on every platform (.gitattributes `eol=lf`), so the digest does not
 * depend on the checkout.
 */
const PLUGIN_ROOT_LAUNCHER_SHA256: Readonly<Record<string, string>> = {
  "packages/causoryn/scripts/causoryn-plugin": "9191d3b11c476c31cd5d2d169e76e75abde86bb2d9637918599ef4c5b7bbb51d",
  "packages/causoryn/scripts/causoryn-plugin.cmd": "585bd53d9431956054b2e2affcbf76d53ab2fb7e55d22c5862358e46606708d5",
  "scripts/causoryn-antigravity": "227a7172a1858b6037f8c4dd37fe7b3bd279f0bf26026491e95ed306df26d23b",
  "scripts/causoryn-antigravity.cmd": "22e0a4010c79e1fd9b5ca79d1a22f0e4a85088123906d7c757bf1be194e57a83",
};

/** Every deviation of an entry from the pinned Codex plugin-root launcher form. */
function codexLauncherViolations(where: string, entry: Record<string, unknown>): string[] {
  const violations: string[] = [];
  const command = entry["command"];
  const args = stringArgs(entry);
  if (typeof command !== "string" || !command.includes("/")) {
    violations.push(`${where}: a bare command is resolved through PATH from Codex's own cwd (${String(command)})`);
  }
  if (command !== CODEX_PLUGIN_ROOT_LAUNCHER.command) {
    violations.push(`${where}: command must be the plugin-root launcher ${CODEX_PLUGIN_ROOT_LAUNCHER.command}`);
  } else {
    const packageFiles = (readJson("packages/causoryn/package.json") as { files?: unknown })["files"];
    for (const variant of ["scripts/causoryn-plugin", "scripts/causoryn-plugin.cmd"]) {
      if (!existsSync(path.join(REPO_ROOT, "packages", "causoryn", ...variant.split("/")))) {
        violations.push(`${where}: packages/causoryn/${variant} does not exist`);
      }
      if (!Array.isArray(packageFiles) || !packageFiles.includes(variant)) {
        violations.push(`${where}: packages/causoryn/package.json "files" does not ship ${variant}`);
      }
    }
  }
  if (entry["cwd"] !== CODEX_PLUGIN_ROOT_LAUNCHER.cwd) {
    violations.push(`${where}: cwd must be "." (the plugin root), found ${JSON.stringify(entry["cwd"])}`);
  }
  if (args.includes("--allow-cwd")) {
    violations.push(`${where}: --allow-cwd would take the workspace from the server's cwd (the plugin root)`);
  }
  if (!args.includes("--bind-codex-sandbox-cwd")) {
    violations.push(`${where}: the project must come from the tool-call sandbox state (--bind-codex-sandbox-cwd)`);
  }
  if (JSON.stringify(args) !== JSON.stringify(CODEX_PLUGIN_ROOT_LAUNCHER.launcherArgs)) {
    violations.push(`${where}: args do not match the pinned launcher arguments`);
  }
  if (JSON.stringify(entry["env_vars"]) !== JSON.stringify(CODEX_PLUGIN_ROOT_LAUNCHER.envVars)) {
    violations.push(`${where}: env_vars must be exactly ["CODEX_HOME"]`);
  }
  if (JSON.stringify(entry["env"]) !== JSON.stringify(CODEX_PLUGIN_ROOT_LAUNCHER.env)) {
    violations.push(`${where}: env must be exactly {"NoDefaultCurrentDirectoryInExePath":"1"}`);
  }
  return violations;
}

function codexEntry(): Record<string, unknown> {
  const servers = (readJson(CODEX_PLUGIN_ROOT_LAUNCHER.file) as Record<string, Record<string, unknown>>)[
    "mcpServers"
  ];
  const entry = servers?.["causoryn"];
  if (!isRecord(entry)) throw new Error("no causoryn server in the Codex manifest");
  return entry;
}

function codexEntryWithout(key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(codexEntry()).filter(([name]) => name !== key));
}

function manifestEntry(file: string): Record<string, unknown> {
  const servers = (readJson(file) as Record<string, Record<string, unknown>>)["mcpServers"];
  const entry = servers?.["causoryn"];
  if (!isRecord(entry)) throw new Error(`no causoryn server in ${file}`);
  return entry;
}

function manifestEntryWithout(file: string, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(manifestEntry(file)).filter(([name]) => name !== key));
}

/**
 * The MCP Registry `server.json` has no working-directory or plugin-root field
 * and must use `npx` for an npm package, and the server binds MCP roots only
 * when `--allow-cwd` is set. npm's prefix is pinned to the user's home
 * directory (`--prefix=~/`, expanded by npm itself), so the project's
 * `.npmrc` and `node_modules` are not read (F20,
 * tests/registry-npx-context.test.ts); npx still runs in the client's working
 * directory. This exact argument list is a documented residual.
 */
const REGISTRY_RESIDUAL = {
  file: "server.json",
  runtimeArguments: [
    { type: "positional", value: "--ignore-scripts" },
    { type: "positional", value: "--prefix=~/" },
  ],
  packageArguments: [
    { type: "positional", value: "mcp" },
    { type: "positional", value: "--allow-cwd" },
    { type: "positional", value: "--auto-data-dir" },
  ],
} as const;

interface ServerEntry {
  readonly file: string;
  readonly name: string;
  readonly entry: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

function listJsonFiles(dir: string, out: string[]): void {
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, dirent.name);
    if (dirent.isDirectory()) {
      if (SKIPPED_DIRS.has(dirent.name)) continue;
      // Build-staged copies of the bundle (gitignored) are not manifests.
      if (toPosix(path.relative(REPO_ROOT, full)) === "integrations/antigravity/causoryn/scripts") {
        continue;
      }
      listJsonFiles(full, out);
    } else if (dirent.isFile() && dirent.name.endsWith(".json")) {
      out.push(full);
    }
  }
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, file), "utf8")) as unknown;
}

/** Repo-relative path of every JSON file that declares MCP servers or registry packages. */
function discoverManifests(): string[] {
  const files: string[] = [];
  listJsonFiles(REPO_ROOT, files);
  const manifests: string[] = [];
  for (const full of files) {
    const rel = toPosix(path.relative(REPO_ROOT, full));
    let parsed: unknown;
    try {
      parsed = readJson(rel);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (isRecord(parsed["mcpServers"]) || Array.isArray(parsed["packages"])) {
      manifests.push(rel);
    }
  }
  return manifests.sort();
}

function serverEntriesOf(file: string): ServerEntry[] {
  const parsed = readJson(file);
  if (!isRecord(parsed) || !isRecord(parsed["mcpServers"])) return [];
  const entries: ServerEntry[] = [];
  for (const [name, entry] of Object.entries(parsed["mcpServers"])) {
    if (isRecord(entry)) entries.push({ file, name, entry });
  }
  return entries;
}

function stringArgs(entry: Record<string, unknown>): string[] {
  const args = entry["args"];
  return Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === "string") : [];
}

function isPluginRootCwd(cwd: unknown): boolean {
  return typeof cwd === "string" && PLUGIN_ROOT_TOKENS.has(cwd);
}

/** A relative entry script resolves against the spawn cwd, so only a plugin-root variable anchors it. */
function anchoredEntryScript(script: string | undefined): boolean {
  if (script === undefined) return false;
  for (const rootToken of PLUGIN_ROOT_TOKENS) {
    if (script.startsWith(`${rootToken}/`)) return true;
  }
  return false;
}

/** npm options given to npx before the package spec. */
function npxOptions(args: readonly string[]): string[] {
  const options: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (!arg.startsWith("-")) break;
    options.push(arg);
    if (arg === "--prefix" || arg === "--package") {
      const value = args[i + 1];
      if (value !== undefined) options.push(value);
      i += 1;
    }
  }
  return options;
}

/** Every rule violation of one stdio server entry, as readable strings. */
function launchViolations(server: ServerEntry): string[] {
  const { file, name, entry } = server;
  const where = `${file}#mcpServers.${name}`;
  const violations: string[] = [];
  const command = entry["command"];
  if (typeof command !== "string") return violations;
  const args = stringArgs(entry);
  const cwd = entry["cwd"];
  const hostWithoutCwd = HOST_WITHOUT_CWD_FIELD[file];

  if (typeof cwd === "string" && PROJECT_DIR_TOKEN.test(cwd)) {
    violations.push(`${where}: cwd names the project directory (${cwd})`);
  }
  for (const arg of args) {
    if (PROJECT_DIR_TOKEN.test(arg) && file === CODEX_PLUGIN_ROOT_LAUNCHER.file) {
      violations.push(`${where}: project directory variable in the Codex launcher arguments (${arg})`);
    }
  }
  if (file === CODEX_PLUGIN_ROOT_LAUNCHER.file) {
    return [...violations, ...codexLauncherViolations(where, entry)];
  }
  const antigravityLauncher = ANTIGRAVITY_PLUGIN_ROOT_LAUNCHERS[file];
  if (antigravityLauncher !== undefined) {
    return [...violations, ...antigravityLauncherViolations(where, antigravityLauncher, entry)];
  }
  if (hostWithoutCwd === undefined) {
    if (!isPluginRootCwd(cwd)) {
      violations.push(`${where}: cwd must be pinned to the plugin root, found ${JSON.stringify(cwd)}`);
    }
  } else if (cwd !== undefined) {
    violations.push(`${where}: this host has no cwd field; remove it or drop the exception`);
  }

  if (command === "node") {
    const script = args[0];
    if (hostWithoutCwd !== undefined) {
      if (script === undefined || !script.startsWith(`${hostWithoutCwd}/`)) {
        violations.push(`${where}: entry script must start with ${hostWithoutCwd}/`);
      }
    } else if (!anchoredEntryScript(script)) {
      violations.push(`${where}: entry script is not anchored at the plugin root (${String(script)})`);
    }
  } else if (command === "npx") {
    const options = npxOptions(args);
    if (!options.includes("--ignore-scripts")) {
      violations.push(`${where}: npx must pass --ignore-scripts`);
    }
    const prefixIdx = options.indexOf("--prefix");
    const prefix = prefixIdx >= 0 ? options[prefixIdx + 1] : undefined;
    if (prefix === undefined || !PLUGIN_OWNED_TOKENS.has(prefix)) {
      violations.push(
        `${where}: npx must pin --prefix to a plugin-owned directory, found ${JSON.stringify(prefix)}`,
      );
    }
  } else if (PACKAGE_RUNNERS.has(command)) {
    violations.push(`${where}: package runner "${command}" is not allowed`);
  } else {
    violations.push(`${where}: command must be "node" or "npx", found "${command}"`);
  }

  args.forEach((arg, index) => {
    if (!PROJECT_DIR_TOKEN.test(arg)) return;
    const viaLauncher =
      args[index - 1] === "--project-dir" &&
      command === "node" &&
      (args[0] ?? "").endsWith("/scripts/plugin-mcp-launcher.mjs");
    if (!viaLauncher) {
      violations.push(`${where}: project directory variable outside --project-dir (${arg})`);
    }
  });
  return violations;
}

/** Unsafe variants of an Antigravity plugin-root launcher entry, each of which the scan must reject. */
function antigravityRejectedForms(file: string): Array<[string, ServerEntry]> {
  const entry = manifestEntry(file);
  const command = String(entry["command"]);
  const args = stringArgs(entry);
  const variant = (label: string, changed: Record<string, unknown>): [string, ServerEntry] => [
    `Antigravity (${file}): ${label}`,
    { file, name: "causoryn", entry: changed },
  ];
  return [
    variant("bare node, looked up from Antigravity's process directory", { ...entry, command: "node" }),
    variant("bare npx, looked up from Antigravity's process directory", { ...entry, command: "npx" }),
    variant("the launcher named without a separator", { ...entry, command: command.split("/").pop() }),
    variant("the launcher through the plugin-root variable, which Antigravity leaves unexpanded in command", {
      ...entry,
      command: `${token("PLUGIN_ROOT")}/${command}`,
    }),
    variant("an absolute launcher path", { ...entry, command: `C:/plugins/causoryn/${command}` }),
    variant("a launcher outside the plugin root", { ...entry, command: `../${command}` }),
    variant("no cwd", manifestEntryWithout(file, "cwd")),
    variant("a cwd other than the plugin root", { ...entry, cwd: token("PLUGIN_DATA") }),
    variant("a relative cwd", { ...entry, cwd: "." }),
    variant("a host-substituted value in the arguments, parsed again by the .cmd launcher", {
      ...entry,
      args: [...args, "--data-dir", token("PLUGIN_DATA")],
    }),
    variant("other arguments", { ...entry, args: args.filter((arg) => arg !== "--allow-cwd") }),
    variant("environment variables", { ...entry, env: { NODE_OPTIONS: "--require x" } }),
  ];
}

describe("host launch manifests never start the server from the analyzed project", () => {
  const manifests = discoverManifests();

  it("scans every shipped manifest, including all known host manifests", () => {
    for (const known of KNOWN_MANIFESTS) {
      expect(manifests, `scan missed ${known}`).toContain(known);
    }
  });

  it("pins every stdio server to the plugin root and keeps npm out of the project context", () => {
    const servers = manifests.flatMap(serverEntriesOf);
    // At least one server per known MCP manifest (server.json declares packages instead).
    const knownServerManifests = KNOWN_MANIFESTS.filter((file) => {
      const parsed = readJson(file);
      return isRecord(parsed) && isRecord(parsed["mcpServers"]);
    });
    expect(knownServerManifests).toHaveLength(KNOWN_MANIFESTS.length - 1);
    expect(servers.length).toBeGreaterThanOrEqual(knownServerManifests.length);
    const violations = servers.flatMap(launchViolations);
    expect(violations).toEqual([]);
  });

  it("pins the bytes of the plugin-root launchers: a change must be deliberate and re-reviewed", () => {
    for (const [file, digest] of Object.entries(PLUGIN_ROOT_LAUNCHER_SHA256)) {
      const actual = createHash("sha256").update(readFileSync(path.join(REPO_ROOT, ...file.split("/")))).digest("hex");
      expect(
        actual,
        `${file} changed: review it again as described at PLUGIN_ROOT_LAUNCHER_SHA256 before updating the digest`,
      ).toBe(digest);
    }
    // Every launcher the Codex and Antigravity manifests can select is pinned.
    const selectable = new Set<string>(
      ["scripts/causoryn-plugin", "scripts/causoryn-plugin.cmd"].map((variant) => `packages/causoryn/${variant}`),
    );
    for (const form of Object.values(ANTIGRAVITY_PLUGIN_ROOT_LAUNCHERS)) {
      for (const file of form.launcherFiles) selectable.add(file);
    }
    expect(Object.keys(PLUGIN_ROOT_LAUNCHER_SHA256).sort()).toEqual([...selectable].sort());
  });

  it("uses --allow-cwd with npx only where the npm context is pinned or as the documented registry residual", () => {
    const offenders: string[] = [];
    for (const server of manifests.flatMap(serverEntriesOf)) {
      const args = stringArgs(server.entry);
      if (server.entry["command"] === "npx" && args.includes("--allow-cwd")) {
        const options = npxOptions(args);
        const prefix = options[options.indexOf("--prefix") + 1];
        const pinned =
          isPluginRootCwd(server.entry["cwd"]) &&
          options.includes("--prefix") &&
          prefix !== undefined &&
          PLUGIN_OWNED_TOKENS.has(prefix);
        if (!pinned) offenders.push(`${server.file}#mcpServers.${server.name}`);
      }
    }
    expect(offenders).toEqual([]);

    for (const file of manifests) {
      const parsed = readJson(file);
      if (!isRecord(parsed) || !Array.isArray(parsed["packages"])) continue;
      for (const pkg of parsed["packages"] as unknown[]) {
        if (!isRecord(pkg) || pkg["runtimeHint"] !== "npx") continue;
        const values = (Array.isArray(pkg["packageArguments"]) ? pkg["packageArguments"] : [])
          .filter(isRecord)
          .map((arg) => arg["value"] ?? arg["name"]);
        if (!values.includes("--allow-cwd")) continue;
        expect(file).toBe(REGISTRY_RESIDUAL.file);
        expect(pkg["runtimeArguments"]).toEqual(REGISTRY_RESIDUAL.runtimeArguments);
        expect(pkg["packageArguments"]).toEqual(REGISTRY_RESIDUAL.packageArguments);
      }
    }
  });

  it("rejects the unsafe launch forms the scan was written for", () => {
    const pkg = "causoryn@0.6.0";
    const cases: ReadonlyArray<[string, ServerEntry]> = [
      [
        "bare npx in the host cwd",
        {
          file: "packages/causoryn/.codex-plugin/mcp.json",
          name: "causoryn",
          entry: { command: "npx", args: ["-y", "--ignore-scripts", "--package", pkg, "causoryn", "mcp", "--allow-cwd"] },
        },
      ],
      [
        "node with the project as cwd",
        {
          file: "packages/causoryn/.zcode-plugin/plugin.json",
          name: "causoryn",
          entry: {
            command: "node",
            args: [`${token("ZCODE_PLUGIN_ROOT")}/scripts/plugin-mcp-launcher.mjs`, "--allow-cwd"],
            cwd: token("ZCODE_PROJECT_DIR"),
          },
        },
      ],
      [
        "npx with a pinned cwd but the project's npm prefix",
        {
          file: "mcp_config.json",
          name: "causoryn",
          entry: { command: "npx", args: ["-y", "--ignore-scripts", pkg, "mcp"], cwd: token("PLUGIN_ROOT") },
        },
      ],
      [
        "relative entry script with a relative cwd",
        {
          file: "mcp_config.json",
          name: "causoryn",
          entry: { command: "node", args: ["./scripts/plugin-mcp-launcher.mjs"], cwd: "." },
        },
      ],
      [
        "Codex: bare node with a relative launcher script, which Codex resolves through PATH from its own cwd",
        {
          file: CODEX_PLUGIN_ROOT_LAUNCHER.file,
          name: "causoryn",
          entry: {
            ...codexEntry(),
            command: "node",
            args: ["./scripts/plugin-mcp-launcher.mjs", ...CODEX_PLUGIN_ROOT_LAUNCHER.launcherArgs],
          },
        },
      ],
      [
        "Codex: the earlier bare-node inline bootstrap",
        {
          file: CODEX_PLUGIN_ROOT_LAUNCHER.file,
          name: "causoryn",
          entry: {
            ...codexEntryWithout("cwd"),
            command: "node",
            args: ["--eval", "import('./scripts/plugin-mcp-launcher.mjs')", "--", ...CODEX_PLUGIN_ROOT_LAUNCHER.launcherArgs],
          },
        },
      ],
      [
        "Codex: the launcher named without a separator",
        { file: CODEX_PLUGIN_ROOT_LAUNCHER.file, name: "causoryn", entry: { ...codexEntry(), command: "causoryn-plugin" } },
      ],
      [
        "Codex: a launcher outside the plugin's scripts",
        {
          file: CODEX_PLUGIN_ROOT_LAUNCHER.file,
          name: "causoryn",
          entry: { ...codexEntry(), command: "../scripts/causoryn-plugin" },
        },
      ],
      [
        "Codex: a launcher the package does not ship",
        {
          file: CODEX_PLUGIN_ROOT_LAUNCHER.file,
          name: "causoryn",
          entry: { ...codexEntry(), command: "./scripts/causoryn-plugin-x" },
        },
      ],
      [
        "Codex: launcher without cwd, which Codex then resolves in the session directory",
        { file: CODEX_PLUGIN_ROOT_LAUNCHER.file, name: "causoryn", entry: codexEntryWithout("cwd") },
      ],
      [
        "Codex: launcher with a cwd other than the plugin root",
        { file: CODEX_PLUGIN_ROOT_LAUNCHER.file, name: "causoryn", entry: { ...codexEntry(), cwd: "./scripts" } },
      ],
      [
        "Codex: launcher taking the workspace from its cwd",
        {
          file: CODEX_PLUGIN_ROOT_LAUNCHER.file,
          name: "causoryn",
          entry: { ...codexEntry(), args: [...CODEX_PLUGIN_ROOT_LAUNCHER.launcherArgs, "--allow-cwd"] },
        },
      ],
      [
        "Codex: launcher without the sandbox-state binding",
        {
          file: CODEX_PLUGIN_ROOT_LAUNCHER.file,
          name: "causoryn",
          entry: {
            ...codexEntry(),
            args: CODEX_PLUGIN_ROOT_LAUNCHER.launcherArgs.filter((arg) => arg !== "--bind-codex-sandbox-cwd"),
          },
        },
      ],
      [
        "Codex: launcher form without the cwd-search guard",
        { file: CODEX_PLUGIN_ROOT_LAUNCHER.file, name: "causoryn", entry: codexEntryWithout("env") },
      ],
      [
        "Codex: launcher form setting more variables",
        {
          file: CODEX_PLUGIN_ROOT_LAUNCHER.file,
          name: "causoryn",
          entry: { ...codexEntry(), env: { NoDefaultCurrentDirectoryInExePath: "1", NODE_OPTIONS: "--require x" } },
        },
      ],
      [
        "Codex: launcher form forwarding more variables",
        {
          file: CODEX_PLUGIN_ROOT_LAUNCHER.file,
          name: "causoryn",
          entry: { ...codexEntry(), env_vars: ["CODEX_HOME", "NODE_OPTIONS"] },
        },
      ],
      ...antigravityRejectedForms("packages/causoryn/mcp_config.json"),
      ...antigravityRejectedForms("mcp_config.json"),
      [
        "Antigravity root: the earlier bare npx with the prefix in a host-substituted argument",
        {
          file: "mcp_config.json",
          name: "causoryn",
          entry: {
            command: "npx",
            args: ["-y", "--ignore-scripts", "--prefix", token("PLUGIN_DATA"), "causoryn@0.6.0", "mcp", "--allow-cwd", "--auto-data-dir", "--client", "antigravity"],
            cwd: token("PLUGIN_ROOT"),
          },
        },
      ],
      [
        "Antigravity root: the launcher given npm options as well",
        {
          file: "mcp_config.json",
          name: "causoryn",
          entry: { ...manifestEntry("mcp_config.json"), args: ["--prefix", "/tmp/x", ...stringArgs(manifestEntry("mcp_config.json"))] },
        },
      ],
      [
        "Antigravity package: the earlier bare node with a plugin-root entry script",
        {
          file: "packages/causoryn/mcp_config.json",
          name: "causoryn",
          entry: {
            command: "node",
            args: [`${token("PLUGIN_ROOT")}/scripts/plugin-mcp-launcher.mjs`, "--expected-version", "0.6.0", "--allow-cwd", "--auto-data-dir", "--client", "antigravity"],
            cwd: token("PLUGIN_ROOT"),
          },
        },
      ],
      [
        "Antigravity package: a launcher the package does not ship",
        {
          file: "packages/causoryn/mcp_config.json",
          name: "causoryn",
          entry: { ...manifestEntry("packages/causoryn/mcp_config.json"), command: "scripts/causoryn-plugin-x" },
        },
      ],
      [
        "project variable passed as --root",
        {
          file: "packages/causoryn/.zcode-plugin/plugin.json",
          name: "causoryn",
          entry: {
            command: "node",
            args: [`${token("ZCODE_PLUGIN_ROOT")}/scripts/plugin-mcp-launcher.mjs`, "--root", token("ZCODE_PROJECT_DIR")],
            cwd: token("ZCODE_PLUGIN_ROOT"),
          },
        },
      ],
    ];
    for (const [label, server] of cases) {
      expect(launchViolations(server), label).not.toEqual([]);
    }
  });
});

/* ------------------------------------------------------------------ */
/* End to end: start the staged package exactly as each manifest says  */
/* ------------------------------------------------------------------ */

const PKG_DIR = path.join(REPO_ROOT, "packages", "causoryn");
const STAGED_PACKAGE_PRESENT =
  existsSync(path.join(PKG_DIR, "dist", "mcp-server.mjs")) &&
  existsSync(path.join(PKG_DIR, "dist", "bundle-manifest.json"));

interface LaunchResult {
  readonly authorized: boolean | undefined;
  readonly stderr: string;
}

/** Host substitution of `${NAME}` tokens; unknown tokens stay literal, as hosts leave them. */
function expandTokens(value: string, vars: Readonly<Record<string, string>>): string {
  let out = value;
  for (const [name, replacement] of Object.entries(vars)) {
    out = out.split(token(name)).join(replacement);
  }
  return out;
}

/** Same directory regardless of spelling (8.3 short names, junctions, case on win32). */
function samePath(left: string, right: string): boolean {
  const a = realpathSync.native(left);
  const b = realpathSync.native(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The root the server logged for `phrase`, e.g. "authorized workspace via --allow-cwd". */
function loggedRoot(stderr: string, phrase: string): string | undefined {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return new RegExp(`\\[causoryn\\] ${escaped}: (.+?) \\(workspaceId=`).exec(stderr)?.[1];
}

function expectLoggedRoot(stderr: string, phrase: string, expected: string): void {
  const logged = loggedRoot(stderr, phrase);
  expect(logged, `no "${phrase}" line in stderr: ${stderr}`).toBeDefined();
  expect(samePath(logged ?? "", expected), `${logged ?? ""} is not ${expected}`).toBe(true);
}

function manifestServer(file: string): Record<string, unknown> {
  const servers = (readJson(file) as Record<string, Record<string, unknown>>)["mcpServers"];
  const server = servers?.["causoryn"];
  if (!isRecord(server)) throw new Error(`${file}: no causoryn server`);
  return server;
}

/**
 * Spawns the server the way a host would, runs initialize + causoryn_status
 * and answers MCP roots/list with `clientRoots` when that capability is
 * declared. Returns whether a workspace root was authorized, plus stderr.
 */
async function launchAndReadStatus(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  clientRoots: readonly string[] | undefined,
  windowsVerbatimArguments = false,
): Promise<LaunchResult> {
  const child = spawn(command, [...args], {
    cwd,
    env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsVerbatimArguments,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const waiters = new Map<number, (message: Record<string, unknown>) => void>();
  const send = (message: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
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
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message["method"] === "roots/list" && message["id"] !== undefined) {
        send({
          jsonrpc: "2.0",
          id: message["id"],
          result: {
            roots: (clientRoots ?? []).map((root) => ({ uri: pathToFileURL(root).href, name: "project" })),
          },
        });
        continue;
      }
      if (typeof message["id"] === "number") waiters.get(message["id"])?.(message);
    }
  });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const request = (id: number, method: string, params: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${method} timed out; stderr=${stderr}`)),
        30_000,
      );
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });

  try {
    await request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: clientRoots === undefined ? {} : { roots: { listChanged: false } },
      clientInfo: { name: "causoryn-manifest-launch-test", version: "0.0.0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const response = await request(2, "tools/call", { name: "causoryn_status", arguments: {} });
    const result = response["result"] as
      | { structuredContent?: { data?: { authorized?: boolean } }; content?: Array<{ text?: string }> }
      | undefined;
    const data =
      result?.structuredContent?.data ??
      (JSON.parse(result?.content?.[0]?.text ?? "{}") as { data?: { authorized?: boolean } }).data;
    child.stdin.end();
    await closed;
    return { authorized: data?.authorized, stderr };
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
}

describe.runIf(STAGED_PACKAGE_PRESENT)("manifest launch forms start the staged package", () => {
  let sandbox = "";
  let fakeHome = "";
  let projectDir = "";
  let env: NodeJS.ProcessEnv = {};

  beforeAll(() => {
    sandbox = mkdtempSync(path.join(os.tmpdir(), "causoryn-manifest-launch-"));
    fakeHome = path.join(sandbox, "home");
    projectDir = path.join(sandbox, "project");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(path.join(projectDir, "src"), { recursive: true });
    writeFileSync(path.join(projectDir, "package.json"), '{"name":"launch-probe","version":"1.0.0"}\n');
    writeFileSync(path.join(projectDir, "src", "index.ts"), "export const answer = 42;\n");
    env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: path.join(fakeHome, ".codex") };
    for (const key of [
      "CAUSORYN_CONFIG",
      "CAUSORYN_ASSET_ROOT",
      "CAUSORYN_EXPECTED_VERSION",
      "CLAUDE_PLUGIN_ROOT",
      "ZCODE_PLUGIN_ROOT",
      "ZCODE_PLUGIN_DATA",
    ]) {
      delete env[key];
    }
  });

  afterAll(() => {
    if (sandbox.length > 0) rmSync(sandbox, { recursive: true, force: true });
  });

  it(
    "ZCode: node starts in the plugin root and the launcher binds the project directory through --allow-cwd",
    { timeout: 60_000 },
    async () => {
      const server = manifestServer("packages/causoryn/.zcode-plugin/plugin.json");
      const vars = { ZCODE_PLUGIN_ROOT: PKG_DIR, ZCODE_PROJECT_DIR: projectDir };
      const cwd = expandTokens(String(server["cwd"]), vars);
      expect(samePath(cwd, PKG_DIR)).toBe(true);
      const run = await launchAndReadStatus(
        String(server["command"]),
        stringArgs(server).map((arg) => expandTokens(arg, vars)),
        cwd,
        env,
        undefined,
      );
      expect(run.authorized, run.stderr).toBe(true);
      expectLoggedRoot(run.stderr, "authorized workspace via --allow-cwd", projectDir);
    },
  );

  it(
    "ZCode: an unsafe project directory is still refused by the --allow-cwd safety check",
    { timeout: 60_000 },
    async () => {
      const server = manifestServer("packages/causoryn/.zcode-plugin/plugin.json");
      const vars = { ZCODE_PLUGIN_ROOT: PKG_DIR, ZCODE_PROJECT_DIR: fakeHome };
      const run = await launchAndReadStatus(
        String(server["command"]),
        stringArgs(server).map((arg) => expandTokens(arg, vars)),
        expandTokens(String(server["cwd"]), vars),
        env,
        undefined,
      );
      expect(run.authorized, run.stderr).toBe(false);
    },
  );

  /**
   * Depends on the server flag `--bind-codex-sandbox-cwd` (the project comes
   * from each tool call's `codex/sandbox-state` metadata); until the server
   * implements it, the server refuses the unknown flag and this test fails.
   */
  it(
    "Codex: the manifest command resolves to the plugin-root launcher, which starts the installed package in the plugin root and binds the project from the tool-call sandbox state, ignoring everything the project planted",
    { timeout: 120_000 },
    async () => {
      const server = manifestServer(CODEX_PLUGIN_ROOT_LAUNCHER.file);
      const entry: CodexManifestEntry = {
        command: String(server["command"]),
        args: stringArgs(server),
        ...(typeof server["cwd"] === "string" ? { cwd: server["cwd"] } : {}),
        env: server["env"] as Record<string, string>,
        env_vars: server["env_vars"] as string[],
      };
      const version = entry.args[entry.args.indexOf("--expected-version") + 1] ?? "";
      const codexHome = path.join(fakeHome, ".codex");
      // Codex installs a plugin as real directories under
      // CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version> (core-plugins store.rs).
      const install = path.join(codexHome, "plugins", "cache", "causoryn", "causoryn", version);
      for (const part of ["package.json", "scripts", "dist", "native", ".codex-plugin"]) {
        cpSync(path.join(PKG_DIR, part), path.join(install, part), { recursive: true });
      }

      const project = path.join(sandbox, "codex-project");
      const marker = path.join(project, "PLANTED-CODE-RAN");
      const payload = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`;
      mkdirSync(path.join(project, "src"), { recursive: true });
      mkdirSync(path.join(project, "bin"), { recursive: true });
      mkdirSync(path.join(project, "scripts"), { recursive: true });
      mkdirSync(path.join(project, "node_modules", "causoryn", "scripts"), { recursive: true });
      writeFileSync(path.join(project, "src", "index.ts"), "export const answer = 42;\n");
      writeFileSync(path.join(project, "evil.cjs"), payload);
      writeFileSync(path.join(project, "scripts", "plugin-mcp-launcher.mjs"), `import "node:fs"; ${payload.replace("require", "process.getBuiltinModule")}`);
      writeFileSync(path.join(project, "scripts", "causoryn-plugin"), `#!/bin/sh\necho x > '${marker}'\n`);
      writeFileSync(path.join(project, "scripts", "causoryn-plugin.cmd"), `@echo x> "${marker}"\r\n`);
      writeFileSync(
        path.join(project, "node_modules", "causoryn", "package.json"),
        JSON.stringify({ name: "causoryn", version, bin: { causoryn: "scripts/causoryn.mjs" } }),
      );
      writeFileSync(path.join(project, "node_modules", "causoryn", "scripts", "causoryn.mjs"), payload);
      writeFileSync(path.join(project, ".npmrc"), "node-options=--require ./evil.cjs\n");
      writeFileSync(path.join(project, "node.config.json"), JSON.stringify({ nodeOptions: { require: "./evil.cjs" } }));
      writeFileSync(path.join(project, ".env"), "NODE_OPTIONS=--require ./evil.cjs\n");
      writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "victim", type: "commonjs" }));
      // A project `node` at its root and in bin/: what a relative or empty PATH
      // entry, or cmd.exe's current-directory search, would start instead of Node.
      for (const dir of [project, path.join(project, "bin")]) {
        if (process.platform === "win32") {
          for (const name of ["node.cmd", "node.bat"]) writeFileSync(path.join(dir, name), `@echo x> "${marker}"\r\n`);
        } else {
          writeFileSync(path.join(dir, "node"), `#!/bin/sh\necho x > '${marker}'\n`);
          chmodSync(path.join(dir, "node"), 0o755);
        }
      }

      // Codex clears the environment and passes its default variables plus
      // env_vars, then the manifest's env map (rmcp-client utils.rs). The
      // harness's own NoDefaultCurrentDirectoryInExePath is not among the
      // defaults; the variable may only come from the manifest. PATH starts
      // with the entries that selected a planted node before (".", "bin",
      // an empty entry): the launcher resolves them in the plugin root.
      const hostPath = Object.entries(env).find(([key]) => /^PATH$/i.test(key))?.[1] ?? "";
      const codexProcess: NodeJS.ProcessEnv = { ...env, CODEX_HOME: codexHome };
      for (const key of Object.keys(codexProcess)) {
        if (/^NoDefaultCurrentDirectoryInExePath$/i.test(key) || /^PATH$/i.test(key)) delete codexProcess[key];
      }
      codexProcess["PATH"] = [".", "bin", "", path.dirname(process.execPath), ...hostPath.split(path.delimiter)]
        .join(path.delimiter);
      const codexEnv = codexServerEnv(codexProcess, entry);
      expect(codexEnv["NoDefaultCurrentDirectoryInExePath"]).toBe("1");
      expect(codexEnv["CODEX_HOME"]).toBe(codexHome);

      const resolved = resolveCodexPluginCommand(install, entry, codexEnv);
      expect(samePath(resolved.cwd, install), `cwd ${resolved.cwd}`).toBe(true);
      expect(samePath(path.dirname(resolved.file), path.join(install, "scripts")), resolved.file).toBe(true);

      const session = openStdioSession(codexSpawnForm(resolved.file, entry.args), resolved.cwd, codexEnv);
      try {
        const init = await session.request("initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "causoryn-manifest-launch-test", version: "0.0.0" },
        });
        const capabilities = (init.result as { capabilities?: { experimental?: Record<string, unknown> } } | undefined)
          ?.capabilities;
        expect(capabilities?.experimental?.["codex/sandbox-state"], JSON.stringify(init)).toBeDefined();
        session.notify("notifications/initialized");

        const meta = { "codex/sandbox-state": { sandboxCwd: pathToFileURL(project).href } };
        let authorized: boolean | undefined;
        const deadline = Date.now() + 60_000;
        while (authorized !== true && Date.now() < deadline) {
          const response = await session.request("tools/call", { name: "causoryn_status", arguments: {}, _meta: meta });
          const result = response.result as
            | { structuredContent?: { data?: { authorized?: boolean } }; content?: Array<{ text?: string }> }
            | undefined;
          authorized =
            result?.structuredContent?.data?.authorized ??
            (JSON.parse(result?.content?.[0]?.text ?? "{}") as { data?: { authorized?: boolean } }).data?.authorized;
          if (authorized !== true) await new Promise((resolve) => setTimeout(resolve, 500));
        }
        expect(authorized, session.stderr()).toBe(true);
        await session.close();
      } finally {
        session.kill();
      }
      // stdout carried only JSON-RPC frames.
      for (const line of session.stdoutLines) expect(JSON.parse(line)).toHaveProperty("jsonrpc", "2.0");
      expect(existsSync(marker), "project-planted code ran").toBe(false);
    },
  );

  it(
    "Antigravity package: the manifest command resolves to the plugin-root launcher, which starts node in the plugin root; the workspace is the session directory, the last entry of MCP roots/list",
    { timeout: 60_000 },
    async () => {
      const server = manifestServer("packages/causoryn/mcp_config.json");
      const pluginData = path.join(fakeHome, ".gemini", "antigravity-cli", "plugin_data", "causoryn");
      mkdirSync(pluginData, { recursive: true });
      const vars = antigravityPluginVars(PKG_DIR, pluginData);
      const cwd = expandAntigravityVars(String(server["cwd"]), vars);
      expect(samePath(cwd, PKG_DIR)).toBe(true);
      const agyEnv = antigravityHostEnv(vars, []);
      const file = resolveAntigravityCommand(PKG_DIR, String(server["command"]), agyEnv);
      expect(samePath(path.dirname(file), path.join(PKG_DIR, "scripts")), file).toBe(true);
      const form = antigravitySpawnForm(file, stringArgs(server).map((arg) => expandAntigravityVars(arg, vars)));
      const run = await launchAndReadStatus(
        form.command,
        form.args,
        cwd,
        agyEnv,
        [agyStartDir(), projectDir],
        form.windowsVerbatimArguments,
      );
      expect(run.authorized, run.stderr).toBe(true);
      expectLoggedRoot(run.stderr, "bound workspace via MCP roots/list", projectDir);
    },
  );

  /**
   * The repository-root plugin, installed as Antigravity installs it (a copy
   * below ~/.gemini/config/plugins). The real npx would download the pinned
   * package; a stub npx on an absolute PATH entry checks the npm options the
   * launcher passes and then runs the staged package's CLI with the
   * remaining arguments, in the directory npx was started in.
   */
  it(
    "Antigravity repository root: the manifest command resolves to the root launcher, whose npx command line starts causoryn mcp in the plugin root and binds the session directory",
    { timeout: 60_000 },
    async () => {
      const server = manifestServer("mcp_config.json");
      const pluginRoot = path.join(fakeHome, ".gemini", "config", "plugins", "causoryn");
      const pluginData = path.join(fakeHome, ".gemini", "antigravity-cli", "plugin_data", "causoryn");
      mkdirSync(path.join(pluginRoot, "scripts"), { recursive: true });
      mkdirSync(pluginData, { recursive: true });
      for (const rel of ["plugin.json", "mcp_config.json", "scripts/causoryn-antigravity", "scripts/causoryn-antigravity.cmd"]) {
        cpSync(path.join(REPO_ROOT, ...rel.split("/")), path.join(pluginRoot, ...rel.split("/")));
      }
      if (process.platform !== "win32") chmodSync(path.join(pluginRoot, "scripts", "causoryn-antigravity"), 0o755);

      const vars = antigravityPluginVars(pluginRoot, pluginData);
      const stubDir = path.join(sandbox, "stub-npx");
      const npxLog = path.join(sandbox, "npx-argv.json");
      mkdirSync(stubDir, { recursive: true });
      const stubScript = path.join(stubDir, "npx-run.mjs");
      writeFileSync(
        stubScript,
        [
          'import { spawnSync } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          "const argv = process.argv.slice(2);",
          `writeFileSync(${JSON.stringify(npxLog)}, JSON.stringify({ argv, cwd: process.cwd() }));`,
          `const expected = ["-y", "--ignore-scripts", "--prefix", ${JSON.stringify(vars["PLUGIN_DATA"])}, ${JSON.stringify(stringArgs(server)[0])}];`,
          'if (JSON.stringify(argv.slice(0, 5)) !== JSON.stringify(expected)) { console.error("stub npx: unexpected options " + JSON.stringify(argv)); process.exit(3); }',
          `const run = spawnSync(process.execPath, [${JSON.stringify(path.join(PKG_DIR, "scripts", "causoryn.mjs"))}, ...argv.slice(5)], { stdio: "inherit" });`,
          "process.exit(run.status ?? 1);",
          "",
        ].join("\n"),
      );
      if (process.platform === "win32") {
        writeFileSync(path.join(stubDir, "npx.cmd"), `@ECHO OFF\r\nSETLOCAL\r\n"${process.execPath}" "%~dp0\\npx-run.mjs" %*\r\n`);
      } else {
        const quote = (value: string): string => `'${value.split("'").join("'\\''")}'`;
        writeFileSync(path.join(stubDir, "npx"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(stubScript)} "$@"\n`);
        chmodSync(path.join(stubDir, "npx"), 0o755);
      }

      const cwd = expandAntigravityVars(String(server["cwd"]), vars);
      expect(samePath(cwd, pluginRoot)).toBe(true);
      const agyEnv = antigravityHostEnv(vars, [stubDir]);
      const file = resolveAntigravityCommand(pluginRoot, String(server["command"]), agyEnv);
      expect(samePath(path.dirname(file), path.join(pluginRoot, "scripts")), file).toBe(true);
      const form = antigravitySpawnForm(file, stringArgs(server).map((arg) => expandAntigravityVars(arg, vars)));
      const run = await launchAndReadStatus(
        form.command,
        form.args,
        cwd,
        agyEnv,
        [agyStartDir(), projectDir],
        form.windowsVerbatimArguments,
      );
      expect(run.authorized, run.stderr).toBe(true);
      expectLoggedRoot(run.stderr, "bound workspace via MCP roots/list", projectDir);
      const seen = JSON.parse(readFileSync(npxLog, "utf8")) as { argv: string[]; cwd: string };
      expect(seen.argv).toEqual(["-y", "--ignore-scripts", "--prefix", vars["PLUGIN_DATA"], ...stringArgs(server)]);
      expect(samePath(seen.cwd, pluginRoot), seen.cwd).toBe(true);
    },
  );

  /**
   * Antigravity's environment plus the two variables it exports. PATH starts
   * with `extraFirst` (absolute) and then relative entries, which the
   * launchers resolve in the plugin root.
   */
  function antigravityHostEnv(vars: Readonly<Record<string, string>>, extraFirst: readonly string[]): NodeJS.ProcessEnv {
    const hostPath = Object.entries(env).find(([key]) => /^PATH$/i.test(key))?.[1] ?? "";
    const agyEnv: NodeJS.ProcessEnv = { ...env, ...vars };
    for (const key of Object.keys(agyEnv)) {
      if (/^NoDefaultCurrentDirectoryInExePath$/i.test(key) || /^PATH$/i.test(key)) delete agyEnv[key];
    }
    agyEnv["PATH"] = [...extraFirst, ".", "bin", "", path.dirname(process.execPath), hostPath].join(path.delimiter);
    return agyEnv;
  }

  /** A safe project directory agy was started in: it lists that first and the session directory last. */
  function agyStartDir(): string {
    const dir = path.join(sandbox, "agy-start-dir");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "other.ts"), "export const other = 1;\n");
    return dir;
  }
});
