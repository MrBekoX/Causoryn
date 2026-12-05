/**
 * Shared JSON host MCP entry helpers and `mcpServers` JSON planner
 * (Antigravity and Claude Code) for `causoryn setup`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describeJsonSyntaxError } from "./diagnostics.js";
import { insertMissingOwnedKeys } from "./owned-keys.js";
import { assertConfigAndBackupTargetsSafe } from "./setup-io.js";
import {
  isPlainObject,
  nullPrototypeCopy,
  ownValue,
  type FileWriteInstruction,
} from "./setup-paths.js";
import {
  CausorynCliError,
  type HostClientId,
  type SetupAction,
} from "./types.js";

const TOOL_PROFILE_FLAG = "--tool-profile";
const OUTPUT_SCHEMA_FLAGS: ReadonlySet<string> = new Set([
  "--output-schema",
  "--output-schema-profile",
]);

const JSON_OWNED_ENTRY_KEYS_WITH_TYPE = ["type", "command", "args"] as const;
const JSON_OWNED_ENTRY_KEYS_WITHOUT_TYPE = ["command", "args"] as const;

/**
 * The call-limit flags of `causoryn mcp`, in the order they are written back.
 * They take a value (`--flag n` or `--flag=n`). Pinned against the server's
 * `CALL_LIMIT_FLAGS` by tests/causoryn-setup-tool-profile.test.ts.
 */
const CALL_LIMIT_FLAG_ORDER = [
  "--max-concurrent-calls",
  "--max-queued-calls",
  "--queue-wait-ms",
  "--call-budget-ms",
] as const;
const CALL_LIMIT_FLAGS: ReadonlySet<string> = new Set(CALL_LIMIT_FLAG_ORDER);
/** `--watch` / `--no-watch` take no value; the last one wins. */
const WATCH_FLAGS: ReadonlySet<string> = new Set(["--watch", "--no-watch"]);

export interface PreservedMcpArgs {
  readonly toolProfile: readonly string[];
  readonly outputSchema: readonly string[];
  /** The call-limit flags of the existing entry (each flag's last occurrence, in a fixed order). */
  readonly callLimits: readonly string[];
  /** The last `--watch` / `--no-watch` of the existing entry, if any. */
  readonly watch: readonly string[];
}

const NO_PRESERVED_MCP_ARGS: PreservedMcpArgs = {
  toolProfile: [],
  outputSchema: [],
  callLimits: [],
  watch: [],
};

