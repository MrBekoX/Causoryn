import { randomUUID } from "node:crypto";

import type { GraphRepository } from "@causoryn/domain/ports";
import { GraphRepositoryError } from "@causoryn/graph";

import {
  EXTERNAL_HEARTBEAT_BUSY_TIMEOUT_MS,
  MAX_PEER_POLL_INTERVAL_MS,
  PEER_WAIT_PROGRESS_INTERVAL_MS,
  clearBuildLeaseActiveLocally,
  describeLeaseHolder,
  isBuildLeaseActiveLocally,
  isSqliteBusyError,
  markBuildLeaseActiveLocally,
  sleepMs,
} from "./build-lease-registry.js";
import { IndexingError } from "./errors.js";
import {
  isBuildLeaseStore,
  type ActiveBuildLeaseHandle,
  type BuildLeaseEvent,
  type BuildLeaseHeartbeatConnection,
  type BuildLeaseInfo,
  type BuildLeaseLivenessOptions,
  type BuildLeaseStore,
  type ExternalLeaseHeartbeat,
  type IndexDiagnostic,
  type IndexRunOptions,
  type IndexRunResult,
  type LeaseClaim,
  type PreparedRun,
} from "./index-service-types.js";
import {
  analyzeInventoryChanges,
  buildNoOpResult,
  countLanguageEntries,
  readLatestPublishedMeta,
} from "./inventory-planner.js";

export interface BuildLeaseCoordinatorOptions {
  readonly workspaceId: string;
  readonly repository: GraphRepository;
  readonly clock: () => string;
  readonly configHash: string;
  readonly hostLabel: string | undefined;
  readonly leaseTtlMs: number;
  readonly leaseHeartbeatIntervalMs: number;
  readonly isPidAlive: ((pid: number) => boolean) | undefined;
  readonly processInstanceId: string;
  readonly peerWaitTimeoutMs: number;
  readonly peerPollIntervalMs: number;
  readonly leaseStaleCeilingMs: number | undefined;
  readonly onLeaseEvent: ((event: BuildLeaseEvent) => void) | undefined;
  readonly onSequenceObserved: (sequence: number) => void;
  /**
   * True when a published `analyzerFingerprint` was written by the analyzer build and settings
   * of this service for `prepared`; a peer snapshot of another build is never reused.
   */
  readonly isFingerprintCurrent: (fingerprint: string, prepared: PreparedRun) => boolean;
}

export class BuildLeaseCoordinator {
  private readonly workspaceId: string;
  private readonly repository: GraphRepository;
  private readonly clock: () => string;
  private readonly configHash: string;
  private readonly hostLabel: string | undefined;
  readonly leaseTtlMs: number;
  readonly leaseHeartbeatIntervalMs: number;
  private readonly isPidAlive: ((pid: number) => boolean) | undefined;
  readonly processInstanceId: string;
  readonly peerWaitTimeoutMs: number;
  private readonly peerPollIntervalMs: number;
  readonly leaseStaleCeilingMs: number | undefined;
  private readonly onLeaseEvent: ((event: BuildLeaseEvent) => void) | undefined;
  private readonly onSequenceObserved: (sequence: number) => void;
  private readonly isFingerprintCurrent: (fingerprint: string, prepared: PreparedRun) => boolean;
  /** Leases currently held by runs of this service (renewed at phase boundaries). */
  private readonly heldLeases = new Set<ActiveBuildLeaseHandle>();

  constructor(options: BuildLeaseCoordinatorOptions) {
    this.workspaceId = options.workspaceId;
    this.repository = options.repository;
    this.clock = options.clock;
    this.configHash = options.configHash;
    this.hostLabel = options.hostLabel;
    this.leaseTtlMs = options.leaseTtlMs;
    this.leaseHeartbeatIntervalMs = options.leaseHeartbeatIntervalMs;
    this.isPidAlive = options.isPidAlive;
    this.processInstanceId = options.processInstanceId;
    this.peerWaitTimeoutMs = options.peerWaitTimeoutMs;
    this.peerPollIntervalMs = options.peerPollIntervalMs;
    this.leaseStaleCeilingMs = options.leaseStaleCeilingMs;
    this.onLeaseEvent = options.onLeaseEvent;
    this.onSequenceObserved = options.onSequenceObserved;
    this.isFingerprintCurrent = options.isFingerprintCurrent;
  }

