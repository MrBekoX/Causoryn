import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  inspectLinkTargets,
  isUncOrDevicePath,
  LINK_TARGET_INSPECTION_ENABLED,
} from "@causoryn/workspace";

import {
  isInsideResolvedDirs,
  isSameAsResolvedDirs,
  isSameComparablePath,
  isSameOrInsideComparable,
  normalizeComparablePath,
  resolveNativeRealOrLexical,
  resolveRealOrLexical,
  stripWin32DevicePrefix,
  toResolvedDirEntry,
  type ResolvedDirEntry,
} from "./path-utils.js";
import {
  causorynInstallVerdict,
  hasPluginInstallMarkers,
  isMonorepoWorkspaceRoot,
  probeMarkerExists,
} from "./root-markers.js";

export interface SafeProjectRootOptions {
  readonly homeDir?: string;
  readonly baseDataDir?: string;
  readonly dataDir?: string;
  readonly zcodePluginDataDir?: string;
  readonly forbiddenDirs?: readonly string[];
  readonly scriptPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export type ProjectRootSafetyResult =
  | { readonly safe: true; readonly canonicalRoot: string }
  | { readonly safe: false; readonly reason: string };

function deriveForbiddenPluginDirs(
  homeDir: string,
  options: SafeProjectRootOptions,
): ResolvedDirEntry[] {
  const env = options.env ?? process.env;
  const rawDirs: string[] = [...(options.forbiddenDirs ?? [])];

  if (homeDir.trim().length > 0) {
    rawDirs.push(
      path.join(homeDir, ".causoryn", "runtime"),
      path.join(homeDir, ".gemini"),
      path.join(homeDir, ".antigravity"),
      path.join(homeDir, ".claude", "plugins"),
      path.join(homeDir, ".zcode", "plugins"),
      path.join(homeDir, ".codex", "plugins"),
      path.join(homeDir, ".agents", "plugins"),
    );
  }

  for (const envKey of ["CLAUDE_PLUGIN_ROOT", "ZCODE_PLUGIN_ROOT"] as const) {
    const envDir = env[envKey]?.trim();
    if (envDir !== undefined && envDir.length > 0) {
      rawDirs.push(envDir);
    }
  }

  const entries: ResolvedDirEntry[] = [];
  for (const rawDir of rawDirs) {
    if (rawDir.trim().length === 0) continue;
    entries.push(toResolvedDirEntry(rawDir));
  }

  const scriptCandidate = options.scriptPath ?? process.argv[1];
  if (scriptCandidate !== undefined && scriptCandidate.trim().length > 0) {
    const resolvedScript = resolveRealOrLexical(scriptCandidate);
    let scriptDir = resolvedScript;
    try {
      if (!statSync(resolvedScript).isDirectory()) {
        scriptDir = path.dirname(resolvedScript);
      }
    } catch {
      scriptDir = path.dirname(resolvedScript);
    }

    if (
      !isMonorepoWorkspaceRoot(scriptDir, entries) &&
      probeMarkerExists(scriptDir, ["bundle-manifest.json"]).kind !== "absent"
    ) {
      entries.push(toResolvedDirEntry(scriptDir));
    }

    let cursor = scriptDir;
    while (true) {
      if (hasPluginInstallMarkers(cursor, entries)) {
        entries.push(toResolvedDirEntry(cursor));
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  return entries;
}

/**
 * Credential and tool configuration directories below the home directory; the
 * directory itself and everything inside it is rejected as a project root.
 * Platform independent on purpose (deterministic, and harmless where absent).
 */
const SENSITIVE_HOME_SUBDIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".claude",
  ".codex",
  ".zcode",
  ".config",
  ".docker",
  ".azure",
  ".gcloud",
  ".npm",
  ".cargo",
  "Library",
  path.join("AppData", "Roaming"),
  path.join("AppData", "Local"),
] as const;

/** Environment-named per-user application data directories (Windows profile layout). */
const SENSITIVE_ENV_DIR_KEYS = ["APPDATA", "LOCALAPPDATA"] as const;

/**
 * Environment-named host configuration directories that may live anywhere, not
 * only below the home directory: Codex's `CODEX_HOME` (credentials in
 * `auth.json`; Codex passes it to the server through `env_vars`) and Claude
 * Code's `CLAUDE_CONFIG_DIR`. Used only when the value is an absolute local
 * path; a UNC or device value is ignored, never touched.
 */
const SENSITIVE_HOST_CONFIG_ENV_KEYS = ["CODEX_HOME", "CLAUDE_CONFIG_DIR"] as const;

const POSIX_SYSTEM_DIRS = [
  "/etc",
  "/private/etc",
  "/System",
  "/usr",
  "/proc",
  "/sys",
  "/root",
  "/bin",
  "/sbin",
  "/lib",
  "/dev",
] as const;

/**
 * Exact-match denied directories on POSIX: these bare roots are rejected, while
 * nested project subdirectories (e.g. `/tmp/causoryn-test-xxx` or macOS
 * `/var/folders/.../T/causoryn-test-xxx`) remain allowed.
 */
const POSIX_EXACT_DENIED_DIRS = [
  "/tmp",
  "/private/tmp",
  "/var",
  "/private/var",
  "/var/tmp",
  "/private/var/tmp",
  "/home",
  "/Users",
] as const;

const WINDOWS_FALLBACK_SYSTEM_DIRS = [
  "C:\\Windows",
  "C:\\Program Files",
  "C:\\Program Files (x86)",
  "C:\\ProgramData",
] as const;

const WINDOWS_SYSTEM_ENV_KEYS = [
  "SystemRoot",
  "WINDIR",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramData",
] as const;

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (process.platform === "win32") {
    const target = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === target) {
        return v;
      }
    }
  }
  return undefined;
}

