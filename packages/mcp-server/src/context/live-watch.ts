import type { GraphRepository } from "@causoryn/domain/ports";
import {
  WorkspaceWatcher,
  type IndexJobManager,
  type WorkspaceWatcherOptions,
} from "@causoryn/indexing";
import type { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { runOutsideCallScope } from "../call-scope.js";
import type { CausorynServerConfig } from "../config.js";
import { escapeLogValue } from "../log-escape.js";
import type { ActiveIndexJobInfo, LiveWatchStatus } from "./types.js";

/**
 * Opt-in live file watcher of one context generation (`--watch` /
 * `CAUSORYN_WATCH`, gate 5).
 *
 * The watcher is bound to the first authorized root of the context for the
 * context's whole life: it is stopped when the context closes or is retired by
 * a root rebind, so it never watches a root other than the one the context
 * serves. It reuses the existing WorkspaceWatcher, which already applies the
 * workspace ignore rules to every event, debounces and bounds the pending
 * window, skips events that did not change a file's content and hands the
 * change set to the context's IndexJobManager (one serial queue, atomic
 * publish) as an incremental job. It only reads the workspace; the sole writes
 * are the index jobs the job manager already performs into the data root.
 *
 * When it starts (plan D9): only once the context has a published snapshot. The
 * watcher compares every event against a fingerprint table read from that
 * snapshot, so started earlier it would hold an empty table and (a) drop the
 * deletion of an indexed file as a "temporary file" and (b) treat every touch as
 * a change. Until the first snapshot is published the state is `waiting`
 * (`stale: true`); the context feeds every settled index job to
 * `onIndexJobSettled`, which starts the watcher at the first publish and, once
 * it runs, re-reads the fingerprints after any index job the watcher did not
 * queue itself. A watcher that starts late also queues one incremental job to
 * pick up what changed while the first index was being built.
 *
 * Log lines carry workspace paths and OS error texts, so every line the watcher
 * writes is escaped (control characters, line and paragraph separators, bidi
 * controls) and bounded before it reaches stderr: a directory name cannot forge
 * a log line.
 */

export interface LiveWatchDeps {
  readonly config: CausorynServerConfig;
  readonly policy: WorkspaceAccessPolicy;
  readonly repository: GraphRepository;
  readonly jobManager: IndexJobManager;
  readonly clock: () => string;
  readonly logger: (message: string) => void;
  readonly getActiveIndexJob: () => ActiveIndexJobInfo | null;
  /** True once the context has a published snapshot (a cheap metadata check). */
  readonly hasPublishedSnapshot: () => boolean;
  /** Test seam replacing node:fs.watch. */
  readonly watchFactory?: WorkspaceWatcherOptions["watchFactory"];
}

export interface LiveWatch {
  readonly status: () => LiveWatchStatus;
  /** Stops watching; idempotent. Queued index jobs finish under the job manager. */
  readonly stop: () => void;
  /** Feed every index job that reached a terminal status (IndexJobManager `onJobSettled`). */
  readonly onIndexJobSettled: (record: { readonly jobId: string; readonly status: string }) => void;
}

/** Longest log line the watcher may write (characters, after escaping). */
const MAX_LOG_LINE_CHARS = 500;

/** One stderr line: escaped and bounded. */
export function boundedLogLine(line: string): string {
  const escaped = escapeLogValue(line);
  if (escaped.length <= MAX_LOG_LINE_CHARS) return escaped;
  let cut = escaped.slice(0, MAX_LOG_LINE_CHARS);
  // Do not end on half of a surrogate pair.
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

type Phase = "waiting" | "running" | "unavailable" | "stopped";

export function startLiveWatch(deps: LiveWatchDeps): LiveWatch {
  const { config } = deps;
  const rootPath = config.allowRoots[0];
  const log = (line: string): void => deps.logger(boundedLogLine(line));
  let watcher: WorkspaceWatcher | undefined;
  let phase: Phase = "waiting";

  const startWatcher = (root: string, late: boolean): void => {
    try {
      const created = new WorkspaceWatcher({
        rootPath: root,
        policy: deps.policy,
        jobManager: deps.jobManager,
        repository: deps.repository,
        workspaceId: config.workspaceId,
        clock: deps.clock,
        log,
        ...(deps.watchFactory === undefined ? {} : { watchFactory: deps.watchFactory }),
      });
      created.start();
      watcher = created;
      phase = "running";
    } catch (error) {
      watcher = undefined;
      phase = "unavailable";
      log(
        `[causoryn-watch] live watch could not start: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    if (late) {
      // Files changed while the first index was being built went unobserved: one incremental job re-checks them.
      try {
        deps.jobManager.refreshIndex(root, { mode: "incremental" });
        log("[causoryn-watch] watching started after the first index; one incremental job re-checks changes made meanwhile");
      } catch (error) {
        log(
          `[causoryn-watch] could not queue the catch-up job: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  /**
   * Creates and starts the watcher; `late` when it was held back until the first publish.
   * It runs outside any call scope: the OS handle and the debounce timers live as long as
   * the context, not as long as the call that happened to be active when it started.
   */
  const begin = (root: string, late: boolean): void => runOutsideCallScope(() => startWatcher(root, late));

  if (rootPath === undefined) {
    phase = "unavailable";
    log("[causoryn-watch] live watch is on but no workspace root is authorized yet; it starts with the next context that has one");
  } else if (deps.hasPublishedSnapshot()) {
    begin(rootPath, false);
  }

  return {
    status: (): LiveWatchStatus => {
      const state = phase === "running" ? (watcher?.state ?? "unavailable") : phase;
      const pendingChanges = watcher?.pendingChanges ?? 0;
      return {
        enabled: true,
        state,
        lastEventAt: watcher?.lastEventAt ?? null,
        pendingChanges,
        // The published snapshot may lag the files: changes are waiting, an index
        // job is queued or running, or nothing is tracking them at all.
        stale: state !== "watching" || pendingChanges > 0 || deps.getActiveIndexJob() !== null,
      };
    },
    stop: (): void => {
      phase = "stopped";
      watcher?.stop();
    },
    onIndexJobSettled: (record): void => {
      if (phase === "running") {
        watcher?.noteIndexJobSettled(record);
        return;
      }
      if (phase !== "waiting" || rootPath === undefined) return;
      if ((record.status === "done" || record.status === "reused") && deps.hasPublishedSnapshot()) {
        begin(rootPath, true);
      }
    },
  };
}
