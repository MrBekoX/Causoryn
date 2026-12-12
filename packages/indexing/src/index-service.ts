import type { GraphRepository, IndexingAdaptersPort } from "@causoryn/domain/ports";
import type { WorkspaceAccessPolicy } from "@causoryn/workspace";

import type { AdapterDispatchContext } from "./adapter-dispatch.js";
import type { BuildInputFile } from "./build-inputs.js";
import { BuildLeaseCoordinator } from "./build-lease.js";
import {
  DEFAULT_BUILD_LEASE_HEARTBEAT_MS,
  DEFAULT_BUILD_LEASE_TTL_MS,
  DEFAULT_PEER_POLL_INTERVAL_MS,
  DEFAULT_PEER_WAIT_TIMEOUT_MS,
  MODULE_PROCESS_INSTANCE_ID,
  clearBuildLeaseActiveLocally,
  isBuildLeaseActiveLocally,
  markBuildLeaseActiveLocally,
  positiveMsOrDefault,
} from "./build-lease-registry.js";
import { BuildPublisher } from "./build-publisher.js";
import { IndexingError } from "./errors.js";
import { runAsyncFullPipeline } from "./full-pipeline-async.js";
import { runSyncFullPipeline } from "./full-pipeline-sync.js";
import { tryRunIncrementalPipelineAsync } from "./incremental-async.js";
import { tryRunSyncTsIncremental } from "./incremental-ts.js";
import {
  INDEXING_VERSION,
  type BuildLeaseStore,
  type CsharpIndexOptions,
  type ExternalLeaseHeartbeat,
  type GoIndexOptions,
  type IndexLimits,
  type IndexRunOptions,
  type IndexRunResult,
  type IndexServiceOptions,
  type IndexWorkerServiceConfig,
  type InventorySource,
  type PreparedRun,
  type PythonIndexOptions,
  type RustIndexOptions,
} from "./index-service-types.js";
import {
  collectInventory,
  collectInventoryAsync,
  type CollectInventoryOptions,
} from "./inventory.js";
import type { ModuleLayerSettings } from "./module-layer.js";
import {
  analyzeInventoryChanges,
  buildNoOpResult,
  collectInjectedInventory,
  countLanguageEntries,
  partitionPreparedRun,
  readLatestPublishedMeta,
} from "./inventory-planner.js";
import { isPreviousFingerprintCurrent } from "./run-fingerprint.js";
import {
  type RawTreeSitterOptions,
  buildWorkerServiceConfig,
  computeIndexConfigHash,
  resolveAdapterSettings,
  resolveIndexingAssetRoot,
} from "./service-config.js";

export { tokenizeBraceSource } from "./brace-tokenizer.js";
export {
  DEFAULT_PEER_WAIT_TIMEOUT_MS,
  clearBuildLeaseActiveLocally,
  isBuildLeaseActiveLocally,
  markBuildLeaseActiveLocally,
};
export { INDEXING_VERSION };
export type {
  AnalyzeCSharpFunction,
  BuildLeaseEvent,
  BuildLeaseHeartbeatConnection,
  BuildLeaseInfo,
  BuildLeaseLivenessOptions,
  BuildLeaseStore,
  CsharpIndexOptions,
  ExternalLeaseHeartbeat,
  FileFactRecord,
  FileFactStore,
  GoIndexOptions,
  IndexDiagnostic,
  IndexLimits,
  IndexPeerStatus,
  IndexProgressCallback,
  IndexProgressEvent,
  IndexProgressPhase,
  IndexRunOptions,
  IndexRunOutcome,
  IndexRunResult,
  IndexServiceOptions,
  IndexWorkerServiceConfig,
  InventorySource,
  PythonIndexOptions,
  RustIndexOptions,
} from "./index-service-types.js";