  /**
   * Recovers any orphaned `building` rows (no lease, expired lease, or dead PID)
   * when backed by a build-lease-capable repository (e.g. SqliteGraphRepository).
   * Safe no-op on repositories without lease support or unregistered workspaces.
   */
  recoverOrphanBuildsIfSupported(nowIso: string): void {
    if (this.workspaceId.trim().length === 0) return;
    if (!isBuildLeaseStore(this.repository)) return;
    try {
      this.repository.recoverOrphanBuilds(this.workspaceId, {
        nowIso,
        ...this.leaseLivenessOptions(),
      });
    } catch {
      // Best-effort recovery; startup/build continues cleanly if workspace is not registered yet.
    }
  }

  /** Liveness inputs for the repository lease rule (hostname defaults to os.hostname()). */
  leaseLivenessOptions(): BuildLeaseLivenessOptions {
    return {
      processInstanceId: this.processInstanceId,
      isLocalLeaseActive: isBuildLeaseActiveLocally,
      ...(this.isPidAlive === undefined ? {} : { isPidAlive: this.isPidAlive }),
      ...(this.leaseStaleCeilingMs === undefined
        ? {}
        : { staleCeilingMs: this.leaseStaleCeilingMs }),
    };
  }

  private emitLeaseEvent(event: BuildLeaseEvent): void {
    try {
      this.onLeaseEvent?.(event);
    } catch {
      // Lease notifications are advisory; never fail a build because of them.
    }
  }

  startLeaseHeartbeat(
    leaseStore: BuildLeaseStore,
    leaseId: string,
  ): ActiveBuildLeaseHandle {
    let released = false;
    const renewNow = (): void => {
      if (released) return;
      try {
        leaseStore.renewBuildLease(
          this.workspaceId,
          leaseId,
          this.clock(),
          this.leaseTtlMs,
        );
      } catch {
        // Best-effort heartbeat; DB may have been closed concurrently.
      }
    };
    const timer = setInterval(renewNow, this.leaseHeartbeatIntervalMs);
    timer.unref();

    const stop = (): void => {
      clearInterval(timer);
    };

    const handle: ActiveBuildLeaseHandle = {
      leaseId,
      renewNow,
      stop,
      release: (): void => {
        if (released) return;
        released = true;
        stop();
        this.heldLeases.delete(handle);
        clearBuildLeaseActiveLocally(leaseId);
        try {
          leaseStore.releaseBuildLease(this.workspaceId, leaseId);
        } catch {
          // Best-effort release; publish/failBuild may have already cleared the lease.
        }
        this.emitLeaseEvent({ type: "released", leaseId });
      },
    };
    this.heldLeases.add(handle);
    markBuildLeaseActiveLocally(leaseId);
    this.emitLeaseEvent({ type: "acquired", leaseId });
    return handle;
  }

  /** Renews every lease held by this service (called at phase boundaries). */
  private renewHeldLeases(): void {
    for (const handle of this.heldLeases) {
      handle.renewNow();
    }
  }

  /** Wraps run options so every progress event (phase boundary) renews held leases. */
  withPhaseBoundaryRenewal(options: IndexRunOptions): IndexRunOptions {
    const forward = options.onProgress;
    return {
      ...options,
      onProgress: (event): void => {
        this.renewHeldLeases();
        forward?.(event);
      },
    };
  }

