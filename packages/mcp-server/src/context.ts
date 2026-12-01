import { IndexJobManager, IndexService } from "@causoryn/indexing";
import { OutputAccessPolicy, WorkspaceAccessPolicy } from "@causoryn/workspace";

import {
  createDefaultIndexingAdapters,
  resolveDefaultWorkerEntryPath,
} from "./composition/index.js";
import { CausorynConfigError, parseCausorynServerConfig } from "./config.js";
import { assertWindowsDataFilesPrivate, errorText } from "./context/data-db-validation.js";
import { createDeferredIndexController } from "./context/deferred-index.js";
import { openStorageRepository, openWikiStores } from "./context/stores.js";
import type { CausorynContext, ContextOverrides } from "./context/types.js";
import { ignoreDiscoveryWarningsOf } from "./ignore-discovery-notice.js";
import { PreflightManifestStore } from "./preflight-store.js";
import {
  verifiedWindowsDataPathsOf,
  windowsAclMethodWarnings,
} from "./windows-data-acl.js";

export type {
  ActiveIndexJobInfo,
  CausorynContext,
  ContextOverrides,
  IndexWaitProgress,
  WaitForInitialIndexOptions,
} from "./context/types.js";

/**
 * Parses raw server configuration, builds workspace/output access policies,
 * opens storage and wiki stores, and wires `IndexService`, `IndexJobManager`,
 * and deferred/initial indexing lifecycle hooks.
 *
 * Throws `CausorynConfigError` on invalid or unsafe configuration and
 * `IndexingError` if synchronous initial indexing is rejected.
 */
export function createCausorynContext(
  rawConfig: unknown,
  overrides: ContextOverrides = {},
): CausorynContext {
  const config = parseCausorynServerConfig(rawConfig);
  // Recorded against the configuration object buildWorkspaceAutoConfig returned.
  const configWarnings = ignoreDiscoveryWarningsOf(rawConfig);
  if (
    overrides.historyMaxFreshAnalyses !== undefined &&
    (!Number.isSafeInteger(overrides.historyMaxFreshAnalyses) || overrides.historyMaxFreshAnalyses < 0)
  ) {
    throw new CausorynConfigError([
      `historyMaxFreshAnalyses must be a non-negative integer: ${String(overrides.historyMaxFreshAnalyses)}`,
    ]);
  }
  const policy = WorkspaceAccessPolicy.create({
    allowRoots: [...config.allowRoots],
    ignore: [...config.ignore],
    extraIgnore: [...config.extraIgnore],
    gitignorePatterns: [...config.gitignorePatterns],
    gitignoreIgnoreCase: config.gitignoreIgnoreCase,
    binaryExtensions: [...config.binaryExtensions],
    extensionFilterMode: config.extensionFilterMode,
    allowedExtensions: [...config.allowedExtensions],
    maxFileBytes: config.maxFileBytes,
  });
  const clock = overrides.clock ?? (() => new Date().toISOString());
  const logger =
    overrides.logger ??
    ((message: string): void => {
      console.error(message);
    });
  const windowsCheck =
    process.platform === "win32"
      ? assertWindowsDataFilesPrivate(rawConfig, config, overrides)
      : undefined;
  const assertOpenedUnchanged = windowsCheck?.assertOpenedUnchanged;
  // Windows: how the data paths' ACLs were read on a locked-down machine (ConstrainedLanguage, or no
  // PowerShell) and what that method cannot do, for causoryn_status and stderr (windows-data-acl.ts).
  const aclWarnings = windowsAclMethodWarnings(windowsCheck?.verified ?? verifiedWindowsDataPathsOf(rawConfig));
  for (const warning of aclWarnings) logger(`[causoryn] ${warning}`);
  const startupWarnings = Object.freeze([...configWarnings, ...aclWarnings, ...(overrides.launchWarnings ?? [])]);
  const storage = openStorageRepository(config, overrides, clock, logger);
  let wiki: ReturnType<typeof openWikiStores> | undefined;
  try {
    const repository = storage.repository;
    const indexService = new IndexService({
      workspaceId: config.workspaceId,
      policy,
      repository,
      adapters: createDefaultIndexingAdapters(),
      clock,
      limits: { maxFiles: config.index.maxFiles },
      tolerateConcurrentPublishRace: config.storage.dataDbPath !== undefined,
      ...(overrides.hostLabel === undefined ? {} : { hostLabel: overrides.hostLabel }),
    });
    const defaultWorkerEntryPath = resolveDefaultWorkerEntryPath();
    const jobManager = new IndexJobManager({
      indexService,
      policy,
      clock,
      ...(defaultWorkerEntryPath === undefined ? {} : { workerEntryPath: defaultWorkerEntryPath }),
      ...(configWarnings.length === 0 ? {} : { configWarnings }),
    });

    const outputPolicy =
      config.output.allowedOutputDirs.length === 0
        ? null
        : OutputAccessPolicy.create([...config.output.allowedOutputDirs]);

    wiki = openWikiStores(config, clock, logger);
    // Windows: once both databases are open (before any index data is written), their paths
    // must still name what was verified; a tree put there in between is refused (stat after open).
    assertOpenedUnchanged?.();

    const { startDeferredIndex, waitForInitialIndex, getActiveIndexJob } =
      createDeferredIndexController({
        config,
        overrides,
        repository,
        indexService,
        jobManager,
        logger,
      });

    const activeWiki = wiki;
    return {
      config,
      policy,
      repository,
      symbolSearch: storage.symbolSearch,
      indexService,
      jobManager,
      outputPolicy,
      wikiStore: activeWiki.store,
      wikiSearch: activeWiki.search,
      preflightStore: new PreflightManifestStore(),
      clock,
      logger,
      startDeferredIndex,
      waitForInitialIndex,
      getActiveIndexJob,
      startupWarnings,
      ...(overrides.historyMaxFreshAnalyses === undefined
        ? {}
        : { historyMaxFreshAnalyses: overrides.historyMaxFreshAnalyses }),
      close: (): void => {
        try {
          (jobManager as { close?: () => void }).close?.();
        } catch (error) {
          logger(`could not close the index job manager: ${errorText(error)}`);
        } finally {
          try {
            activeWiki.close();
          } finally {
            storage.close();
          }
        }
      },
    };
  } catch (error) {
    try {
      wiki?.close();
    } finally {
      storage.close();
    }
    throw error;
  }
}