/**
 * IndexService — indeksleme pipeline'ı (TŞ v2.1 §9, §25/4-5; sprint-1
 * görev 6 + sprint-2 B7 Live Architecture + sprint-2 B9 çoklu dil
 * entegrasyonu):
 *
 *   dosya envanteri (WorkspaceAccessPolicy ile) → dil adapter'ları
 *   (TypeScript senkron, C#/Python/Go/Rust sidecar ve Java/Kotlin/PHP tree-sitter worker'lar async) →
 *   graph inşası (deterministik domain ID'leri) → atomik snapshot publish
 */
export class IndexService {
  private readonly workspaceId: string;
  private readonly policy: WorkspaceAccessPolicy;
  private readonly repository: GraphRepository;
  private readonly adapters: IndexingAdaptersPort;
  private readonly clock: () => string;
  private readonly limits: IndexLimits;
  private readonly dispatch: AdapterDispatchContext;
  private readonly leaseCoordinator: BuildLeaseCoordinator;
  private readonly publisher: BuildPublisher;
  private readonly hasCustomCsharpStub: boolean;
  private readonly hasCustomPidLiveness: boolean;
  private readonly rawCsharpOptions: CsharpIndexOptions | undefined;
  private readonly rawPythonOptions: PythonIndexOptions | undefined;
  private readonly rawGoOptions: GoIndexOptions | undefined;
  private readonly rawRustOptions: RustIndexOptions | undefined;
  private readonly rawTreeSitterOptions: RawTreeSitterOptions;
  private readonly tolerateConcurrentPublishRace: boolean;
  private readonly hostLabel: string | undefined;
  /** Injected inventory of the async pipeline (undefined: walk the root on disk). */
  private readonly inventorySource: InventorySource | undefined;
  /** Internal override of the module layer's bounds (see `IndexServiceOptions`). */
  private readonly moduleLayer: ModuleLayerSettings;
  /** Build files of an analyzed commit (undefined: the analyzers read the working tree). */
  private readonly buildInputs: readonly BuildInputFile[] | undefined;
  /** Test seam for inventory directory listing (undefined: `node:fs.readdirSync`). */
  private readonly inventoryReadDirSync: CollectInventoryOptions["readDirSync"] | undefined;