/**
 * Every spelling of a directory used by the sensitive-directory comparison:
 * lexical, realpath and native long-name form. A directory reached through a
 * link to a UNC/device target is compared lexically only (never followed).
 */
function sensitivePathForms(dir: string): string[] {
  const lexical = path.resolve(dir);
  if (isUncOrDevicePath(dir) || isUncOrDevicePath(lexical)) {
    return [lexical];
  }
  if (LINK_TARGET_INSPECTION_ENABLED && !inspectLinkTargets(lexical).ok) {
    return [lexical];
  }
  return [lexical, resolveRealOrLexical(lexical), resolveNativeRealOrLexical(lexical)];
}

function deriveSensitiveUserDirs(homeDir: string, env: NodeJS.ProcessEnv): string[][] {
  const rawDirs: string[] = [];
  if (homeDir.trim().length > 0) {
    for (const subdir of SENSITIVE_HOME_SUBDIRS) {
      rawDirs.push(path.join(homeDir, subdir));
    }
  }
  for (const key of SENSITIVE_ENV_DIR_KEYS) {
    const value = readEnvValue(env, key)?.trim();
    if (value !== undefined && value.length > 0 && path.isAbsolute(value)) {
      rawDirs.push(value);
    }
  }
  for (const key of SENSITIVE_HOST_CONFIG_ENV_KEYS) {
    const value = readEnvValue(env, key)?.trim();
    if (
      value !== undefined &&
      value.length > 0 &&
      !value.includes("\0") &&
      path.isAbsolute(value) &&
      !isUncOrDevicePath(value)
    ) {
      rawDirs.push(value);
    }
  }
  return rawDirs.map(sensitivePathForms);
}

function anyFormSameOrInside(targets: readonly string[], containers: readonly string[]): boolean {
  return targets.some((target) => containers.some((container) => isSameOrInsideComparable(target, container)));
}

/**
 * Same-or-inside test against the sensitive directories. The OS temp directory
 * may itself live inside one (Windows: %LOCALAPPDATA%\Temp); projects inside the
 * temp directory stay usable there, while the bare temp root is rejected
 * separately as an exact system directory.
 */
