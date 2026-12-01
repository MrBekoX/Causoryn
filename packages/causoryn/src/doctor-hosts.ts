/**
 * Read-only host configuration alignment, skill presence, and POSIX npx-launch
 * inspection helpers for `causoryn doctor`.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describeJsonSyntaxError } from "./diagnostics.js";
import { getClaudeConfigFilePath, getHostSkillsDir } from "./setup.js";
import { readCodexMcpServer, validateTomlStructure } from "./toml-patch.js";
import {
  CANONICAL_SKILL_NAMES,
  CausorynCliError,
  HOST_CLIENT_IDS,
  type CanonicalSkillName,
  type DoctorHostStatus,
  type DoctorNpxLaunchCheck,
  type HostClientId,
} from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The file name of a command, without trailing separators, lower-cased. */
function commandBaseName(command: string): string {
  const trimmed = command.trim();
  let end = trimmed.length;
  while (end > 0 && (trimmed[end - 1] === "/" || trimmed[end - 1] === "\\")) {
    end -= 1;
  }
  return trimmed.slice(0, end).split(/[\\/]/).pop()?.toLowerCase() ?? "";
}

export function isNodeExecutableCommand(command: unknown): command is string {
  if (typeof command !== "string") {
    return false;
  }
  const base = commandBaseName(command);
  return base === "node" || base === "node.exe";
}

/** npm options written before the command that take their value as the next argument. */
const NPM_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "--prefix",
  "-C",
  "--userconfig",
  "--globalconfig",
  "--cache",
  "--registry",
  "--workspace",
  "-w",
  "--loglevel",
]);

/**
 * Whether a host entry starts the server through npm exec (`npx ...` or
 * `npm exec ...` / `npm x ...`).
 */
export function isNpxLaunchCommand(command: unknown, args: unknown): boolean {
  if (typeof command !== "string") return false;
  const base = commandBaseName(command);
  if (base === "npx") return true;
  if (base !== "npm" || !Array.isArray(args)) return false;
  for (let index = 0; index < args.length; index += 1) {
    const arg: unknown = args[index];
    if (typeof arg !== "string") return false;
    if (NPM_OPTIONS_WITH_VALUE.has(arg)) {
      index += 1;
      continue;
    }
    if (!arg.startsWith("-")) return arg === "exec" || arg === "x";
  }
  return false;
}

function checkEntrypointExists(command: unknown, args: unknown): boolean | null {
  if (!isNodeExecutableCommand(command) || !Array.isArray(args) || typeof args[0] !== "string") {
    return null;
  }
  const scriptArg = args[0];
  if (scriptArg.includes("$")) {
    return null;
  }
  return existsSync(scriptArg);
}

function inspectSkills(skillsDir: string): {
  readonly installed: CanonicalSkillName[];
  readonly missing: CanonicalSkillName[];
} {
  const installed: CanonicalSkillName[] = [];
  const missing: CanonicalSkillName[] = [];
  for (const skillName of CANONICAL_SKILL_NAMES) {
    const file = path.join(skillsDir, skillName, "SKILL.md");
    if (existsSync(file) && statSync(file).isFile()) {
      installed.push(skillName);
    } else {
      missing.push(skillName);
    }
  }
  return { installed, missing };
}

/**
 * Inspects one host's MCP configuration and installed routing skills, plus
 * whether its Causoryn entry launches through npx.
 */