  constructor(options: IndexServiceOptions) {
    this.workspaceId = options.workspaceId;
    this.policy = options.policy;
    this.repository = options.repository;
    this.adapters = options.adapters;
    this.clock = options.clock;
    this.limits = options.limits;
    this.tolerateConcurrentPublishRace = options.tolerateConcurrentPublishRace ?? false;
    this.hostLabel = options.hostLabel;
    this.hasCustomPidLiveness = options.isPidAlive !== undefined;
    this.rawCsharpOptions = options.csharp;
    this.rawPythonOptions = options.python;
    this.rawGoOptions = options.go;
    this.rawRustOptions = options.rust;
    this.rawTreeSitterOptions = { java: options.java, kotlin: options.kotlin, php: options.php };
    this.inventorySource = options.inventorySource;
    this.moduleLayer = { limits: options.moduleLayerLimits, enabled: options.moduleLayer !== false };
    this.buildInputs = options.buildInputs;
    this.inventoryReadDirSync = options.inventoryReadDirSync;
    if (this.buildInputs !== undefined && this.inventorySource === undefined) {
      throw new IndexingError(
        "indexing/internal",
        "buildInputs describe the build files of an injected inventory (a commit analysis); they need an inventorySource",
      );
    }

    const leaseTtlMs =
      options.leaseTtlMs !== undefined &&
      Number.isFinite(options.leaseTtlMs) &&
      options.leaseTtlMs > 0
        ? options.leaseTtlMs
        : DEFAULT_BUILD_LEASE_TTL_MS;
    const leaseHeartbeatIntervalMs =
      options.leaseHeartbeatIntervalMs !== undefined &&
      Number.isFinite(options.leaseHeartbeatIntervalMs) &&
      options.leaseHeartbeatIntervalMs > 0
        ? options.leaseHeartbeatIntervalMs
        : DEFAULT_BUILD_LEASE_HEARTBEAT_MS;
    const repositoryInstance = (this.repository as Partial<BuildLeaseStore>).leaseOwnerInstance;
    const processInstanceId =
      options.processInstanceId !== undefined && options.processInstanceId.trim().length > 0
        ? options.processInstanceId
        : typeof repositoryInstance === "string" && repositoryInstance.length > 0
          ? repositoryInstance
          : MODULE_PROCESS_INSTANCE_ID;
    const peerWaitTimeoutMs = positiveMsOrDefault(
      options.peerWaitTimeoutMs,
      "CAUSORYN_PEER_WAIT_TIMEOUT_MS",
      DEFAULT_PEER_WAIT_TIMEOUT_MS,
      true,
    );
    const peerPollIntervalMs = positiveMsOrDefault(
      options.peerPollIntervalMs,
      "CAUSORYN_PEER_POLL_INTERVAL_MS",
      DEFAULT_PEER_POLL_INTERVAL_MS,
    );
    const ceiling = positiveMsOrDefault(
      options.leaseStaleCeilingMs,
      "CAUSORYN_LEASE_STALE_CEILING_MS",
      0,
    );
    const leaseStaleCeilingMs = ceiling > 0 ? ceiling : undefined;

    const configHash = computeIndexConfigHash(
      this.workspaceId,
      options.limits,
      options.policy.config,
    );
    const assetRoot = resolveIndexingAssetRoot(import.meta.url);
    const resolvedAdapters = resolveAdapterSettings(options, this.adapters, assetRoot);
    this.hasCustomCsharpStub = resolvedAdapters.hasCustomCsharpStub;
    this.dispatch = {
      workspaceId: this.workspaceId,
      adapters: this.adapters,
      csharpSettings: resolvedAdapters.csharpSettings,
      hasExplicitCsharpTimeout: resolvedAdapters.hasExplicitCsharpTimeout,
      pythonSettings: resolvedAdapters.pythonSettings,
      goSettings: resolvedAdapters.goSettings,
      rustSettings: resolvedAdapters.rustSettings,
      hasExplicitRustWorkerDir: resolvedAdapters.hasExplicitRustWorkerDir,
      ...resolvedAdapters.treeSitterSettings,
      analyzeCSharpFn: resolvedAdapters.analyzeCSharpFn,
      ...(this.buildInputs === undefined ? {} : { buildInputs: this.buildInputs }),
    };

    this.leaseCoordinator = new BuildLeaseCoordinator({
      workspaceId: this.workspaceId,
      repository: this.repository,
      clock: this.clock,
      configHash,
      hostLabel: this.hostLabel,
      leaseTtlMs,
      leaseHeartbeatIntervalMs,
      isPidAlive: options.isPidAlive,
      processInstanceId,
      peerWaitTimeoutMs,
      peerPollIntervalMs,
      leaseStaleCeilingMs,
      onLeaseEvent: options.onLeaseEvent,
      isFingerprintCurrent: (fingerprint, prepared) =>
        isPreviousFingerprintCurrent(this.dispatch, prepared, fingerprint),
      onSequenceObserved: (sequence) => {
        this.publisher.advanceRunCountTo(sequence);
      },
    });
    this.publisher = new BuildPublisher({
      workspaceId: this.workspaceId,
      policy: this.policy,
      repository: this.repository,
      clock: this.clock,
      configHash,
      tolerateConcurrentPublishRace: this.tolerateConcurrentPublishRace,
      isCancelled: options.isCancelled,
      leaseCoordinator: this.leaseCoordinator,
    });

    this.leaseCoordinator.recoverOrphanBuildsIfSupported(this.clock());
    this.publisher.initRunCount();
  }

  /** Recovers orphaned builds now (job manager calls this after a worker crash/exit). */
  recoverOrphanBuildsNow(): void {
    this.leaseCoordinator.recoverOrphanBuildsIfSupported(this.clock());
  }

  /**
   * Starts a main-thread heartbeat for a lease held by an indexing worker
   * thread. Returns `undefined` for repositories without lease support.
   */
  startExternalLeaseHeartbeat(leaseId: string): ExternalLeaseHeartbeat | undefined {
    return this.leaseCoordinator.startExternalLeaseHeartbeat(leaseId);
  }

