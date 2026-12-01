import Database from "better-sqlite3";

import {
  GraphRepositoryError,
  requireNonEmptyField,
  requireTimestamp,
} from "@causoryn/domain/ports";

import {
  currentLeaseHostname,
  evaluateBuildLeaseLiveness,
  PROCESS_LEASE_INSTANCE_ID,
  type BuildLeaseLivenessContext,
} from "./build-lease.js";
import { hardenSqliteConnection } from "./schema.js";
import {
  ORPHAN_BUILD_FAILURE_REASON,
  type AcquireBuildLeaseInput,
  type AcquireBuildLeaseResult,
  type BuildLeaseHeartbeatConnection,
  type BuildLeaseLivenessOptions,
  type BuildLeaseRecord,
  type BuildLeaseRenewOutcome,
  type BuildLeaseRow,
  type RecoverOrphanBuildsOptions,
  type RecoverOrphanBuildsResult,
  type SqliteRepositoryAccess,
} from "./sqlite-repository-types.js";

const DEFAULT_HEARTBEAT_BUSY_TIMEOUT_MS = 50;

function mapBuildLeaseRow(row: BuildLeaseRow): BuildLeaseRecord {
  return {
    workspaceId: row.workspace_id,
    buildId: row.build_id,
    leaseId: row.lease_id,
    ownerPid: row.owner_pid,
    hostLabel: row.host_label,
    hostname: row.hostname,
    ownerInstance: row.owner_instance,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

function computeExpiresAtIso(nowIso: string, ttlMs: number): string {
  requireTimestamp("nowIso", nowIso);
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new GraphRepositoryError(
      "graph/invalid-limit",
      `ttlMs must be a positive finite number: ${String(ttlMs)}`,
    );
  }
  const baseMs = Date.parse(nowIso);
  return new Date(baseMs + Math.floor(ttlMs)).toISOString();
}

function livenessContextOf(
  nowIso: string,
  options: BuildLeaseLivenessOptions,
): BuildLeaseLivenessContext {
  return {
    nowIso,
    ...(options.hostname === undefined ? {} : { hostname: options.hostname }),
    ...(options.processInstanceId === undefined
      ? {}
      : { processInstanceId: options.processInstanceId }),
    ...(options.isPidAlive === undefined ? {} : { isPidAlive: options.isPidAlive }),
    ...(options.isLocalLeaseActive === undefined
      ? {}
      : { isLocalLeaseActive: options.isLocalLeaseActive }),
    ...(options.staleCeilingMs === undefined
      ? {}
      : { staleCeilingMs: options.staleCeilingMs }),
  };
}

function isLeaseRowAlive(row: BuildLeaseRow, context: BuildLeaseLivenessContext): boolean {
  return evaluateBuildLeaseLiveness(
    {
      leaseId: row.lease_id,
      ownerPid: row.owner_pid,
      hostname: row.hostname,
      ownerInstance: row.owner_instance,
      heartbeatAt: row.heartbeat_at,
      expiresAt: row.expires_at,
    },
    context,
  ).alive;
}

function isSqliteBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return (
    typeof code === "string" &&
    (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"))
  );
}

/**
 * Opens a separate connection to the same database file whose only job is
 * to renew/release one build lease without ever blocking the caller for
 * long: `busy_timeout` is short and a busy database yields `"busy"` (the
 * caller simply retries on its next tick).
 */
export function openBuildLeaseHeartbeatConnection(
  dbPath: string,
  options: { readonly busyTimeoutMs?: number } = {},
): BuildLeaseHeartbeatConnection {
  const busyTimeoutMs =
    options.busyTimeoutMs !== undefined &&
    Number.isInteger(options.busyTimeoutMs) &&
    options.busyTimeoutMs >= 0
      ? options.busyTimeoutMs
      : DEFAULT_HEARTBEAT_BUSY_TIMEOUT_MS;
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    hardenSqliteConnection(db);
    db.pragma(`busy_timeout = ${String(busyTimeoutMs)}`);
  } catch (error) {
    db.close();
    throw error;
  }
  const renewStmt = db.prepare(
    `UPDATE build_leases
     SET heartbeat_at = ?, expires_at = ?
     WHERE workspace_id = ? AND lease_id = ?`,
  );
  const releaseStmt = db.prepare(
    `DELETE FROM build_leases WHERE workspace_id = ? AND lease_id = ?`,
  );
  let closed = false;
  return {
    renew: (workspaceId, leaseId, nowIso, ttlMs): BuildLeaseRenewOutcome => {
      if (closed) return "lost";
      const nextExpiresAt = computeExpiresAtIso(nowIso, ttlMs);
      try {
        const result = renewStmt.run(nowIso, nextExpiresAt, workspaceId, leaseId);
        return result.changes === 1 ? "renewed" : "lost";
      } catch (error) {
        if (isSqliteBusyError(error)) return "busy";
        throw error;
      }
    },
    release: (workspaceId, leaseId): void => {
      if (closed) return;
      try {
        releaseStmt.run(workspaceId, leaseId);
      } catch (error) {
        if (!isSqliteBusyError(error)) throw error;
      }
    },
    close: (): void => {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

/**
 * Acquires the single-writer build lease for `workspaceId` atomically via
 * `BEGIN IMMEDIATE`. If an existing lease is expired or owned by a confirmed-dead
 * PID, it is replaced atomically; if held by a live peer, returns `{ acquired: false, holder }`.
 */
export function acquireBuildLeaseOp(
  access: SqliteRepositoryAccess,
  input: AcquireBuildLeaseInput,
): AcquireBuildLeaseResult {
  access.requireWorkspace(input.workspaceId);
  requireNonEmptyField("buildId", input.buildId);
  requireNonEmptyField("leaseId", input.leaseId);
  if (!Number.isInteger(input.ownerPid) || input.ownerPid <= 0) {
    throw new GraphRepositoryError(
      "graph/invalid-limit",
      `ownerPid must be a positive integer: ${String(input.ownerPid)}`,
    );
  }
  const expiresAt = computeExpiresAtIso(input.nowIso, input.ttlMs);
  const hostLabel =
    input.hostLabel !== undefined && input.hostLabel.trim().length > 0
      ? input.hostLabel.trim()
      : null;
  const hostname =
    input.hostname !== undefined && input.hostname.trim().length > 0
      ? input.hostname.trim()
      : currentLeaseHostname();
  const ownerInstance = input.processInstanceId ?? PROCESS_LEASE_INSTANCE_ID;
  const livenessContext = livenessContextOf(input.nowIso, {
    ...input,
    hostname,
    processInstanceId: ownerInstance,
  });

  const execute = (): AcquireBuildLeaseResult => {
    const existing = access
      .stmt(
        `SELECT workspace_id, build_id, lease_id, owner_pid, host_label,
                hostname, owner_instance, acquired_at, heartbeat_at, expires_at
         FROM build_leases WHERE workspace_id = ? LIMIT 1`,
      )
      .get(input.workspaceId) as BuildLeaseRow | undefined;

    if (existing !== undefined) {
      if (isLeaseRowAlive(existing, livenessContext)) {
        return { acquired: false, holder: mapBuildLeaseRow(existing) };
      }
      access.runWrite(`DELETE FROM build_leases WHERE workspace_id = ?`, input.workspaceId);
    }

    access.runWrite(
      `INSERT INTO build_leases
         (workspace_id, build_id, lease_id, owner_pid, host_label,
          hostname, owner_instance, acquired_at, heartbeat_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.workspaceId,
      input.buildId,
      input.leaseId,
      input.ownerPid,
      hostLabel,
      hostname,
      ownerInstance,
      input.nowIso,
      input.nowIso,
      expiresAt,
    );

    return {
      acquired: true,
      lease: {
        workspaceId: input.workspaceId,
        buildId: input.buildId,
        leaseId: input.leaseId,
        ownerPid: input.ownerPid,
        hostLabel,
        hostname,
        ownerInstance,
        acquiredAt: input.nowIso,
        heartbeatAt: input.nowIso,
        expiresAt,
      },
    };
  };

  return access.withImmediateTransaction(execute);
}

/** Updates the `build_id` bound to an already-acquired lease row. */
export function bindBuildLeaseBuildIdOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  leaseId: string,
  buildId: string,
): boolean {
  requireNonEmptyField("workspaceId", workspaceId);
  requireNonEmptyField("leaseId", leaseId);
  requireNonEmptyField("buildId", buildId);
  const result = access.runWrite(
    `UPDATE build_leases SET build_id = ? WHERE workspace_id = ? AND lease_id = ?`,
    buildId,
    workspaceId,
    leaseId,
  );
  return result.changes === 1;
}

/** Renews heartbeat and expiration timestamp for an active lease owned by `leaseId`. */
export function renewBuildLeaseOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  leaseId: string,
  nowIso: string,
  ttlMs: number,
): boolean {
  requireNonEmptyField("workspaceId", workspaceId);
  requireNonEmptyField("leaseId", leaseId);
  const nextExpiresAt = computeExpiresAtIso(nowIso, ttlMs);
  const result = access.runWrite(
    `UPDATE build_leases
     SET heartbeat_at = ?, expires_at = ?
     WHERE workspace_id = ? AND lease_id = ?`,
    nowIso,
    nextExpiresAt,
    workspaceId,
    leaseId,
  );
  return result.changes === 1;
}

/** Idempotently releases a lease row owned by `leaseId`. */
export function releaseBuildLeaseOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  leaseId: string,
): void {
  requireNonEmptyField("workspaceId", workspaceId);
  requireNonEmptyField("leaseId", leaseId);
  access.runWrite(
    `DELETE FROM build_leases WHERE workspace_id = ? AND lease_id = ?`,
    workspaceId,
    leaseId,
  );
}

/** Returns the current lease row for `workspaceId`, if any. */
export function getActiveBuildLeaseOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
): BuildLeaseRecord | undefined {
  requireNonEmptyField("workspaceId", workspaceId);
  const row = access
    .stmt(
      `SELECT workspace_id, build_id, lease_id, owner_pid, host_label,
              hostname, owner_instance, acquired_at, heartbeat_at, expires_at
       FROM build_leases WHERE workspace_id = ? LIMIT 1`,
    )
    .get(workspaceId) as BuildLeaseRow | undefined;
  return row === undefined ? undefined : mapBuildLeaseRow(row);
}

/**
 * Atomically recovers orphaned `building` snapshot rows and expired/dead-PID
 * build leases for `workspaceId`.
 */
export function recoverOrphanBuildsOp(
  access: SqliteRepositoryAccess,
  workspaceId: string,
  options: RecoverOrphanBuildsOptions = {},
): RecoverOrphanBuildsResult {
  requireNonEmptyField("workspaceId", workspaceId);
  const nowIso = options.nowIso ?? new Date().toISOString();
  requireTimestamp("nowIso", nowIso);
  const livenessContext = livenessContextOf(nowIso, options);

  const execute = (): RecoverOrphanBuildsResult => {
    const lease = access
      .stmt(
        `SELECT workspace_id, build_id, lease_id, owner_pid, host_label,
                hostname, owner_instance, acquired_at, heartbeat_at, expires_at
         FROM build_leases WHERE workspace_id = ? LIMIT 1`,
      )
      .get(workspaceId) as BuildLeaseRow | undefined;

    const leaseIsLive = lease !== undefined && isLeaseRowAlive(lease, livenessContext);

    const buildingRows = access
      .stmt(
        `SELECT sid, build_id FROM snapshots
         WHERE workspace_id = ? AND state = 'building'
         ORDER BY sid ASC`,
      )
      .all(workspaceId) as Array<{ sid: number; build_id: string }>;

    const recoveredBuildIds: string[] = [];
    for (const row of buildingRows) {
      const ownedByLiveLease =
        lease !== undefined && leaseIsLive && lease.build_id === row.build_id;
      if (ownedByLiveLease) {
        continue;
      }
      const updated = access.runWrite(
        `UPDATE snapshots SET state = 'failed', failure_reason = ?
         WHERE sid = ? AND state = 'building'`,
        ORPHAN_BUILD_FAILURE_REASON,
        row.sid,
      );
      if (updated.changes > 0) {
        access.buildPositions.delete(row.sid);
        recoveredBuildIds.push(row.build_id);
      }
    }

    let clearedLease = false;
    if (lease !== undefined && !leaseIsLive) {
      const deleted = access.runWrite(
        `DELETE FROM build_leases WHERE workspace_id = ? AND lease_id = ?`,
        workspaceId,
        lease.lease_id,
      );
      clearedLease = deleted.changes > 0;
    }

    return { recoveredBuildIds, clearedLease };
  };

  return access.withImmediateTransaction(execute);
}
