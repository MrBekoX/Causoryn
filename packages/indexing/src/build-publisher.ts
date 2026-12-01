import { nodeId, type GraphNode, type SnapshotGraph } from "@causoryn/domain";
import type { GraphRepository, PublishableState } from "@causoryn/domain/ports";
import { GraphRepositoryError } from "@causoryn/graph";
import type { WorkspaceAccessPolicy } from "@causoryn/workspace";

import type { BuildLeaseCoordinator } from "./build-lease.js";
import { IndexingError } from "./errors.js";
import { persistFileFacts } from "./file-facts.js";
import { indexPublishedSymbols } from "./graph-assembly.js";
import {
  isBuildLeaseStore,
  type ActiveBuildLeaseHandle,
  type BuildLeaseStore,
  type FileFactRecord,
  type IndexDiagnostic,
  type IndexRunResult,
} from "./index-service-types.js";
import type { InventoryEntry } from "./inventory.js";
import {
  matchesPublishedSnapshotInputs,
  syncInventoryRecords,
} from "./inventory-planner.js";

export interface OpenedBuild {
  readonly buildId: string;
  readonly workspaceNode: GraphNode;
  readonly build: ReturnType<GraphRepository["beginBuild"]>;
}

export type BuildAttempt =
  | {
      readonly kind: "opened";
      readonly opened: OpenedBuild;
      readonly activeLease: ActiveBuildLeaseHandle | undefined;
    }
  | { readonly kind: "reused"; readonly result: IndexRunResult };

export interface IncrementalTelemetry {
  readonly reanalyzedFiles: number;
  readonly cachedFiles: number;
  readonly earlyCutoffApplied: boolean;
}

export interface BuildPublisherOptions {
  readonly workspaceId: string;
  readonly policy: WorkspaceAccessPolicy;
  readonly repository: GraphRepository;
  readonly clock: () => string;
  readonly configHash: string;
  readonly tolerateConcurrentPublishRace: boolean;
  readonly isCancelled: (() => boolean) | undefined;
  readonly leaseCoordinator: BuildLeaseCoordinator;
}

export class BuildPublisher {
  readonly workspaceId: string;
  private readonly policy: WorkspaceAccessPolicy;
  readonly repository: GraphRepository;
  readonly clock: () => string;
  readonly configHash: string;
  private readonly tolerateConcurrentPublishRace: boolean;
  private readonly isCancelled: (() => boolean) | undefined;
  private readonly leaseCoordinator: BuildLeaseCoordinator;
  /**
   * Inventory to mirror into the files table when a build publishes (jobs with
   * a cancel check; see syncInventoryRecordsForBuild), per build id.
   */
  private readonly deferredInventorySyncs = new Map<string, readonly InventoryEntry[]>();
  private workspaceRegistered = false;
  private runCount = 0;

  constructor(options: BuildPublisherOptions) {
    this.workspaceId = options.workspaceId;
    this.policy = options.policy;
    this.repository = options.repository;
    this.clock = options.clock;
    this.configHash = options.configHash;
    this.tolerateConcurrentPublishRace = options.tolerateConcurrentPublishRace;
    this.isCancelled = options.isCancelled;
    this.leaseCoordinator = options.leaseCoordinator;
  }

  /**
   * Depoda yayımlanmış bir snapshot varsa revision.sequence değerini okur;
   * kalıcı SQLite yeniden açılışlarında sequence sıfırlanmasını ve UNIQUE(id)
   * çakışmasını önler. Kayıtlı olmayan workspace'lerde güvenli biçimde 0 döner.
   * Task 2.4b: `getLatestSnapshotMeta` varsa tam graph hidrasyonu yapmadan
   * yalnızca metadata satırını okur (< 5 ms sıcak başlatma).
   */
  initRunCount(): void {
    this.runCount = this.readInitialRunCount();
  }

  private readInitialRunCount(): number {
    if (this.workspaceId.trim().length === 0) return 0;
    try {
      if (typeof this.repository.getLatestSnapshotMeta === "function") {
        return this.repository.getLatestSnapshotMeta(this.workspaceId)?.revisionSequence ?? 0;
      }
      const existing = this.repository.getLatestPublished(this.workspaceId);
      return existing?.snapshot.meta.revision.sequence ?? 0;
    } catch {
      return 0;
    }
  }

  /** Synchronizes in-memory `runCount` with the latest published snapshot metadata (used after worker runs). */
  syncRunCountFromRepository(): void {
    const latestSeq = this.readInitialRunCount();
    if (latestSeq > this.runCount) {
      this.runCount = latestSeq;
    }
  }

  advanceRunCountTo(sequence: number): void {
    this.runCount = Math.max(this.runCount, sequence);
  }