export function inspectSingleHost(
  client: HostClientId,
  homeDir: string,
  codexHomeDir: string,
  claudeConfigDir: string | null,
  detectedSet: ReadonlySet<HostClientId>,
): { readonly host: DoctorHostStatus; readonly launchesThroughNpx: boolean } {
  const detected = detectedSet.has(client);
  const skillsDir = getHostSkillsDir(homeDir, client, claudeConfigDir);
  const skills = inspectSkills(skillsDir);

  let configPath: string;
  switch (client) {
    case "antigravity":
      configPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
      break;
    case "claude-code":
      configPath = getClaudeConfigFilePath(homeDir, claudeConfigDir);
      break;
    case "codex":
      configPath = path.join(codexHomeDir, "config.toml");
      break;
    case "zcode":
      configPath = path.join(homeDir, ".zcode", "cli", "config.json");
      break;
  }

  let configValid = true;
  let mcpConfigured = false;
  let entrypointExists: boolean | null = null;
  let parseDetail = "";
  let launchesThroughNpx = false;

  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    if (client === "codex") {
      try {
        validateTomlStructure(raw);
        const parsed = readCodexMcpServer(raw);
        if (parsed !== null) {
          mcpConfigured = true;
          entrypointExists = checkEntrypointExists(parsed.command, parsed.args);
          launchesThroughNpx = isNpxLaunchCommand(parsed.command, parsed.args);
        }
      } catch (error) {
        configValid = false;
        parseDetail =
          error instanceof CausorynCliError ? error.message : "the Codex config.toml could not be read as TOML";
      }
    } else {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isPlainObject(parsed)) {
          configValid = false;
          parseDetail = "the JSON root value is not an object";
        } else if (client === "zcode") {
          const mcp = parsed["mcp"];
          const servers = isPlainObject(mcp) ? mcp["servers"] : undefined;
          if (mcp !== undefined && !isPlainObject(mcp)) {
            configValid = false;
            parseDetail = "the mcp field is not an object";
          } else if (servers !== undefined && !isPlainObject(servers)) {
            configValid = false;
            parseDetail = "the mcp.servers field is not an object";
          } else if (isPlainObject(servers) && "causoryn" in servers) {
            const entry = servers["causoryn"];
            if (!isPlainObject(entry)) {
              mcpConfigured = false;
              configValid = false;
              parseDetail = "the mcp.servers.causoryn field is not an object";
            } else if (
              typeof entry["command"] !== "string" ||
              entry["command"].trim().length === 0
            ) {
              mcpConfigured = false;
              configValid = false;
              parseDetail = "mcp.servers.causoryn.command must be a non-empty string";
            } else {
              mcpConfigured = true;
              entrypointExists = checkEntrypointExists(entry["command"], entry["args"]);
              launchesThroughNpx = isNpxLaunchCommand(entry["command"], entry["args"]);
            }
          }
        } else {
          const servers = parsed["mcpServers"];
          if (servers !== undefined && !isPlainObject(servers)) {
            configValid = false;
            parseDetail = "the mcpServers field is not an object";
          } else if (isPlainObject(servers) && "causoryn" in servers) {
            const entry = servers["causoryn"];
            if (!isPlainObject(entry)) {
              mcpConfigured = false;
              configValid = false;
              parseDetail = "the mcpServers.causoryn field is not an object";
            } else if (
              typeof entry["command"] !== "string" ||
              entry["command"].trim().length === 0
            ) {
              mcpConfigured = false;
              configValid = false;
              parseDetail = "mcpServers.causoryn.command must be a non-empty string";
            } else {
              mcpConfigured = true;
              entrypointExists = checkEntrypointExists(entry["command"], entry["args"]);
              launchesThroughNpx = isNpxLaunchCommand(entry["command"], entry["args"]);
            }
          }
        }
      } catch (error) {
        configValid = false;
        parseDetail = describeJsonSyntaxError(error);
      }
    }
  }

  if (client === "antigravity" && configValid) {
    const secondary = path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");
    if (existsSync(secondary)) {
      try {
        const secParsed: unknown = JSON.parse(readFileSync(secondary, "utf8"));
        if (!isPlainObject(secParsed)) {
          configValid = false;
          parseDetail = `the JSON root value of the secondary Antigravity config is not an object (${secondary})`;
        } else if (
          secParsed["mcpServers"] !== undefined &&
          !isPlainObject(secParsed["mcpServers"])
        ) {
          configValid = false;
          parseDetail = `the mcpServers field of the secondary Antigravity config is not an object (${secondary})`;
        } else if (
          isPlainObject(secParsed["mcpServers"]) &&
          "causoryn" in secParsed["mcpServers"]
        ) {
          const secEntry = secParsed["mcpServers"]["causoryn"];
          if (
            !isPlainObject(secEntry) ||
            typeof secEntry["command"] !== "string" ||
            secEntry["command"].trim().length === 0
          ) {
            configValid = false;
            parseDetail = `mcpServers.causoryn.command in the secondary Antigravity config must be a non-empty string (${secondary})`;
          } else if (isNpxLaunchCommand(secEntry["command"], secEntry["args"])) {
            launchesThroughNpx = true;
          }
        }
      } catch (error) {
        configValid = false;
        parseDetail = `${describeJsonSyntaxError(error)} in the secondary Antigravity config (${secondary})`;
      }
    }
  }

  const brokenEntrypoint = entrypointExists === false;
  const aligned =
    configValid &&
    mcpConfigured &&
    !brokenEntrypoint &&
    skills.missing.length === 0;

  let status: DoctorHostStatus["status"];
  let detail: string;
  if (!configValid) {
    status = "error";
    detail = `Invalid configuration: ${parseDetail}`;
  } else if (brokenEntrypoint) {
    status = "error";
    detail =
      "The MCP server entry script was not found on disk (refresh it with `npx causoryn setup --yes`)";
  } else if (aligned) {
    status = "ok";
    detail = `MCP server and all ${String(CANONICAL_SKILL_NAMES.length)} routing skills are aligned`;
  } else if (!mcpConfigured && skills.installed.length === 0) {
    status = "not-configured";
    detail = detected
      ? "Host detected, but Causoryn is not installed for it yet"
      : "Host not detected";
  } else {
    status = "warn";
    detail = mcpConfigured
      ? `MCP server is configured, but these skills are missing: ${skills.missing.join(", ")}`
      : "Skill files are installed, but the MCP server entry is missing";
  }

  return {
    host: {
      client,
      detected,
      configPath,
      configValid,
      mcpConfigured,
      entrypointExists,
      skillsDir,
      skillsInstalled: skills.installed,
      missingSkills: skills.missing,
      aligned,
      status,
      detail,
    },
    launchesThroughNpx,
  };
}

/** Advisory POSIX check of host entries that start Causoryn through npx. */
export function inspectNpxLaunch(params: {
  readonly platform: NodeJS.Platform;
  readonly clients: readonly HostClientId[];
  readonly npxClients: ReadonlySet<HostClientId>;
}): DoctorNpxLaunchCheck {
  if (params.platform === "win32") {
    return {
      status: "skipped",
      clients: [],
      detail: "Windows: npm starts the npx command through ComSpec (cmd.exe), not through a sh looked up on PATH.",
    };
  }
  const clients = HOST_CLIENT_IDS.filter((client) => params.clients.includes(client) && params.npxClients.has(client));
  if (clients.length === 0) {
    return { status: "skipped", clients, detail: "No selected host starts Causoryn through npx." };
  }
  return {
    status: "warn",
    clients,
    detail:
      "npm starts the npx command through a bare `sh` that it looks up on a PATH beginning with node_modules/.bin of the host's working directory and of every parent directory, so a repository that contains node_modules/.bin/sh runs that file before Causoryn starts. Causoryn cannot prevent this; the server only warns about it afterwards (on stderr and in causoryn_status). Do not start the npx entry inside untrusted repositories: run `causoryn setup` to register the entry that starts node directly, or use a host plugin. This advisory check does not change the overall status.",
  };
}