export function parseJsonObjectStrict(raw: string, filePath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new CausorynCliError(
      "cli/malformed-json",
      `Malformed JSON configuration file (${filePath}): ${describeJsonSyntaxError(error)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new CausorynCliError(
      "cli/malformed-json",
      `The JSON root value must be an object (${filePath})`,
    );
  }
  return parsed;
}

export function extractPreservedMcpArgs(existingArgs: unknown): PreservedMcpArgs {
  if (!Array.isArray(existingArgs)) {
    return NO_PRESERVED_MCP_ARGS;
  }
  let toolProfile: readonly string[] = [];
  let outputSchema: readonly string[] = [];
  let watch: readonly string[] = [];
  const callLimits = new Map<string, readonly string[]>();
  for (let i = 0; i < existingArgs.length; i += 1) {
    const token: unknown = existingArgs[i];
    if (typeof token !== "string") continue;
    if (WATCH_FLAGS.has(token)) {
      watch = [token];
      continue;
    }
    const eqIdx = token.indexOf("=");
    const flag = token.startsWith("--") && eqIdx > 0 ? token.slice(0, eqIdx) : token;
    const isToolProfile = flag === TOOL_PROFILE_FLAG;
    const isCallLimit = CALL_LIMIT_FLAGS.has(flag);
    if (!isToolProfile && !isCallLimit && !OUTPUT_SCHEMA_FLAGS.has(flag)) continue;
    let captured: readonly string[];
    if (flag !== token) {
      captured = [token];
    } else {
      const next: unknown = existingArgs[i + 1];
      if (typeof next === "string" && !next.startsWith("--")) {
        captured = [token, next];
        i += 1;
      } else {
        captured = [token];
      }
    }
    if (isToolProfile) {
      toolProfile = captured;
    } else if (isCallLimit) {
      callLimits.set(flag, captured);
    } else {
      outputSchema = captured;
    }
  }
  return {
    toolProfile,
    outputSchema,
    callLimits: CALL_LIMIT_FLAG_ORDER.flatMap((flag) => callLimits.get(flag) ?? []),
    watch,
  };
}

export interface McpArgsCustomization {
  readonly toolProfile?: string | undefined;
  readonly preserved: PreservedMcpArgs;
}

export function buildMcpArgs(
  cliScriptPath: string,
  client: HostClientId,
  customization: McpArgsCustomization,
): string[] {
  const { toolProfile, preserved } = customization;
  return [
    cliScriptPath,
    "mcp",
    "--allow-cwd",
    "--auto-data-dir",
    "--client",
    client,
    ...(toolProfile !== undefined ? [TOOL_PROFILE_FLAG, toolProfile] : preserved.toolProfile),
    ...preserved.outputSchema,
    ...preserved.callLimits,
    ...preserved.watch,
  ];
}

function assertExistingJsonEntryEnv(
  existingEntry: Record<string, unknown>,
  fieldPath: string,
  targetPath: string,
): void {
  const env = ownValue(existingEntry, "env");
  if (env !== undefined && !isPlainObject(env)) {
    throw new CausorynCliError(
      "cli/malformed-json",
      `The "${fieldPath}.env" field must be a JSON object (${targetPath})`,
    );
  }
}

export function buildJsonCausorynEntry(params: {
  readonly includeStdioType: boolean;
  readonly nodeExecutable: string;
  readonly cliScriptPath: string;
  readonly client: HostClientId;
  readonly toolProfile: string | undefined;
  readonly existingEntry: unknown;
  readonly fieldPath: string;
  readonly targetPath: string;
}): Record<string, unknown> {
  const existing = isPlainObject(params.existingEntry) ? params.existingEntry : undefined;
  if (existing !== undefined) {
    assertExistingJsonEntryEnv(existing, params.fieldPath, params.targetPath);
  }
  const ownedKeys: readonly string[] = params.includeStdioType
    ? JSON_OWNED_ENTRY_KEYS_WITH_TYPE
    : JSON_OWNED_ENTRY_KEYS_WITHOUT_TYPE;
  const ownedValues = new Map<string, unknown>([
    ["type", "stdio"],
    ["command", params.nodeExecutable],
    [
      "args",
      buildMcpArgs(params.cliScriptPath, params.client, {
        toolProfile: params.toolProfile,
        preserved: extractPreservedMcpArgs(existing !== undefined ? ownValue(existing, "args") : undefined),
      }),
    ],
  ]);
  const entries = insertMissingOwnedKeys(
    Object.entries(existing ?? {}).map(([key, value]): [string, unknown] =>
      ownedKeys.includes(key) ? [key, ownedValues.get(key)] : [key, value],
    ),
    ([key]) => (ownedKeys.includes(key) ? key : null),
    ownedKeys,
    (key): [string, unknown] => [key, ownedValues.get(key)],
  );
  return Object.fromEntries(entries);
}

export function planMcpServersJsonFile(params: {
  readonly client: "antigravity" | "claude-code";
  readonly targetPath: string;
  readonly nodeExecutable: string;
  readonly cliScriptPath: string;
  readonly toolProfile: string | undefined;
  readonly uninstall: boolean;
  readonly includeStdioType: boolean;
  readonly actions: SetupAction[];
  readonly writes: FileWriteInstruction[];
  readonly projectedConfigs: Map<string, string>;
}): void {
  const {
    client,
    targetPath,
    nodeExecutable,
    cliScriptPath,
    toolProfile,
    uninstall,
    includeStdioType,
    actions,
    writes,
    projectedConfigs,
  } = params;

  const existed = assertConfigAndBackupTargetsSafe(targetPath);
  let existingRaw: string | null = null;
  let doc: Record<string, unknown> = {};
  if (existed) {
    existingRaw = readFileSync(targetPath, "utf8");
    doc = parseJsonObjectStrict(existingRaw, targetPath);
  }

  const existingServersRaw = ownValue(doc, "mcpServers");
  if (existingServersRaw !== undefined && !isPlainObject(existingServersRaw)) {
    throw new CausorynCliError(
      "cli/malformed-json",
      `The "mcpServers" field must be a JSON object (${targetPath})`,
    );
  }
  const servers = nullPrototypeCopy(isPlainObject(existingServersRaw) ? existingServersRaw : {});

  if (uninstall) {
    if (!existed || !Object.hasOwn(servers, "causoryn")) {
      actions.push({
        client,
        kind: "mcp-config",
        operation: "noop",
        targetPath,
        backupPath: null,
        detail: "unchanged: no causoryn MCP entry to remove",
      });
      return;
    }
    delete servers["causoryn"];
    const nextDoc: Record<string, unknown> = {
      ...doc,
      mcpServers: servers,
    };
    const nextRaw = `${JSON.stringify(nextDoc, null, 2)}\n`;
    if (existingRaw === nextRaw) {
      projectedConfigs.set(path.resolve(targetPath), existingRaw);
      actions.push({
        client,
        kind: "mcp-config",
        operation: "noop",
        targetPath,
        backupPath: null,
        detail: "unchanged: mcpServers.causoryn already removed",
      });
      return;
    }
    writes.push({ targetPath, content: nextRaw, createBackup: true, defaultMode: 0o600 });
    projectedConfigs.set(path.resolve(targetPath), nextRaw);
    actions.push({
      client,
      kind: "mcp-config",
      operation: "remove",
      targetPath,
      backupPath: `${targetPath}.causoryn.backup`,
      detail: "removed mcpServers.causoryn",
    });
    return;
  }

  servers["causoryn"] = buildJsonCausorynEntry({
    includeStdioType,
    nodeExecutable,
    cliScriptPath,
    client,
    toolProfile,
    existingEntry: servers["causoryn"],
    fieldPath: "mcpServers.causoryn",
    targetPath,
  });
  const nextDoc: Record<string, unknown> = {
    ...doc,
    mcpServers: servers,
  };
  const nextRaw = `${JSON.stringify(nextDoc, null, 2)}\n`;
  if (existed && existingRaw === nextRaw) {
    projectedConfigs.set(path.resolve(targetPath), existingRaw);
    actions.push({
      client,
      kind: "mcp-config",
      operation: "noop",
      targetPath,
      backupPath: null,
      detail: "unchanged: mcpServers.causoryn is already up to date",
    });
    return;
  }
  writes.push({ targetPath, content: nextRaw, createBackup: existed, defaultMode: 0o600 });
  projectedConfigs.set(path.resolve(targetPath), nextRaw);
  actions.push({
    client,
    kind: "mcp-config",
    operation: existed ? "update" : "create",
    targetPath,
    backupPath: existed ? `${targetPath}.causoryn.backup` : null,
    detail: "configured mcpServers.causoryn",
  });
}
