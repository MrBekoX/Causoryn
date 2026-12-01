import { randomUUID } from "node:crypto";

import type { BuildLeaseInfo } from "./index-service-types.js";

/**
 * Default build-lease TTL. TTL only decides liveness across hosts (same host is
 * PID-primary). The worker holds the SQLite write lock for the whole build write
 * phase (measured: tens of seconds on a ~500-file repo), during which main-thread
 * renewals are skipped; 120 s keeps a wide margin over that gap while a crashed
 * foreign-host build is still recovered within two minutes.
 */
export const DEFAULT_BUILD_LEASE_TTL_MS = 120_000;
export const DEFAULT_BUILD_LEASE_HEARTBEAT_MS = 10_000;
/** Default bound on waiting for a live peer build (15 minutes: longer than the 10 minute lease staleness ceiling, so a dead owner whose PID was reused is always recovered within the wait). */
export const DEFAULT_PEER_WAIT_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_PEER_POLL_INTERVAL_MS = 100;
export const MAX_PEER_POLL_INTERVAL_MS = 2_000;
export const PEER_WAIT_PROGRESS_INTERVAL_MS = 5_000;
/** Busy timeout of the main-thread heartbeat connection: never block the MCP loop. */
export const EXTERNAL_HEARTBEAT_BUSY_TIMEOUT_MS = 50;

/** Fallback per-module process instance id (used when the repository exposes none). */
export const MODULE_PROCESS_INSTANCE_ID = randomUUID();

/**
 * Build leases held by builds that are active in THIS thread (IndexService
 * builds, and worker leases the job manager tracks on the main thread).
 * Positive-only: absence never proves a lease is dead (see liveness rule).
 */
const LOCALLY_ACTIVE_BUILD_LEASES = new Set<string>();

/** Marks a lease as held by a build that is active in this thread. */
export function markBuildLeaseActiveLocally(leaseId: string): void {
  LOCALLY_ACTIVE_BUILD_LEASES.add(leaseId);
}

/** Removes a lease from this thread's active-build registry. */
export function clearBuildLeaseActiveLocally(leaseId: string): void {
  LOCALLY_ACTIVE_BUILD_LEASES.delete(leaseId);
}

/** `true` when an active build in this thread holds `leaseId`; otherwise `undefined` (unknown). */
export function isBuildLeaseActiveLocally(leaseId: string): boolean | undefined {
  return LOCALLY_ACTIVE_BUILD_LEASES.has(leaseId) ? true : undefined;
}

export function positiveMsOrDefault(
  option: number | undefined,
  envName: string,
  fallback: number,
  allowZero = false,
): number {
  const valid = (value: number): boolean =>
    Number.isFinite(value) && (allowZero ? value >= 0 : value > 0);
  if (option !== undefined && valid(option)) return option;
  const raw = process.env[envName]?.trim();
  if (raw !== undefined && raw.length > 0) {
    const parsed = Number(raw);
    if (valid(parsed)) return parsed;
  }
  return fallback;
}

export function sleepMs(ms: number): Promise<void> {
  // Intentionally NOT unref'd: inside a worker thread an unref'd timer would
  // let the thread exit while it is waiting for a peer.
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** SQLite busy/locked failures (raw better-sqlite3 errors or wrapped driver errors). */
export function isSqliteBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (
    typeof code === "string" &&
    (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"))
  ) {
    return true;
  }
  return error instanceof Error && /database is (locked|busy)/i.test(error.message);
}

export function describeLeaseHolder(holder: BuildLeaseInfo | undefined): string {
  if (holder === undefined) return "a live peer build";
  const host =
    holder.hostname !== undefined && holder.hostname !== null ? holder.hostname : "unknown host";
  const label = holder.hostLabel !== null ? `, client=${holder.hostLabel}` : "";
  return `pid=${String(holder.ownerPid)} on ${host}${label}, heartbeat=${holder.heartbeatAt}, expiresAt=${holder.expiresAt}`;
}