  /** Synchronizes in-memory `runCount` with the latest published snapshot metadata (used after worker runs). */
  syncRunCountFromRepository(): void {
    this.publisher.syncRunCountFromRepository();
  }

  /**
   * Returns a structured-clone-safe configuration snapshot for `worker_threads`
   * off-thread indexing, or `undefined` when non-serializable test seams were injected.
   */
  getWorkerConfig(): IndexWorkerServiceConfig | undefined {
    return buildWorkerServiceConfig({
      repository: this.repository,
      workspaceId: this.workspaceId,
      policyConfig: this.policy.config,
      limits: this.limits,
      hasCustomCsharpStub: this.hasCustomCsharpStub,
      hasCustomPidLiveness: this.hasCustomPidLiveness,
      hasInventorySource: this.inventorySource !== undefined || this.inventoryReadDirSync !== undefined,
      rawCsharpOptions: this.rawCsharpOptions,
      rawPythonOptions: this.rawPythonOptions,
      rawGoOptions: this.rawGoOptions,
      rawRustOptions: this.rawRustOptions,
      rawTreeSitterOptions: this.rawTreeSitterOptions,
      tolerateConcurrentPublishRace: this.tolerateConcurrentPublishRace,
      hostLabel: this.hostLabel,
      leaseTtlMs: this.leaseCoordinator.leaseTtlMs,
      leaseHeartbeatIntervalMs: this.leaseCoordinator.leaseHeartbeatIntervalMs,
      processInstanceId: this.leaseCoordinator.processInstanceId,
      peerWaitTimeoutMs: this.leaseCoordinator.peerWaitTimeoutMs,
      leaseStaleCeilingMs: this.leaseCoordinator.leaseStaleCeilingMs,
    });
  }

  private pipelineRuntime() {
    return {
      dispatch: this.dispatch,
      publisher: this.publisher,
      moduleLayer: this.moduleLayer,
    };
  }

  private inventoryCollectOptions(warnings: string[]): CollectInventoryOptions {
    return {
      onWarning: (warning) => warnings.push(warning),
      ...(this.inventoryReadDirSync === undefined ? {} : { readDirSync: this.inventoryReadDirSync }),
    };
  }

  /**
   * Kökü yetkilendirir, envanteri çıkarır, TS kaynaklarını adapter'dan
   * geçirir ve snapshot'ı atomik yayımlar. SENKRON köprü: sidecar diller
   * L0 envanter düzeyinde temsil edilir ve partial + warning raporlanır.
   */
  runIndex(rootPath: string): IndexRunResult {
    return runSyncFullPipeline(this.pipelineRuntime(), this.prepareRun(rootPath));
  }

  /**
   * TAM pipeline (B9+M2): kökü yetkilendirir, envanteri çıkarır, beş dil
   * adapter'ını sırayla çalıştırıp çıktıları TEK snapshot'ta atomik yayımlar.
   */
  async runIndexAsync(
    rootPath: string,
    rawOptions: IndexRunOptions = {},
  ): Promise<IndexRunResult> {
    const options = this.leaseCoordinator.withPhaseBoundaryRenewal(rawOptions);
    options.onProgress?.({ phase: "inventory", completed: 0, total: 0, message: "Scanning workspace inventory" });
    const prepared = await this.prepareRunAsync(rootPath);
    options.onProgress?.({
      phase: "inventory",
      completed: prepared.entries.length,
      total: prepared.entries.length,
      message: `Collected ${String(prepared.entries.length)} workspace files`,
    });
    // Finding 6: claim the single-writer lease BEFORE analysis so a second
    // host waits (and can reuse the peer's snapshot) instead of re-analyzing.
    const claim = await this.leaseCoordinator.claimBuildLeaseAsync(prepared, options, []);
    if (claim.kind === "result") return claim.result;
    try {
      return await runAsyncFullPipeline(this.pipelineRuntime(), prepared, options, claim.lease);
    } finally {
      claim.lease?.release();
    }
  }