  ensureWorkspaceRegistered(): void {
    if (this.workspaceRegistered) return;
    try {
      this.repository.registerWorkspace({
        id: this.workspaceId,
        rootPath: this.policy.config.allowRoots[0] ?? "(root is authorized when indexing runs)",
        createdAt: this.clock(),
      });
      this.workspaceRegistered = true;
    } catch (error) {
      if (error instanceof GraphRepositoryError && error.code === "graph/duplicate-workspace") {
        // Aynı workspace zaten kayıtlı: idempotent kabul edilir.
        this.workspaceRegistered = true;
        return;
      }
      throw error;
    }
  }

  withTransaction<T>(fn: () => T): T {
    return this.repository.runInTransaction ? this.repository.runInTransaction(fn) : fn();
  }

  /**
   * Mirrors the run's inventory into the files table for build `buildId`, after
   * the adapters ran. A job with a cancel check (an index job worker) does it
   * in its publish transaction instead (publishUnlessCancelled): the next
   * refresh decides "no change" from the files table alone (analyzeChanges),
   * so a job that does not publish (cancelled, or failed after this point) must
   * leave it as it was, or that refresh would keep serving the old snapshot.
   * Other runs sync right away, as before.
   */
  syncInventoryRecordsForBuild(buildId: string, entries: readonly InventoryEntry[]): void {
    if (this.isCancelled === undefined) {
      syncInventoryRecords(
        this.repository,
        this.workspaceId,
        this.clock,
        (fn) => this.withTransaction(fn),
        entries,
      );
      return;
    }
    this.deferredInventorySyncs.set(buildId, entries);
  }

  persistFileFactsForBuild(
    currentLanguagePaths: ReadonlySet<string>,
    factMaps: readonly ReadonlyMap<string, FileFactRecord>[],
    diagnostics: readonly IndexDiagnostic[],
    pathlessByLanguage?: ReadonlyMap<string, number>,
  ): void {
    persistFileFacts({
      repository: this.repository,
      workspaceId: this.workspaceId,
      hasCancelCheck: this.isCancelled !== undefined,
      throwIfCancelled: (step) => this.throwIfCancelled(step),
      withTransaction: (fn) => this.withTransaction(fn),
      currentLanguagePaths,
      factMaps,
      diagnostics,
      ...(pathlessByLanguage === undefined ? {} : { pathlessByLanguage }),
    });
  }

  /** Build açar + Workspace node'unu ekler (her koşumun ortak başlangıcı). */
  private openBuild(
    analyzerFingerprint: string,
    createdAt: string,
  ): OpenedBuild {
    const revision = { id: "working-tree", sequence: this.runCount + 1 };
    const build = this.repository.beginBuild({
      workspaceId: this.workspaceId,
      revision,
      configHash: this.configHash,
      analyzerFingerprint,
      createdAt,
    });
    const workspaceNode: GraphNode = {
      id: nodeId({
        workspaceId: this.workspaceId,
        kind: "Workspace",
        qualifiedName: this.workspaceId,
      }),
      kind: "Workspace",
      qualifiedName: this.workspaceId,
      // No absolute root path in the graph: snapshots are exported and
      // committed (`format: "snapshot"`), and the path embeds the OS user name
      // and the local folder layout. The root stays in the workspace record.
      attributes: {},
    };
    this.repository.addNode(build.buildId, workspaceNode);
    return { buildId: build.buildId, workspaceNode, build };
  }

  /**
   * Eşzamanlı build/publish yarışında yayımlanmış snapshot üzerinden zarif
   * sonuç üretir ve yerel sequence sayacını ileri hizalar.
   */
  private concurrentReuseResult(
    latest: NonNullable<ReturnType<GraphRepository["getLatestPublished"]>>,
    fileCount: number,
    tsFileCount: number,
    csFileCount: number,
    warnings: readonly string[],
    diagnostics: readonly IndexDiagnostic[],
    raceWarning: string,
  ): IndexRunResult {
    this.runCount = Math.max(this.runCount, latest.snapshot.meta.revision.sequence);
    return {
      snapshotId: latest.snapshot.meta.id,
      snapshot: latest.snapshot,
      stale: latest.stale,
      fileCount,
      tsFileCount,
      csFileCount,
      state: latest.snapshot.meta.state === "ready" ? "ready" : "partial",
      warnings: [...warnings, raceWarning],
      diagnostics,
      published: false,
      reused: true,
      outcome: "reused_peer",
    };
  }

