import { createHash, randomBytes } from "node:crypto";
import { constants as osConstants } from "node:os";
import { mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The single-writer lock of `build-bundle.mjs`.
 *
 * Several test files run the bundle build at the same time, and the build deletes and rewrites the
 * shared `dist/` directory, so two builds at once crash each other with EPIPE or ENOENT. The lock is a
 * directory, taken with an atomic `mkdir`, that holds an owner record (`owner.json`: the pid and a
 * random token of the build that took it).
 *
 * - Release only removes the lock while it still holds the releasing build's own token, so a build
 *   never deletes the lock of another build. It runs on `exit` and on SIGINT, SIGTERM and SIGHUP
 *   (the handler releases, then exits with 128 plus the signal number, because Node emits no `exit`
 *   event when a default signal handler ends the process).
 * - A lock is stale when its owner is dead (`process.kill(pid, 0)` answers ESRCH). Age is only the last
 *   resort: a lock whose owner record is missing or unreadable is stale after a short grace period, and
 *   a lock whose owner still lives is stale after `staleMs` (a hung build, or a pid that was reused).
 * - A stale lock is broken by renaming it to a unique name and then deleting that copy, so of several
 *   waiters only one wins the break. A waiter takes a marker named after the stale owner's token
 *   (`mkdir`, exclusive), judges the lock again while it holds the marker, and moves the lock only
 *   when it is still the stale one, so an out-of-date judgement cannot vacate the path of a build
 *   that has taken it since. A lock whose owner is dead is never moved wrongly: a dead owner cannot
 *   release, and the marker shuts out every other breaker.
 *   Residual (very rare): for a living owner judged stale (too long, or no owner record yet) the owner
 *   can release, and a new build can take the path, in the few instructions between the second
 *   judgement and the move. The move then takes that new lock, and the break puts it back. The
 *   put-back never replaces a path that exists: it first takes the path with an exclusive `mkdir`
 *   (so a path that any build has taken, even one whose lock directory is still empty, is left alone
 *   and the copy stays as a stray `.stale-*` sibling), then renames the copy onto that empty
 *   directory (on POSIX a rename replaces an empty directory, and the only one here is the break's
 *   own; on Windows a rename never replaces a directory, so the break removes its own empty
 *   directory first). A stray copy is never deleted, because it belongs to a living build, and the
 *   two builds are then not serialized. On Windows a build that takes the path in the instant between
 *   the removal of the break's own directory and the rename keeps the path and the copy stays a
 *   stray. A rename cannot be made conditional on the owner, so the window of the move itself cannot
 *   be closed.
 * - The wait limit is longer than every stale limit, so a waiter always reaches the stale decision
 *   before it gives up.
 * - The lock lives inside the repository (`node_modules/.cache/causoryn/`, see `defaultBuildLockDir`),
 *   never in the shared operating system temporary directory, where another local user could create
 *   or swap a path with a predictable name. `node_modules/` is ignored by git and is not part of any
 *   package file list, so a stray lock can be neither committed nor published.
 */

export const BUILD_LOCK_OWNER_FILE = "owner.json";
/** A lock whose owner is alive is stale after this long (a hung build or a reused pid). */
export const BUILD_LOCK_STALE_MS = 15 * 60 * 1000;
/** A lock without a readable owner record is stale after this long. */
export const BUILD_LOCK_OWNERLESS_GRACE_MS = 5 * 1000;
/** A waiter gives up after this long; it must exceed every stale limit. */
export const BUILD_LOCK_WAIT_MS = 20 * 60 * 1000;

/**
 * The lock directory of the build whose output is `distDir`: one lock per dist directory, below the
 * ignored `node_modules/.cache/causoryn/` of the repository root.
 */
export function defaultBuildLockDir(repoRoot, distDir) {
  const key = createHash("sha256").update(distDir).digest("hex").slice(0, 12);
  return path.join(repoRoot, "node_modules", ".cache", "causoryn", `build-bundle-${key}.lock`);
}

/** True while a process with this pid exists (EPERM means it exists but belongs to someone else). */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function readOwner(lockDir) {
  try {
    const owner = JSON.parse(readFileSync(path.join(lockDir, BUILD_LOCK_OWNER_FILE), "utf8"));
    if (Number.isInteger(owner?.pid) && typeof owner?.token === "string") return owner;
  } catch {
    // Missing, half-written or not JSON: the lock has no usable owner record.
  }
  return undefined;
}

function ageMs(lockDir) {
  try {
    return Date.now() - statSync(lockDir).mtimeMs;
  } catch {
    return undefined; // the lock is gone
  }
}

function uniqueSibling(lockDir, kind) {
  return `${lockDir}.${kind}-${String(process.pid)}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

/** Moves the lock directory out of the way (atomic), then deletes it. Returns the moved path, or undefined when it was gone. */
function moveAway(lockDir, kind) {
  const moved = uniqueSibling(lockDir, kind);
  try {
    renameSync(lockDir, moved);
  } catch {
    return undefined; // another process released or broke it first
  }
  return moved;
}

/**
 * Puts a moved lock copy back at `lockDir` without ever replacing a path that exists. The path is
 * taken first with an exclusive `mkdir`, which fails when any build holds it (even one whose lock
 * directory is still empty); the copy is then renamed onto that empty directory. Returns true when
 * the copy is back; otherwise it stays where it is (a stray `.stale-*` sibling).
 */
function putBack(moved, lockDir) {
  try {
    mkdirSync(lockDir);
  } catch {
    return false;
  }
  try {
    // POSIX: `rename` replaces an empty directory, and the one here is the claim made just above.
    // Windows: `rename` never replaces a directory, so the claim goes first; a build that takes the
    // path in that gap keeps it and the rename fails.
    if (process.platform === "win32") rmdirSync(lockDir);
    renameSync(moved, lockDir);
    return true;
  } catch {
    // On POSIX the claim is still ours and still empty: give the path back. On Windows it was
    // removed above, so whatever is there now belongs to another build and stays.
    if (process.platform !== "win32") {
      try {
        rmdirSync(lockDir); // removes an empty directory only
      } catch {
        // Not empty or gone: nothing of ours to give back.
      }
    }
    return false;
  }
}

/**
 * Why the lock at `lockDir` is stale, or `undefined` when it is held by a living build.
 * Returns `{ reason, owner }`; `owner` is the record that was judged (undefined when there was none).
 */
function judgeStale(lockDir, options) {
  const owner = readOwner(lockDir);
  const age = ageMs(lockDir);
  if (age === undefined) return undefined;
  if (owner === undefined) {
    return age > options.ownerlessGraceMs ? { reason: "no owner record", owner } : undefined;
  }
  if (!isProcessAlive(owner.pid)) return { reason: "owner is dead", owner };
  if (age > options.staleMs) return { reason: "owner held the lock for too long", owner };
  return undefined;
}

function sameOwner(a, b) {
  return a === undefined ? b === undefined : b !== undefined && a.token === b.token;
}

/**
 * The marker that serializes the break of ONE stale lock instance. It is named after the judged
 * owner token (hashed, so a garbled record cannot name a path), so a break of an older lock and a
 * break of a newer lock never share a marker.
 */
function breakMarkerOf(lockDir, owner) {
  const key = owner === undefined ? "ownerless" : createHash("sha256").update(owner.token).digest("hex").slice(0, 16);
  return `${lockDir}.break-${key}`;
}

/**
 * Breaks a lock that was judged stale and returns true when this call removed it.
 *
 * The judgement may be out of date: between the judgement and now, another waiter may have broken
 * the lock and a living build may hold the path. Moving the lock away first and looking afterwards
 * would vacate a live lock for a moment, and a third waiter could take the path in that gap. So
 * the lock is never moved on an old judgement: one waiter takes the break marker of this very
 * lock instance (an exclusive `mkdir`; the others wait), judges the lock again while it holds the
 * marker, and moves the lock only when it is still the stale one. A dead owner cannot release, and
 * every other breaker of this instance is shut out by the marker, so nobody else changes the path
 * between the second judgement and the move.
 *
 * A marker left by a break that crashed is removed after the ownerless grace period.
 */
export function breakStaleLock(lockDir, judged, limits = {}) {
  const staleMs = limits.staleMs ?? BUILD_LOCK_STALE_MS;
  const ownerlessGraceMs = limits.ownerlessGraceMs ?? BUILD_LOCK_OWNERLESS_GRACE_MS;
  const marker = breakMarkerOf(lockDir, judged.owner);
  try {
    mkdirSync(marker);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    if ((ageMs(marker) ?? 0) > ownerlessGraceMs) rmSync(marker, { recursive: true, force: true });
    return false;
  }
  try {
    const again = judgeStale(lockDir, { staleMs, ownerlessGraceMs });
    if (again === undefined || !sameOwner(again.owner, judged.owner)) return false;
    const moved = moveAway(lockDir, "stale");
    if (moved === undefined) return false;
    if (!sameOwner(readOwner(moved), judged.owner)) {
      // Only a living owner that released and a new build that took the path inside the few
      // instructions above can get here. The moved copy belongs to a living build: put it back
      // where that is possible without replacing anything, and otherwise leave it where it is.
      // It is never deleted.
      putBack(moved, lockDir);
      return false;
    }
    rmSync(moved, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(marker, { recursive: true, force: true });
  }
}

function releaseIfOwner(lockDir, token) {
  if (readOwner(lockDir)?.token !== token) return;
  const moved = moveAway(lockDir, "released");
  if (moved !== undefined) rmSync(moved, { recursive: true, force: true });
}

const RELEASE_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Takes the lock, waiting for a living holder and breaking a stale one. The lock is released on
 * `exit` and on SIGINT, SIGTERM and SIGHUP (exit code 128 plus the signal number).
 * @param {{ lockDir: string, staleMs?: number, ownerlessGraceMs?: number, waitMs?: number, pollMs?: number }} options
 * @returns {Promise<{ lockDir: string, token: string, release: () => void }>}
 */
export async function acquireBuildLock(options) {
  const lockDir = options.lockDir;
  const staleMs = options.staleMs ?? BUILD_LOCK_STALE_MS;
  const ownerlessGraceMs = options.ownerlessGraceMs ?? BUILD_LOCK_OWNERLESS_GRACE_MS;
  const waitMs = options.waitMs ?? BUILD_LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? 100;
  if (waitMs <= Math.max(staleMs, ownerlessGraceMs)) {
    throw new Error("the build lock wait limit must be longer than every stale limit");
  }
  mkdirSync(path.dirname(lockDir), { recursive: true });
  const token = randomBytes(12).toString("hex");
  const startedAt = Date.now();
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const judged = judgeStale(lockDir, { staleMs, ownerlessGraceMs });
    if (judged !== undefined && breakStaleLock(lockDir, judged, { staleMs, ownerlessGraceMs })) continue;
    if (Date.now() - startedAt > waitMs) {
      throw new Error(`another build holds ${lockDir} for too long`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  try {
    writeFileSync(path.join(lockDir, BUILD_LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid, token }), "utf8");
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true });
    throw error;
  }

  const release = () => releaseIfOwner(lockDir, token);
  process.on("exit", release);
  for (const signal of RELEASE_SIGNALS) {
    process.once(signal, () => {
      release();
      process.exit(128 + (osConstants.signals[signal] ?? 0));
    });
  }
  return { lockDir, token, release };
}
