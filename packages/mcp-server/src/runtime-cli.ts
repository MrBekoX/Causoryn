/**
 * Zero-config MCP CLI flags, safe `--allow-cwd` project-root filter,
 * `--auto-data-dir` outside-workspace data directory preparation, and dynamic
 * MCP `roots/list` + `notifications/roots/list_changed` + Codex sandbox-state
 * workspace binder.
 */
export {
  DEFAULT_INDEX_WAIT_MS,
  McpCliUsageError,
  parseMcpCliArgs,
  parseToolProfile,
  resolveEffectiveOutputSchemaProfile,
  resolveEffectiveToolProfile,
  resolveIndexWaitTimeoutMs,
  resolveMcpServerSettings,
} from "./runtime/cli-args.js";
export type { McpServerSettings, ParsedMcpCliArgs } from "./runtime/cli-args.js";

export {
  inspectProjectRootSafety,
  isSafeProjectRoot,
} from "./runtime/root-safety.js";
export type {
  ProjectRootSafetyResult,
  SafeProjectRootOptions,
} from "./runtime/root-safety.js";

export {
  SHARED_WORKSPACE_DB_FILE,
  deriveWorkspaceSlug,
  prepareWorkspaceDatabase,
  resolveBaseDataDir,
  resolveDataDirCandidates,
  selectWorkspaceDbPath,
  versionedWorkspaceDbFileName,
} from "./runtime/data-dir.js";
export type {
  BaseDataDirOptions,
  DataDirCandidate,
  DataDirCandidates,
  DataDirSource,
} from "./runtime/data-dir.js";

export { buildWorkspaceAutoConfig } from "./runtime/auto-config.js";
export type { WorkspaceAutoConfigOptions } from "./runtime/auto-config.js";

export { createDynamicCausorynContext } from "./runtime/dynamic-context.js";
export type { DynamicCausorynContext } from "./runtime/dynamic-context.js";

export { attachMcpRootsWorkspaceBinder } from "./runtime/roots-binder.js";
export type {
  AttachMcpRootsBinderOptions,
  McpRootsWorkspaceBinder,
} from "./runtime/roots-binder.js";
