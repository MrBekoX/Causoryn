import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { sha256Hex, utf8Encode } from "@causoryn/domain";
import { isUncOrDevicePath } from "@causoryn/workspace";

import {
  CausorynConfigError,
  parseCausorynServerConfig,
  type CausorynServerConfig,
} from "../config.js";
import {
  recordIgnoreDiscoveryNoticeFile,
  rememberIgnoreDiscoveryOutcome,
} from "../ignore-discovery-notice.js";
import { logLine } from "../log-escape.js";
import { rememberVerifiedWindowsDataPaths } from "../windows-data-acl.js";
import {
  discoverWorkspaceIgnoreConfig,
  type IgnoreDiscoveryBudgets,
} from "../workspace-ignore-discovery.js";
import { DataDirUnusableError } from "./data-dir-security.js";
import {
  deriveWorkspaceSlug,
  prepareWorkspaceDataDir,
  resolveDataDirCandidates,
  type PreparedWorkspaceDataDir,
} from "./data-dir.js";
import {
  isPlainObject,
  normalizeComparablePath,
  SAFE_CLIENT_ID_PATTERN,
  stripWin32DevicePrefix,
} from "./path-utils.js";

/**
 * Ignore discovery of `root`; a run that stopped at one of its total work
 * budgets is reported on stderr, and startup goes on with the patterns
 * accepted before that point. `buildWorkspaceAutoConfig` also records the
 * outcome with the configuration (`ignore-discovery-notice.ts`), so
 * `causoryn_status` and the index jobs report it too.
 */
function discoverIgnoreConfigReported(
  root: string,
  hasExplicitIgnore: boolean,
  logger: ((message: string) => void) | undefined,
  budgets: IgnoreDiscoveryBudgets | undefined,
): ReturnType<typeof discoverWorkspaceIgnoreConfig> {
  const discovery = discoverWorkspaceIgnoreConfig(root, {
    hasExplicitIgnore,
    ...(budgets === undefined ? {} : { budgets }),
  });
  if (discovery.limitReached !== undefined) {
    const log =
      logger ??
      ((message: string): void => {
        console.error(message);
      });
    log(
      discovery.limitReached === "negation-work"
        ? logLine`[causoryn] ignore discovery reached its negation-work budget in ${root}; later ignore entries were kept without the negation check, so files that a "!" rule re-includes may be ignored (the workspace has unusually large ignore files)`
        : logLine`[causoryn] ignore discovery stopped at its ${discovery.limitReached} budget in ${root}; the ignore patterns accepted before that point are used and later nested .gitignore files were not read, so files they ignore may be indexed (the workspace has unusually large ignore files or unusually wide directories)`,
    );
  }
  return discovery;
}

function mergeExtraIgnore(
  baseExtraIgnore: unknown,
  gitignorePatterns: readonly string[],
): unknown {
  if (gitignorePatterns.length === 0) {
    return baseExtraIgnore;
  }
  const existing = Array.isArray(baseExtraIgnore) ? baseExtraIgnore : [];
  const merged: unknown[] = [...existing];
  const seen = new Set<string>(existing.filter((x): x is string => typeof x === "string"));
  for (const pattern of gitignorePatterns) {
    if (!seen.has(pattern)) {
      seen.add(pattern);
      merged.push(pattern);
    }
  }
  return merged;
}

/**
 * The `.gitignore`-origin fields of the merged configuration: the discovered
 * patterns that the caller's own `extraIgnore` does not already hold are marked
 * as `gitignorePatterns` (a caller's entry stays a configuration pattern,
 * folded on every platform), and `gitignoreIgnoreCase` is set when the
 * repository's `core.ignorecase` is true.
 */
function gitignoreOriginFields(
  rawBase: Record<string, unknown>,
  baseExtraIgnore: unknown,
  discovery: ReturnType<typeof discoverWorkspaceIgnoreConfig> | undefined,
): Record<string, unknown> {
  if (discovery === undefined) return {};
  const callerEntries = new Set(
    (Array.isArray(baseExtraIgnore) ? baseExtraIgnore : []).filter((x): x is string => typeof x === "string"),
  );
  const added = discovery.extraIgnore.filter((pattern) => !callerEntries.has(pattern));
  const gitignorePatterns = mergeExtraIgnore(
    Object.hasOwn(rawBase, "gitignorePatterns") ? rawBase["gitignorePatterns"] : undefined,
    added,
  );
  return {
    ...(gitignorePatterns !== undefined ? { gitignorePatterns } : {}),
    ...(discovery.gitignoreIgnoreCase === true ? { gitignoreIgnoreCase: true } : {}),
  };
}

