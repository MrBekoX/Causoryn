/**
 * ZCode (`~/.zcode/cli/config.json`) MCP configuration planner and hardened
 * `~/.agents/mcp.json` fallback migration for `causoryn setup`.
 */
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import { assertSafeWritePath, readRegularFileText } from "./fs-guard.js";
import { buildJsonCausorynEntry, parseJsonObjectStrict } from "./setup-configs.js";
import { assertConfigAndBackupTargetsSafe } from "./setup-io.js";
import {
  isPlainObject,
  nullPrototypeCopy,
  ownValue,
  RESERVED_OBJECT_KEYS,
  type FileWriteInstruction,
} from "./setup-paths.js";
import { CausorynCliError, type SetupAction } from "./types.js";

/** Largest `~/.agents/mcp.json` setup reads for the ZCode migration (bytes). */
const ZCODE_FALLBACK_MAX_BYTES = 1024 * 1024;

function readZcodeFallbackDoc(
  fallbackPath: string,
  trustedBases: readonly string[],
): Record<string, unknown> | null {
  try {
    lstatSync(fallbackPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new CausorynCliError(
      "cli/io-error",
      `Could not read the ZCode fallback config status (${fallbackPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  assertSafeWritePath(fallbackPath, trustedBases, { purpose: "read" });
  const read = readRegularFileText(fallbackPath, ZCODE_FALLBACK_MAX_BYTES);
  if (read.kind === "missing") return null;
  if (read.kind !== "ok") {
    let reason = "it is not a regular file";
    try {
      const st = lstatSync(fallbackPath);
      if (st.isSymbolicLink()) {
        reason = "it is a symbolic link (CWE-59)";
      } else if (st.isFile() && st.size > ZCODE_FALLBACK_MAX_BYTES) {
        reason = "it is larger than 1 MiB";
      }
    } catch {
      // Keep the generic reason.
    }
    throw new CausorynCliError(
      "cli/io-error",
      `Refusing to read the ZCode fallback config ${fallbackPath}: ${reason}. ` +
        'Replace it with a regular file, or add its servers to "mcp.servers" in ~/.zcode/cli/config.json by hand, then run setup again.',
    );
  }
  return parseJsonObjectStrict(read.text, fallbackPath);
}

function normalizeFallbackServerEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const kept = Object.entries(entry).filter(([key]) => !RESERVED_OBJECT_KEYS.has(key));
  const needsType = typeof ownValue(entry, "command") === "string" && !Object.hasOwn(entry, "type");
  return Object.fromEntries(needsType ? [["type", "stdio"], ...kept] : kept);
}

export function planZcodeMcpConfig(params: {
  readonly homeDir: string;
  readonly nodeExecutable: string;
  readonly cliScriptPath: string;
  readonly toolProfile: string | undefined;
  readonly uninstall: boolean;
  readonly actions: SetupAction[];
  readonly writes: FileWriteInstruction[];
  readonly projectedConfigs: Map<string, string>;
  readonly trustedBases: readonly string[];
}): void {
  const {
    homeDir,
    nodeExecutable,
    cliScriptPath,
    toolProfile,
    uninstall,
    actions,
    writes,
    projectedConfigs,
    trustedBases,
  } = params;
  const targetPath = path.join(homeDir, ".zcode", "cli", "config.json");
  const fallbackPath = path.join(homeDir, ".agents", "mcp.json");

  const existed = assertConfigAndBackupTargetsSafe(targetPath);
  let existingRaw: string | null = null;
  let doc: Record<string, unknown> = {};
  if (existed) {
    existingRaw = readFileSync(targetPath, "utf8");
    doc = parseJsonObjectStrict(existingRaw, targetPath);
  }

  const mcpRaw = ownValue(doc, "mcp");
  if (mcpRaw !== undefined && !isPlainObject(mcpRaw)) {
    throw new CausorynCliError(
      "cli/malformed-json",
      `The "mcp" field must be a JSON object (${targetPath})`,
    );
  }
  const mcpObj: Record<string, unknown> = isPlainObject(mcpRaw) ? { ...mcpRaw } : {};

  const serversRaw = ownValue(mcpObj, "servers");
  if (serversRaw !== undefined && !isPlainObject(serversRaw)) {
    throw new CausorynCliError(
      "cli/malformed-json",
      `The "mcp.servers" field must be a JSON object (${targetPath})`,
    );
  }
  const hadServersDefined = isPlainObject(serversRaw);
  const servers = nullPrototypeCopy(isPlainObject(serversRaw) ? serversRaw : {});

  if (uninstall) {
    if (!existed || !Object.hasOwn(servers, "causoryn")) {
      actions.push({
        client: "zcode",
        kind: "mcp-config",
        operation: "noop",
        targetPath,
        backupPath: null,
        detail: "unchanged: no ZCode mcp.servers.causoryn entry to remove",
      });
      return;
    }
    delete servers["causoryn"];
    let nextMcp: Record<string, unknown> | undefined;
    if (Object.keys(servers).length === 0) {
      delete mcpObj["servers"];
      nextMcp = Object.keys(mcpObj).length > 0 ? mcpObj : undefined;
    } else {
      nextMcp = { ...mcpObj, servers };
    }
    const nextDoc: Record<string, unknown> = { ...doc };
    if (nextMcp === undefined) {
      delete nextDoc["mcp"];
    } else {
      nextDoc["mcp"] = nextMcp;
    }
    const nextRaw = `${JSON.stringify(nextDoc, null, 2)}\n`;
    if (existingRaw === nextRaw) {
      projectedConfigs.set(path.resolve(targetPath), existingRaw);
      actions.push({
        client: "zcode",
        kind: "mcp-config",
        operation: "noop",
        targetPath,
        backupPath: null,
        detail: "unchanged: ZCode mcp.servers.causoryn already removed",
      });
      return;
    }
    writes.push({ targetPath, content: nextRaw, createBackup: true, defaultMode: 0o600 });
    projectedConfigs.set(path.resolve(targetPath), nextRaw);
    actions.push({
      client: "zcode",
      kind: "mcp-config",
      operation: "remove",
      targetPath,
      backupPath: `${targetPath}.causoryn.backup`,
      detail: "removed ZCode mcp.servers.causoryn",
    });
    return;
  }

  const fallbackDoc = hadServersDefined ? null : readZcodeFallbackDoc(fallbackPath, trustedBases);
  const skippedFallbackNames: string[] = [];
  if (fallbackDoc !== null) {
    const fallbackServers = ownValue(fallbackDoc, "mcpServers");
    if (fallbackServers !== undefined && !isPlainObject(fallbackServers)) {
      throw new CausorynCliError(
        "cli/malformed-json",
        `The "mcpServers" field must be a JSON object (${fallbackPath})`,
      );
    }
    if (isPlainObject(fallbackServers)) {
      for (const name of Object.keys(fallbackServers)) {
        if (name === "causoryn") continue;
        if (RESERVED_OBJECT_KEYS.has(name)) {
          skippedFallbackNames.push(name);
          continue;
        }
        const entry = fallbackServers[name];
        servers[name] = isPlainObject(entry) ? normalizeFallbackServerEntry(entry) : entry;
      }
    }
  }

  servers["causoryn"] = buildJsonCausorynEntry({
    includeStdioType: true,
    nodeExecutable,
    cliScriptPath,
    client: "zcode",
    toolProfile,
    existingEntry: ownValue(servers, "causoryn"),
    fieldPath: "mcp.servers.causoryn",
    targetPath,
  });

  const nextDoc: Record<string, unknown> = {
    ...doc,
    mcp: {
      ...mcpObj,
      servers,
    },
  };
  const nextRaw = `${JSON.stringify(nextDoc, null, 2)}\n`;
  if (existed && existingRaw === nextRaw) {
    projectedConfigs.set(path.resolve(targetPath), existingRaw);
    actions.push({
      client: "zcode",
      kind: "mcp-config",
      operation: "noop",
      targetPath,
      backupPath: null,
      detail: "unchanged: mcp.servers.causoryn is already up to date",
    });
    return;
  }
  writes.push({ targetPath, content: nextRaw, createBackup: existed, defaultMode: 0o600 });
  projectedConfigs.set(path.resolve(targetPath), nextRaw);
  actions.push({
    client: "zcode",
    kind: "mcp-config",
    operation: existed ? "update" : "create",
    targetPath,
    backupPath: existed ? `${targetPath}.causoryn.backup` : null,
    detail:
      fallbackDoc !== null
        ? `configured mcp.servers.causoryn (kept the fallback servers from ~/.agents/mcp.json${
            skippedFallbackNames.length > 0
              ? `; did not import the reserved server names ${skippedFallbackNames.join(", ")}`
              : ""
          })`
        : "configured mcp.servers.causoryn",
  });
}
