import type { GraphRepository, SymbolSearchStore } from "@causoryn/domain/ports";
import type {
  IndexJobManager,
  IndexJobStatus,
  IndexService,
  WorkspaceWatcherOptions,
} from "@causoryn/indexing";
import type { SqliteWikiStore } from "@causoryn/storage-sqlite";
import type { WikiSearchStore } from "@causoryn/wiki";
import type { OutputAccessPolicy, WorkspaceAccessPolicy } from "@causoryn/workspace";

import type { CausorynServerConfig } from "../config.js";
import type { PreflightManifestStore } from "../preflight-store.js";

export interface IndexWaitProgress {
  readonly jobId: string;
  readonly status: IndexJobStatus;
  readonly phase?: string;
  readonly progress: number;
  readonly total: number;
  readonly message: string;
}

export interface WaitForInitialIndexOptions {
  readonly timeoutMs?: number;
  readonly onProgress?: (update: IndexWaitProgress) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly pollIntervalMs?: number;
}

export interface ActiveIndexJobInfo {
  readonly jobId: string;
  readonly status: "queued" | "running";
  readonly progressPercent: number;
  readonly phase: string;
}

/**
 * State of the opt-in live file watcher (`--watch`), reported by
 * `causoryn_status`. `waiting` is the time before the context's first
 * snapshot is published: the watcher starts with it, so it never compares file
 * events against an empty index. `stale` means the published snapshot may lag
 * the files: changes are waiting for their index job, an index job is queued or
 * running, or the watcher is not tracking changes (`waiting`, `degraded`,
 * `stopped`, `unavailable`).
 */
export interface LiveWatchStatus {
  readonly enabled: true;
  readonly state: "waiting" | "watching" | "degraded" | "stopped" | "unavailable";
  readonly lastEventAt: string | null;
  readonly pendingChanges: number;
  readonly stale: boolean;
}

export interface CausorynContext {
  readonly config: CausorynServerConfig;
  readonly policy: WorkspaceAccessPolicy;
  readonly repository: GraphRepository;
  /**
   * FTS5 symbol search surface. Populated when `storage.dataDbPath` is
   * declared (or an override repository implements `SymbolSearchStore`); null
   * for the default in-memory repository.
   */
  readonly symbolSearch: SymbolSearchStore | null;
  readonly indexService: IndexService;
  readonly jobManager: IndexJobManager;
  /**
   * Export output authorization policy. Null when no output directory is
   * declared (default deny: export returns EXPORT_NOT_ALLOWED).
   */
  readonly outputPolicy: OutputAccessPolicy | null;
  /**
   * Wiki projection store. Null when `wiki.dataDbPath` is not declared
   * (default deny: wiki build returns PATH_DENIED, wiki reads return INDEX_NOT_READY).
   */
  readonly wikiStore: SqliteWikiStore | null;
  /** Wiki FTS5 search surface; null when `wikiStore` is null. */
  readonly wikiSearch: WikiSearchStore | null;
  /**
   * In-process Preflight Manifest store. `causoryn_preflight_change` records
   * manifests here and `causoryn_verify_change` resolves `preflightId` from it.
   */
  readonly preflightStore: PreflightManifestStore;
  /** Injected clock shared with `IndexService`, `IndexJobManager`, and wiki builds. */
  readonly clock: () => string;
  /** Logger writing to stderr (`console.error` in stdio mode). */
  readonly logger: (message: string) => void;
  /** Closes owned resources (job manager, wiki SQLite connections, storage repository). */
  readonly close: () => void;
  /**
   * Starts deferred background indexing idempotently (invoked after MCP
   * `oninitialized` so `initialize` / `tools/list` never block). Cold start:
   * a full index job. Warm start (a published snapshot exists): tools keep
   * answering from that snapshot immediately (labelled stale while the check
   * runs) and a background incremental freshness check is queued in the
   * indexing worker so edited files are picked up without an explicit refresh.
   */
  readonly startDeferredIndex?: () => void;
  /**
   * Waits for cold-start background indexing up to `timeoutMs` while forwarding
   * optional progress updates; returns immediately on warm starts when a
   * published snapshot already exists.
   */
  readonly waitForInitialIndex?: (
    timeoutOrOptions?: number | WaitForInitialIndexOptions,
  ) => Promise<void>;
  /** Returns active queued/running indexing job info, or null if idle/terminal. */
  readonly getActiveIndexJob?: () => ActiveIndexJobInfo | null;
  /** Per-call fresh commit analysis budget of the history tools (ContextOverrides). */
  readonly historyMaxFreshAnalyses?: number;
  /** Live watcher state; absent or `undefined` unless the context was created with `liveWatch`. */
  readonly liveWatchStatus?: () => LiveWatchStatus | undefined;
  /**
   * Stops the live watcher at once (idempotent). A retired context generation
   * calls it before its in-flight calls settle, so a rebind never leaves a
   * watcher on the previous root.
   */
  readonly stopLiveWatch?: () => void;
  /**
   * Warnings about how this context was configured (an ignore discovery that ran
   * out of a work budget, see ignore-discovery-notice.ts), which causoryn_status
   * and every index job report, followed by the Windows data directory check's
   * fallback method on a locked-down machine (windows-data-acl.ts) and the
   * launch warnings of ContextOverrides (causoryn_status only). Absent or empty
   * when there is nothing to say.
   */
  readonly startupWarnings?: readonly string[];
}

export interface ContextOverrides {
  readonly repository?: GraphRepository;
  readonly clock?: () => string;
  readonly logger?: (message: string) => void;
  /**
   * When true and no persistent snapshot exists yet, starts a non-blocking
   * background full index instead of calling synchronous `runIndex()`, so MCP
   * `initialize` never blocks on large repositories.
   */
  readonly deferAutoIndex?: boolean;
  /** Optional MCP host client identifier recorded in SQLite build_leases.host_label. */
  readonly hostLabel?: string;
  /**
   * Fresh commit analyses one history tool call may run (non-negative
   * integer; 0 disables them, so commit points come only from the local
   * index, the history cache or the committed snapshot file). Takes
   * precedence over `CAUSORYN_HISTORY_MAX_ANALYSES` and the tool defaults.
   */
  readonly historyMaxFreshAnalyses?: number;
  /**
   * Warnings about how this process was started (the shell npm ran for npx, see
   * npx-shell-tripwire.ts), appended to the startup warnings that
   * causoryn_status reports. They are not about the configuration, so index
   * jobs do not repeat them.
   */
  readonly launchWarnings?: readonly string[];
  /**
   * Opt-in live file watcher (`--watch` / `CAUSORYN_WATCH`): re-indexes changed
   * files incrementally through the job manager while the context lives. Off by
   * default; see context/live-watch.ts.
   */
  readonly liveWatch?: boolean;
  /** Test seam replacing node:fs.watch for the live watcher. */
  readonly liveWatchFactory?: WorkspaceWatcherOptions["watchFactory"];
}