function isInsideSensitiveUserDir(
  candidateForms: readonly string[],
  homeDir: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const rawTemp = os.tmpdir().trim();
  const tempForms = rawTemp.length === 0 || isUncOrDevicePath(rawTemp) ? [] : sensitivePathForms(rawTemp);
  for (const entryForms of deriveSensitiveUserDirs(homeDir, env)) {
    if (!anyFormSameOrInside(candidateForms, entryForms)) continue;
    if (
      tempForms.length > 0 &&
      anyFormSameOrInside(tempForms, entryForms) &&
      anyFormSameOrInside(candidateForms, tempForms)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function deriveSystemDirs(env: NodeJS.ProcessEnv): ResolvedDirEntry[] {
  const rawDirs: string[] = [];
  if (process.platform === "win32") {
    for (const key of WINDOWS_SYSTEM_ENV_KEYS) {
      const value = readEnvValue(env, key)?.trim();
      if (value !== undefined && value.length > 0) {
        rawDirs.push(value);
      }
    }
    for (const fallback of WINDOWS_FALLBACK_SYSTEM_DIRS) {
      rawDirs.push(fallback);
    }
  } else {
    for (const dir of POSIX_SYSTEM_DIRS) {
      rawDirs.push(dir);
    }
  }

  const seen = new Set<string>();
  const entries: ResolvedDirEntry[] = [];
  for (const rawDir of rawDirs) {
    if (rawDir.trim().length === 0) continue;
    const comparable = normalizeComparablePath(rawDir);
    if (seen.has(comparable)) continue;
    seen.add(comparable);
    entries.push(toResolvedDirEntry(rawDir));
  }
  return entries;
}

function deriveExactDeniedDirs(): ResolvedDirEntry[] {
  const rawDirs: string[] = [];
  const osTmp = os.tmpdir().trim();
  if (osTmp.length > 0 && !isUncOrDevicePath(osTmp)) {
    rawDirs.push(osTmp);
  }
  if (process.platform !== "win32") {
    for (const dir of POSIX_EXACT_DENIED_DIRS) {
      rawDirs.push(dir);
    }
  }

  const seen = new Set<string>();
  const entries: ResolvedDirEntry[] = [];
  for (const rawDir of rawDirs) {
    const comparable = normalizeComparablePath(rawDir);
    if (seen.has(comparable)) continue;
    seen.add(comparable);
    entries.push(toResolvedDirEntry(rawDir));
  }
  return entries;
}

/**
 * Inspects whether a candidate working directory is a safe project root,
 * returning the canonical root or a specific rejection reason.
 */
export function inspectProjectRootSafety(
  candidatePath: string,
  options: SafeProjectRootOptions = {},
): ProjectRootSafetyResult {
  if (candidatePath.trim().length === 0 || candidatePath.includes("\0")) {
    return { safe: false, reason: "empty or invalid path" };
  }

  // Lexical UNC / Win32 device path pre-check BEFORE any filesystem syscall
  // (prevents outbound SMB/NTLM handshake via realpathSync / statSync).
  if (isUncOrDevicePath(candidatePath) || isUncOrDevicePath(candidatePath.trim())) {
    return { safe: false, reason: "unc-or-device-path" };
  }

  const lexicalCandidate = path.resolve(candidatePath);
  if (isUncOrDevicePath(lexicalCandidate)) {
    return { safe: false, reason: "unc-or-device-path" };
  }
  // Links whose target is a UNC/device path are rejected before realpathSync follows them.
  if (LINK_TARGET_INSPECTION_ENABLED) {
    const inspection = inspectLinkTargets(lexicalCandidate);
    if (!inspection.ok) {
      return { safe: false, reason: inspection.reason };
    }
  }

  let real: string;
  try {
    real = stripWin32DevicePrefix(realpathSync(lexicalCandidate));
    if (!statSync(real).isDirectory()) {
      return { safe: false, reason: `not a directory: ${real}` };
    }
  } catch {
    return { safe: false, reason: `unresolvable directory: ${candidatePath}` };
  }

  // 1) Filesystem roots (/, C:\, D:\, etc.)
  if (path.dirname(real) === real || path.parse(real).root === real) {
    return { safe: false, reason: `filesystem root rejected: ${real}` };
  }

  // 2) User home directory ($HOME) and all of its ancestors (e.g. /home, /Users, C:\Users)
  const rawHome = options.homeDir ?? os.homedir();
  // Native long-name form of the candidate (8.3 short names expanded) for the
  // home and sensitive-directory comparisons below.
  const realNative = resolveNativeRealOrLexical(real);
  if (rawHome.trim().length > 0 && !isUncOrDevicePath(rawHome)) {
    const realHome = resolveRealOrLexical(rawHome);
    const homeForms = sensitivePathForms(rawHome);
    if (
      isSameComparablePath(real, rawHome) ||
      isSameComparablePath(real, realHome) ||
      homeForms.some((homeForm) => isSameComparablePath(realNative, homeForm))
    ) {
      return { safe: false, reason: `user home directory ($HOME) rejected: ${real}` };
    }
    if (
      isSameOrInsideComparable(rawHome, real) ||
      isSameOrInsideComparable(realHome, real) ||
      homeForms.some((homeForm) => isSameOrInsideComparable(homeForm, realNative))
    ) {
      return { safe: false, reason: "home-ancestor-directory" };
    }
  }

  // 3) Causoryn data directories (~/.causoryn, ZCODE_PLUGIN_DATA, --data-dir, baseDataDir) and their subtrees
  const env = options.env ?? process.env;
  const dataDirs = [
    rawHome.trim().length > 0 ? path.join(rawHome, ".causoryn") : undefined,
    options.baseDataDir,
    options.dataDir,
    options.zcodePluginDataDir ?? env["ZCODE_PLUGIN_DATA"],
  ];
  for (const rawDataDir of dataDirs) {
    if (rawDataDir === undefined || rawDataDir.trim().length === 0) continue;
    if (isUncOrDevicePath(rawDataDir)) continue;
    const realDataDir = resolveRealOrLexical(rawDataDir);
    if (
      isSameOrInsideComparable(real, rawDataDir) ||
      isSameOrInsideComparable(real, realDataDir)
    ) {
      return { safe: false, reason: `Causoryn data directory rejected: ${real}` };
    }
  }

  // 4) Forbidden plugin/bundle/runtime installation directories (before isMonorepoWorkspaceRoot)
  const forbiddenEntries = deriveForbiddenPluginDirs(rawHome, options);
  if (isInsideResolvedDirs(real, real, forbiddenEntries)) {
    return { safe: false, reason: "plugin-install-directory" };
  }

  // 5) Sensitive credential/tool configuration directories (SENSITIVE_HOME_SUBDIRS,
  //    %APPDATA%, %LOCALAPPDATA%, $CODEX_HOME, $CLAUDE_CONFIG_DIR), compared in
  //    lexical, realpath and native forms.
  if (isInsideSensitiveUserDir([lexicalCandidate, real, realNative], rawHome, env)) {
    return { safe: false, reason: "sensitive-directory" };
  }

  // 6) OS system directories and exact-match denied roots (/tmp, /var, os.tmpdir()).
  const systemEntries = deriveSystemDirs(env);
  if (isInsideResolvedDirs(lexicalCandidate, real, systemEntries)) {
    return { safe: false, reason: "system-directory" };
  }
  const exactDeniedEntries = deriveExactDeniedDirs();
  if (isSameAsResolvedDirs(lexicalCandidate, real, exactDeniedEntries)) {
    return { safe: false, reason: "system-directory" };
  }

  // Reject if the candidate itself (or a non-monorepo ancestor) is a Causoryn plugin install.
  // A plugin/bundle marker behind a UNC/device link rejects the root (fail closed, never followed).
  let ancestorCursor = real;
  while (true) {
    const verdict = causorynInstallVerdict(ancestorCursor, forbiddenEntries);
    if (verdict.kind === "unsafe-link") {
      return { safe: false, reason: verdict.reason };
    }
    if (verdict.kind === "causoryn-install") {
      return {
        safe: false,
        reason: "plugin-install-directory",
      };
    }
    const parent = path.dirname(ancestorCursor);
    if (parent === ancestorCursor) break;
    ancestorCursor = parent;
  }

  return { safe: true, canonicalRoot: real };
}

/**
 * Returns whether a candidate directory is a safe user project root for
 * `--allow-cwd` or MCP `roots/list` binding.
 */
export function isSafeProjectRoot(
  candidatePath: string,
  options: SafeProjectRootOptions = {},
): boolean {
  return inspectProjectRootSafety(candidatePath, options).safe;
}