  /**
   * Çoklu-süreç SQLite yarış modunda build açmadan hemen önce yayımlanmış
   * en güncel snapshot'ı kontrol eder:
   * - Birebir aynı dosya/karma + analyzerFingerprint + configHash kopyasıysa
   *   `runCount = latest.sequence - 1` ile UNIQUE(id) tekilleştirmesini korur,
   * - Aksi hâlde (başka süreç ilerledikten sonra dosyalar/ayarlar değiştiyse)
   *   `runCount = latest.sequence` ile yayını `N + 1` olarak monotonik ilerletir.
   */
  private syncRunCountBeforeBuild(
    entries: readonly InventoryEntry[],
    analyzerFingerprint: string,
  ): void {
    if (!this.tolerateConcurrentPublishRace) return;
    const latest = this.repository.getLatestPublished(this.workspaceId);
    if (latest === undefined || latest.snapshot.meta.revision.sequence <= this.runCount) {
      return;
    }
    if (
      matchesPublishedSnapshotInputs(
        this.repository,
        this.workspaceId,
        this.configHash,
        entries,
        analyzerFingerprint,
        latest.snapshot,
      )
    ) {
      this.runCount = latest.snapshot.meta.revision.sequence - 1;
    } else {
      this.runCount = latest.snapshot.meta.revision.sequence;
    }
  }

  /**
   * Recovers any orphaned builds first, acquires the single-writer heartbeat lease
   * (when backed by a lease-capable repository), and opens a new build.
   * When a live peer holds a valid non-expired lease (or `graph/build-already-active`
   * occurs with a live peer), honestly returns `peerStatus: "waiting_for_peer"` with
   * the existing published snapshot (or throws fail-closed if none exists yet).
   */
  openBuildOrRecover(
    entries: readonly InventoryEntry[],
    analyzerFingerprint: string,
    createdAt: string,
    fileCount: number,
    tsFileCount: number,
    csFileCount: number,
    warnings: readonly string[],
    diagnostics: readonly IndexDiagnostic[],
    preClaimed?: ActiveBuildLeaseHandle | null,
  ): BuildAttempt {
    this.leaseCoordinator.recoverOrphanBuildsIfSupported(createdAt);
    this.syncRunCountBeforeBuild(entries, analyzerFingerprint);

    let activeLease: ActiveBuildLeaseHandle | undefined =
      preClaimed === null ? undefined : preClaimed;
    const leaseStore = isBuildLeaseStore(this.repository) ? this.repository : undefined;
    if (leaseStore !== undefined && preClaimed === undefined) {
      // Synchronous path: claim at open time without waiting (async runs
      // claim before analysis in claimBuildLeaseAsync).
      const attempt = this.leaseCoordinator.acquireSyncBuildLease(
        leaseStore,
        createdAt,
        fileCount,
        tsFileCount,
        csFileCount,
        warnings,
        diagnostics,
      );
      if (attempt.kind === "reused") {
        return attempt;
      }
      activeLease = attempt.lease;
    }

    try {
      const openAndBind = (): OpenedBuild => {
        const opened = this.openBuild(analyzerFingerprint, createdAt);
        if (leaseStore !== undefined && activeLease !== undefined) {
          const bound = leaseStore.bindBuildLeaseBuildId?.(
            this.workspaceId,
            activeLease.leaseId,
            opened.buildId,
          );
          if (bound === false) {
            throw new GraphRepositoryError(
              "graph/build-already-active",
              `build lease ${activeLease.leaseId} was lost before binding build ${opened.buildId}`,
            );
          }
        }
        return opened;
      };
      const opened =
        leaseStore?.withImmediateTransaction !== undefined
          ? leaseStore.withImmediateTransaction(openAndBind)
          : openAndBind();
      return {
        kind: "opened",
        opened,
        activeLease,
      };
    } catch (error) {
      activeLease?.release();
      if (
        this.tolerateConcurrentPublishRace &&
        error instanceof GraphRepositoryError &&
        (error.code === "graph/build-already-active" ||
          (error.code === "storage/driver-error" &&
            error.message.includes("snapshots.workspace_id")))
      ) {
        const latest = this.repository.getLatestPublished(this.workspaceId);
        if (latest !== undefined) {
          const holder = leaseStore?.getActiveBuildLease(this.workspaceId);
          return {
            kind: "reused",
            result: this.leaseCoordinator.waitingForPeerResult(
              latest,
              holder,
              fileCount,
              tsFileCount,
              csFileCount,
              warnings,
              diagnostics,
            ),
          };
        }
      }
      throw error;
    }
  }

  /** Throws when the job this service runs was cancelled (IndexServiceOptions.isCancelled). */
  throwIfCancelled(step: string): void {
    if (this.isCancelled?.() === true) {
      throw new IndexingError(
        "indexing/internal",
        `Indexing job cancelled before ${step}; nothing was written`,
      );
    }
  }

