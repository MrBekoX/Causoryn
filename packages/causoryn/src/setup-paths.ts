/**
 * Path resolution, host client detection, tool-profile normalization, and
 * shared planning types for `causoryn setup`.
 */
import { existsSync, type renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { StagedModeFs, TreeRemovalFs } from "./fs-guard.js";
import {
  CausorynCliError,
  HOST_CLIENT_IDS,
  SETUP_TOOL_PROFILES,
  type DirectoryOwnershipProbe,
  type HostClientId,
  type SetupAction,
  type SetupOptions,
  type SetupResult,
} from "./types.js";

export interface FileWriteInstruction {
  readonly targetPath: string;
  readonly content: string;
  readonly createBackup: boolean;
  readonly defaultMode?: number;
  /** Mode of the parent directories setup creates (default: the process umask). */
  readonly dirMode?: number;
  /**
   * Skill files: SHA-256 of the file setup decided to replace, or null when
   * it was absent. The write is refused when the file changed since then.
   */
  readonly expectedCurrentSha256?: string | null;
}

export interface FileRemoveInstruction {
  readonly targetPath: string;
  readonly mode: "skill-dir" | "skill-file";
  /** SHA-256 of the SKILL.md that was proven Causoryn's while planning; anything else is kept. */
  readonly expectedSha256: string;
}

/** New content of Causoryn's skill install record (null: remove the file). */
export interface RecordUpdate {
  readonly path: string;
  readonly content: string | null;
}

export interface PlannedExecution {
  readonly selectedClients: readonly HostClientId[];
  readonly noClientsDetected: boolean;
  readonly needsRuntimeStage: boolean;
  readonly targetRuntimeDir: string;
  readonly actions: readonly SetupAction[];
  readonly writes: readonly FileWriteInstruction[];
  readonly removals: readonly FileRemoveInstruction[];
  readonly recordUpdate: RecordUpdate | null;
  readonly projectedConfigs: ReadonlyMap<string, string>;
  /** Home and explicitly configured host directories (CWE-59 trust bases). */
  readonly trustedBases: readonly string[];
}

export type ExtendedSetupOptions = SetupOptions & {
  readonly claudeConfigDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly all?: boolean | undefined;
  readonly nodeExecutable?: string | undefined;
  readonly renameFile?: typeof renameSync | undefined;
  /** Inspection of an existing `~/.causoryn` (default: this process and file system). */
  readonly directoryProbe?: DirectoryOwnershipProbe | undefined;
  /** File system calls of the uninstall runtime removal (default: node:fs). */
  readonly treeRemovalFs?: TreeRemovalFs | undefined;
  /** File system calls that make the staged runtime private (default: node:fs). */
  readonly stagedModeFs?: StagedModeFs | undefined;
};

export type ExtendedSetupResult = SetupResult & {
  readonly message?: string | undefined;
};

function buildNoClientsDetectedMessage(uninstall: boolean): string {
  const command = uninstall ? "causoryn setup --uninstall" : "causoryn setup";
  return [
    "No supported MCP host was detected, so nothing was changed.",
    `Name the host explicitly (supported: ${HOST_CLIENT_IDS.join(", ")}), for example:`,
    `  ${command} --client claude-code`,
    `  ${command} --client codex --client zcode`,
    `  ${command} --all    (every supported host)`,
  ].join("\n");
}

/** Guidance returned (and printed by the CLI) when setup finds no host and no `--client` / `--all`. */
export const NO_CLIENTS_DETECTED_MESSAGE = buildNoClientsDetectedMessage(false);

/** Uninstall variant of {@link NO_CLIENTS_DETECTED_MESSAGE}. */
export const NO_CLIENTS_DETECTED_UNINSTALL_MESSAGE = buildNoClientsDetectedMessage(true);

export function resolveDefaultPackageRoot(): string {
  return path.dirname(path.dirname(fileURLToPath(import.meta.url)));
}

export function resolveEffectiveHomeDir(explicitHomeDir?: string): string {
  if (explicitHomeDir !== undefined && explicitHomeDir.trim().length > 0) {
    return path.resolve(explicitHomeDir);
  }
  const envHome = process.env["HOME"] ?? process.env["USERPROFILE"];
  if (envHome !== undefined && envHome.trim().length > 0) {
    return path.resolve(envHome);
  }
  return path.resolve(os.homedir());
}

export function resolveEffectiveCodexHomeDir(
  homeDir: string,
  explicitCodexHomeDir?: string,
  explicitHomeProvided = false,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicitCodexHomeDir !== undefined && explicitCodexHomeDir.trim().length > 0) {
    return path.resolve(explicitCodexHomeDir);
  }
  if (!explicitHomeProvided || env !== process.env) {
    const envCodex = env["CODEX_HOME"];
    if (envCodex !== undefined && envCodex.trim().length > 0) {
      return path.resolve(envCodex);
    }
  }
  return path.join(homeDir, ".codex");
}