export interface WorkspaceAutoConfigOptions {
  readonly roots: readonly string[];
  readonly autoDataDir: boolean;
  readonly dataDir?: string;
  readonly client?: string;
  readonly rawBaseConfig?: unknown;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** stderr logger for data-dir notices (default `console.error`). */
  readonly logger?: (message: string) => void;
  /** Lower total budgets for ignore discovery than the defaults (tests). */
  readonly ignoreDiscoveryBudgets?: IgnoreDiscoveryBudgets;
}

/**
 * Merges CLI roots, `--auto-data-dir` / `--data-dir` setup, ignore discovery,
 * and optional `CAUSORYN_CONFIG` base fields into a validated
 * `CausorynServerConfig`. Rejects with `CausorynConfigError` before creating
 * any directory if a path could write inside an authorized workspace root.
 */
export function buildWorkspaceAutoConfig(
  options: WorkspaceAutoConfigOptions,
): CausorynServerConfig {
  const rawBase = options.rawBaseConfig ?? {};
  if (!isPlainObject(rawBase)) {
    return parseCausorynServerConfig(rawBase);
  }

  const hasExplicitIgnore =
    Object.hasOwn(rawBase, "ignore") && rawBase["ignore"] !== undefined;
  const baseExtraIgnore = Object.hasOwn(rawBase, "extraIgnore")
    ? rawBase["extraIgnore"]
    : undefined;

  const baseAllowRoots =
    Object.hasOwn(rawBase, "allowRoots") && Array.isArray(rawBase["allowRoots"])
      ? (rawBase["allowRoots"] as unknown[])
      : [];
  const rawRoots: string[] =
    options.roots.length > 0
      ? [...options.roots]
      : baseAllowRoots.map((entry) => String(entry));
  for (const rawRoot of rawRoots) {
    if (isUncOrDevicePath(rawRoot) || isUncOrDevicePath(rawRoot.trim())) {
      throw new CausorynConfigError([
        `allowRoot must not be a UNC or Win32 device path: ${rawRoot}`,
      ]);
    }
  }
  const effectiveRoots: string[] =
    options.roots.length > 0
      ? options.roots.map((r) => path.resolve(r))
      : rawRoots;
  for (const resolvedRoot of effectiveRoots) {
    if (isUncOrDevicePath(resolvedRoot)) {
      throw new CausorynConfigError([
        `allowRoot must not be a UNC or Win32 device path: ${resolvedRoot}`,
      ]);
    }
  }

  if (!options.autoDataDir || effectiveRoots.length === 0) {
    const firstRoot = effectiveRoots[0];
    const canDiscoverPrimary =
      firstRoot !== undefined &&
      typeof firstRoot === "string" &&
      !isUncOrDevicePath(firstRoot) &&
      path.isAbsolute(firstRoot) &&
      !firstRoot.includes("\0");
    const discovery = canDiscoverPrimary
      ? discoverIgnoreConfigReported(firstRoot, hasExplicitIgnore, options.logger, options.ignoreDiscoveryBudgets)
      : undefined;
    const extraIgnore = mergeExtraIgnore(baseExtraIgnore, discovery?.extraIgnore ?? []);
    const config = parseCausorynServerConfig({
      ...rawBase,
      allowRoots: effectiveRoots,
      ...(!hasExplicitIgnore && discovery?.refinedDefaultIgnore !== undefined
        ? { ignore: [...discovery.refinedDefaultIgnore] }
        : {}),
      ...(extraIgnore !== undefined ? { extraIgnore } : {}),
      ...gitignoreOriginFields(rawBase, baseExtraIgnore, discovery),
    });
    rememberIgnoreDiscoveryOutcome(config, discovery?.limitReached);
    return config;
  }

  if (options.client !== undefined && !SAFE_CLIENT_ID_PATTERN.test(options.client)) {
    throw new CausorynConfigError([
      `invalid client id: ${options.client}`,
    ]);
  }

  const canonicalRoots: string[] = effectiveRoots.map((root) => {
    if (isUncOrDevicePath(root) || !path.isAbsolute(root) || root.includes("\0")) {
      throw new CausorynConfigError([`allowRoot is invalid or not an absolute path: ${root}`]);
    }
    try {
      const resolved = stripWin32DevicePrefix(realpathSync(path.resolve(root)));
      if (!statSync(resolved).isDirectory()) {
        throw new CausorynConfigError([`allowRoot is not a directory: ${root}`]);
      }
      return resolved;
    } catch (error) {
      if (error instanceof CausorynConfigError) throw error;
      throw new CausorynConfigError([
        `allowRoot real path could not be resolved: ${root}`,
      ]);
    }
  });

  const candidates = resolveDataDirCandidates({
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });

  const primaryRoot = canonicalRoots[0] as string;
  const slug = deriveWorkspaceSlug(primaryRoot);
  const hash12 = sha256Hex(utf8Encode(normalizeComparablePath(primaryRoot))).slice(0, 12);
  const workspaceDirName = `${slug}-${hash12}`;

  let prepared: PreparedWorkspaceDataDir;
  try {
    prepared = prepareWorkspaceDataDir(
      candidates.primary.dir,
      workspaceDirName,
      effectiveRoots,
      canonicalRoots,
      options.logger,
    );
  } catch (error) {
    const fallback = candidates.fallback;
    if (fallback === undefined || !(error instanceof DataDirUnusableError)) {
      throw error;
    }
    const log =
      options.logger ??
      ((message: string): void => {
        console.error(message);
      });
    log(
      `[causoryn] ${candidates.primary.dir} cannot hold the index (${error.reason}); using ${fallback.source} (${fallback.dir}) instead. This index is not shared with hosts that use ${candidates.primary.dir}; fix that directory, or pass --data-dir to choose the location explicitly.`,
    );
    prepared = prepareWorkspaceDataDir(
      fallback.dir,
      workspaceDirName,
      effectiveRoots,
      canonicalRoots,
      options.logger,
    );
  }
  const { exportsDir, dbPath, verifiedWindowsPaths } = prepared;

  const baseStorage = isPlainObject(rawBase["storage"]) ? rawBase["storage"] : {};
  const baseWiki = isPlainObject(rawBase["wiki"]) ? rawBase["wiki"] : {};
  const baseOutput = isPlainObject(rawBase["output"]) ? rawBase["output"] : {};
  const discovery = discoverIgnoreConfigReported(
    primaryRoot,
    hasExplicitIgnore,
    options.logger,
    options.ignoreDiscoveryBudgets,
  );
  // For `causoryn doctor`, which lists the workspace data directories.
  try {
    recordIgnoreDiscoveryNoticeFile(path.dirname(dbPath), primaryRoot, discovery.limitReached);
  } catch (error) {
    (options.logger ?? ((message: string): void => console.error(message)))(
      logLine`[causoryn] could not record the ignore discovery outcome for causoryn doctor in ${path.dirname(dbPath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const extraIgnore = mergeExtraIgnore(baseExtraIgnore, discovery.extraIgnore);

  const mergedConfig: Record<string, unknown> = {
    ...rawBase,
    allowRoots: effectiveRoots,
    ...(!hasExplicitIgnore && discovery.refinedDefaultIgnore !== undefined
      ? { ignore: [...discovery.refinedDefaultIgnore] }
      : {}),
    ...(extraIgnore !== undefined ? { extraIgnore } : {}),
    ...gitignoreOriginFields(rawBase, baseExtraIgnore, discovery),
    workspaceId: Object.hasOwn(rawBase, "workspaceId") ? rawBase["workspaceId"] : slug,
    storage: {
      ...baseStorage,
      ...(Object.hasOwn(baseStorage, "dataDbPath") && baseStorage["dataDbPath"] !== undefined
        ? {}
        : { dataDbPath: dbPath }),
    },
    wiki: {
      ...baseWiki,
      ...(Object.hasOwn(baseWiki, "dataDbPath") && baseWiki["dataDbPath"] !== undefined
        ? {}
        : { dataDbPath: dbPath }),
    },
    output: {
      ...baseOutput,
      ...(Object.hasOwn(baseOutput, "allowedOutputDirs")
        ? {}
        : { allowedOutputDirs: [exportsDir] }),
    },
  };

  const config = parseCausorynServerConfig(mergedConfig);
  rememberIgnoreDiscoveryOutcome(config, discovery.limitReached);
  if (verifiedWindowsPaths !== undefined) rememberVerifiedWindowsDataPaths(config, verifiedWindowsPaths);
  return config;
}