  /**
   * Starts a main-thread heartbeat for a lease held by an indexing worker
   * thread. Uses a dedicated connection with a very short busy timeout so the
   * MCP event loop never blocks on the worker's write transactions; a busy
   * tick is simply retried on the next interval. Returns `undefined` for
   * repositories without lease support.
   */
  startExternalLeaseHeartbeat(leaseId: string): ExternalLeaseHeartbeat | undefined {
    if (!isBuildLeaseStore(this.repository)) return undefined;
    const store = this.repository;
    let connection: BuildLeaseHeartbeatConnection | undefined;
    if (typeof store.openBuildLeaseHeartbeat === "function") {
      try {
        connection = store.openBuildLeaseHeartbeat({
          busyTimeoutMs: EXTERNAL_HEARTBEAT_BUSY_TIMEOUT_MS,
        });
      } catch {
        connection = undefined;
      }
    }
    let lost = false;
    let stopped = false;
    const renew = (): void => {
      if (lost || stopped) return;
      try {
        if (connection !== undefined) {
          const outcome = connection.renew(
            this.workspaceId,
            leaseId,
            this.clock(),
            this.leaseTtlMs,
          );
          if (outcome === "lost") lost = true;
        } else if (
          !store.renewBuildLease(this.workspaceId, leaseId, this.clock(), this.leaseTtlMs)
        ) {
          lost = true;
        }
      } catch {
        // Best-effort; retried on the next tick.
      }
    };
    const timer = setInterval(renew, this.leaseHeartbeatIntervalMs);
    timer.unref();
    return {
      stop: ({ release }): void => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        if (release) {
          try {
            if (connection !== undefined) {
              connection.release(this.workspaceId, leaseId);
            } else {
              store.releaseBuildLease(this.workspaceId, leaseId);
            }
          } catch {
            // Best-effort release.
          }
        }
        try {
          connection?.close();
        } catch {
          // Ignore close failures.
        }
      },
    };
  }

  /**
   * Synchronous single-shot lease acquisition (without waiting) used by
   * `openBuildOrRecover` when no lease was pre-claimed.
   */
  acquireSyncBuildLease(
    leaseStore: BuildLeaseStore,
    createdAt: string,
    fileCount: number,
    tsFileCount: number,
    csFileCount: number,
    warnings: readonly string[],
    diagnostics: readonly IndexDiagnostic[],
  ):
    | { readonly kind: "acquired"; readonly lease: ActiveBuildLeaseHandle }
    | { readonly kind: "reused"; readonly result: IndexRunResult } {
    const leaseId = randomUUID();
    const provisionalBuildId = `pending:${leaseId}`;
    const acquired = leaseStore.acquireBuildLease({
      workspaceId: this.workspaceId,
      buildId: provisionalBuildId,
      leaseId,
      ownerPid: process.pid,
      ...(this.hostLabel === undefined ? {} : { hostLabel: this.hostLabel }),
      nowIso: createdAt,
      ttlMs: this.leaseTtlMs,
      ...this.leaseLivenessOptions(),
    });
    if (!acquired.acquired) {
      const latest = this.repository.getLatestPublished(this.workspaceId);
      if (latest !== undefined) {
        return {
          kind: "reused",
          result: this.waitingForPeerResult(
            latest,
            acquired.holder,
            fileCount,
            tsFileCount,
            csFileCount,
            warnings,
            diagnostics,
          ),
        };
      }
      throw new GraphRepositoryError(
        "graph/build-already-active",
        `waiting_for_peer: a concurrent index build (${describeLeaseHolder(acquired.holder)}) holds the build lease for workspace ${this.workspaceId} and no snapshot has been published yet`,
      );
    }
    return {
      kind: "acquired",
      lease: this.startLeaseHeartbeat(leaseStore, leaseId),
    };
  }

  /**
   * Claims the workspace build lease before any analysis (finding 6).
   * Polls with exponential backoff when a live peer holds the lease, reuses
   * a matching peer snapshot without re-analysis, or returns `peer_busy` on timeout.
   */
  async claimBuildLeaseAsync(
    prepared: PreparedRun,
    options: IndexRunOptions,
    changeSet: readonly string[],
  ): Promise<LeaseClaim> {
    if (!isBuildLeaseStore(this.repository)) {
      return { kind: "claimed", lease: null };
    }
    const leaseStore = this.repository;
    this.recoverOrphanBuildsIfSupported(this.clock());
    const latestBeforeWait = readLatestPublishedMeta(this.repository, this.workspaceId)?.snapshotId;
    const startedAt = performance.now();
    let pollMs = this.peerPollIntervalMs;
    let lastProgressAt = Number.NEGATIVE_INFINITY;
    let waited = false;
    let lastHolder: BuildLeaseInfo | undefined;

    for (;;) {
      const leaseId = randomUUID();
      let acquired: ReturnType<BuildLeaseStore["acquireBuildLease"]> | undefined;
      try {
        acquired = leaseStore.acquireBuildLease({
          workspaceId: this.workspaceId,
          buildId: `pending:${leaseId}`,
          leaseId,
          ownerPid: process.pid,
          ...(this.hostLabel === undefined ? {} : { hostLabel: this.hostLabel }),
          nowIso: this.clock(),
          ttlMs: this.leaseTtlMs,
          ...this.leaseLivenessOptions(),
        });
      } catch (error) {
        if (!isSqliteBusyError(error)) throw error;
        acquired = undefined;
      }
      if (acquired === undefined) {
        waited = true;
        if (performance.now() - startedAt >= this.peerWaitTimeoutMs) {
          throw new IndexingError(
            "indexing/internal",
            `The workspace database stayed locked by a concurrent writer for ${String(this.peerWaitTimeoutMs)} ms; gave up claiming the build lease`,
          );
        }
        await sleepMs(Math.max(1, pollMs));
        pollMs = Math.min(pollMs * 2, MAX_PEER_POLL_INTERVAL_MS);
        continue;
      }
      if (acquired.acquired) {
        const lease = this.startLeaseHeartbeat(leaseStore, leaseId);
        if (!waited) {
          return { kind: "claimed", lease };
        }
        const reused = this.tryReusePeerSnapshot(
          prepared,
          latestBeforeWait,
          lastHolder,
          changeSet,
        );
        if (reused !== undefined) {
          lease.release();
          options.onProgress?.({
            phase: "reused",
            completed: countLanguageEntries(prepared),
            total: countLanguageEntries(prepared),
            message: `A concurrent build published snapshot ${reused.snapshotId} first; reused it`,
          });
          return { kind: "result", result: reused };
        }
        return { kind: "claimed", lease };
      }

      lastHolder = acquired.holder;
      const elapsed = performance.now() - startedAt;
      if (elapsed >= this.peerWaitTimeoutMs) {
        const latest = this.repository.getLatestPublished(this.workspaceId);
        if (latest !== undefined) {
          return {
            kind: "result",
            result: this.waitingForPeerResult(
              latest,
              acquired.holder,
              prepared.entries.length,
              prepared.tsEntries.length,
              prepared.csEntries.length,
              [],
              [],
              waited ? elapsed : undefined,
            ),
          };
        }
        throw new GraphRepositoryError(
          "graph/build-already-active",
          `A concurrent index build (${describeLeaseHolder(acquired.holder)}) holds the build lease for workspace ${this.workspaceId} and no snapshot has been published yet; gave up waiting after ${String(Math.round(elapsed))} ms`,
        );
      }
      waited = true;
      const now = performance.now();
      if (now - lastProgressAt >= PEER_WAIT_PROGRESS_INTERVAL_MS) {
        lastProgressAt = now;
        options.onProgress?.({
          phase: "waiting_for_peer",
          completed: 0,
          total: 0,
          message: `Waiting for a concurrent index build (${describeLeaseHolder(acquired.holder)}) to finish`,
        });
      }
      const remaining = this.peerWaitTimeoutMs - (performance.now() - startedAt);
      await sleepMs(Math.max(1, Math.min(pollMs, remaining)));
      pollMs = Math.min(pollMs * 2, MAX_PEER_POLL_INTERVAL_MS);
    }
  }

  /**
   * After waiting for a peer: if the peer published a snapshot with the same
   * configuration and the current inventory has no index-relevant change
   * relative to it, return a `reused_peer` result (no analysis).
   */
  private tryReusePeerSnapshot(
    prepared: PreparedRun,
    latestBeforeWait: string | undefined,
    peer: BuildLeaseInfo | undefined,
    changeSet: readonly string[],
  ): IndexRunResult | undefined {
    const latestMeta = readLatestPublishedMeta(this.repository, this.workspaceId);
    if (latestMeta === undefined || latestMeta.snapshotId === latestBeforeWait) {
      return undefined;
    }
    if (latestMeta.configHash !== this.configHash) return undefined;
    if (latestMeta.analyzerFingerprint.includes("sync-run-degraded")) return undefined;
    if (!this.isFingerprintCurrent(latestMeta.analyzerFingerprint, prepared)) return undefined;
    if (analyzeInventoryChanges(this.repository, this.workspaceId, prepared.entries)) {
      return undefined;
    }
    const latest = this.repository.getLatestPublished(this.workspaceId);
    if (
      latest === undefined ||
      (latest.snapshot.meta.state !== "ready" && latest.snapshot.meta.state !== "partial")
    ) {
      return undefined;
    }
    const totalLangFiles = countLanguageEntries(prepared);
    const withTransaction = <T>(fn: () => T): T =>
      this.repository.runInTransaction ? this.repository.runInTransaction(fn) : fn();
    const base = buildNoOpResult(
      this.repository,
      this.workspaceId,
      this.clock,
      withTransaction,
      prepared.entries,
      prepared.tsEntries.length,
      prepared.csEntries.length,
      latest,
      changeSet,
      totalLangFiles,
      prepared.inventoryWarnings,
    );
    this.onSequenceObserved(latest.snapshot.meta.revision.sequence);
    return {
      ...base,
      reused: true,
      outcome: "reused_peer",
      warnings: [
        `A concurrent build (${describeLeaseHolder(peer)}) published snapshot ${latest.snapshot.meta.id} while this run waited; the workspace inventory matches it, so it was reused without re-analysis`,
      ],
    };
  }

  /**
   * Honest deferred result when a live peer currently holds the build lease.
   */
  waitingForPeerResult(
    latest: NonNullable<ReturnType<GraphRepository["getLatestPublished"]>>,
    holder: BuildLeaseInfo | undefined,
    fileCount: number,
    tsFileCount: number,
    csFileCount: number,
    warnings: readonly string[],
    diagnostics: readonly IndexDiagnostic[],
    waitedMs?: number,
  ): IndexRunResult {
    this.onSequenceObserved(latest.snapshot.meta.revision.sequence);
    const waitedText =
      waitedMs === undefined ? "" : ` after waiting ${String(Math.round(waitedMs))} ms`;
    const peerWarning = `waiting_for_peer: a concurrent index build (${describeLeaseHolder(holder)}) still holds the build lease${waitedText}; this run built nothing and the existing published snapshot ${latest.snapshot.meta.id} is still served`;
    return {
      snapshotId: latest.snapshot.meta.id,
      snapshot: latest.snapshot,
      stale: latest.stale,
      fileCount,
      tsFileCount,
      csFileCount,
      state: latest.snapshot.meta.state === "ready" ? "ready" : "partial",
      warnings: [...warnings, peerWarning],
      diagnostics,
      published: false,
      reused: true,
      waitingForPeer: true,
      peerStatus: "waiting_for_peer",
      outcome: "peer_busy",
      ...(holder === undefined ? {} : { peerLease: holder }),
    };
  }
}
