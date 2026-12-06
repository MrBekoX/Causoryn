import type { CallLimits } from "../call-limiter.js";
import type { OutputSchemaProfile } from "../server-types.js";
import { tryParseToolProfile } from "../tool-profile.js";
import type { ToolProfile } from "../version.js";
import {
  CALL_LIMIT_FLAGS,
  parseCallLimitValue,
  resolveCallLimits,
} from "./call-limit-settings.js";
import { resolveLiveWatch } from "./live-watch-settings.js";
import { isPlainObject, SAFE_CLIENT_ID_PATTERN } from "./path-utils.js";
import { McpCliUsageError } from "./usage-error.js";

export { McpCliUsageError };

export interface ParsedMcpCliArgs {
  readonly hasCliActivation: boolean;
  readonly allowCwd: boolean;
  readonly roots: readonly string[];
  readonly autoDataDir: boolean;
  readonly dataDir?: string;
  readonly client?: string;
  readonly outputSchemaProfile?: OutputSchemaProfile;
  readonly toolProfile?: string;
  /**
   * `--bind-codex-sandbox-cwd`: declare `capabilities.experimental["codex/sandbox-state"]`
   * and bind the session directory Codex sends in every tools/call `_meta`
   * (present only when the flag is given).
   */
  readonly bindCodexSandboxCwd?: boolean;
  /** Call limits given as flags (`--max-concurrent-calls` ...); absent keys fall back to env/default. */
  readonly callLimits?: Partial<CallLimits>;
  /** `--watch` (true) or `--no-watch` (false); absent when neither flag was given. */
  readonly watch?: boolean;
}

const KNOWN_FLAGS = new Set([
  ...Object.keys(CALL_LIMIT_FLAGS),
  "--watch",
  "--no-watch",
  "--allow-cwd",
  "--bind-codex-sandbox-cwd",
  "--root",
  "--auto-data-dir",
  "--data-dir",
  "--client",
  "--output-schema",
  "--output-schema-profile",
  "--tool-profile",
]);

/**
 * Parses a single or comma-separated tool profile string (e.g., "core", "full",
 * "wiki", "history", "insights", "wiki,history"; any value of `TOOL_PROFILES`
 * or a comma list of them). Throws McpCliUsageError on invalid
 * entries; `source` names the setting in the message (`--tool-profile`,
 * `CAUSORYN_TOOL_PROFILE` or `CAUSORYN_CONFIG.toolProfile`).
 */
export function parseToolProfile(
  raw: string,
  source = "--tool-profile",
): readonly ToolProfile[] {
  const parsed = tryParseToolProfile(raw);
  if (!parsed.ok) {
    throw new McpCliUsageError(`${source}: ${parsed.message}`);
  }
  return parsed.profiles;
}

/**
 * Parses `stdio.ts` and `causoryn mcp` CLI arguments.
 * Throws `McpCliUsageError` on unknown flags, NUL bytes, or missing values.
 */