  /**
   * SENKRON incremental yeniden indeksleme (TŞ v2.1 §9; sprint-2 B7 + Task 2.6).
   */
  runIncrementalIndex(rootPath: string, changeSet: readonly string[] = []): IndexRunResult {
    const prepared = this.prepareRun(rootPath);
    this.leaseCoordinator.recoverOrphanBuildsIfSupported(this.clock());
    const change = analyzeInventoryChanges(this.repository, this.workspaceId, prepared.entries);
    const totalLangFiles = countLanguageEntries(prepared);
    const latestMeta = readLatestPublishedMeta(this.repository, this.workspaceId);
    // A snapshot written by another analyzer build is neither "current" nor a source of
    // reusable file_facts: it falls through to the full pipeline.
    const fingerprintStale = this.isFingerprintStale(prepared, latestMeta);
    if (!change && latestMeta !== undefined && !fingerprintStale) {
      const latest = this.repository.getLatestPublished(this.workspaceId);
      if (
        latest !== undefined &&
        (latest.snapshot.meta.state === "ready" || latest.snapshot.meta.state === "partial")
      ) {
        return buildNoOpResult(
          this.repository,
          this.workspaceId,
          this.clock,
          (fn) => this.publisher.withTransaction(fn),
          prepared.entries,
          prepared.tsEntries.length,
          prepared.csEntries.length,
          latest,
          changeSet,
          totalLangFiles,
          prepared.inventoryWarnings,
        );
      }
    }
    // The TypeScript-only shortcut builds the snapshot from TypeScript facts alone, so it is taken
    // only when no other language has a file (every language that is analyzed by a worker, now
    // and later, is counted by countLanguageEntries); otherwise the full pipeline keeps their
    // File nodes and cached facts.
    if (latestMeta !== undefined && !fingerprintStale && totalLangFiles === prepared.tsEntries.length) {
      const incremental = tryRunSyncTsIncremental({
        publisher: this.publisher,
        moduleLayer: this.moduleLayer,
        adapters: this.adapters,
        prepared,
        prevMeta: latestMeta,
      });
      if (incremental !== undefined) return incremental;
    }
    return runSyncFullPipeline(this.pipelineRuntime(), prepared);
  }

  /**
   * TAM incremental pipeline (B9 + M2 + Task 2.6 early cutoff).
   */
  async runIncrementalIndexAsync(
    rootPath: string,
    changeSet: readonly string[] = [],
    rawOptions: IndexRunOptions = {},
  ): Promise<IndexRunResult> {
    const options = this.leaseCoordinator.withPhaseBoundaryRenewal(rawOptions);
    options.onProgress?.({ phase: "inventory", completed: 0, total: 0, message: "Scanning workspace inventory" });
    const prepared = await this.prepareRunAsync(rootPath);
    options.onProgress?.({
      phase: "inventory",
      completed: prepared.entries.length,
      total: prepared.entries.length,
      message: `Collected ${String(prepared.entries.length)} workspace files`,
    });
    this.leaseCoordinator.recoverOrphanBuildsIfSupported(this.clock());
    const change = analyzeInventoryChanges(this.repository, this.workspaceId, prepared.entries);
    const totalLangFiles = countLanguageEntries(prepared);
    const latestMeta = readLatestPublishedMeta(this.repository, this.workspaceId);
    const degradedWorkerSnapshot =
      latestMeta !== undefined &&
      (latestMeta.analyzerFingerprint.includes("sync-run-degraded") ||
        latestMeta.analyzerFingerprint.includes("worker-unavailable"));
    const degradedOrPartialSnapshot =
      degradedWorkerSnapshot || latestMeta?.state === "partial";
    // Another analyzer build wrote the latest snapshot, or the previous snapshot was partial /
    // had an unavailable worker: never short-circuit to unchanged; re-run so degraded languages recover.
    const fingerprintStale = this.isFingerprintStale(prepared, latestMeta);
    if (!change && !degradedOrPartialSnapshot && !fingerprintStale && latestMeta !== undefined) {
      const latest = this.repository.getLatestPublished(this.workspaceId);
      if (latest !== undefined && latest.snapshot.meta.state === "ready") {
        options.onProgress?.({
          phase: "reused",
          completed: totalLangFiles,
          total: totalLangFiles,
          message: `No changes; snapshot ${latest.snapshot.meta.id} is current`,
        });
        return buildNoOpResult(
          this.repository,
          this.workspaceId,
          this.clock,
          (fn) => this.publisher.withTransaction(fn),
          prepared.entries,
          prepared.tsEntries.length,
          prepared.csEntries.length,
          latest,
          changeSet,
          totalLangFiles,
          prepared.inventoryWarnings,
        );
      }
    }
    const claim = await this.leaseCoordinator.claimBuildLeaseAsync(
      prepared,
      options,
      changeSet,
    );
    if (claim.kind === "result") {
      return claim.result;
    }
    try {
      if (
        latestMeta !== undefined &&
        !degradedWorkerSnapshot &&
        (change || latestMeta.state !== "partial") &&
        !fingerprintStale &&
        this.buildInputs === undefined
      ) {
        const incremental = await tryRunIncrementalPipelineAsync({
          dispatch: this.dispatch,
          publisher: this.publisher,
          moduleLayer: this.moduleLayer,
          prepared,
          prevMeta: latestMeta,
          options,
          claimedLease: claim.lease,
        });
        if (incremental !== undefined) return incremental;
      }
      return await runAsyncFullPipeline(this.pipelineRuntime(), prepared, options, claim.lease);
    } finally {
      claim.lease?.release();
    }
  }

