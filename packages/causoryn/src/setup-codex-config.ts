/**
 * Codex (`config.toml`) MCP configuration planner for `causoryn setup`.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { buildMcpArgs, extractPreservedMcpArgs } from "./setup-configs.js";
import { assertConfigAndBackupTargetsSafe } from "./setup-io.js";
import type { FileWriteInstruction } from "./setup-paths.js";
import {
  readCodexMcpServer,
  removeCodexMcpServer,
  upsertCodexMcpServer,
} from "./toml-patch.js";
import {
  CausorynCliError,
  type ParsedCodexMcpServer,
  type SetupAction,
} from "./types.js";

/** Minimum Codex `startup_timeout_sec` setup accepts; a lower user value is raised to it. */
const CODEX_MIN_STARTUP_TIMEOUT_SEC = 30;

function resolveCodexStartupTimeout(existingEntry: ParsedCodexMcpServer | null): {
  readonly seconds: number;
  readonly note: string;
} {
  const minimum = CODEX_MIN_STARTUP_TIMEOUT_SEC;
  const present = existingEntry?.startupTimeoutSecRaw !== undefined;
  const userValue = existingEntry?.startupTimeoutSec ?? null;
  if (userValue !== null && userValue >= minimum) {
    return { seconds: userValue, note: `kept startup_timeout_sec = ${String(userValue)}` };
  }
  if (userValue !== null) {
    return {
      seconds: minimum,
      note: `raised startup_timeout_sec from ${String(userValue)} to the required minimum of ${String(minimum)}`,
    };
  }
  if (present) {
    return {
      seconds: minimum,
      note: `replaced the unusable startup_timeout_sec value with ${String(minimum)}`,
    };
  }
  return { seconds: minimum, note: `startup_timeout_sec = ${String(minimum)}` };
}

function planCodexMcpConfigFromText(params: {
  readonly nodeExecutable: string;
  readonly cliScriptPath: string;
  readonly toolProfile: string | undefined;
  readonly uninstall: boolean;
  readonly actions: SetupAction[];
  readonly writes: FileWriteInstruction[];
  readonly projectedConfigs: Map<string, string>;
  readonly targetPath: string;
  readonly existed: boolean;
  readonly existingRaw: string;
}): void {
  const {
    nodeExecutable,
    cliScriptPath,
    toolProfile,
    uninstall,
    actions,
    writes,
    projectedConfigs,
    targetPath,
    existed,
    existingRaw,
  } = params;

  if (uninstall) {
    if (!existed) {
      actions.push({
        client: "codex",
        kind: "mcp-config",
        operation: "noop",
        targetPath,
        backupPath: null,
        detail: "unchanged: Codex config.toml does not exist",
      });
      return;
    }
    const removed = removeCodexMcpServer(existingRaw);
    if (!removed.removed) {
      actions.push({
        client: "codex",
        kind: "mcp-config",
        operation: "noop",
        targetPath,
        backupPath: null,
        detail: "unchanged: no [mcp_servers.causoryn] table to remove",
      });
      return;
    }
    writes.push({ targetPath, content: removed.content, createBackup: true, defaultMode: 0o600 });
    projectedConfigs.set(path.resolve(targetPath), removed.content);
    actions.push({
      client: "codex",
      kind: "mcp-config",
      operation: "remove",
      targetPath,
      backupPath: `${targetPath}.causoryn.backup`,
      detail: "removed [mcp_servers.causoryn]",
    });
    return;
  }

  const existingEntry = existed ? readCodexMcpServer(existingRaw) : null;
  const timeout = resolveCodexStartupTimeout(existingEntry);
  const updated = upsertCodexMcpServer(existingRaw, {
    command: nodeExecutable,
    args: buildMcpArgs(cliScriptPath, "codex", {
      toolProfile,
      preserved: extractPreservedMcpArgs(existingEntry?.args),
    }),
    startupTimeoutSec: timeout.seconds,
    ...(existingEntry !== null && Object.keys(existingEntry.env).length > 0
      ? { env: existingEntry.env }
      : {}),
  });
  if (existed && existingRaw === updated) {
    projectedConfigs.set(path.resolve(targetPath), existingRaw);
    actions.push({
      client: "codex",
      kind: "mcp-config",
      operation: "noop",
      targetPath,
      backupPath: null,
      detail: "unchanged: [mcp_servers.causoryn] is already up to date",
    });
    return;
  }
  writes.push({ targetPath, content: updated, createBackup: existed, defaultMode: 0o600 });
  projectedConfigs.set(path.resolve(targetPath), updated);
  actions.push({
    client: "codex",
    kind: "mcp-config",
    operation: existed ? "update" : "create",
    targetPath,
    backupPath: existed ? `${targetPath}.causoryn.backup` : null,
    detail: `configured [mcp_servers.causoryn] (${timeout.note})`,
  });
}

export function planCodexMcpConfig(params: {
  readonly codexHomeDir: string;
  readonly nodeExecutable: string;
  readonly cliScriptPath: string;
  readonly toolProfile: string | undefined;
  readonly uninstall: boolean;
  readonly actions: SetupAction[];
  readonly writes: FileWriteInstruction[];
  readonly projectedConfigs: Map<string, string>;
}): void {
  const targetPath = path.join(params.codexHomeDir, "config.toml");
  const existed = assertConfigAndBackupTargetsSafe(targetPath);
  const existingRaw = existed ? readFileSync(targetPath, "utf8") : "";
  try {
    planCodexMcpConfigFromText({ ...params, targetPath, existed, existingRaw });
  } catch (error) {
    if (error instanceof CausorynCliError && error.code === "cli/malformed-toml") {
      throw new CausorynCliError("cli/malformed-toml", `${error.message} (${targetPath})`);
    }
    throw error;
  }
}