export function parseMcpCliArgs(argv: readonly string[]): ParsedMcpCliArgs {
  for (const token of argv) {
    if (token.includes("\0")) {
      throw new McpCliUsageError("CLI arguments must not contain a NUL byte");
    }
  }

  if (argv.length === 0) {
    return {
      hasCliActivation: false,
      allowCwd: false,
      roots: [],
      autoDataDir: false,
    };
  }

  let index = 0;
  if (argv[0] === "mcp") {
    index = 1;
  }

  let allowCwd = false;
  let bindCodexSandboxCwd = false;
  let autoDataDir = false;
  let dataDir: string | undefined;
  let client: string | undefined;
  let outputSchemaProfile: OutputSchemaProfile | undefined;
  let toolProfile: string | undefined;
  let watchFlag: boolean | undefined;
  const callLimits: { -readonly [K in keyof CallLimits]?: CallLimits[K] } = {};
  const roots: string[] = [];

  const readRequiredValue = (flag: string, inlineValue: string | undefined): string => {
    if (inlineValue !== undefined) {
      if (inlineValue.trim().length === 0) {
        throw new McpCliUsageError(`${flag} must not have an empty value`);
      }
      return inlineValue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.trim().length === 0 || KNOWN_FLAGS.has(next)) {
      throw new McpCliUsageError(`${flag} requires a value`);
    }
    index += 1;
    return next;
  };

  for (; index < argv.length; index += 1) {
    const rawToken = argv[index] as string;
    if (!rawToken.startsWith("--")) {
      throw new McpCliUsageError(`Unexpected positional argument or flag: ${rawToken}`);
    }

    const eqPos = rawToken.indexOf("=");
    const flag = eqPos >= 0 ? rawToken.slice(0, eqPos) : rawToken;
    const inlineValue = eqPos >= 0 ? rawToken.slice(eqPos + 1) : undefined;

    switch (flag) {
      case "--allow-cwd": {
        if (inlineValue !== undefined) {
          throw new McpCliUsageError("--allow-cwd does not take a value");
        }
        allowCwd = true;
        break;
      }
      case "--bind-codex-sandbox-cwd": {
        if (inlineValue !== undefined) {
          throw new McpCliUsageError("--bind-codex-sandbox-cwd does not take a value");
        }
        bindCodexSandboxCwd = true;
        break;
      }
      case "--auto-data-dir": {
        if (inlineValue !== undefined) {
          throw new McpCliUsageError("--auto-data-dir does not take a value");
        }
        autoDataDir = true;
        break;
      }
      case "--root": {
        const rootValue = readRequiredValue("--root", inlineValue);
        roots.push(rootValue);
        break;
      }
      case "--data-dir": {
        const dirValue = readRequiredValue("--data-dir", inlineValue);
        dataDir = dirValue;
        autoDataDir = true;
        break;
      }
      case "--client": {
        const clientValue = readRequiredValue("--client", inlineValue);
        if (!SAFE_CLIENT_ID_PATTERN.test(clientValue)) {
          throw new McpCliUsageError(
            `Invalid --client id (only alphanumerics, '.', '_' and '-' are allowed): ${clientValue}`,
          );
        }
        client = clientValue;
        break;
      }
      case "--output-schema":
      case "--output-schema-profile": {
        const profileValue = readRequiredValue(flag, inlineValue);
        if (profileValue !== "full" && profileValue !== "omit") {
          throw new McpCliUsageError(
            `${flag} must be 'full' or 'omit': ${profileValue}`,
          );
        }
        outputSchemaProfile = profileValue;
        break;
      }
      case "--tool-profile": {
        const rawProfile = readRequiredValue("--tool-profile", inlineValue);
        const normalized = parseToolProfile(rawProfile);
        toolProfile = normalized.join(",");
        break;
      }
      case "--watch":
      case "--no-watch": {
        if (inlineValue !== undefined) {
          throw new McpCliUsageError(`${flag} does not take a value`);
        }
        const wanted = flag === "--watch";
        if (watchFlag !== undefined && watchFlag !== wanted) {
          throw new McpCliUsageError("--watch and --no-watch cannot be combined");
        }
        watchFlag = wanted;
        break;
      }
      default: {
        const limitKey = CALL_LIMIT_FLAGS[flag];
        if (limitKey === undefined) {
          throw new McpCliUsageError(`Unknown CLI flag: ${flag}`);
        }
        callLimits[limitKey] = parseCallLimitValue(flag, limitKey, readRequiredValue(flag, inlineValue));
      }
    }
  }

  return {
    hasCliActivation: true,
    allowCwd,
    roots,
    autoDataDir,
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(outputSchemaProfile !== undefined ? { outputSchemaProfile } : {}),
    ...(toolProfile !== undefined ? { toolProfile } : {}),
    ...(bindCodexSandboxCwd ? { bindCodexSandboxCwd } : {}),
    ...(Object.keys(callLimits).length > 0 ? { callLimits } : {}),
    ...(watchFlag !== undefined ? { watch: watchFlag } : {}),
  };
}

/**
 * Resolves the effective outputSchemaProfile:
 * `--output-schema` / `--output-schema-profile` > `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE` > `"omit"`.
 */
export function resolveEffectiveOutputSchemaProfile(
  cliArgs: ParsedMcpCliArgs,
  env: NodeJS.ProcessEnv = process.env,
): OutputSchemaProfile {
  if (cliArgs.outputSchemaProfile !== undefined) {
    return cliArgs.outputSchemaProfile;
  }
  const envRaw = env["CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE"]?.trim();
  if (envRaw !== undefined && envRaw.length > 0) {
    if (envRaw === "full" || envRaw === "omit") {
      return envRaw;
    }
    throw new McpCliUsageError(
      `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE must be 'full' or 'omit': ${envRaw}`,
    );
  }
  return "omit";
}