  /** True when the latest published snapshot was written by another analyzer build or settings. */
  private isFingerprintStale(
    prepared: PreparedRun,
    latestMeta: { readonly analyzerFingerprint: string } | undefined,
  ): boolean {
    return (
      latestMeta !== undefined &&
      !isPreviousFingerprintCurrent(this.dispatch, prepared, latestMeta.analyzerFingerprint)
    );
  }

  /** Ortak hazırlık: yetki + workspace kaydı + senkron tam envanter (Discover). */
  private prepareRun(rootPath: string): PreparedRun {
    if (this.inventorySource !== undefined) {
      throw new IndexingError(
        "indexing/internal",
        "an injected inventory source is only supported by the async pipeline (runIndexAsync / runIncrementalIndexAsync)",
      );
    }
    const canonicalRoot = this.authorizeAndRegister(rootPath);
    const warnings: string[] = [];
    const entries = collectInventory(
      this.policy,
      canonicalRoot,
      this.limits.maxFiles,
      undefined,
      undefined,
      this.inventoryCollectOptions(warnings),
    );
    return partitionPreparedRun(canonicalRoot, entries, warnings);
  }

  /** Non-blocking async hazırlık: yetki + workspace kaydı + async envanter (v0.2.3). */
  private async prepareRunAsync(rootPath: string): Promise<PreparedRun> {
    const canonicalRoot = this.authorizeAndRegister(rootPath);
    const warnings: string[] = [];
    const entries =
      this.inventorySource === undefined
        ? await collectInventoryAsync(
            this.policy,
            canonicalRoot,
            this.limits.maxFiles,
            undefined,
            undefined,
            undefined,
            this.inventoryCollectOptions(warnings),
          )
        : await collectInjectedInventory(this.inventorySource, canonicalRoot, this.limits.maxFiles);
    return partitionPreparedRun(canonicalRoot, entries, warnings);
  }

  private authorizeAndRegister(rootPath: string): string {
    const rootDecision = this.policy.authorizeRoot(rootPath);
    if (!rootDecision.allowed) {
      throw new IndexingError(
        "indexing/root-not-authorized",
        `root is not authorized (${rootDecision.code}): ${rootDecision.reason}`,
      );
    }
    this.publisher.ensureWorkspaceRegistered();
    return rootDecision.canonicalRoot;
  }
}