  /**
   * Publishes `buildId`. With a cancellation check (an index job worker) the
   * check and the publish run in ONE `BEGIN IMMEDIATE` transaction (the
   * repository's publish becomes a savepoint in it): the job manager sets the
   * cancel flag before it releases the build lease, and that release needs the
   * write lock, so a job cancelled before the transaction never publishes, and
   * one whose transaction already holds the lock commits before the lease is
   * released (the single-writer rule holds either way). The build's deferred
   * files-table sync (syncInventoryRecordsForBuild) runs in the same
   * transaction right before the publish, so it commits or rolls back with it.
   */
  private publishUnlessCancelled(
    buildId: string,
    state: PublishableState,
    publishedAt: string,
  ): SnapshotGraph {
    if (this.isCancelled === undefined) {
      return this.repository.publish(buildId, state, publishedAt);
    }
    const publish = (): SnapshotGraph => {
      this.throwIfCancelled("publishing");
      const inventory = this.deferredInventorySyncs.get(buildId);
      if (inventory !== undefined) {
        syncInventoryRecords(
          this.repository,
          this.workspaceId,
          this.clock,
          (fn) => this.withTransaction(fn),
          inventory,
        );
      }
      return this.repository.publish(buildId, state, publishedAt);
    };
    const store = this.repository as GraphRepository & Partial<BuildLeaseStore>;
    try {
      return typeof store.withImmediateTransaction === "function"
        ? store.withImmediateTransaction(publish)
        : publish();
    } finally {
      this.deferredInventorySyncs.delete(buildId);
    }
  }

  /**
   * Build'i yayımlar; tolerateConcurrentPublishRace aktifken graph/publish-failed
   * yarışında önce kaybeden build satırını failBuild ile temizler, ardından
   * mevcut yayımlanmış snapshot varsa onu döner (yoksa normal hata yolu).
   */
  finalizePublish(
    buildId: string,
    state: PublishableState,
    fileCount: number,
    tsFileCount: number,
    csFileCount: number,
    warnings: string[],
    diagnostics: IndexDiagnostic[],
    incrementalTelemetry?: IncrementalTelemetry,
  ): IndexRunResult {
    const publishedAt = this.clock();
    let snapshot: SnapshotGraph;
    try {
      snapshot = this.publishUnlessCancelled(buildId, state, publishedAt);
    } catch (error) {
      if (
        this.tolerateConcurrentPublishRace &&
        error instanceof GraphRepositoryError &&
        error.code === "graph/publish-failed"
      ) {
        try {
          this.repository.failBuild(buildId, "concurrent snapshot publish race");
        } catch {
          // Build satırı zaten aktif değilse yutulur.
        }
        const latest = this.repository.getLatestPublished(this.workspaceId);
        if (latest !== undefined) {
          return this.concurrentReuseResult(
            latest,
            fileCount,
            tsFileCount,
            csFileCount,
            warnings,
            diagnostics,
            "concurrent snapshot publish race (graph/publish-failed): reused existing published snapshot",
          );
        }
        throw new IndexingError(
          "indexing/internal",
          `graph store rejected the operation: ${error.message}`,
        );
      }
      this.failBuild(buildId, error);
    }
    try {
      indexPublishedSymbols(this.repository, snapshot);
    } catch (error) {
      if (error instanceof GraphRepositoryError) {
        throw new IndexingError(
          "indexing/internal",
          `graph store rejected the operation: ${error.message}`,
        );
      }
      throw error;
    }
    this.runCount += 1;
    const stale =
      typeof this.repository.getLatestSnapshotMeta === "function"
        ? (this.repository.getLatestSnapshotMeta(this.workspaceId)?.stale ?? false)
        : (this.repository.getLatestPublished(this.workspaceId)?.stale ?? false);
    return {
      snapshotId: snapshot.meta.id,
      snapshot,
      stale,
      fileCount,
      tsFileCount,
      csFileCount,
      state,
      warnings,
      diagnostics,
      published: true,
      outcome: "published",
      ...(incrementalTelemetry === undefined ? {} : incrementalTelemetry),
    };
  }

  /** Build'i failed yapar ve hatayı sınıf sözleşmesine çevirip fırlatır. */
  failBuild(buildId: string, error: unknown): never {
    // A build that fails never publishes: its deferred files sync is dropped.
    this.deferredInventorySyncs.delete(buildId);
    if (error instanceof IndexingError) {
      this.repository.failBuild(buildId, `${error.code}: ${error.message}`);
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    this.repository.failBuild(buildId, reason);
    if (error instanceof GraphRepositoryError) {
      throw new IndexingError("indexing/internal", `graph store rejected the operation: ${reason}`);
    }
    throw error;
  }
}