/**
 * Resolves the effective tool profile string:
 * `--tool-profile` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile`
 * (`configToolProfile`) > `"core"`. Every supplied value is validated, even
 * when a higher-precedence source wins, so a typo never hides until the
 * higher-precedence setting is removed.
 */
export function resolveEffectiveToolProfile(
  cliArgs: ParsedMcpCliArgs,
  env: NodeJS.ProcessEnv = process.env,
  configToolProfile?: string,
): string {
  const fromConfig =
    configToolProfile === undefined
      ? undefined
      : parseToolProfile(configToolProfile, "CAUSORYN_CONFIG.toolProfile").join(",");
  const envRaw = env["CAUSORYN_TOOL_PROFILE"]?.trim();
  const fromEnv =
    envRaw !== undefined && envRaw.length > 0
      ? parseToolProfile(envRaw, "CAUSORYN_TOOL_PROFILE").join(",")
      : undefined;
  if (cliArgs.toolProfile !== undefined) {
    return parseToolProfile(cliArgs.toolProfile).join(",");
  }
  return fromEnv ?? fromConfig ?? "core";
}

/** Startup settings shared by the bare `stdio.ts` entry and the `causoryn mcp` entry. */
export interface McpServerSettings {
  readonly outputSchemaProfile: OutputSchemaProfile;
  readonly toolProfile: string;
  readonly indexWaitTimeoutMs: number;
  /** Server-wide tool call limits (`--max-concurrent-calls` ... / `CAUSORYN_*_CALLS`). */
  readonly callLimits: CallLimits;
  /** Opt-in live file watcher (`--watch` / `CAUSORYN_WATCH`). */
  readonly liveWatch: boolean;
}

function configToolProfileOf(rawConfig: unknown): string | undefined {
  if (!isPlainObject(rawConfig) || !Object.hasOwn(rawConfig, "toolProfile")) {
    return undefined;
  }
  const value = rawConfig["toolProfile"];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new McpCliUsageError(
      `CAUSORYN_CONFIG.toolProfile must be a string (for example "core" or "wiki,history"), got ${value === null ? "null" : typeof value}`,
    );
  }
  return value;
}

/**
 * The single resolver both MCP entry points use for their startup settings:
 * output schema profile (`--output-schema` > `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE`
 * > `"omit"`), tool profile (`--tool-profile` > `CAUSORYN_TOOL_PROFILE` >
 * `CAUSORYN_CONFIG.toolProfile` > `"core"`) and the cold-start index wait
 * window (`CAUSORYN_INDEX_WAIT_MS`). `rawConfig` is the parsed
 * `CAUSORYN_CONFIG` JSON (`{}` when unset). The bare entry passes
 * `parseMcpCliArgs([])`. Invalid values throw `McpCliUsageError`.
 */
export function resolveMcpServerSettings(
  cliArgs: ParsedMcpCliArgs,
  env: NodeJS.ProcessEnv = process.env,
  rawConfig: unknown = {},
): McpServerSettings {
  return {
    outputSchemaProfile: resolveEffectiveOutputSchemaProfile(cliArgs, env),
    toolProfile: resolveEffectiveToolProfile(cliArgs, env, configToolProfileOf(rawConfig)),
    indexWaitTimeoutMs: resolveIndexWaitTimeoutMs(env),
    callLimits: resolveCallLimits(cliArgs.callLimits, env),
    liveWatch: resolveLiveWatch(cliArgs.watch, env),
  };
}

export const DEFAULT_INDEX_WAIT_MS = 15_000;

/**
 * Resolves the bounded cold-start indexing wait window from `CAUSORYN_INDEX_WAIT_MS`
 * (defaults to 15,000 ms; 0 skips waiting and returns indexing status immediately).
 */
export function resolveIndexWaitTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["CAUSORYN_INDEX_WAIT_MS"]?.trim();
  if (raw === undefined || raw.length === 0) {
    return DEFAULT_INDEX_WAIT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INDEX_WAIT_MS;
  }
  return Math.floor(parsed);
}