export function resolveEffectiveClaudeConfigDir(
  explicitClaudeConfigDir?: string,
  explicitHomeProvided = false,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (explicitClaudeConfigDir !== undefined && explicitClaudeConfigDir.trim().length > 0) {
    return path.resolve(explicitClaudeConfigDir);
  }
  if (!explicitHomeProvided || env !== process.env) {
    const envClaude = env["CLAUDE_CONFIG_DIR"];
    if (envClaude !== undefined && envClaude.trim().length > 0) {
      return path.resolve(envClaude);
    }
  }
  return null;
}

export function getClaudeConfigFilePath(
  homeDir: string,
  claudeConfigDir?: string | null,
): string {
  return claudeConfigDir !== undefined && claudeConfigDir !== null
    ? path.join(claudeConfigDir, ".claude.json")
    : path.join(homeDir, ".claude.json");
}

export function getHostSkillsDir(
  homeDir: string,
  client: HostClientId,
  claudeConfigDir?: string | null,
): string {
  switch (client) {
    case "antigravity":
      return path.join(homeDir, ".gemini", "config", "skills");
    case "claude-code":
      return claudeConfigDir !== undefined && claudeConfigDir !== null
        ? path.join(claudeConfigDir, "skills")
        : path.join(homeDir, ".claude", "skills");
    case "codex":
      return path.join(homeDir, ".agents", "skills");
    case "zcode":
      return path.join(homeDir, ".zcode", "skills");
  }
}

export function detectInstalledClients(
  homeDir: string,
  codexHomeDir: string,
  claudeConfigDir?: string | null,
): HostClientId[] {
  const detected: HostClientId[] = [];
  if (
    existsSync(path.join(homeDir, ".gemini", "antigravity")) ||
    existsSync(path.join(homeDir, ".gemini", "config", "mcp_config.json"))
  ) {
    detected.push("antigravity");
  }
  const claudeDetected =
    claudeConfigDir !== undefined && claudeConfigDir !== null
      ? existsSync(claudeConfigDir) || existsSync(path.join(claudeConfigDir, ".claude.json"))
      : existsSync(path.join(homeDir, ".claude.json")) || existsSync(path.join(homeDir, ".claude"));
  if (claudeDetected) {
    detected.push("claude-code");
  }
  if (
    existsSync(codexHomeDir) ||
    existsSync(path.join(codexHomeDir, "config.toml"))
  ) {
    detected.push("codex");
  }
  if (
    existsSync(path.join(homeDir, ".zcode")) ||
    existsSync(path.join(homeDir, ".zcode", "cli", "config.json"))
  ) {
    detected.push("zcode");
  }
  return detected;
}

export function resolveSkillsSourceDir(packageRoot: string): string {
  const inPkg = path.join(packageRoot, "skills");
  if (existsSync(path.join(inPkg, "causoryn", "SKILL.md"))) {
    return inPkg;
  }
  const repoCandidate = path.join(path.dirname(path.dirname(packageRoot)), "skills");
  if (existsSync(path.join(repoCandidate, "causoryn", "SKILL.md"))) {
    return repoCandidate;
  }
  return inPkg;
}

/** Validates and normalizes a `--tool-profile` value. */
export function normalizeSetupToolProfile(raw: string): string {
  const supported = SETUP_TOOL_PROFILES.join(", ");
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new CausorynCliError(
      "cli/invalid-arguments",
      `--tool-profile cannot be empty. Supported values: ${supported} (or a comma-separated combination such as wiki,history)`,
    );
  }
  const profiles: string[] = [];
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!(SETUP_TOOL_PROFILES as readonly string[]).includes(token)) {
      throw new CausorynCliError(
        "cli/invalid-arguments",
        `Invalid --tool-profile value "${token}". Supported values: ${supported} (or a comma-separated combination such as wiki,history)`,
      );
    }
    if (!profiles.includes(token)) {
      profiles.push(token);
    }
  }
  return profiles.join(",");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Own property `key` of `obj` (never an inherited one), or undefined. */
export function ownValue(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/** Copy of `source`'s own enumerable properties into a null-prototype object. */
export function nullPrototypeCopy(source: Record<string, unknown>): Record<string, unknown> {
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    copy[key] = source[key];
  }
  return copy;
}

/** Keys never copied from a migrated JSON object (CWE-1321). */
export const RESERVED_OBJECT_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function normalizePathSlashes(value: string): string {
  const normalized = value.replace(/[\\/]+/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
